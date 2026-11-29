/**
 * OR-Tools Bridge Service
 *
 * Feeds the CP-SAT solver in python/ortools_scheduler.py and maps its output
 * back onto Schedule documents.
 *
 * What the solver is given, beyond subjects/faculty/rooms:
 *  - the REAL Section documents, so generated classes carry the section code
 *    students actually joined with (a fabricated code produces class spaces
 *    nobody is enrolled in);
 *  - schedules that are already saved for the term, as immovable blocks, so a
 *    generated timetable cannot land on top of a published one;
 *  - each teacher's recency-weighted experience with each subject, so the
 *    solver prefers whoever has actually taught it - the same rule the faculty
 *    recommender uses;
 *  - declared unavailability and existing teaching load.
 */

const { spawn } = require('child_process');
const path = require('path');
const Subject = require('../models/Subject.model');
const Faculty = require('../models/Faculty.model');
const Room = require('../models/Room.model');
const Section = require('../models/Section.model');
const Schedule = require('../models/Schedule.model');
require('../models/User.model');
const { summarizeSubjectExperience } = require('../utils/teachingExperience');
const { solveInWorker } = require('./builtinSolver.service');
const { getFacultyLoads } = require('../utils/facultyLoad');

/**
 * Hours a teacher gets between one class and the next on the same day.
 * One hour by campus policy; 0 switches the rule off for a run that
 * cannot otherwise be scheduled.
 */
const DEFAULT_PREP_GAP = 1;

const PYTHON_SCRIPT = path.join(__dirname, '../python/ortools_scheduler.py');

/**
 * Python interpreters to try, in order.
 *
 * Hardcoding `python` broke on hosts where only `python3` exists (most Linux
 * images, including Render), and the failure surfaced as an unhelpful
 * "exited with code 1".
 */
const pythonCandidates = () => {
  const configured = process.env.PYTHON_BIN;
  return configured ? [configured] : ['python', 'python3', 'py'];
};

/** Day-shift grid: 07:00-16:00 (7 AM–4 PM) with a marked lunch break. Must match
 *  the builder grid in frontend ScheduleBuilder.jsx, which ends the day at 4 PM;
 *  the two disagreed before (solver went to 5 PM), so the solver placed classes
 *  at 4–5 PM that the builder couldn't show. */
function generateDayTimeSlots() {
  return [
    { start: '07:00', end: '08:00' },
    { start: '08:00', end: '09:00' },
    { start: '09:00', end: '10:00' },
    { start: '10:00', end: '11:00' },
    { start: '11:00', end: '12:00' },
    // Flagged lunch break slot (12:00 - 1:00 PM)
    { start: '12:00', end: '13:00', is_break: true },
    { start: '13:00', end: '14:00' },
    { start: '14:00', end: '15:00' },
    { start: '15:00', end: '16:00' },
  ];
}

/**
 * Night-shift grid. The evening program runs Mon–Fri 4–10 PM, but Saturday is a
 * full day (7 AM–7 PM) — matching the CTU evening "Program by Section" form. The
 * grid spans 07:00–22:00; `nightForbiddenPositions` blocks the parts each day
 * doesn't use (weekday mornings/afternoons, and Saturday evening), so classes
 * only land in the real windows and NSTP can sit in Saturday morning.
 */
function generateNightTimeSlots() {
  const slots = [];
  for (let h = 7; h < 22; h++) {
    const pad = (n) => String(n).padStart(2, '0');
    const slot = { start: `${pad(h)}:00`, end: `${pad(h + 1)}:00` };
    if (h === 12) slot.is_break = true; // lunch, as on the day grid
    slots.push(slot);
  }
  return slots; // 15 one-hour slots, 07:00–22:00
}

/**
 * Positions (dayIndex * slotsPerDay + slotIndex) a NIGHT section may NOT use:
 * before 16:00 on weekdays, and from 19:00 on Saturday. Sunday is never used.
 */
function nightForbiddenPositions(days, slots) {
  const spd = slots.length;
  const startMin = (s) => { const [h, m] = String(s.start).split(':').map(Number); return h * 60 + (m || 0); };
  const forbidden = [];
  days.forEach((day, d) => {
    const saturday = day === 'Saturday';
    slots.forEach((s, i) => {
      const m = startMin(s);
      const ok = saturday ? (m >= 7 * 60 && m < 19 * 60) : (m >= 16 * 60 && m < 22 * 60);
      if (!ok) forbidden.push(d * spd + i);
    });
  });
  return forbidden;
}

/**
 * Every grid position that falls on Saturday.
 *
 * DAY-shift policy: Saturday is closed to normal classes. Years 2–4 get no
 * Saturday at all, and first years use it only for NSTP. The solvers enforce
 * this by treating these positions as forbidden; first-year NSTP is the one
 * exception — each engine force-pins it to Saturday 08:00 and lets it ignore
 * this list. Night shift is unaffected (it genuinely teaches on Saturday).
 */
function saturdayPositions(days, slots) {
  const spd = slots.length;
  const d = days.indexOf('Saturday');
  if (d < 0) return [];
  return Array.from({ length: spd }, (_, i) => d * spd + i);
}

/**
 * A teacher's affinity for a subject, 0-100, from their teaching history.
 *
 * Recency-weighted so someone who taught it last year outranks someone who
 * taught it five years ago. Only the experience signal is passed to the solver;
 * specialization, workload and qualifications are modelled there directly, so
 * folding them in here would double-count them.
 */
function experienceScore(facultyDoc, subject) {
  const exp = summarizeSubjectExperience(facultyDoc, subject);
  if (!exp.timesTaught) return 0;

  const base = Math.min(90, Math.round(exp.weightedExperience * 25));
  const ratingBonus = exp.avgRating ? Math.round((exp.avgRating / 5) * 10) : 0;
  return Math.min(100, base + ratingBonus);
}

/**
 * Load everything the solver needs for one generation run.
 */
async function loadInputs({ academicYear, semester, program, yearLevel, section, shift }) {
  const [subjects, facultyDocs, rooms, sections] = await Promise.all([
    Subject.find({ program, yearLevel, semester, isActive: true }).lean(),

    // Restrict to faculty who can teach in this program, the same rule the
    // recommender applies. Passing all 70 faculty made the model far larger and
    // let the solver assign teachers from unrelated programs.
    Faculty.find({
      isActive: true,
      $or: [
        { programs: program },
        { 'teachingHistory.program': program },
        { programs: { $size: 0 } },
      ],
    }).populate('user', 'firstName lastName').lean(),

    Room.find({ isActive: true }).lean(),

    Section.find({
      program,
      yearLevel,
      semester,
      academicYear,
      ...(shift ? { shift } : {}),
      ...(section ? { sectionLetter: String(section).toUpperCase() } : {}),
      isActive: true,
    }).lean(),
  ]);

  if (subjects.length === 0) {
    throw new Error(
      `No active subjects found for ${program} year ${yearLevel} semester ${semester}.`
    );
  }
  // Teachers from other departments approved for specific subjects. They join
  // the run, but only as candidates for the subjects they were approved for.
  const inProgram = new Set(facultyDocs.map(f => String(f._id)));
  const guestOnly = new Map(); // facultyId -> Set(subjectId)
  for (const subj of subjects) {
    for (const g of subj.guestFaculty || []) {
      const id = String(g.faculty);
      if (inProgram.has(id)) continue;
      if (!guestOnly.has(id)) guestOnly.set(id, new Set());
      guestOnly.get(id).add(String(subj._id));
    }
  }
  if (guestOnly.size) {
    const guests = await Faculty.find({ _id: { $in: [...guestOnly.keys()] }, isActive: true })
      .populate('user', 'firstName lastName').lean();
    facultyDocs.push(...guests);
  }

  if (facultyDocs.length === 0) {
    throw new Error(`No active faculty are assigned to ${program}.`);
  }
  if (rooms.length === 0) {
    throw new Error('No active rooms available.');
  }

  // Existing classes for this term become immovable blocks
  const existing = await Schedule.find({
    academicYear,
    semester,
    isActive: true,
  }).select('faculty room sectionCode subject timeSlots')
    // Need the code/name to recognise a saved NSTP: as a combined class it must
    // not block another NSTP on the same teacher or room (see preparePythonInput).
    .populate('subject', 'subjectCode subjectName')
    .lean();

  // Units each teacher already carries this term. The cap used to read a
  // stored currentLoad that never changed (it isn't in the Faculty schema, so
  // every $inc was dropped), so it always saw 0 and generating section after
  // section could pile classes onto the same teacher past their limit.
  const loads = await getFacultyLoads({ academicYear, semester });

  // Borrow pool: teachers from OTHER programs who can fill a gap when this
  // program's own faculty can't cover a subject. They are a LAST RESORT —
  // runSolver only folds them in on a retry after the in-program solve fails, so
  // normal runs never see them; and both engines penalise a borrowed assignment
  // heavily, so one is used only where no in-program teacher can be placed. A
  // teacher qualifies for the pool if they are idle (no teaching load yet this
  // term) OR have taught one of these exact subjects in another program. Idle
  // teachers are prioritised over experienced ones (the user's rule: spread work
  // to those who haven't taught any); the solver only ever borrows someone who
  // is genuinely free at the time, because their classes in other programs
  // already count as busy blocks.
  const loadedIds = new Set(facultyDocs.map(f => String(f._id)));
  const outside = await Faculty.find({
    isActive: true,
    _id: { $nin: [...loadedIds] },
  }).populate('user', 'firstName lastName').lean();
  // Cap idle borrows so the retry's model stays small. Experienced teachers (a
  // precise, usually tiny set) are always kept; idle teachers are a broad pool,
  // so only the first few are added as general-purpose fill-ins.
  const MAX_IDLE_BORROW = 8;
  const allSubjectIds = subjects.map(s => String(s._id));
  const borrowDocs = [];
  const borrowOnly = new Map(); // facultyId -> Set(subjectId) they may be borrowed for
  let idleAdded = 0;
  for (const fac of outside) {
    const id = String(fac._id);
    const idle = (loads.get(id)?.units || 0) === 0;
    const expSubjectIds = subjects
      .filter(subj => experienceScore(fac, { subjectCode: subj.subjectCode, subjectName: subj.subjectName }) > 0)
      .map(subj => String(subj._id));
    if (expSubjectIds.length === 0) {
      // Purely idle (no relevant experience): a general fill-in, but capped.
      if (!idle || idleAdded >= MAX_IDLE_BORROW) continue;
      idleAdded += 1;
      borrowOnly.set(id, new Set(allSubjectIds));
    } else {
      // Experienced in some subjects: eligible for those; idle ones can fill any gap.
      borrowOnly.set(id, new Set(idle ? allSubjectIds : expSubjectIds));
    }
    borrowDocs.push(fac);
  }

  return { subjects, facultyDocs, rooms, sections, existing, loads, guestOnly, borrowDocs, borrowOnly };
}

/**
 * Shape the payload for the Python solver.
 */
function preparePythonInput(data) {
  const {
    subjects, facultyDocs, rooms, sections, existing, loads, guestOnly,
    borrowDocs, borrowOnly,
    section, timeLimit, shift, academicYear, semester, program, yearLevel, weights, thorough,
    minPrepGap,
  } = data;

  const preparedSubjects = subjects.map(subj => ({
    _id: subj._id.toString(),
    subject_code: subj.subjectCode,
    subject_name: subj.subjectName,
    units: subj.units,
    lecture_hours: subj.lectureHours || 0,
    lab_hours: subj.labHours || 0,
    needs_lab: (subj.labHours || 0) > 0,
    required_qualifications: subj.requiredQualifications || [],
    program: subj.program,
    year_level: subj.yearLevel,
  }));

  // Shape one Faculty doc into the solver's faculty entry. `onlySubjects`
  // restricts a borrowed/guest teacher to specific subjects; `borrowed` marks a
  // last-resort cross-program teacher so both engines penalise using them.
  const toPreparedFaculty = (fac, { onlySubjects = null, borrowed = false } = {}) => {
    // subject id -> 0-100 affinity, consumed by the solver's objective
    const experience = {};
    for (const subj of subjects) {
      const score = experienceScore(fac, subj);
      if (score > 0) experience[subj._id.toString()] = score;
    }
    return {
      _id: fac._id.toString(),
      employee_id: fac.employeeId,
      name: `${fac.user?.firstName || ''} ${fac.user?.lastName || ''}`.trim() || fac.employeeId,
      user_id: fac.user?._id?.toString(),
      specializations: fac.specializations || [],
      // Both sides of the cap are in subject units. `maxTeachingLoad` and
      // `currentLoad` were read here for a long time, and neither is a field
      // on Faculty - Mongoose never stored them, so the cap was always the
      // literal 24 below and the teacher's own setting did nothing.
      max_teaching_load: fac.maxTeachingUnits ?? 24,
      current_load: loads ? (loads.get(String(fac._id))?.units || 0) : 0,
      qualifications: (fac.qualifications || []).map(q => ({ degree: q.degree, field: q.field })),
      unavailable: (fac.unavailableTimeSlots || []).map(u => ({
        day: u.day, start: u.startTime, end: u.endTime,
      })),
      experience,
      // Borrowed/guest teacher: only a candidate for these subjects
      ...(onlySubjects ? { only_subjects: onlySubjects } : {}),
      ...(borrowed ? { is_borrowed: true } : {}),
    };
  };

  const preparedFaculty = facultyDocs.map(fac => toPreparedFaculty(fac, {
    onlySubjects: guestOnly?.has(String(fac._id)) ? [...guestOnly.get(String(fac._id))] : null,
  }));

  // Last-resort cross-program teachers, folded into `faculty` below. Marked
  // is_borrowed so both engines penalise them heavily; a borrow only surfaces
  // where no in-program teacher can be placed, so normal runs are unchanged.
  const preparedBorrow = (borrowDocs || []).map(fac => toPreparedFaculty(fac, {
    onlySubjects: [...(borrowOnly?.get(String(fac._id)) || [])],
    borrowed: true,
  }));

  const preparedRooms = rooms.map(room => ({
    _id: room._id.toString(),
    room_code: room.roomCode,
    room_number: room.roomNumber,
    room_type: room.roomType,
    capacity: room.capacity,
    building: room.building || 'Main',
    facilities: room.facilities || [],
    // Blocked times (maintenance, standing events): no class may use them
    unavailable: (room.unavailableTimeSlots || []).map(u => ({
      day: u.day, start: u.startTime, end: u.endTime,
    })),
  }));

  // Prefer real sections. Only fall back to a synthetic one when the section
  // record does not exist yet, and keep the app's own code format.
  const preparedSections = sections.length > 0
    ? sections.map(s => ({
        code: s.sectionCode,
        letter: s.sectionLetter,
        max_students: s.maxStudents || 40,
        // The section's home room (a Room id). Every non-lab class of the
        // section is held there; lab subjects still go to a lab room.
        home_room: s.room ? String(s.room) : null,
      }))
    : [{
        code: `${program}-${yearLevel}${String(section || 'A').toUpperCase()}-${(shift || 'Day')[0]}`,
        letter: String(section || 'A').toUpperCase(),
        max_students: 40,
      }];

  const SOLVER_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const timeSlots = shift === 'Night' ? generateNightTimeSlots() : generateDayTimeSlots();
  // Day shift: Saturday is closed to normal classes (years 2–4 get none at all;
  // first years use it only for NSTP, which each engine force-pins and lets
  // bypass this list). Night shift keeps Saturday as a real teaching day.
  const forbiddenPositions = shift === 'Night'
    ? nightForbiddenPositions(SOLVER_DAYS, timeSlots)
    : saturdayPositions(SOLVER_DAYS, timeSlots);
  const slotStarts = new Set(timeSlots.map(s => s.start));
  const sectionCodes = new Set(preparedSections.map(s => s.code));

  // Flatten saved schedules into per-meeting busy blocks. Only meetings that
  // land on this shift's grid can constrain it.
  const preparedExisting = [];
  // Subjects the target sections already have, so the solver fills gaps instead
  // of generating a second offering of the same subject.
  const alreadyScheduled = {};

  for (const row of existing) {
    // `subject` is now populated, so read its id explicitly.
    const subjId = row.subject && (row.subject._id || row.subject);
    if (sectionCodes.has(row.sectionCode) && subjId) {
      (alreadyScheduled[row.sectionCode] ||= []).push(String(subjId));
    }
    // A saved NSTP is a combined class: it must not block another NSTP on the
    // same teacher or room, so the engines skip its faculty/room occupancy.
    const isNstp = /NSTP/i.test(`${row.subject?.subjectCode || ''} ${row.subject?.subjectName || ''}`);
    for (const slot of row.timeSlots || []) {
      if (!slotStarts.has(slot.startTime)) continue;
      preparedExisting.push({
        faculty_id: row.faculty ? String(row.faculty) : null,
        room_id: row.room ? String(row.room) : null,
        section_code: sectionCodes.has(row.sectionCode) ? row.sectionCode : null,
        day: slot.day,
        start_time: slot.startTime,
        end_time: slot.endTime,
        is_nstp: isNstp,
      });
    }
  }

  return {
    subjects: preparedSubjects,
    faculty: preparedFaculty,
    // Last-resort cross-program teachers. Kept OUT of the base solve so normal
    // runs are identical and never slowed; runSolver folds them in only on a
    // retry, and only when the failure is a teacher shortage borrowing can fix.
    borrow_faculty: preparedBorrow,
    rooms: preparedRooms,
    sections: preparedSections,
    existing: preparedExisting,
    already_scheduled: alreadyScheduled,
    time_limit: timeLimit,
    shift,
    // Sunday was previously included, so the solver could place classes on it
    days: SOLVER_DAYS,
    time_slots: timeSlots,
    // Positions blocked for this shift (night: weekday mornings, Saturday evening).
    forbidden_positions: forbiddenPositions,
    options: {
      max_block_hours: 3,
      workers: 8,
      // Hours a teacher gets between classes. Sent explicitly rather than
      // left to each engine's default, so both are told the same number.
      min_prep_gap: Number.isFinite(Number(minPrepGap)) ? Number(minPrepGap) : 1,
      ...(weights ? { weights } : {}),
      ...(thorough ? { thorough: true } : {}),
    },
    parameters: {
      academic_year: academicYear,
      semester,
      program,
      year_level: yearLevel,
    },
  };
}

/**
 * Run the solver, trying each candidate interpreter until one starts.
 */
function callPythonOptimizer(inputData, timeoutSeconds) {
  const payload = JSON.stringify(inputData);

  const attempt = (bins) => new Promise((resolve, reject) => {
    const [bin, ...rest] = bins;
    if (!bin) {
      reject(Object.assign(new Error(
        'Python was not found. Install Python 3 with `pip install ortools`, '
        + 'or set PYTHON_BIN to the interpreter path.'
      ), { unavailable: true }));
      return;
    }

    let child;
    try {
      child = spawn(bin, [PYTHON_SCRIPT]);
    } catch (err) {
      resolve(attempt(rest));
      return;
    }

    let out = '';
    let errOut = '';
    let settled = false;

    const timer = setTimeout(() => {
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`The solver exceeded its ${timeoutSeconds}s time budget.`));
    }, timeoutSeconds * 1000);

    child.on('error', () => {
      // Interpreter missing: fall through to the next candidate
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve(attempt(rest));
    });

    child.stdout.on('data', d => { out += d.toString(); });
    child.stderr.on('data', d => { errOut += d.toString(); });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;

      if (code !== 0) {
        // A missing ortools package is the common case here, so name it
        const hint = /ModuleNotFoundError|No module named/.test(errOut)
          ? ' Install the solver with `pip install ortools`.'
          : '';
        reject(Object.assign(
          new Error(`Solver process failed (exit ${code}).${hint} ${errOut.trim().slice(-500)}`),
          { unavailable: true }
        ));
        return;
      }

      try {
        resolve(JSON.parse(out));
      } catch (err) {
        reject(Object.assign(new Error(
          `Could not read the solver output: ${err.message}. `
          + `Output: ${out.slice(0, 400)}`
        ), { unavailable: true }));
      }
    });

    child.stdin.on('error', () => {});
    child.stdin.write(payload);
    child.stdin.end();
  });

  return attempt(pythonCandidates());
}

/**
 * Map solver output onto Schedule documents.
 */
function transformOptimizedSchedule(optimizerResult, params) {
  // A partial draft is success:false but still carries the classes that fit.
  if ((!optimizerResult.success && !optimizerResult.partial) || !optimizerResult.schedules) return [];

  const { academicYear, semester, program, yearLevel, shift } = params;

  return optimizerResult.schedules.map(schedule => ({
    academicYear,
    semester,
    program,
    yearLevel,
    section: schedule.section,
    // The solver returns the real section code; only fall back if it had none
    sectionCode: schedule.section_code
      || `${program}-${yearLevel}${schedule.section}-${(shift || 'Day')[0]}`,
    shift: shift || 'Day',
    subject: schedule.subject._id,
    faculty: schedule.faculty?._id || null,
    // Schedule.room is a String holding a Room _id. This used to write
    // room_code, which the room-label resolver could not look up, so every
    // generated class rendered its room as TBA.
    room: schedule.room?._id || null,
    timeSlots: (schedule.time_slots || []).map(slot => ({
      day: slot.day,
      startTime: slot.start_time,
      endTime: slot.end_time,
    })),
    maxStudents: schedule.room?.capacity || 40,
    status: 'draft',
    // Must be one of the model's enum values: manual | ai | constraint_solver.
    // This previously read 'ortools_cps at_solver', which failed validation, so
    // no OR-Tools schedule could ever be saved.
    generatedBy: 'constraint_solver',
    // The preview UI reads units, roomName and roomCapacity; without them it
    // rendered "undefined (Cap: undefined)" and a blank units badge.
    metadata: {
      subjectCode: schedule.subject.subject_code,
      subjectName: schedule.subject.subject_name,
      units: schedule.subject.units,
      facultyName: schedule.faculty?.name || 'Unassigned',
      facultyExperience: schedule.faculty
        ? (schedule.faculty.experience || {})[String(schedule.subject._id)] || 0
        : 0,
      roomName: schedule.room?.room_code || schedule.room?.room_number || 'TBA',
      roomNumber: schedule.room?.room_number || schedule.room?.room_code || 'TBA',
      roomCapacity: schedule.room?.capacity || null,
      totalHours: (schedule.time_slots || []).reduce((n, s) => n + (s.hours || 0), 0),
    },
  }));
}

const ENGINE_LABELS = {
  ortools: 'Google OR-Tools CP-SAT',
  builtin: 'Built-in constraint solver',
};

/**
 * Independent check of a solver result against the hard rules.
 *
 * Neither engine is trusted blindly: this re-derives every clash from the
 * output itself - generated classes against each other, against classes
 * already saved this term, against declared unavailability - plus load caps.
 * Works on the raw solver output, so it checks both engines the same way.
 * @returns {Array<{subject, subjectName, reason}>} the shape the preview lists
 */
function findConflicts(input, rawSchedules) {
  const toMin = (t) => {
    const [h, m] = String(t || '').split(':');
    return parseInt(h, 10) * 60 + (parseInt(m, 10) || 0);
  };
  const overlaps = (a, b) => a.day === b.day && a.start < b.end && b.start < a.end;
  const when = (m) => `${m.day} ${m.startText}-${m.endText}`;

  const meetings = [];
  for (const s of rawSchedules || []) {
    for (const t of s.time_slots || []) {
      meetings.push({
        subject: s.subject?.subject_code,
        subjectName: s.subject?.subject_name,
        // Combined NSTP legitimately shares a teacher and room across sections.
        isNstp: /NSTP/i.test(`${s.subject?.subject_code || ''} ${s.subject?.subject_name || ''}`),
        section: s.section_code || s.section,
        facultyId: s.faculty?._id ? String(s.faculty._id) : null,
        facultyName: s.faculty?.name,
        roomId: s.room?._id ? String(s.room._id) : null,
        roomName: s.room?.room_code || s.room?.room_number,
        day: t.day,
        start: toMin(t.start_time),
        end: toMin(t.end_time),
        startText: t.start_time,
        endText: t.end_time,
      });
    }
  }

  const found = new Map();
  const add = (m, reason) => {
    if (!found.has(reason)) found.set(reason, { subject: m.subject, subjectName: m.subjectName, reason });
  };

  for (let i = 0; i < meetings.length; i++) {
    for (let j = i + 1; j < meetings.length; j++) {
      const a = meetings[i];
      const b = meetings[j];
      if (!overlaps(a, b)) continue;
      if (a.section && a.section === b.section) {
        add(a, `Section ${a.section} has ${a.subject} and ${b.subject} at the same time (${when(a)}).`);
      }
      const bothNstp = a.isNstp && b.isNstp; // combined class: a shared slot is fine
      if (a.facultyId && a.facultyId === b.facultyId && !bothNstp) {
        add(a, `${a.facultyName} teaches ${a.subject} and ${b.subject} at the same time (${when(a)}).`);
      }
      if (a.roomId && a.roomId === b.roomId && !bothNstp) {
        add(a, `Room ${a.roomName} hosts ${a.subject} and ${b.subject} at the same time (${when(a)}).`);
      }
    }
  }

  for (const m of meetings) {
    for (const row of input.existing || []) {
      const busy = { day: row.day, start: toMin(row.start_time), end: toMin(row.end_time) };
      if (!overlaps(m, busy)) continue;
      if (row.section_code && row.section_code === m.section) {
        add(m, `${m.subject} (${when(m)}) clashes with a class section ${m.section} already has.`);
      }
      const bothNstp = m.isNstp && row.is_nstp; // two NSTP = one combined class
      if (row.faculty_id && String(row.faculty_id) === m.facultyId && !bothNstp) {
        add(m, `${m.facultyName} already teaches another saved class during ${m.subject} (${when(m)}).`);
      }
      if (row.room_id && String(row.room_id) === m.roomId && !bothNstp) {
        add(m, `Room ${m.roomName} is already booked by a saved class during ${m.subject} (${when(m)}).`);
      }
    }
  }

  const facultyById = new Map((input.faculty || []).map(f => [String(f._id), f]));
  for (const m of meetings) {
    const f = facultyById.get(m.facultyId);
    for (const w of f?.unavailable || []) {
      const off = { day: w.day, start: toMin(w.start), end: toMin(w.end) };
      if (overlaps(m, off)) add(m, `${m.facultyName} marked ${when(m)} as unavailable, but has ${m.subject} then.`);
    }
  }

  const units = new Map();
  for (const s of rawSchedules || []) {
    if (!s.faculty?._id) continue;
    // NSTP is a shared combined duty: it does not consume the teacher's load,
    // so it must not be counted against the cap here.
    if (/NSTP/i.test(`${s.subject?.subject_code || ''} ${s.subject?.subject_name || ''}`)) continue;
    const id = String(s.faculty._id);
    units.set(id, (units.get(id) || 0) + (parseInt(s.subject?.units, 10) || 3));
  }
  for (const [id, total] of units) {
    const f = facultyById.get(id);
    if (!f) continue;
    const cap = (parseInt(f.max_teaching_load, 10) || 24) - (parseInt(f.current_load, 10) || 0);
    if (total > cap) {
      found.set(`load-${id}`, {
        subject: f.name,
        reason: `${f.name} would get ${total} units but has only ${Math.max(0, cap)} left under the load limit.`,
      });
    }
  }

  return [...found.values()];
}

/**
 * What the plan traded away, in plain words. Any weighting buys some things
 * by giving up others (favour experience and one teacher carries more; favour
 * balance and a less experienced teacher gets a subject), so the preview says
 * what this one gave up instead of presenting the score as the whole story.
 */
function summariseTradeoffs(input, rawSchedules, { relaxedPrepGap = false, requestedPrepGap = 0 } = {}) {
  const list = Array.isArray(rawSchedules) ? rawSchedules : [];
  if (!list.length) return null;
  const toMin = (t) => {
    const [h, m] = String(t || '0:0').split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  };
  const required = (subj) => (subj.required_qualifications || []).map(q => String(q).toLowerCase());
  const qualified = (f, subj) => {
    const req = required(subj);
    const specs = (f?.specializations || []).map(x => String(x).toLowerCase());
    return req.length > 0 && req.some(r => specs.some(x => r.includes(x) || x.includes(r)));
  };

  let noExperience = 0;
  let notQualified = 0;
  let early = 0;
  const load = new Map();
  const byDay = new Map(); // section|day -> [[start,end]]
  for (const s of list) {
    const f = s.faculty;
    const exp = parseInt((f?.experience || {})[String(s.subject?._id)], 10) || 0;
    if (f && exp === 0) noExperience += 1;
    if (f && required(s.subject).length && !qualified(f, s.subject)) notQualified += 1;
    if (f?._id) load.set(String(f._id), { name: f.name, units: (load.get(String(f._id))?.units || 0) + (parseInt(s.subject?.units, 10) || 3), max: parseInt(f.max_teaching_load, 10) || 24, current: parseInt(f.current_load, 10) || 0 });
    for (const t of s.time_slots || []) {
      if (toMin(t.start_time) < 8 * 60) early += 1;
      const key = `${s.section_code || s.section}|${t.day}`;
      if (!byDay.has(key)) byDay.set(key, []);
      byDay.get(key).push([toMin(t.start_time), toMin(t.end_time)]);
    }
  }

  // Idle time between a section's classes on the same day (lunch excluded)
  const lunch = (input.time_slots || []).filter(x => x.is_break).map(x => [toMin(x.start), toMin(x.end)]);
  let idleMinutes = 0;
  let longestGap = 0;
  for (const spans of byDay.values()) {
    spans.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < spans.length; i++) {
      let gap = spans[i][0] - spans[i - 1][1];
      for (const [ls, le] of lunch) {
        if (ls >= spans[i - 1][1] && le <= spans[i][0]) gap -= le - ls;
      }
      if (gap > 0) { idleMinutes += gap; longestGap = Math.max(longestGap, gap); }
    }
  }

  const busiest = [...load.values()].sort((a, b) => (b.units + b.current) - (a.units + a.current))[0];
  const nearCap = [...load.values()].filter(t => t.units + t.current >= t.max - 2).length;
  const hrs = (m) => `${Math.round((m / 60) * 10) / 10} h`;

  const notes = [];
  if (notQualified) notes.push(`${notQualified} class${notQualified === 1 ? ' goes' : 'es go'} to a teacher outside the subject's required specialization.`);
  if (noExperience) notes.push(`${noExperience} class${noExperience === 1 ? ' has' : 'es have'} a teacher with no record of teaching that subject.`);
  if (nearCap) notes.push(`${nearCap} teacher${nearCap === 1 ? ' is' : 's are'} within 2 units of their load limit.`);
  if (early) notes.push(`${early} meeting${early === 1 ? ' starts' : 's start'} before 8:00 AM.`);
  if (longestGap >= 120) notes.push(`Students wait up to ${hrs(longestGap)} between classes on some days.`);
  /**
   * Dropping the preparation gap is the biggest thing the solver can give up,
   * so it is said first and plainly - the timetable is valid, but it no
   * longer honours campus policy and somebody has to decide whether that is
   * acceptable.
   */
  if (relaxedPrepGap) {
    notes.unshift(
      `No timetable existed that gave every teacher ${requestedPrepGap} hour`
      + `${requestedPrepGap === 1 ? '' : 's'} between classes, so that rule was dropped for this plan. `
      + 'Some teachers go straight from one class into the next.'
    );
  }

  if (!notes.length) notes.push('Nothing notable was given up: every class has a qualified, experienced teacher, no early starts and no long waits.');

  return {
    notes,
    facts: {
      classes: list.length,
      notQualified,
      noExperience,
      earlyStarts: early,
      idleHours: Math.round((idleMinutes / 60) * 10) / 10,
      longestGapHours: Math.round((longestGap / 60) * 10) / 10,
      busiest: busiest ? { name: busiest.name, units: busiest.units + busiest.current, max: busiest.max } : null,
    },
  };
}

/**
 * Close calls: classes where another teacher was about as good a fit as the
 * one the solver picked (or a better fit it passed over to balance load or
 * fit the timetable). Rather than hide that choice, the preview hands it to
 * the person generating, who knows things the model doesn't.
 *
 * Works on either engine's output. An alternative is only offered if swapping
 * it in alone keeps the timetable valid: the teacher is free at every one of
 * the class's meetings (generated, saved and declared-unavailable times) and
 * has load to spare. `spareUnits` lets the UI keep several swaps valid too.
 */
const CLOSE_MARGIN = 50; // objective points: 5 experience points at default weights

function findCloseCalls(input, rawSchedules) {
  if (!Array.isArray(rawSchedules) || !rawSchedules.length) return [];
  const toMin = (t) => {
    const [h, m] = String(t || '0:0').split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  };
  const overlaps = (a, b) => a.day === b.day && a.start < b.end && b.start < a.end;

  /**
   * Swapping a teacher must respect the preparation gap, not just avoid a
   * straight clash - otherwise the panel would offer a teacher who ends up
   * running from one class into the next, which the solver itself refuses.
   *
   * Only teaching counts, matching both engines: being unavailable is not
   * another class to prepare for.
   */
  const prepGap = Math.max(0, parseInt(input.options?.min_prep_gap ?? 1, 10) || 0) * 60;
  const tooClose = (a, b) => prepGap > 0 && b.teaching && a.day === b.day
    && a.start < b.end + prepGap && b.start < a.end + prepGap;

  const weights = { experience: 10, qualified: 300, ...(input.options?.weights || {}) };
  const unitsOf = (s) => parseInt(s.subject?.units, 10) || 3;

  const fit = (f, subject) => {
    const exp = parseInt((f.experience || {})[String(subject._id)], 10) || 0;
    const required = (subject.required_qualifications || []).map(q => String(q).toLowerCase());
    const specs = (f.specializations || []).map(s => String(s).toLowerCase());
    const qualified = required.length > 0 && required.some(r => specs.some(s => r.includes(s) || s.includes(r)));
    return { exp, qualified, score: exp * weights.experience + (qualified ? weights.qualified : 0) };
  };

  // Each teacher's busy time and units under the generated plan
  const busy = new Map();
  const units = new Map();
  const addBusy = (id, slot) => {
    if (!id) return;
    if (!busy.has(id)) busy.set(id, []);
    busy.get(id).push(slot);
  };
  rawSchedules.forEach((s, index) => {
    const id = s.faculty?._id ? String(s.faculty._id) : null;
    if (!id) return;
    units.set(id, (units.get(id) || 0) + unitsOf(s));
    for (const t of s.time_slots || []) addBusy(id, { day: t.day, start: toMin(t.start_time), end: toMin(t.end_time), index, teaching: true });
  });
  for (const row of input.existing || []) {
    if (row.faculty_id) addBusy(String(row.faculty_id), { day: row.day, start: toMin(row.start_time), end: toMin(row.end_time), index: -1, teaching: true });
  }
  for (const f of input.faculty || []) {
    for (const w of f.unavailable || []) addBusy(String(f._id), { day: w.day, start: toMin(w.start), end: toMin(w.end), index: -1, teaching: false });
  }
  const spare = (f) => (parseInt(f.max_teaching_load, 10) || 24)
    - (parseInt(f.current_load, 10) || 0) - (units.get(String(f._id)) || 0);

  const calls = [];
  rawSchedules.forEach((s, index) => {
    if (!s.faculty?._id || !s.subject) return;
    const chosenId = String(s.faculty._id);
    const chosenFit = fit(s.faculty, s.subject);
    const meetings = (s.time_slots || []).map(t => ({ day: t.day, start: toMin(t.start_time), end: toMin(t.end_time) }));

    const alternatives = (input.faculty || [])
      .filter(f => String(f._id) !== chosenId)
      .map(f => ({ f, ...fit(f, s.subject) }))
      .filter(a => a.score >= chosenFit.score - CLOSE_MARGIN && a.score > 0)
      .filter(a => spare(a.f) >= unitsOf(s))
      .filter(a => !meetings.some(m => (busy.get(String(a.f._id)) || [])
        .some(b => overlaps(m, b) || tooClose(m, b))))
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map(a => ({
        facultyId: String(a.f._id),
        name: a.f.name,
        experience: a.exp,
        qualified: a.qualified,
        spareUnits: spare(a.f),
        why: a.score > chosenFit.score + CLOSE_MARGIN
          ? 'Stronger fit on paper; the solver chose the other teacher to keep loads balanced or the timetable workable.'
          : 'About as good a fit; the model has no strong reason to prefer either.',
      }));

    if (alternatives.length) {
      calls.push({
        index,
        subjectCode: s.subject.subject_code,
        subjectName: s.subject.subject_name,
        sectionCode: s.section_code || s.section,
        units: unitsOf(s),
        chosen: { facultyId: chosenId, name: s.faculty.name, experience: chosenFit.exp, qualified: chosenFit.qualified },
        alternatives,
      });
    }
  });
  return calls;
}

/**
 * Warm start for CP-SAT: the built-in solver's quick plan (usually well under
 * a second, capped at a small slice of the budget) goes in as solver hints, so
 * OR-Tools spends its time limit improving a timetable rather than finding a
 * first one. Any failure just means no hint.
 */
async function withWarmStart(pythonInput, timeLimit) {
  try {
    const budget = Math.max(1, Math.min(3, Math.round((Number(timeLimit) || 60) / 10)));
    const quick = await solveInWorker({
      ...pythonInput, time_limit: budget, options: { ...(pythonInput.options || {}), thorough: false },
    });
    if (!quick?.success || !quick.schedules?.length) return pythonInput;
    const hint = quick.schedules.map(s => ({
      subject_id: s.subject?._id,
      section_code: s.section_code || s.section,
      faculty_id: s.faculty?._id,
      room_id: s.room?._id,
      slots: (s.time_slots || []).map(t => ({ day: t.day, start: t.start_time, hours: t.hours })),
    }));
    return { ...pythonInput, options: { ...(pythonInput.options || {}), hint } };
  } catch (err) {
    return pythonInput;
  }
}

/**
 * Run an engine on prepared input.
 *
 * engine 'auto' (the default) tries OR-Tools and, when it cannot run on this
 * host - Python or the ortools package missing, or the process crashing - uses
 * the built-in solver on the same input. A solver that ran and found no
 * timetable is NOT a reason to fall back: that answer is real. 'builtin'
 * skips OR-Tools entirely.
 */
// After OR-Tools fails to start (no Python, or the ortools package missing -
// e.g. on a Node-only host like Pterodactyl), skip it for a while instead of
// paying for a failed Python start and a warm-start run on every request.
// SCHEDULER_ENGINE=builtin in .env skips it for good.
const ORTOOLS_RETRY_MS = 30 * 60 * 1000;
let ortoolsDownUntil = 0;

const builtinOnly = () => String(process.env.SCHEDULER_ENGINE || '').toLowerCase() === 'builtin'
  || Date.now() < ortoolsDownUntil;

const FALLBACK_NOTE = 'OR-Tools could not run on this server, so the built-in constraint solver produced this '
  + 'timetable. It applies the same rules and priorities.';

async function solveWithEngine(pythonInput, engine, timeLimit) {
  if (engine === 'builtin') {
    return { result: await solveInWorker(pythonInput), engine: 'builtin' };
  }
  if (builtinOnly()) {
    const result = await solveInWorker(pythonInput);
    result.diagnostics = [FALLBACK_NOTE, ...(result.diagnostics || [])];
    return { result, engine: 'builtin', fellBack: true };
  }
  try {
    const hinted = await withWarmStart(pythonInput, timeLimit);
    return { result: await callPythonOptimizer(hinted, timeLimit + 15), engine: 'ortools' };
  } catch (err) {
    if (!err.unavailable) throw err;
    ortoolsDownUntil = Date.now() + ORTOOLS_RETRY_MS;
    console.warn(
      'OR-Tools unavailable, using the built-in solver (not retrying for 30 minutes; '
      + 'set SCHEDULER_ENGINE=builtin to skip it entirely):',
      err.message.slice(0, 200)
    );
    const result = await solveInWorker(pythonInput);
    result.diagnostics = [FALLBACK_NOTE, ...(result.diagnostics || [])];
    return { result, engine: 'builtin', fellBack: true };
  }
}

/**
 * Would borrowing a teacher from another program plausibly rescue this failure?
 * Yes for a teacher shortage ("no eligible teacher has load left") and for an
 * unexplained engine time-out (CP-SAT UNKNOWN). No for a pure room/time wall
 * ("the week is too full", "no room is available") — there, no teacher helps,
 * so the slow extra solve is skipped and the section fails fast with advice.
 */
function borrowCouldHelp(result) {
  const text = [result?.error, ...(result?.blockers || [])].filter(Boolean).join(' ');
  if (!text) return true; // no detail (e.g. CP-SAT UNKNOWN): worth a try
  const teacherShort = /eligible teacher|units of load left|raise a load limit|qualified teacher/i.test(text);
  const capacityWall = /too full|class-hours|teaching hours|night shift|no .*room (is )?available/i.test(text);
  return teacherShort || !capacityWall;
}

/**
 * Build and solve, without touching the database.
 * @returns {Promise<{result, schedules, inputs}>}
 */
async function runSolver(params) {
  const {
    academicYear, semester, program, yearLevel,
    section, timeLimit = 60, shift = 'Day', weights, engine = 'auto', thorough = false,
    // Hours a teacher gets between one class and the next on the same day
    minPrepGap = DEFAULT_PREP_GAP,
    // Unsaved builder cards, same shape as Schedule rows: treated as fixed, so
    // suggestions fit around them and don't repeat their subjects
    extraExisting = [],
  } = params;

  const inputs = await loadInputs({
    academicYear, semester, program, yearLevel, section, shift,
  });
  if (extraExisting.length) {
    inputs.existing = [...(inputs.existing || []), ...extraExisting];
    // Their units count against each teacher's cap like saved classes do
    const units = new Map(inputs.subjects.map(sub => [String(sub._id), sub.units || 3]));
    for (const row of extraExisting) {
      if (!row.faculty || !inputs.loads?.set) continue;
      const id = String(row.faculty);
      const cur = inputs.loads.get(id) || { units: 0 };
      inputs.loads.set(id, { ...cur, units: (cur.units || 0) + (units.get(String(row.subject)) || 3) });
    }
  }

  const pythonInput = preparePythonInput({
    ...inputs,
    section,
    timeLimit,
    shift,
    academicYear,
    semester,
    program,
    yearLevel,
    weights,
    thorough,
    minPrepGap,
  });

  let solved = await solveWithEngine(pythonInput, engine, timeLimit);
  let activeInput = pythonInput;
  let relaxedPrepGap = false;

  // Fallback relaxations below run on the FAST built-in solver with a small
  // budget — never another full CP-SAT search. The client allows timeLimit + 45s
  // and the primary OR-Tools solve alone can use timeLimit + 15s, so repeating
  // CP-SAT for each relaxation would blow past the request timeout. The built-in
  // engine finds a feasible timetable in a second or two; a valid schedule beats
  // a timeout, and both engines are equivalent.
  const primaryEngine = solved.engine;
  const primaryFellBack = solved.fellBack;
  const fallbackBudget = Math.max(5, Math.min(Number(timeLimit) || 20, 10));
  const fallbackSolve = async (input) => ({
    result: await solveInWorker({
      ...input,
      time_limit: fallbackBudget,
      options: { ...input.options, thorough: false },
    }),
    engine: primaryEngine,
    fellBack: primaryFellBack,
  });

  /**
   * The preparation gap is the one rule here that can make an otherwise
   * reasonable request impossible - a teacher with a full day simply may not
   * fit an hour between every class. Refusing outright would leave the user
   * with no timetable and no idea which rule to relax, so the gap is dropped
   * and the result says so. A preflight check was the alternative, but any
   * cheap test for this is either wrong or refuses runs that would have
   * worked.
   */
  if (!solved.result.success && Number(pythonInput.options?.min_prep_gap) > 0) {
    const relaxed = {
      ...pythonInput,
      options: { ...pythonInput.options, min_prep_gap: 0 },
    };
    const retry = await fallbackSolve(relaxed);
    if (retry.result.success) {
      solved = retry;
      activeInput = relaxed;
      relaxedPrepGap = true;
    }
  }

  // Finer blocks: if it still won't fit, split each subject into smaller sessions
  // spread across more days (e.g. a 6-hour lab as 2h+2h+2h on three days instead
  // of 3h+3h on two). Smaller blocks drop into gaps a big block can't, so a
  // section that was one class short often becomes complete. Standard (larger)
  // blocks are preferred — this only runs when they don't fit — because they
  // keep a student's week less scattered. Mirrored in both engines via
  // options.max_block_hours.
  let splitFiner = false;
  if (!solved.result.success) {
    const finer = {
      ...activeInput,
      options: { ...activeInput.options, max_block_hours: 2, min_prep_gap: 0 },
    };
    const retry = await fallbackSolve(finer);
    if (retry.result.success) {
      retry.result.diagnostics = [
        ...(retry.result.diagnostics || []),
        'Some subjects were split into smaller sessions across more days so the week would fit.',
      ];
      solved = retry;
      activeInput = finer;
      splitFiner = true;
    }
  }

  // Last resort: if the program's own teachers still can't cover a subject, fold
  // in teachers borrowed from other programs and solve once more. They are left
  // out of every attempt above, so a normal run is never enlarged or slowed —
  // this only runs on a failure that borrowing could actually fix (a teacher
  // shortage, not a room/time wall, where no teacher would help). Both engines
  // penalise a borrowed assignment heavily, so one is used only where needed.
  const borrowFaculty = pythonInput.borrow_faculty || [];
  if (!solved.result.success && borrowFaculty.length && borrowCouldHelp(solved.result)) {
    // Build on the finer-block/relaxed input, giving the borrow the best chance.
    const withBorrow = {
      ...activeInput,
      faculty: [...activeInput.faculty, ...borrowFaculty],
      options: { ...activeInput.options, max_block_hours: 2, min_prep_gap: 0 },
    };
    const retry = await fallbackSolve(withBorrow);
    if (retry.result.success) {
      solved = retry;
      activeInput = withBorrow;
    }
  }

  // Still no complete timetable? Hand back a PARTIAL draft: the classes that did
  // fit, plus the list of the ones that didn't, so the scheduler saves this and
  // places the rest by hand instead of getting nothing. The built-in solver can
  // always produce one (no Python needed), so get it from there even when the
  // run used OR-Tools, which is all-or-nothing and gives no partial itself.
  if (!solved.result.success && !solved.result.partial) {
    // Use finer blocks for the draft too, so it places as many classes as it can.
    // Bounded, quick built-in run so it can't push the request past its timeout.
    const draftInput = {
      ...activeInput,
      time_limit: fallbackBudget,
      options: { ...activeInput.options, max_block_hours: 2, min_prep_gap: 0, thorough: false },
    };
    const draft = await solveInWorker(draftInput);
    if (draft.partial) {
      activeInput = draftInput;
      draft.diagnostics = [...(draft.diagnostics || []), ...(solved.result.diagnostics || [])];
      solved = { ...solved, result: draft };
    }
  }

  // When a borrowed teacher was used, say so plainly so the scheduling officer
  // can see which assignments crossed program lines and review them.
  const borrowNotes = [];
  const borrowIds = new Set((activeInput.faculty || []).filter(f => f.is_borrowed).map(f => String(f._id)));
  if (solved.result.success && borrowIds.size) {
    const nameById = new Map((activeInput.faculty || []).map(f => [String(f._id), f.name]));
    const seen = new Set();
    for (const s of solved.result.schedules || []) {
      const fid = String(s.faculty?._id || s.faculty_id || s.faculty || '');
      if (!borrowIds.has(fid)) continue;
      const code = s.subject?.subject_code || s.subject_code || s.subject || 'A subject';
      const key = `${fid}|${code}`;
      if (seen.has(key)) continue;
      seen.add(key);
      borrowNotes.push(
        `${code}: no ${program} teacher was free, so ${nameById.get(fid) || 'a teacher'} `
        + 'was borrowed from another program (they are free at that time).'
      );
    }
    if (borrowNotes.length) {
      solved.result.diagnostics = [...(solved.result.diagnostics || []), ...borrowNotes];
    }
  }
  const borrowed = borrowNotes.length > 0;

  const { result } = solved;
  const schedules = transformOptimizedSchedule(result, {
    academicYear, semester, program, yearLevel, shift,
  });
  const conflicts = result.success ? findConflicts(activeInput, result.schedules) : [];

  return {
    result, schedules, inputs, conflicts,
    pythonInput: activeInput,
    engine: solved.engine,
    fellBack: !!solved.fellBack,
    relaxedPrepGap,
    requestedPrepGap: Number(pythonInput.options?.min_prep_gap) || 0,
    borrowedFaculty: borrowed,
    borrowNotes,
    splitFiner,
  };
}

/** Shared statistics block for both generate and preview. */
function buildStatistics(result, inputs, pythonInput, schedules) {
  return {
    totalSubjects: inputs.subjects.length,
    scheduledSubjects: result.statistics?.subjects_scheduled || schedules.length,
    solverTime: result.statistics?.solver_time || 0,
    sections: pythonInput.sections.length,
    facultyConsidered: inputs.facultyDocs.length,
    busiestFacultyUnits: result.statistics?.busiest_faculty_units || 0,
    assignmentsWithExperience: result.statistics?.assignments_with_experience || 0,
    facultyLoad: result.statistics?.faculty_load || {},
    existingBlocksRespected: pythonInput.existing.length,
    // Tells the UI the result is a good timetable rather than a proven-optimal
    // one, so it can offer a longer budget.
    hitTimeLimit: !!result.statistics?.hit_time_limit,
  };
}

/**
 * Generate a schedule. Does not persist; the caller saves.
 *
 * A result that fails the conflict check is refused rather than returned for
 * saving - a clash-free timetable is the one guarantee generation makes.
 */
async function generateWithORTools(params) {
  try {
    const { result, schedules, inputs, pythonInput, conflicts, engine } = await runSolver(params);
    const method = ENGINE_LABELS[engine];

    if (!result.success) {
      // Partial draft: return the classes that fit so the caller can save them,
      // plus the list of what still needs placing by hand.
      if (result.partial && ((schedules || []).length || (result.unplaced || []).length)) {
        return {
          success: false,
          partial: true,
          method,
          engine,
          status: result.status,
          error: result.error || 'Some classes could not be placed automatically.',
          blockers: result.blockers || [],
          diagnostics: result.diagnostics || [],
          unplaced: result.unplaced || [],
          guide: buildPartialGuide(result.unplaced || [], params.shift),
          schedules,
          statistics: buildStatistics(result, inputs, pythonInput, schedules),
        };
      }
      return {
        success: false,
        method,
        engine,
        status: result.status,
        error: result.error || 'The solver could not build a timetable.',
        blockers: result.blockers || [],
        diagnostics: result.diagnostics || [],
        schedules: [],
        statistics: {},
      };
    }

    if (conflicts.length > 0) {
      return {
        success: false,
        method,
        engine,
        status: 'CONFLICTS',
        error: `The generated timetable failed the conflict check: ${conflicts[0].reason}`,
        blockers: conflicts.map(c => c.reason),
        conflicts,
        diagnostics: result.diagnostics || [],
        schedules: [],
        statistics: {},
      };
    }

    return {
      success: true,
      method,
      engine,
      status: result.status,
      schedules,
      diagnostics: result.diagnostics || [],
      statistics: buildStatistics(result, inputs, pythonInput, schedules),
    };
  } catch (error) {
    console.error('Schedule generation error:', error.message);
    return {
      success: false,
      method: ENGINE_LABELS[params.engine === 'builtin' ? 'builtin' : 'ortools'],
      error: error.message,
      schedules: [],
      statistics: {},
    };
  }
}

/**
 * Same solve, returned as a preview for review before saving.
 *
 * This used to be a stub that always answered "not yet implemented", so the
 * OR-Tools option in the preview dialog never did anything.
 */
/**
 * How a scheduler can finish a partial draft by hand. Returned with a PARTIAL
 * result so the UI can show concrete next steps instead of just "it failed".
 */
function buildPartialGuide(unplaced, shift) {
  const n = unplaced.length;
  const names = unplaced.map(u => u.subject_code).filter(Boolean).join(', ');
  const steps = [
    'Click Save to keep this draft — every class shown on the grid is saved; nothing is lost.',
    `Open the Schedule Builder for this section. The ${n === 1 ? 'subject' : `${n} subjects`} that didn't fit `
      + `(${names || '—'}) will be in the sidebar, still needing hours.`,
    'Drag each one onto an empty slot. The grid turns green where it fits and warns in orange when the '
      + 'instructor or room is already busy at that time, so you can see exactly what blocks it.',
  ];
  if (shift !== 'Night') {
    steps.push(
      'If a subject genuinely has no free Mon–Fri slot, your options are: move this section to the night shift '
      + '(which also uses Saturday), split it into two smaller sections, or place the class on an occupied slot '
      + 'only if that overlap is acceptable (e.g. a combined class).'
    );
  } else {
    steps.push(
      'If a subject has no free slot, Saturday is available on the night shift — drag it there — or split the '
      + 'section into two smaller ones.'
    );
  }
  return {
    summary: `${n} subject${n === 1 ? '' : 's'} couldn't be placed automatically and ${n === 1 ? 'is' : 'are'} left for you to finish by hand.`,
    steps,
  };
}

async function previewWithORTools(params) {
  try {
    const {
      result, schedules, inputs, pythonInput, conflicts, engine, fellBack,
      relaxedPrepGap, requestedPrepGap,
    } = await runSolver(params);
    const method = ENGINE_LABELS[engine];

    if (!result.success) {
      // Partial draft: show what fit and guide the scheduler to place the rest,
      // instead of returning an empty, dead-end failure. Also covers the case
      // where nothing NEW could be placed (the rest are already scheduled) but a
      // subject still couldn't fit — the guidance for it is just as useful.
      if (result.partial && ((schedules || []).length || (result.unplaced || []).length)) {
        const unplaced = result.unplaced || [];
        const placedN = (schedules || []).length;
        const skippedN = (result.skipped || []).length;
        const message = (placedN
          ? `Placed ${placedN} class${placedN === 1 ? '' : 'es'}`
          : 'Nothing new could be placed')
          + (skippedN ? `, ${skippedN} already scheduled` : '')
          + `. ${unplaced.length} couldn't fit automatically — ${placedN ? 'save this draft and ' : ''}`
          + `add ${unplaced.length === 1 ? 'it' : 'them'} by hand.`;
        return {
          success: false,
          partial: true,
          method,
          engine,
          fellBack,
          status: result.status,
          message,
          blockers: result.blockers || [],
          diagnostics: result.diagnostics || [],
          unplaced,
          guide: buildPartialGuide(unplaced, params.shift),
          preview: {
            schedules,
            failed: unplaced.map(u => ({ subjectCode: u.subject_code, reason: u.reason })),
            conflicts: [],
            closeCalls: [],
            tradeoffs: null,
            statistics: {
              totalSubjects: inputs.subjects.length,
              scheduledSubjects: schedules.length,
              failedSubjects: unplaced.length,
              conflictsDetected: 0,
            },
          },
        };
      }
      return {
        success: false,
        method,
        engine,
        fellBack,
        status: result.status,
        message: result.error || 'The solver could not build a timetable.',
        blockers: result.blockers || [],
        diagnostics: result.diagnostics || [],
        preview: {
          schedules: [],
          failed: inputs.subjects.map(s => ({
            subjectCode: s.subjectCode,
            reason: result.error || 'Not scheduled',
          })),
          conflicts: [],
          statistics: {
            totalSubjects: inputs.subjects.length,
            scheduledSubjects: 0,
            failedSubjects: inputs.subjects.length,
            conflictsDetected: 0,
          },
        },
      };
    }

    const scheduledSubjectIds = new Set(schedules.map(s => String(s.subject)));
    const skippedCodes = new Set((result.skipped || []).map(s => s.subject_code));
    const failed = inputs.subjects
      .filter(s => !scheduledSubjectIds.has(String(s._id)) && !skippedCodes.has(s.subjectCode))
      .map(s => ({ subjectCode: s.subjectCode, reason: 'Not placed by the solver' }));

    const skippedNote = skippedCodes.size > 0
      ? ` ${skippedCodes.size} subject(s) already scheduled and left untouched.`
      : '';
    const checkNote = conflicts.length > 0
      ? ` ${conflicts.length} conflict(s) found - review before saving.`
      : ' Conflict check passed.';

    return {
      success: true,
      method,
      engine,
      fellBack,
      status: result.status,
      message: schedules.length === 0 && skippedCodes.size > 0
        ? 'Every subject for this section already has a schedule. Nothing to generate.'
        : `Solved in ${result.statistics?.solver_time || 0}s (${result.status}).${skippedNote}${checkNote}`,
      diagnostics: result.diagnostics || [],
      skipped: result.skipped || [],
      preview: {
        schedules,
        failed,
        // Re-derived from the output by findConflicts, not assumed from the
        // engine's status.
        conflicts,
        // Classes where another teacher was about as good: the person decides
        closeCalls: conflicts.length ? [] : findCloseCalls(pythonInput, result.schedules),
        // What this weighting gave up, so the score isn't the whole story
        tradeoffs: summariseTradeoffs(pythonInput, result.schedules, { relaxedPrepGap, requestedPrepGap }),
        statistics: {
          ...buildStatistics(result, inputs, pythonInput, schedules),
          failedSubjects: failed.length,
          conflictsDetected: conflicts.length,
        },
      },
    };
  } catch (error) {
    console.error('Schedule preview error:', error.message);
    return {
      success: false,
      method: ENGINE_LABELS[params.engine === 'builtin' ? 'builtin' : 'ortools'],
      message: error.message,
      preview: {
        schedules: [], failed: [], conflicts: [],
        statistics: {
          totalSubjects: 0, scheduledSubjects: 0, failedSubjects: 0, conflictsDetected: 0,
        },
      },
    };
  }
}

/**
 * Is the solver usable on this host? Reports which interpreter answered.
 */
async function checkORToolsAvailability() {
  const probe = (bin) => new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, ['-c', 'import ortools; print(ortools.__version__)']);
    } catch (err) {
      resolve(null);
      return;
    }

    let out = '';
    let errOut = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(null); }, 8000);

    child.stdout.on('data', d => { out += d.toString(); });
    child.stderr.on('data', d => { errOut += d.toString(); });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? { bin, version: out.trim() } : { bin, error: errOut.trim() });
    });
  });

  for (const bin of pythonCandidates()) {
    const found = await probe(bin);
    if (found?.version) {
      return {
        available: true,
        pythonFound: true,
        python: found.bin,
        ortoolsVersion: found.version,
        scriptPath: PYTHON_SCRIPT,
      };
    }
    if (found?.error) {
      ortoolsDownUntil = Date.now() + ORTOOLS_RETRY_MS;
      return {
        available: false,
        pythonFound: true,
        python: found.bin,
        error: /No module named/.test(found.error)
          ? 'Python is installed but the ortools package is missing. Run `pip install ortools`.'
          : found.error.slice(-300),
        scriptPath: PYTHON_SCRIPT,
      };
    }
  }

  ortoolsDownUntil = Date.now() + ORTOOLS_RETRY_MS;
  return {
    available: false,
    pythonFound: false,
    error: 'No Python interpreter found. Set PYTHON_BIN to its path.',
    scriptPath: PYTHON_SCRIPT,
  };
}

module.exports = {
  generateWithORTools,
  previewWithORTools,
  checkORToolsAvailability,
  // exported for tests
  loadInputs,
  preparePythonInput,
  transformOptimizedSchedule,
  experienceScore,
  findConflicts,
  findCloseCalls,
  summariseTradeoffs,
};

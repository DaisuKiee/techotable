/**
 * Built-in timetable solver - the fallback when OR-Tools cannot run.
 *
 * This is NOT a first-fit heuristic. It takes the exact payload the CP-SAT
 * script gets (see preparePythonInput in ortoolsBridge.service.js), models the
 * same thing, and returns the same result shape, so everything downstream -
 * saving, the preview, statistics - works unchanged whichever engine ran.
 *
 * Same model as python/ortools_scheduler.py:
 *  - classes are split into the same meeting blocks (labs as full sessions,
 *    first-year NSTP as one block);
 *  - hard rules: a section, a teacher and a room are each in one place at a
 *    time, saved classes and declared unavailability are immovable, blocks
 *    never cross the lunch break, a subject meets at most once per day, and
 *    teaching load stays within each teacher's remaining cap;
 *  - the same weighted objective (experience, qualification, busiest-teacher
 *    load, compactness, avoiding 7 AM, NSTP on Saturday morning), so the
 *    "What should it optimise for?" presets mean the same thing here.
 *
 * Search: a min-conflicts repair builds a clash-free timetable (placing a class
 * may evict the classes it clashes with, which then go back in the queue), then
 * local search moves one class at a time while the exact objective improves.
 * That repeats from randomised starting points until the time budget runs out
 * or the best score stops improving, and the best timetable found wins. Unlike
 * CP-SAT it cannot prove optimality, so the status is FEASIBLE, never OPTIMAL.
 *
 * Runs in a worker thread: a search can take seconds of pure CPU and must not
 * stall every other request on the server.
 */

const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const LAB_ROOM_TYPES = new Set(['Laboratory', 'Computer Lab', 'Workshop']);
// Dedicated NSTP venues (the OVAL, the gym): first-year NSTP is held here, never
// in a classroom, and normal classes are never assigned here.
const VENUE_ROOM_TYPES = new Set(['Venue']);

// Mirrors DEFAULT_WEIGHTS in ortools_scheduler.py
const DEFAULT_WEIGHTS = {
  experience: 10,
  qualified: 300,
  balance: 40,
  compact: 1,
  prefer_8am: 50,
  // A teacher borrowed from another program is a last resort: this penalty is
  // larger than any experience/qualification bonus, so an in-program teacher is
  // always preferred when one can be placed. Borrows surface only where the own
  // pool can't cover a subject.
  borrow: 5000,
  // Among borrowed teachers, strongly prefer idle ones (no load yet this term)
  // over experienced-but-busy ones. Bigger than the largest experience bonus
  // (100 * experience + qualified = 1300), so "haven't taught any" wins.
  idle: 1500,
};
const NSTP_MISS_PENALTY = 1000;

// Stop restarting once this many in a row fail to beat the best score
const STALE_RESTARTS = 40;

const hhmm = (value) => {
  const [h, m] = String(value || '').split(':');
  return parseInt(h, 10) * 60 + (parseInt(m, 10) || 0);
};

/** Small seeded PRNG so a run is reproducible for the same input. */
const mulberry32 = (seed) => () => {
  seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/**
 * A teacher's cap and the load they already carry, in subject units.
 *
 * `parseInt(x) || 24` turned an explicit cap of 0 into 24, so a teacher given
 * no teaching load for the term - on study leave, or purely administrative -
 * was still handed a full 24 units. Only a missing or unreadable value falls
 * back to the default. Mirrored in python/ortools_scheduler.py.
 */
const DEFAULT_MAX_UNITS = 24;
const capUnits = (f) => {
  const v = parseInt(f?.max_teaching_load, 10);
  return Number.isFinite(v) ? Math.max(0, v) : DEFAULT_MAX_UNITS;
};
const loadUnits = (f) => {
  const v = parseInt(f?.current_load, 10);
  return Number.isFinite(v) ? Math.max(0, v) : 0;
};
const remainingUnits = (f) => Math.max(0, capUnits(f) - loadUnits(f));

class BuiltinSolver {
  constructor(data) {
    this.data = data;
    this.subjects = data.subjects || [];
    this.faculty = data.faculty || [];
    this.rooms = data.rooms || [];
    this.days = data.days || ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    this.slots = data.time_slots;
    this.sections = this.normaliseSections(data.sections);
    this.existing = data.existing || [];
    this.alreadyScheduled = {};
    for (const [k, vals] of Object.entries(data.already_scheduled || {})) {
      this.alreadyScheduled[String(k)] = new Set((vals || []).map(String));
    }
    this.yearLevel = parseInt(data.parameters?.year_level, 10) || 0;

    const options = data.options || {};
    this.maxBlock = Math.max(1, parseInt(options.max_block_hours ?? 3, 10));
    this.maxRoomCandidates = Math.max(1, parseInt(options.max_room_candidates ?? 6, 10));
    // Hours a teacher gets between one class and the next on the same day.
    // 0 turns the rule off. Mirrored in python/ortools_scheduler.py.
    this.minPrepGap = Math.max(0, Math.min(4, parseInt(options.min_prep_gap ?? 1, 10) || 0));
    this.weights = { ...DEFAULT_WEIGHTS, ...(options.weights || {}) };
    // Thorough: after the restarts stop helping, keep improving the best
    // timetable until the time limit instead of stopping early
    this.thorough = !!options.thorough;

    this.spd = this.slots.length;
    this.horizon = this.days.length * this.spd;
    this.breakSlots = new Set(
      this.slots.map((s, i) => (s.is_break || s.isLunch ? i : -1)).filter(i => i >= 0)
    );
    // Absolute positions (day * spd + slot) no class may use on this shift — the
    // night grid blocks weekday mornings and Saturday evenings. Mirrors Python.
    this.forbiddenPositions = new Set(data.forbidden_positions || []);
    this.slot7am = this.slots.findIndex(s => s.start === '07:00');

    this.nstpTarget = null;
    const sat = this.days.indexOf('Saturday');
    const slot8 = this.slots.findIndex(s => s.start === '08:00');
    if (this.yearLevel === 1 && sat >= 0 && slot8 >= 0) this.nstpTarget = sat * this.spd + slot8;

    // First-year NSTP is one combined Saturday-morning class taught by a single
    // instructor. Policy: force Felix Lucabon. Matched by name so it survives id
    // changes; -1 when he isn't among the loaded faculty (then NSTP falls back).
    this.felixIndex = this.faculty.findIndex(f => /lucabon/i.test(String(f?.name || '')));

    this.classes = [];
    this.skipped = [];
    this.diagnostics = [];
    this.startsCache = new Map();
  }

  normaliseSections(value) {
    if (Number.isInteger(value)) {
      return Array.from({ length: Math.max(1, value) }, (_, i) => ({
        letter: String.fromCharCode(65 + i), code: null, max_students: 40,
      }));
    }
    const out = (value || []).map((s, i) => ({
      letter: s.letter || String.fromCharCode(65 + i),
      code: s.code || null,
      max_students: s.max_students || 40,
      home_room: s.home_room || null,
    }));
    return out.length ? out : [{ letter: 'A', code: null, max_students: 40 }];
  }

  // ---------------------------------------------------------------- setup

  splitHours(hours, preferMax = false) {
    hours = parseInt(hours, 10) || 0;
    const blocks = [];
    let remaining = hours;
    while (remaining > 0) {
      let take = Math.min(this.maxBlock, remaining);
      if (!preferMax && remaining - take === 1 && take > 1) take -= 1;
      blocks.push(take);
      remaining -= take;
    }
    return blocks;
  }

  buildClasses() {
    for (const subject of this.subjects) {
      let lecture = parseInt(subject.lecture_hours, 10) || 0;
      const lab = parseInt(subject.lab_hours, 10) || 0;
      if (lecture + lab <= 0) lecture = parseInt(subject.units, 10) || 3;

      const code = String(subject.subject_code || '').toUpperCase();
      const name = String(subject.subject_name || '').toUpperCase();
      const isNstp = (code.includes('NSTP') || name.includes('NSTP')) && this.yearLevel === 1;

      let blocks;
      let labFrom = null;
      if (isNstp) {
        blocks = [(lecture + lab) || parseInt(subject.units, 10) || 3];
      } else {
        const lec = this.splitHours(lecture);
        const labs = this.splitHours(lab, true);
        blocks = lec.concat(labs);
        labFrom = labs.length ? lec.length : null;
      }

      for (const section of this.sections) {
        const key = String(section.code || section.letter);
        if (this.alreadyScheduled[key]?.has(String(subject._id))) {
          this.skipped.push({ subject_code: subject.subject_code, section: key, reason: 'already scheduled' });
          continue;
        }
        this.classes.push({
          subject,
          section,
          sectionKey: key,
          blocks,
          labFrom,
          needsLab: (lab > 0 || !!subject.needs_lab) && !isNstp,
          isNstp,
          units: parseInt(subject.units, 10) || 3,
        });
      }
    }
  }

  allowedStarts(length) {
    if (this.startsCache.has(length)) return this.startsCache.get(length);
    const allowed = [];
    for (let d = 0; d < this.days.length; d++) {
      const base = d * this.spd;
      for (let s = 0; s <= this.spd - length; s++) {
        let ok = true;
        for (let i = s; i < s + length; i++) {
          if (this.breakSlots.has(i) || this.forbiddenPositions.has(base + i)) { ok = false; break; }
        }
        if (ok) allowed.push(base + s);
      }
    }
    this.startsCache.set(length, allowed);
    return allowed;
  }

  candidateFaculty(klass) {
    // First-year NSTP: force Felix Lucabon. NSTP does not consume his load
    // (see place/remove), so his cap is not a reason to exclude him.
    if (klass.isNstp) {
      if (this.felixIndex >= 0) return [this.felixIndex];
      this.diagnostics.push(
        `${klass.subject.subject_code}: the NSTP instructor (Lucabon) was not found among the loaded faculty, so another teacher was assigned.`
      );
    }
    // Same rule as the Python model: a teacher borrowed from another
    // department ("only_subjects") may only take the subjects they were
    // approved for. Felix is the DEDICATED NSTP instructor: he takes NSTP only
    // and is never a candidate for any other subject, so exclude him here.
    const sid = String(klass.subject._id);
    const eligible = this.faculty
      .map((f, i) => i)
      .filter(i => i !== this.felixIndex);
    const allowed = eligible.filter(i => !(this.faculty[i].only_subjects || []).length
      || this.faculty[i].only_subjects.map(String).includes(sid));
    const ok = allowed.filter(i => this.loadCap[i] >= klass.units);
    return ok.length ? ok : allowed.length ? allowed : eligible;
  }

  candidateRooms(klass) {
    const needed = klass.section.max_students;
    const code = klass.subject.subject_code;
    const cap = (i) => this.rooms[i].capacity || 0;
    const isVenue = (room) => VENUE_ROOM_TYPES.has(room.room_type);
    const shortlist = (list) => list.sort((a, b) => cap(a) - cap(b) || a - b).slice(0, this.maxRoomCandidates);

    // NSTP is a combined class held at a dedicated venue (the OVAL or the gym),
    // never a classroom and not the section's home room. Use venue rooms when
    // any exist; otherwise fall back to a regular room with a note.
    if (klass.isNstp) {
      const venues = this.rooms.map((r, i) => i).filter(i => isVenue(this.rooms[i]));
      if (venues.length) return venues;
      this.diagnostics.push(`${code}: no NSTP venue (OVAL/gym) is set up as a room, so a regular room was used.`);
    }

    // A normal class never uses a venue; a lab still needs a lab room.
    const typeOk = (room) => (!klass.needsLab || LAB_ROOM_TYPES.has(room.room_type)) && !isVenue(room);

    // A section with a home room takes every class there (labs included). NSTP
    // ignores the home room — it goes to its venue, handled above.
    const home = klass.section.home_room;
    if (home && !klass.isNstp) {
      const idx = this.rooms.findIndex(r => String(r._id) === String(home));
      if (idx >= 0) return [idx];
      this.diagnostics.push(
        `${code}: section ${klass.sectionKey}'s home room is inactive or missing, so another room was chosen.`
      );
    }

    const eligible = this.rooms.map((r, i) => i).filter(i => cap(i) >= needed && typeOk(this.rooms[i]));
    if (eligible.length) return shortlist(eligible);

    const byType = this.rooms.map((r, i) => i).filter(i => typeOk(this.rooms[i]));
    if (byType.length) {
      const largest = Math.max(...byType.map(cap));
      this.diagnostics.push(
        `${code}: no ${klass.needsLab ? 'laboratory ' : ''}room seats ${needed} students `
        + `(largest is ${largest}), so capacity was relaxed.`
      );
      return byType.sort((a, b) => cap(b) - cap(a)).slice(0, this.maxRoomCandidates);
    }

    this.diagnostics.push(`${code}: no suitable room exists, so a lecture room was used.`);
    return shortlist(this.rooms.map((r, i) => i).filter(i => !isVenue(this.rooms[i])));
  }

  /** {day, start, end} window -> [firstPos, length] on the grid, or null. */
  windowToGrid(day, start, end) {
    const d = this.days.indexOf(day);
    if (d < 0) return null;
    const s = hhmm(start);
    const e = hhmm(end);
    if (!(e > s)) return null;
    let first = null;
    let last = null;
    this.slots.forEach((slot, i) => {
      if (hhmm(slot.end) > s && hhmm(slot.start) < e) {
        if (first === null) first = i;
        last = i;
      }
    });
    return first === null ? null : [d * this.spd + first, last - first + 1];
  }

  /**
   * Immovable occupancy: saved classes and declared unavailability. Mirrors
   * _fixed_intervals_from_existing / _window_interval in the Python model.
   */
  buildFixed() {
    this.fixed = new Map();
    const mark = (key, pos, len) => {
      if (!this.fixed.has(key)) this.fixed.set(key, new Uint8Array(this.horizon));
      const arr = this.fixed.get(key);
      for (let p = pos; p < pos + len && p < this.horizon; p++) arr[p] = 1;
    };

    /**
     * Saved classes a teacher is already giving, kept apart from `fixed`.
     *
     * `fixed` mixes saved classes with declared unavailability, and the prep
     * gap must only look at teaching: being busy elsewhere is not another
     * class to prepare for, and treating it as one would make unavailability
     * doubly restrictive.
     */
    this.teaching = new Map();
    const markTeaching = (key, pos, len) => {
      if (!this.teaching.has(key)) this.teaching.set(key, new Uint8Array(this.horizon));
      const arr = this.teaching.get(key);
      for (let p = pos; p < pos + len && p < this.horizon; p++) arr[p] = 1;
    };

    /**
     * Teacher/room time taken by a saved NSTP. Kept apart from `fixed` because a
     * combined NSTP may share its teacher and room with ANOTHER NSTP, but a
     * non-NSTP class still may not use them — so only non-NSTP placements check
     * this (see bestOption). Without it, a saved NSTP's room looked free and a
     * normal class could be dropped on top of it.
     */
    this.nstpFixed = new Map();
    const markNstp = (key, pos, len) => {
      if (!this.nstpFixed.has(key)) this.nstpFixed.set(key, new Uint8Array(this.horizon));
      const arr = this.nstpFixed.get(key);
      for (let p = pos; p < pos + len && p < this.horizon; p++) arr[p] = 1;
    };

    const facIndex = new Map(this.faculty.map((f, i) => [String(f._id), i]));
    const roomIndex = new Map(this.rooms.map((r, i) => [String(r._id), i]));
    const slotIndex = new Map(this.slots.map((s, i) => [s.start, i]));

    for (const row of this.existing) {
      const d = this.days.indexOf(row.day);
      const s = slotIndex.get(row.start_time);
      if (d < 0 || s === undefined) continue;
      let len = Math.max(1, Math.round((hhmm(row.end_time || row.start_time) - hhmm(row.start_time)) / 60));
      len = Math.min(len, this.spd - s);
      const pos = d * this.spd + s;
      // A saved NSTP is a combined class: its teacher and room may be SHARED by
      // another NSTP, so they go in `nstpFixed` (blocks only non-NSTP classes),
      // not `fixed` (blocks everyone). A normal saved class blocks everyone. The
      // section time is always reserved.
      const fi = row.faculty_id && facIndex.has(String(row.faculty_id)) ? facIndex.get(String(row.faculty_id)) : null;
      const ri = row.room_id && roomIndex.has(String(row.room_id)) ? roomIndex.get(String(row.room_id)) : null;
      if (row.is_nstp) {
        if (fi !== null) markNstp(`f${fi}`, pos, len);
        if (ri !== null) markNstp(`r${ri}`, pos, len);
      } else {
        if (fi !== null) { mark(`f${fi}`, pos, len); markTeaching(`f${fi}`, pos, len); }
        if (ri !== null) mark(`r${ri}`, pos, len);
      }
      if (row.section_code) mark(`s${row.section_code}`, pos, len);
    }

    this.faculty.forEach((f, i) => {
      for (const w of f.unavailable || []) {
        const grid = this.windowToGrid(w.day, w.start || w.startTime, w.end || w.endTime);
        if (grid) mark(`f${i}`, grid[0], grid[1]);
      }
    });

    // A room's blocked times (maintenance, standing events)
    this.rooms.forEach((r, i) => {
      for (const w of r.unavailable || []) {
        const grid = this.windowToGrid(w.day, w.start || w.startTime, w.end || w.endTime);
        if (grid) mark(`r${i}`, grid[0], grid[1]);
      }
    });
  }

  prepare() {
    this.loadCap = this.faculty.map(remainingUnits);
    // The dedicated NSTP instructor (Felix) has no teaching-load limit: NSTP is
    // one combined class across many sections, so a cap would wrongly stop him.
    if (this.felixIndex >= 0) this.loadCap[this.felixIndex] = Infinity;
    this.buildFixed();

    for (const klass of this.classes) {
      for (const length of klass.blocks) {
        if (this.allowedStarts(length).length === 0) {
          throw new Error(
            `${klass.subject.subject_code} needs a ${length}-hour block, but no day has `
            + `${length} consecutive free hours in this shift.`
          );
        }
      }
      klass.distinctDays = klass.blocks.length > 1 && klass.blocks.length <= this.days.length;
      if (klass.blocks.length > this.days.length) {
        this.diagnostics.push(
          `${klass.subject.subject_code}: ${klass.blocks.length} sessions across `
          + `${this.days.length} days, so some days carry two sessions.`
        );
      }
      klass.facultyCandidates = this.candidateFaculty(klass);
      klass.roomCandidates = this.candidateRooms(klass);

      // Per-teacher part of the objective that doesn't depend on timing
      const required = (klass.subject.required_qualifications || []).map(q => String(q).toLowerCase());
      const sid = String(klass.subject._id);
      klass.teacherScore = new Map(klass.facultyCandidates.map(fi => {
        const f = this.faculty[fi];
        const exp = parseInt((f.experience || {})[sid], 10) || 0;
        const specs = (f.specializations || []).map(s => String(s).toLowerCase());
        const qualified = required.length > 0
          && required.some(r => specs.some(s => r.includes(s) || s.includes(r)));
        let score = exp * this.weights.experience + (qualified ? this.weights.qualified : 0);
        // Last-resort cross-program teacher: heavily penalise, but prefer the
        // idle ones. Mirrors the objective in ortools_scheduler.py.
        if (f.is_borrowed) {
          score -= this.weights.borrow;
          if (loadUnits(f) === 0) score += this.weights.idle;
        }
        return [fi, score];
      }));
    }
  }

  // Same checks as preflight() in the Python model, so both engines refuse the
  // same impossible requests with the same explanation.
  preflight() {
    const problems = [];
    // Teaching hours actually open this shift: break slots AND shift-forbidden
    // positions removed (so a Year 2-4 day section correctly has no Saturday).
    let capacityHours = 0;
    for (let d = 0; d < this.days.length; d++) {
      for (let i = 0; i < this.spd; i++) {
        const pos = d * this.spd + i;
        if (!this.breakSlots.has(i) && !this.forbiddenPositions.has(pos)) capacityHours += 1;
      }
    }
    const satIdx = this.days.indexOf('Saturday');
    const saturdayOff = satIdx >= 0
      && [...this.forbiddenPositions].some((p) => Math.floor(p / this.spd) === satIdx);

    const required = {};
    for (const k of this.classes) required[k.sectionKey] = (required[k.sectionKey] || 0) + k.blocks.reduce((a, b) => a + b, 0);
    const booked = {};
    for (const row of this.existing) {
      if (!row.section_code) continue;
      const key = String(row.section_code);
      booked[key] = (booked[key] || 0)
        + Math.max(0, Math.round((hhmm(row.end_time || '0:00') - hhmm(row.start_time || '0:00')) / 60));
    }
    for (const [key, hours] of Object.entries(required)) {
      const b = booked[key] || 0;
      if (hours + b > capacityHours) {
        problems.push(
          `Section ${key} needs ${hours} more class-hours but only ${capacityHours} teaching hours are open `
          + `this shift${saturdayOff ? ' (Year 2–4 day classes skip Saturday, so Mon–Fri only)' : ''}.`
          + `${b ? ` It already has ${b} hours scheduled.` : ''} `
          + 'Move this section to the night shift (which uses Saturday), split it into two sections, '
          + 'or reduce its load.'
        );
      }
    }

    const totalUnits = this.classes.reduce((n, k) => n + k.units, 0);
    const available = this.faculty.reduce((n, f) => n + remainingUnits(f), 0);
    if (totalUnits > available) {
      problems.push(
        `The schedule needs ${totalUnits} teaching units but the available faculty can only `
        + `take ${available}. Add faculty or raise load limits.`
      );
    }

    const roomHoursNeeded = this.classes.reduce((n, k) => n + k.blocks.reduce((a, b) => a + b, 0), 0);
    const roomHoursAvailable = this.rooms.length * capacityHours;
    if (roomHoursNeeded > roomHoursAvailable) {
      problems.push(
        `${roomHoursNeeded} room-hours are needed but only ${roomHoursAvailable} are available `
        + `across ${this.rooms.length} rooms.`
      );
    }
    return problems;
  }

  // ---------------------------------------------------------------- state

  resetState() {
    // owner[key][pos] = class index occupying that cell, or -1
    this.owner = new Map();
    this.load = new Array(this.faculty.length).fill(0);
    this.assign = new Array(this.classes.length).fill(null);
  }

  ownerArr(key) {
    let arr = this.owner.get(key);
    if (!arr) {
      arr = new Int32Array(this.horizon).fill(-1);
      this.owner.set(key, arr);
    }
    return arr;
  }

  keysFor(c, f, r) {
    const k = this.classes[c];
    // NSTP is a combined class: one teacher takes every first-year section in
    // the same Saturday hour, so it must NOT hold the teacher or room as an
    // exclusive resource (that would make the sections clash with each other).
    // Only the section's own time is reserved. Mirrors the conflict detector's
    // combined-NSTP exception.
    if (k.isNstp) return [`s${k.sectionKey}`];
    return [`s${k.sectionKey}`, `f${f}`, `r${r}`];
  }

  place(c, option) {
    const klass = this.classes[c];
    for (const key of this.keysFor(c, option.f, option.r)) {
      const arr = this.ownerArr(key);
      option.starts.forEach((pos, b) => {
        for (let p = pos; p < pos + klass.blocks[b]; p++) arr[p] = c;
      });
    }
    // NSTP is a shared, combined duty: it does not count against the teacher's
    // load cap (otherwise forcing Felix across many sections/programs would
    // exceed it and the class could not be placed).
    if (!klass.isNstp) this.load[option.f] += klass.units;
    this.assign[c] = option;
  }

  remove(c) {
    const option = this.assign[c];
    if (!option) return;
    const klass = this.classes[c];
    for (const key of this.keysFor(c, option.f, option.r)) {
      const arr = this.ownerArr(key);
      option.starts.forEach((pos, b) => {
        for (let p = pos; p < pos + klass.blocks[b]; p++) if (arr[p] === c) arr[p] = -1;
      });
    }
    if (!klass.isNstp) this.load[option.f] -= klass.units;
    this.assign[c] = null;
  }

  timePenalty(klass, pos) {
    let pen = pos * this.weights.compact;
    if (this.slot7am >= 0 && this.weights.prefer_8am > 0 && pos % this.spd === this.slot7am) {
      pen += this.weights.prefer_8am;
    }
    if (klass.isNstp && this.nstpTarget !== null && pos !== this.nstpTarget) pen += NSTP_MISS_PENALTY;
    return pen;
  }

  /** The Python model's objective, computed exactly for the current state. */
  objective() {
    let total = 0;
    this.assign.forEach((opt, c) => {
      if (!opt) return;
      const klass = this.classes[c];
      total += klass.teacherScore.get(opt.f) || 0;
      for (const pos of opt.starts) total -= this.timePenalty(klass, pos);
    });
    total -= Math.max(0, ...this.load) * this.weights.balance;
    return total;
  }

  // --------------------------------------------------------------- search

  /**
   * Best placement for class c given everything else currently placed.
   *
   * allowConflicts=false: only clash-free options (local search).
   * allowConflicts=true : may overlap other generated classes - they are the
   *   ones that get evicted - but never saved classes or unavailability.
   */
  /**
   * The teacher's preparation gap, for one candidate placement.
   *
   * Scans the `minPrepGap` hours either side of the block, stopping at the
   * edges of that day - positions run continuously across days, so without
   * the clamp a class finishing at 17:00 would be judged too close to the
   * teacher's 07:00 class the next morning.
   *
   * Returns { blocked, hits }: `blocked` when a saved class sits in the gap
   * (immovable, so this position simply will not do), `hits` listing
   * generated classes that could be evicted to make room - the same two
   * outcomes the overlap check already uses.
   */
  prepGapCheck(fTeach, fOwner, pos, len, c) {
    if (this.minPrepGap <= 0) return { blocked: false, hits: [] };

    const dayStart = Math.floor(pos / this.spd) * this.spd;
    const dayEnd = dayStart + this.spd;
    const from = Math.max(dayStart, pos - this.minPrepGap);
    const to = Math.min(dayEnd, pos + len + this.minPrepGap);
    const hits = [];

    for (let p = from; p < to; p++) {
      if (p >= pos && p < pos + len) continue;   // the block itself
      if (fTeach && fTeach[p]) return { blocked: true, hits: [] };
      const owner = fOwner[p];
      // Another block of this same class is the same subject carrying on,
      // not a different one to prepare for
      if (owner >= 0 && owner !== c) hits.push(owner);
    }
    return { blocked: false, hits };
  }

  bestOption(c, { allowConflicts, noise = 0, rand, ejected }) {
    const klass = this.classes[c];
    const busiest = Math.max(0, ...this.load);
    // Longest block first: it has the fewest places to go
    const order = klass.blocks.map((len, b) => b).sort((a, b) => klass.blocks[b] - klass.blocks[a]);
    let best = null;

    const sectionKey = `s${klass.sectionKey}`;
    const sFixed = this.fixed.get(sectionKey);
    const sOwner = this.ownerArr(sectionKey);

    for (const f of klass.facultyCandidates) {
      if (!klass.isNstp && this.load[f] + klass.units > this.loadCap[f]) continue;
      const fFixed = this.fixed.get(`f${f}`);
      const fTeach = this.teaching.get(`f${f}`);
      const fOwner = this.ownerArr(`f${f}`);
      // A saved NSTP's teacher blocks only NON-NSTP placements (NSTP shares).
      const nstpFFixed = klass.isNstp ? null : this.nstpFixed.get(`f${f}`);
      const balancePen = Math.max(0, this.load[f] + klass.units - busiest) * this.weights.balance;
      const teacher = (klass.teacherScore.get(f) || 0) - balancePen;

      for (const r of klass.roomCandidates) {
        const rFixed = this.fixed.get(`r${r}`);
        const rOwner = this.ownerArr(`r${r}`);
        // A saved NSTP's room blocks only NON-NSTP placements (NSTP shares).
        const nstpRFixed = klass.isNstp ? null : this.nstpFixed.get(`r${r}`);
        const starts = new Array(klass.blocks.length);
        const usedDays = new Set();
        const ownCells = new Set();
        const conflicts = new Set();
        let score = teacher;
        let feasible = true;

        for (const b of order) {
          const len = klass.blocks[b];
          let pick = null;
          let pickCost = Infinity;
          let pickHits = null;

          // NSTP is force-pinned to Saturday 08:00, bypassing the day-shift
          // Saturday ban in forbidden_positions (which is why it is not taken
          // from allowedStarts). Everything else uses the normal legal starts.
          const startList = klass.isNstp && this.nstpTarget !== null
            ? [this.nstpTarget]
            : this.allowedStarts(len);
          for (const pos of startList) {
            const day = Math.floor(pos / this.spd);
            if (klass.distinctDays && usedDays.has(day)) continue;

            let blocked = false;
            const hits = [];
            for (let p = pos; p < pos + len; p++) {
              if (ownCells.has(p)
                || (sFixed && sFixed[p]) || (fFixed && fFixed[p]) || (rFixed && rFixed[p])
                || (nstpFFixed && nstpFFixed[p]) || (nstpRFixed && nstpRFixed[p])) {
                blocked = true; break;
              }
              for (const o of [sOwner[p], fOwner[p], rOwner[p]]) {
                if (o >= 0 && o !== c) hits.push(o);
              }
            }
            if (blocked) continue;

            // The teacher needs time between this and their next class
            const gap = this.prepGapCheck(fTeach, fOwner, pos, len, c);
            if (gap.blocked) continue;
            hits.push(...gap.hits);

            if (hits.length && !allowConflicts) continue;

            const unique = new Set(hits);
            let evictCost = 0;
            for (const o of unique) if (!conflicts.has(o)) evictCost += 1 + 2 * (ejected[o] || 0);
            const cost = evictCost * 1e6 + this.timePenalty(klass, pos)
              + (noise ? rand() * noise : 0);
            if (cost < pickCost) {
              pick = pos; pickCost = cost; pickHits = unique;
            }
          }

          if (pick === null) { feasible = false; break; }
          starts[b] = pick;
          usedDays.add(Math.floor(pick / this.spd));
          for (let p = pick; p < pick + len; p++) ownCells.add(p);
          for (const o of pickHits) conflicts.add(o);
          score -= this.timePenalty(klass, pick);
        }
        if (!feasible) continue;

        let evictCost = 0;
        for (const o of conflicts) evictCost += 1 + 2 * (ejected[o] || 0);
        const rank = evictCost * 1e6 - score + (noise ? rand() * noise : 0);
        if (!best || rank < best.rank) best = { f, r, starts, conflicts, score, rank };
      }
    }
    return best;
  }

  /** Min-conflicts repair until every class is placed without clashes. */
  construct(rand, noise) {
    this.resetState();
    const n = this.classes.length;
    const ejected = new Array(n).fill(0);

    // Most constrained first: fewest teacher/room choices, then longest
    const order = this.classes.map((k, i) => i).sort((a, b) => {
      const ka = this.classes[a];
      const kb = this.classes[b];
      return (ka.facultyCandidates.length * ka.roomCandidates.length)
        - (kb.facultyCandidates.length * kb.roomCandidates.length)
        || kb.blocks.reduce((x, y) => x + y, 0) - ka.blocks.reduce((x, y) => x + y, 0)
        || (rand() - 0.5);
    });

    return this.repairQueue(order, rand, noise, ejected);
  }

  /**
   * Min-conflicts repair: place every queued class, evicting what it clashes
   * with (evicted classes go back in the queue), until all are placed.
   */
  repairQueue(order, rand, noise, ejected) {
    const n = this.classes.length;
    const queue = [...order];
    const unplaceable = new Set();
    let steps = 0;
    const maxSteps = n * 150;

    while (queue.length && steps++ < maxSteps) {
      const c = queue.shift();
      if (this.assign[c]) continue;
      const opt = this.bestOption(c, { allowConflicts: true, noise, rand, ejected });
      if (!opt) { unplaceable.add(c); continue; }
      for (const o of opt.conflicts) {
        this.remove(o);
        ejected[o] += 1;
        queue.push(o);
      }
      this.place(c, { f: opt.f, r: opt.r, starts: opt.starts });
    }

    const missing = this.assign.map((a, c) => (a ? -1 : c)).filter(c => c >= 0);
    return { complete: missing.length === 0, missing, unplaceable };
  }

  /** Move one class at a time while the exact objective improves. */
  improve(deadline, rand) {
    const empty = [];
    let current = this.objective();
    let improved = true;
    while (improved && Date.now() < deadline) {
      improved = false;
      const order = this.classes.map((k, i) => i).sort(() => rand() - 0.5);
      for (const c of order) {
        if (Date.now() >= deadline) break;
        const old = this.assign[c];
        this.remove(c);
        const opt = this.bestOption(c, { allowConflicts: false, rand, ejected: empty });
        if (!opt) { this.place(c, old); continue; }
        this.place(c, { f: opt.f, r: opt.r, starts: opt.starts });
        const next = this.objective();
        if (next > current + 1e-9) {
          current = next;
          improved = true;
        } else {
          this.remove(c);
          this.place(c, old);
        }
      }
    }
    return current;
  }

  /**
   * Classes to tear out for one rebuild: a random class plus others tied to
   * it (same section or same teacher), so the rebuild can actually rearrange
   * a clump of the timetable rather than one class in isolation.
   */
  relatedClasses(rand, k) {
    const n = this.classes.length;
    const seed = Math.floor(rand() * n);
    const seedOpt = this.assign[seed];
    const seedSection = this.classes[seed].sectionKey;
    const related = [];
    const others = [];
    for (let c = 0; c < n; c++) {
      if (c === seed) continue;
      const opt = this.assign[c];
      const tied = this.classes[c].sectionKey === seedSection || (opt && seedOpt && opt.f === seedOpt.f);
      (tied ? related : others).push(c);
    }
    const shuffle = (arr) => {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
      }
      return arr;
    };
    return [seed, ...shuffle(related), ...shuffle(others)].slice(0, k);
  }

  /** Put a saved timetable back as the current state. Null-safe: a partial
   *  snapshot leaves some classes unplaced, so skip those entries. */
  restore(snapshot) {
    this.resetState();
    snapshot.forEach((opt, c) => { if (opt) this.place(c, { ...opt, starts: [...opt.starts] }); });
  }

  snapshot() {
    return this.assign.map(a => (a ? { ...a, starts: [...a.starts] } : null));
  }

  solve(timeLimitSeconds) {
    const started = Date.now();
    const budgetMs = Math.max(1, Number(timeLimitSeconds) || 60) * 1000;
    const deadline = started + budgetMs;
    const rand = mulberry32(this.classes.length * 7919 + this.faculty.length);

    let best = null;
    let bestScore = -Infinity;
    let stale = 0;
    let attempt = 0;
    let lastMissing = null;
    // Best INCOMPLETE attempt (most classes placed), so a run that can't fit
    // everything can still hand back a usable draft to finish by hand.
    let bestPartial = null;
    let bestPartialPlaced = -1;
    let bestPartialMissing = null;

    while (Date.now() < deadline && stale < STALE_RESTARTS) {
      // The first attempt is deterministic; later ones explore around it
      const noise = attempt === 0 ? 0 : 30 + 20 * Math.min(attempt, 10);
      attempt += 1;
      const built = this.construct(rand, noise);
      if (!built.complete) {
        lastMissing = built;
        const placed = this.classes.length - built.missing.length;
        if (placed > bestPartialPlaced) {
          bestPartialPlaced = placed;
          bestPartial = this.snapshot();
          bestPartialMissing = built.missing.slice();
        }
        stale += 1;
        continue;
      }
      const score = this.improve(deadline, rand);
      if (score > bestScore + 1e-9) {
        bestScore = score;
        best = this.snapshot();
        stale = 0;
      } else {
        stale += 1;
      }
    }
    const restartScore = bestScore;

    // Thorough mode: ruin and recreate. Tear a few related classes out of the
    // best timetable, rebuild them with some randomness, polish, and keep the
    // result only if it scores higher. Repeats until the time limit.
    let rebuilds = 0;
    let improvements = 0;
    if (this.thorough && best) {
      const n = this.classes.length;
      const ejected = new Array(n).fill(0);
      while (Date.now() < deadline) {
        rebuilds += 1;
        this.restore(best);
        // Usually small (2 to ~15% of classes), now and then a bigger shake-up
        const big = rand() < 0.1;
        const k = Math.min(n, 2 + Math.floor(rand() * Math.max(1, Math.ceil(n * (big ? 0.35 : 0.15)))));
        const victims = this.relatedClasses(rand, k);
        victims.forEach(c => this.remove(c));
        ejected.fill(0);
        const rebuilt = this.repairQueue(victims, rand, 20 + rand() * 80, ejected);
        if (!rebuilt.complete) continue;
        const score = this.improve(deadline, rand);
        if (score > bestScore + 1e-9) {
          bestScore = score;
          best = this.snapshot();
          improvements += 1;
        }
      }
    }

    const elapsed = (Date.now() - started) / 1000;
    // Prefer a complete timetable; otherwise fall back to the best partial draft
    // so the scheduler gets what fit and can place the rest by hand.
    if (best) this.restore(best);
    else if (bestPartial) this.restore(bestPartial);
    return {
      found: !!best,
      partial: !best && !!bestPartial,
      placed: best ? this.classes.length : bestPartialPlaced,
      missing: best ? [] : (bestPartialMissing || []),
      score: bestScore,
      restartScore,
      rebuilds,
      improvements,
      thorough: this.thorough,
      elapsed,
      hitTimeLimit: Date.now() >= deadline,
      lastMissing,
    };
  }

  // ------------------------------------------------------------- solution

  extract() {
    // Skip classes that weren't placed (partial draft): only emit real meetings.
    return this.classes.map((klass, c) => {
      const opt = this.assign[c];
      if (!opt) return null;
      const timeSlots = opt.starts.map((pos, b) => {
        const day = Math.floor(pos / this.spd);
        const slot = pos % this.spd;
        const len = klass.blocks[b];
        return {
          day: this.days[day],
          start_time: this.slots[slot].start,
          end_time: this.slots[slot + len - 1].end,
          hours: len,
          is_lab: klass.labFrom !== null && b >= klass.labFrom,
        };
      }).sort((a, b) => this.days.indexOf(a.day) - this.days.indexOf(b.day)
        || a.start_time.localeCompare(b.start_time));

      return {
        subject: klass.subject,
        section: klass.section.letter,
        section_code: klass.section.code,
        faculty: this.faculty[opt.f],
        room: this.rooms[opt.r],
        time_slots: timeSlots,
      };
    }).filter(Boolean);
  }

  /**
   * Why a class was left over, in terms the user can act on. Only the load
   * case is a proof; otherwise the search ran out of options or time, and the
   * message says so rather than claiming no slot exists.
   */
  explainMissing(c) {
    return this.failureNote(this.classes[c]);
  }

  /**
   * A friendly, specific reason a class could not be scheduled: which resource
   * is actually short — faculty load, a room, or the week itself (made tighter
   * when Year 2–4 day classes skip Saturday). Says what to do about it instead
   * of only "try a longer time limit".
   */
  failureNote(klass) {
    const code = klass.subject.subject_code;

    // 1. Faculty load — the one case we can prove.
    if (klass.facultyCandidates.every((f) => this.loadCap[f] < klass.units)) {
      return `${code} (${klass.sectionKey}): no eligible teacher has ${klass.units} units of load left. `
        + `Assign another qualified teacher or raise a load limit.`;
    }

    // 2. No room of the needed kind exists at all.
    if (!klass.roomCandidates || klass.roomCandidates.length === 0) {
      return `${code} (${klass.sectionKey}): no ${klass.needsLab ? 'laboratory ' : ''}room is available for it.`;
    }

    // 3. Otherwise the week is simply too full. Teaching hours actually open in
    //    this shift (lunch and shift-forbidden slots removed).
    let usable = 0;
    for (let d = 0; d < this.days.length; d++) {
      for (let i = 0; i < this.spd; i++) {
        const pos = d * this.spd + i;
        if (!this.breakSlots.has(i) && !this.forbiddenPositions.has(pos)) usable += 1;
      }
    }
    const satIdx = this.days.indexOf('Saturday');
    const saturdayOff = satIdx >= 0
      && [...this.forbiddenPositions].some((p) => Math.floor(p / this.spd) === satIdx);
    const neededHours = this.classes
      .filter((k) => k.sectionKey === klass.sectionKey)
      .reduce((n, k) => n + k.blocks.reduce((a, b) => a + b, 0), 0);

    const satNote = saturdayOff ? ' — Year 2–4 day classes skip Saturday, so only Mon–Fri are open' : '';
    return `Section ${klass.sectionKey} needs ${neededHours} class-hours and its week (${usable} teaching hours${satNote}) `
      + `is too full to fit ${code} without a clash. Move this section to the night shift (which uses Saturday), `
      + `split it into two smaller sections, or reduce its load.`;
  }
}

function summarise(schedules, run) {
  const load = {};
  let matched = 0;
  for (const s of schedules) {
    if (!s.faculty) continue;
    load[s.faculty.name] = (load[s.faculty.name] || 0) + (parseInt(s.subject.units, 10) || 3);
    if ((s.faculty.experience || {})[String(s.subject._id)]) matched += 1;
  }
  const loads = Object.values(load);
  return {
    subjects_scheduled: schedules.length,
    solver_time: Math.round(run.elapsed * 1000) / 1000,
    objective: run.score,
    faculty_load: load,
    busiest_faculty_units: loads.length ? Math.max(...loads) : 0,
    assignments_with_experience: matched,
    hit_time_limit: run.hitTimeLimit,
    thorough: !!run.thorough,
    // Thorough mode: how many rebuilds ran and how many beat the best so far
    rebuilds: run.rebuilds || 0,
    rebuild_improvements: run.improvements || 0,
    score_before_rebuilds: run.restartScore,
  };
}

/**
 * Solve synchronously. Same input and output contract as optimize_schedule()
 * in python/ortools_scheduler.py.
 */
function solveTimetable(data) {
  try {
    const solver = new BuiltinSolver(data);
    solver.buildClasses();

    if (solver.classes.length === 0) {
      if (solver.skipped.length) {
        return {
          success: true,
          status: 'NOTHING_TO_SCHEDULE',
          schedules: [],
          skipped: solver.skipped,
          statistics: { subjects_scheduled: 0, solver_time: 0 },
          diagnostics: [
            `All ${solver.skipped.length} subject(s) already have a schedule for this section. `
            + 'Nothing left to generate.',
          ],
        };
      }
      return { success: false, status: 'NO_INPUT', schedules: null, error: 'No subjects to schedule.' };
    }

    const blockers = solver.preflight();
    if (blockers.length) {
      return { success: false, status: 'INFEASIBLE', schedules: null, error: blockers[0], blockers };
    }

    solver.prepare();
    const run = solver.solve(data.time_limit ?? 60);

    if (!run.found) {
      const reasons = (run.lastMissing?.missing || []).slice(0, 5).map(c => solver.explainMissing(c));
      const error = `No clash-free timetable was found in ${Math.round(run.elapsed)}s. `
        + (reasons[0] || 'Common causes: too few rooms of the required type, faculty load '
        + 'limits too tight, or a shift too short for the required hours.');

      // Partial draft: hand back the classes that DID fit plus a list of the ones
      // that didn't, so the scheduler can save this and place the rest by hand
      // instead of getting nothing. The subjects left out are never dropped —
      // they're reported so they can't be silently forgotten.
      if (run.partial) {
        const placed = solver.extract();
        const unplaced = (run.missing || []).map(c => {
          const k = solver.classes[c];
          return {
            subject_code: k.subject.subject_code,
            subject_name: k.subject.subject_name,
            section_code: k.sectionKey,
            hours: k.blocks.reduce((a, b) => a + b, 0),
            reason: solver.explainMissing(c),
          };
        });
        return {
          success: false,
          partial: true,
          status: 'PARTIAL',
          schedules: placed,
          unplaced,
          statistics: { ...summarise(placed, run), subjects_total: solver.classes.length },
          error,
          blockers: reasons,
          diagnostics: solver.diagnostics,
          skipped: solver.skipped,
        };
      }

      return {
        success: false,
        // Not proven infeasible - the search gave up. Mirrors CP-SAT's UNKNOWN.
        status: 'UNKNOWN',
        schedules: null,
        error,
        blockers: reasons,
        diagnostics: solver.diagnostics,
        skipped: solver.skipped,
      };
    }

    const schedules = solver.extract();
    return {
      success: true,
      status: 'FEASIBLE',
      schedules,
      statistics: summarise(schedules, run),
      diagnostics: solver.diagnostics,
      skipped: solver.skipped,
    };
  } catch (err) {
    return { success: false, status: 'INFEASIBLE', schedules: null, error: err.message };
  }
}

/** Solve on a worker thread so the event loop stays responsive. */
function solveInWorker(data) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: data });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0) reject(new Error(`Built-in solver stopped with exit code ${code}.`));
    });
  });
}

if (!isMainThread && workerData && parentPort) {
  parentPort.postMessage(solveTimetable(workerData));
}

module.exports = { solveTimetable, solveInWorker, BuiltinSolver };

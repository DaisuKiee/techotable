/**
 * Automatic conflict resolution.
 *
 * Builds on conflictDetection.service.js: it finds the clashes, and this
 * service proposes concrete, conflict-free ways to fix each one and applies the
 * one the scheduling officer picks.
 *
 * It never invents a placement the solvers would reject — every proposal is
 * re-checked against the SAME hard rules the detector and both engines use (a
 * teacher, a room and a section are each in one place at a time; breaks/lunch
 * are not crossed; combined NSTP legitimately shares a teacher/room). So a fix
 * applied here is consistent whether OR-Tools or the built-in JS solver
 * generated the timetable.
 *
 * Safety: draft classes can be moved freely; a PUBLISHED class is only changed
 * when the caller passes an explicit confirmation, because students and faculty
 * already see it.
 */

const Schedule = require('../models/Schedule.model');
const Room = require('../models/Room.model');
const { detectAllConflicts, timesOverlap } = require('./conflictDetection.service');
const { attachScheduleRoomLabels } = require('../utils/roomLabel');

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const LUNCH_START = 12 * 60;
const LUNCH_END = 13 * 60;

const toMin = (t) => {
  if (!t) return 0;
  const [h, m] = String(t).split(':').map(Number);
  return h * 60 + (m || 0);
};
const toTime = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

const mentionsNSTP = (s) =>
  /NSTP/i.test(`${s?.subject?.subjectCode || ''} ${s?.subject?.subjectName || ''}`);

const facId = (s) => {
  const raw = s?.faculty?._id || s?.faculty;
  return raw ? String(raw) : null;
};
const sectionKey = (s) => (s?.sectionCode ? String(s.sectionCode).toUpperCase() : null);
const roomKey = (s) => (s?.room ? String(s.room) : null);
const isPublished = (s) => s?.status === 'published';

// The usable hours for a shift on a given day. Evening (stored 'Night') runs
// Mon–Fri 16:00–22:00 and Saturday 07:00–19:00; Day runs 07:00–16:00.
const windowFor = (shift, day) => {
  if (String(shift) === 'Night') {
    return day === 'Saturday' ? [7 * 60, 19 * 60] : [16 * 60, 22 * 60];
  }
  return [7 * 60, 16 * 60];
};
const crossesLunch = (start, end) => start < LUNCH_END && LUNCH_START < end;

// Would placing `mover`'s block on (day, start..end) clash with any other class
// in the same term? Checks teacher, room and section, with the NSTP exception.
const blockClashes = (mover, slotIndex, day, start, end, others) => {
  const startT = toTime(start);
  const endT = toTime(end);

  // The mover's own other blocks must not overlap the new position.
  (mover.timeSlots || []).forEach((ts, i) => {
    if (i === slotIndex) return;
    if (ts.day === day && timesOverlap(startT, endT, ts.startTime, ts.endTime)) {
      mover.__selfClash = true;
    }
  });
  if (mover.__selfClash) { delete mover.__selfClash; return true; }

  const moverFac = facId(mover);
  const moverRoom = roomKey(mover);
  const moverSec = sectionKey(mover);
  const moverNSTP = mentionsNSTP(mover);

  for (const o of others) {
    if (String(o._id) === String(mover._id)) continue;
    if (o.academicYear !== mover.academicYear || o.semester !== mover.semester) continue;

    const sameFac = moverFac && facId(o) === moverFac;
    const sameRoom = moverRoom && roomKey(o) === moverRoom;
    const sameSec = moverSec && sectionKey(o) === moverSec;
    if (!sameFac && !sameRoom && !sameSec) continue;

    const nstp = moverNSTP && mentionsNSTP(o);
    for (const ts of o.timeSlots || []) {
      if (ts.day !== day) continue;
      if (!timesOverlap(startT, endT, ts.startTime, ts.endTime)) continue;
      // Section overlap is always a clash; faculty/room overlap is a clash
      // unless both sides are the combined NSTP class.
      if (sameSec) return true;
      if ((sameFac || sameRoom) && !nstp) return true;
    }
  }
  return false;
};

// Is a room free for `mover`'s block at (day, start..end)?
const roomFreeAt = (roomId, mover, day, start, end, others) => {
  const startT = toTime(start);
  const endT = toTime(end);
  const moverNSTP = mentionsNSTP(mover);
  for (const o of others) {
    if (String(o._id) === String(mover._id)) continue;
    if (o.academicYear !== mover.academicYear || o.semester !== mover.semester) continue;
    if (roomKey(o) !== String(roomId)) continue;
    const nstp = moverNSTP && mentionsNSTP(o);
    if (nstp) continue;
    for (const ts of o.timeSlots || []) {
      if (ts.day === day && timesOverlap(startT, endT, ts.startTime, ts.endTime)) return false;
    }
  }
  return true;
};

const studentsOf = (s) =>
  (Array.isArray(s?.enrolledStudents) ? s.enrolledStudents.length : 0) || Number(s?.maxStudents) || 0;

// Load everything needed to reason about a term, once.
const loadTermContext = async (filter) => {
  const query = { isActive: true };
  if (filter.academicYear) query.academicYear = filter.academicYear;
  if (filter.semester !== undefined && filter.semester !== null) query.semester = filter.semester;

  const schedules = await Schedule.find(query)
    .populate('subject', 'subjectCode subjectName units type')
    .lean();
  const rooms = await Room.find({ isActive: true }).lean();
  const roomById = new Map();
  rooms.forEach((r) => {
    roomById.set(String(r._id), r);
    if (r.roomCode) roomById.set(r.roomCode, r);
  });
  return { schedules, rooms, roomById };
};

// Which of the two conflicting classes should move: prefer a draft over a
// published class; otherwise the second one.
const pickMover = (a, b) => {
  if (a && b) {
    if (isPublished(a) && !isPublished(b)) return b;
    if (!isPublished(a) && isPublished(b)) return a;
  }
  return b || a;
};

// Alternative free rooms for the mover's conflicting block, same type, enough
// seats. Up to `limit` suggestions.
const roomOptions = (mover, slot, ctx, limit = 4) => {
  const start = toMin(slot.startTime);
  const end = toMin(slot.endTime);
  const current = ctx.roomById.get(roomKey(mover));
  const needType = current?.roomType;
  const seats = studentsOf(mover);
  const out = [];
  for (const r of ctx.rooms) {
    if (String(r._id) === roomKey(mover)) continue;
    if (needType && r.roomType && r.roomType !== needType) continue;
    if (r.capacity && seats && r.capacity < seats) continue;
    if (!roomFreeAt(r._id, mover, slot.day, start, end, ctx.schedules)) continue;
    out.push({
      kind: 'room',
      scheduleId: String(mover._id),
      newRoom: String(r._id),
      label: `Move to room ${r.roomCode || r.roomName}`,
    });
    if (out.length >= limit) break;
  }
  return out;
};

// Alternative time slots for the mover's conflicting block (same duration),
// scanning the shift's usable hours on each day. Up to `limit` suggestions.
const timeOptions = (mover, slotIndex, slot, ctx, limit = 4) => {
  const duration = toMin(slot.endTime) - toMin(slot.startTime);
  if (duration <= 0) return [];
  const out = [];
  for (const day of DAYS) {
    const [winStart, winEnd] = windowFor(mover.shift, day);
    for (let start = winStart; start + duration <= winEnd; start += 60) {
      const end = start + duration;
      if (crossesLunch(start, end)) continue;
      if (day === slot.day && start === toMin(slot.startTime)) continue; // where it is now
      if (blockClashes(mover, slotIndex, day, start, end, ctx.schedules)) continue;
      out.push({
        kind: 'time',
        scheduleId: String(mover._id),
        slotIndex,
        newDay: day,
        newStartTime: toTime(start),
        newEndTime: toTime(end),
        label: `Move to ${day} ${toTime(start)}–${toTime(end)}`,
      });
      if (out.length >= limit) return out;
    }
  }
  return out;
};

/**
 * Detect conflicts and propose a conflict-free fix for each.
 * @returns {{ totalConflicts, resolvable, items: [...] }}
 */
const proposeResolutions = async (filter = {}) => {
  const detection = await detectAllConflicts(filter);
  const ctx = await loadTermContext(filter);
  const byId = new Map(ctx.schedules.map((s) => [String(s._id), s]));

  const items = detection.conflicts.map((conflict) => {
    const [a, b] = (conflict.schedules || []).map((s) => byId.get(String(s.id)));
    const mover = pickMover(a, b);
    if (!mover) {
      return { conflict, options: [], reason: 'The conflicting classes could not be loaded.' };
    }

    // The mover's block that sits in the conflicting window.
    const slotIndex = (mover.timeSlots || []).findIndex(
      (ts) => ts.day === conflict.day && `${ts.startTime} - ${ts.endTime}` === conflict.timeRange
    );
    const slot = slotIndex >= 0 ? mover.timeSlots[slotIndex] : (mover.timeSlots || [])[0];
    const useIndex = slotIndex >= 0 ? slotIndex : 0;
    if (!slot) {
      return { conflict, options: [], reason: 'The class has no time block to move.' };
    }

    let options = [];
    if (conflict.type === 'ROOM_DOUBLE_BOOKING') {
      options = roomOptions(mover, slot, ctx);
      // If no free room of the right kind, fall back to moving the time.
      if (options.length === 0) options = timeOptions(mover, useIndex, slot, ctx);
    } else {
      // Faculty / section double-booking: move the class to a free slot.
      options = timeOptions(mover, useIndex, slot, ctx);
      // A section clash in the same room can also be eased by a room change.
      if (options.length === 0 && conflict.type !== 'SECTION_DOUBLE_BOOKING') {
        options = roomOptions(mover, slot, ctx);
      }
    }

    const moverInfo = {
      id: String(mover._id),
      subject: mover.subject?.subjectCode || 'N/A',
      section: mover.sectionCode,
      status: mover.status,
      published: isPublished(mover),
    };

    return {
      conflict,
      mover: moverInfo,
      options,
      reason: options.length === 0
        ? 'No conflict-free room or time was found automatically — this one needs a manual change (e.g. freeing a room, adjusting a teacher\'s load or availability).'
        : undefined,
    };
  });

  const resolvable = items.filter((i) => i.options && i.options.length > 0).length;
  return {
    totalConflicts: detection.totalConflicts,
    resolvable,
    unresolvable: items.length - resolvable,
    items,
  };
};

/**
 * Apply one proposed resolution, re-validating against the live timetable
 * first. Refuses to change a published class unless `confirm` is true.
 */
const applyResolution = async ({ scheduleId, kind, newRoom, slotIndex, newDay, newStartTime, newEndTime, confirm }) => {
  const schedule = await Schedule.findById(scheduleId).populate('subject', 'subjectCode subjectName');
  if (!schedule) {
    return { ok: false, code: 404, message: 'Schedule not found.' };
  }
  if (isPublished(schedule) && !confirm) {
    return {
      ok: false,
      code: 409,
      requiresConfirmation: true,
      message: 'This class is published — students and faculty already see it. Confirm to change it anyway.',
    };
  }

  const ctx = await loadTermContext({ academicYear: schedule.academicYear, semester: schedule.semester });
  const mover = ctx.schedules.find((s) => String(s._id) === String(scheduleId)) || schedule.toObject();

  if (kind === 'room') {
    if (!newRoom) return { ok: false, code: 400, message: 'No room given.' };
    // Re-check every one of this class's blocks is free in the new room.
    const ok = (mover.timeSlots || []).every((ts) =>
      roomFreeAt(newRoom, { ...mover, room: null }, ts.day, toMin(ts.startTime), toMin(ts.endTime), ctx.schedules));
    if (!ok) {
      return { ok: false, code: 409, message: 'That room is no longer free for every meeting of this class.' };
    }
    schedule.room = newRoom;
  } else if (kind === 'time') {
    const idx = Number(slotIndex);
    if (!schedule.timeSlots?.[idx]) return { ok: false, code: 400, message: 'Invalid time block.' };
    const start = toMin(newStartTime);
    const end = toMin(newEndTime);
    if (blockClashes(mover, idx, newDay, start, end, ctx.schedules)) {
      return { ok: false, code: 409, message: 'That time is no longer free — another class took it.' };
    }
    schedule.timeSlots[idx] = { ...schedule.timeSlots[idx].toObject?.() ?? schedule.timeSlots[idx], day: newDay, startTime: newStartTime, endTime: newEndTime };
    schedule.markModified('timeSlots');
  } else {
    return { ok: false, code: 400, message: 'Unknown resolution type.' };
  }

  await schedule.save();
  return { ok: true, data: { id: String(schedule._id) } };
};

module.exports = { proposeResolutions, applyResolution };

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { facultyAPI, scheduleAPI, subjectAPI, roomAPI } from '../services/api';
import toast from 'react-hot-toast';
import {
  BookOpen, GripVertical, Clock, X, Save, RefreshCw,
  Plus, Trash2, AlertCircle, Undo2, Redo2, Search,
  User, ChevronDown, CheckCircle, PanelLeftClose, PanelLeftOpen, Sparkles
} from 'lucide-react';
import { ModalShell } from './modal/ModalShell';
import { useConfirm } from '../context/ConfirmContext';
import EditScheduleModal from './EditScheduleModal';
import FacultyPicker from './FacultyPicker';
import BuilderAssistant from './BuilderAssistant';
import { streamChat } from '../utils/streamChat';

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// Room types a lab-only subject may use (matches the solver's LAB_ROOM_TYPES)
const LAB_ROOM_TYPES = new Set(['Laboratory', 'Computer Lab', 'Workshop']);

// Minutes a teacher needs between two classes on the same day. Matches the
// solver's default; the server enforces the same gap on save.
const PREP_GAP_MINUTES = 60;

/**
 * The specific reason a save/move was refused. The server returns
 * `conflicts: [{ message }]` with the real cause (room taken, instructor busy,
 * section double-booked); surface that instead of the generic "Schedule
 * conflicts detected", so the grid doesn't just say no without saying why.
 */
const conflictReason = (error, fallback) => {
  const data = error?.response?.data;
  const first = Array.isArray(data?.conflicts) ? data.conflicts[0]?.message : null;
  return first || data?.message || fallback;
};

/**
 * The room a class dropped for a section should start in.
 *
 *  1. The section's home room, when one is set and active - for EVERY subject,
 *     labs included. The server stores it there whatever room is sent.
 *  2. Otherwise the room the section's existing classes use most - so it works
 *     on sections that were scheduled before home rooms existed. Here
 *     lab-only subjects (lab hours, no lecture hours) must go in a lab-type
 *     room and everything else in a non-lab room; if none fits, the room is
 *     left for the manager to pick.
 *
 * Pure (no component state) so it can be tested directly.
 *
 * @param {object}   args.subject   the subject being placed
 * @param {object}   args.section   the selected section (may carry `room`)
 * @param {object[]} args.rooms     all rooms
 * @param {object[]} args.schedules this section's saved classes
 * @returns {{roomId: string|null, room: object|null}}
 */
export const pickDefaultRoom = ({ subject, section, rooms = [], schedules = [] }) => {
  const roomById = (id) => rooms.find((r) => String(r._id) === String(id)) || null;
  const isLab = (r) => !!r && LAB_ROOM_TYPES.has(r.roomType);
  const needsLab = (subject?.labHours || 0) > 0 && !((subject?.lectureHours || 0) > 0);
  // Never suggest a deactivated room
  const fits = (r) => !!r && r.isActive !== false && (needsLab ? isLab(r) : !isLab(r));

  const home = section?.room ? roomById(section.room) : null;
  if (home && home.isActive !== false) return { roomId: String(home._id), room: home, isHome: true };

  const counts = new Map();
  for (const s of schedules) {
    const r = roomById(s.room);
    if (r && fits(r)) counts.set(String(r._id), (counts.get(String(r._id)) || 0) + 1);
  }
  let best = null;
  for (const [id, n] of counts) if (!best || n > best[1]) best = [id, n];
  if (best) return { roomId: best[0], room: roomById(best[0]) };

  return { roomId: null, room: null };
};

/**
 * Fixed height of one hour row, in pixels.
 *
 * Every row is pinned to this via the time-label cell so that a cell with
 * rowSpan={n} is always exactly n rows tall. Cards then stretch to fill their
 * cell rather than dictating the row height, which is what previously knocked
 * the grid out of alignment.
 *
 * Tightened from 78 to match the generator's preview grid: a full teaching day
 * is ~15 rows, so the old height pushed the afternoon off screen. 48 still
 * leaves a comfortable drop target and fits code + faculty + room in one hour.
 */
const ROW_H = 48;

const ALL_TIME_SLOTS = [
  { time: '07:00-08:00', isLunch: false },
  { time: '08:00-09:00', isLunch: false },
  { time: '09:00-10:00', isLunch: false },
  { time: '10:00-11:00', isLunch: false },
  { time: '11:00-12:00', isLunch: false },
  { time: '12:00-13:00', isLunch: true },
  { time: '13:00-14:00', isLunch: false },
  { time: '14:00-15:00', isLunch: false },
  { time: '15:00-16:00', isLunch: false },
  { time: '16:00-17:00', isLunch: false },
  { time: '17:00-18:00', isLunch: false },
  { time: '18:00-19:00', isLunch: false },
  { time: '19:00-20:00', isLunch: false },
  { time: '20:00-21:00', isLunch: false },
  { time: '21:00-22:00', isLunch: false },
];

// "08:00-09:00" -> "8:00 – 9:00 AM"; "11:00-12:00" -> "11:00 AM – 12:00 PM"
const clock = (t) => {
  const [h, m] = t.split(':').map(Number);
  return { text: `${h % 12 === 0 ? 12 : h % 12}:${String(m || 0).padStart(2, '0')}`, period: h >= 12 ? 'PM' : 'AM' };
};
const fmtRange = (range) => {
  const [a, b] = range.split('-').map(clock);
  return a.period === b.period ? `${a.text} – ${b.text} ${b.period}` : `${a.text} ${a.period} – ${b.text} ${b.period}`;
};

/**
 * `bg` / `light` / `border` / `text` dress the sidebar subject cards.
 * `tile` / `edge` / `ink` dress a class on the grid, matching the generator's
 * preview week: a soft fill, a saturated left edge, and dark readable text.
 */
const SUBJECT_COLORS = [
  { bg: 'bg-blue-600', light: 'bg-blue-50 dark:bg-blue-900/20', border: 'border-blue-200 dark:border-blue-700', text: 'text-blue-700 dark:text-blue-300', tile: 'bg-blue-100 dark:bg-blue-900/40', edge: 'border-blue-500', ink: 'text-blue-900 dark:text-blue-100' },
  { bg: 'bg-blue-600', light: 'bg-blue-50 dark:bg-blue-900/20', border: 'border-blue-200 dark:border-blue-700', text: 'text-blue-700 dark:text-blue-300', tile: 'bg-blue-100 dark:bg-blue-900/40', edge: 'border-blue-500', ink: 'text-blue-900 dark:text-blue-100' },
  { bg: 'bg-blue-600', light: 'bg-blue-50 dark:bg-blue-900/20', border: 'border-blue-200 dark:border-blue-700', text: 'text-blue-700 dark:text-blue-300', tile: 'bg-blue-100 dark:bg-blue-900/40', edge: 'border-blue-500', ink: 'text-blue-900 dark:text-blue-100' },
  { bg: 'bg-red-600', light: 'bg-red-50 dark:bg-red-900/20', border: 'border-red-200 dark:border-red-700', text: 'text-red-700 dark:text-red-300', tile: 'bg-red-100 dark:bg-red-900/40', edge: 'border-red-500', ink: 'text-red-900 dark:text-red-100' },
  { bg: 'bg-orange-600', light: 'bg-orange-50 dark:bg-orange-900/20', border: 'border-orange-200 dark:border-orange-700', text: 'text-orange-700 dark:text-orange-300', tile: 'bg-orange-100 dark:bg-orange-900/40', edge: 'border-orange-500', ink: 'text-orange-900 dark:text-orange-100' },
  { bg: 'bg-blue-600', light: 'bg-blue-50 dark:bg-blue-900/20', border: 'border-blue-200 dark:border-blue-700', text: 'text-blue-700 dark:text-blue-300', tile: 'bg-blue-100 dark:bg-blue-900/40', edge: 'border-blue-500', ink: 'text-blue-900 dark:text-blue-100' },
  { bg: 'bg-emerald-600', light: 'bg-emerald-50 dark:bg-emerald-900/20', border: 'border-emerald-200 dark:border-emerald-700', text: 'text-emerald-700 dark:text-emerald-300', tile: 'bg-emerald-100 dark:bg-emerald-900/40', edge: 'border-emerald-500', ink: 'text-emerald-900 dark:text-emerald-100' },
  { bg: 'bg-blue-600', light: 'bg-blue-50 dark:bg-blue-900/20', border: 'border-blue-200 dark:border-blue-700', text: 'text-blue-700 dark:text-blue-300', tile: 'bg-blue-100 dark:bg-blue-900/40', edge: 'border-blue-500', ink: 'text-blue-900 dark:text-blue-100' },
  { bg: 'bg-blue-600', light: 'bg-blue-50 dark:bg-blue-900/20', border: 'border-blue-200 dark:border-blue-700', text: 'text-blue-700 dark:text-blue-300', tile: 'bg-blue-100 dark:bg-blue-900/40', edge: 'border-blue-500', ink: 'text-blue-900 dark:text-blue-100' },
  { bg: 'bg-orange-600', light: 'bg-orange-50 dark:bg-orange-900/20', border: 'border-orange-200 dark:border-orange-700', text: 'text-orange-700 dark:text-orange-300', tile: 'bg-orange-100 dark:bg-orange-900/40', edge: 'border-orange-500', ink: 'text-orange-900 dark:text-orange-100' },
];

const getSubjectColor = (subjectCode) => {
  if (!subjectCode) return SUBJECT_COLORS[0];
  let hash = 0;
  for (let i = 0; i < subjectCode.length; i++) hash = subjectCode.charCodeAt(i) + ((hash << 5) - hash);
  return SUBJECT_COLORS[Math.abs(hash) % SUBJECT_COLORS.length];
};

const ScheduleBuilder = ({
  filters,
  subjects: propSubjects,
  sections: propSections,
  faculty: propFaculty,
  rooms: propRooms,
  selectedSection,
  onAssignmentChange,
  // Optional: lets the toolbar switch sections in place
  sectionOptions = [],
  onSelectSection,
  // On the builder page: fill the available height, grid rows stretch to fit,
  // subject list scrolls on its own
  fill = false,
}) => {
  const confirm = useConfirm();
  const navigate = useNavigate();
  const [subjects, setSubjects] = useState([]);
  const [faculty, setFaculty] = useState([]);
  const [rooms, setRooms] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  // Conflicts from the last failed Save All, each tied to the pending card that
  // caused it (by tempId). Shown in the grid and a panel instead of a toast, so
  // the user can see exactly which class clashed and why.
  const [saveErrors, setSaveErrors] = useState([]);
  // A flat list of the saved schedules in view. Everything positional is derived
  // from it by the `occupancy` memo below.
  //
  // This used to be an object bucketed by `day-startTime` with the schedule
  // pushed into one bucket per timeSlot. Iterating the buckets then visited a
  // multi-meeting class once per meeting and covered ALL its slots each time, so
  // a class meeting on Mon/Wed/Fri drew three identical cards in every cell and
  // counted its hours three times in the sidebar.
  const [savedSchedules, setSavedSchedules] = useState([]);

  /**
   * The drag in flight, whatever started it:
   *   { kind: 'subject', subject, facultyId }
   *   { kind: 'pending', id, hours, facultyId, code }
   *   { kind: 'saved',   id, hours, facultyId, code }
   *
   * Moving a placed card used to set no state at all, so the grid behaved as
   * though nothing was being dragged: it previewed the toolbar's duration
   * rather than the card's own, and never ran the instructor check.
   */
  const [drag, setDrag] = useState(null);

  /**
   * Live preview under the pointer: which cells the drop would cover, whether
   * it would actually be accepted, and why not if it wouldn't.
   *   { day, cells, ok, reason?, hours?, conflict? }
   *
   * `ok` comes straight from resolveRange - the same call handleDrop makes - so
   * the highlight can no longer promise a drop that is then refused.
   */
  const [hover, setHover] = useState(null);

  const [pendingSchedules, setPendingSchedules] = useState([]);
  const [selectedHours, setSelectedHours] = useState(1);
  const [editingSchedule, setEditingSchedule] = useState(null);
  const [editingSavedSchedule, setEditingSavedSchedule] = useState(null);
  const [subjectSearch, setSubjectSearch] = useState('');

  // ── Workspace layout (builder page) ───────────────────────────────────────
  const fullscreen = !!fill;
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [hideDone, setHideDone] = useState(false);
  // AI assistant panel (builder page only); remembered between visits
  const [assistantOpen, setAssistantOpen] = useState(() => {
    try { return localStorage.getItem('builder.assistant') !== 'closed'; } catch { return true; }
  });
  const toggleAssistant = (open) => {
    setAssistantOpen(open);
    try { localStorage.setItem('builder.assistant', open ? 'open' : 'closed'); } catch { /* not remembered */ }
  };
  const gridBoxRef = useRef(null);
  const [gridHeight, setGridHeight] = useState(0);

  // Track the grid's available height so the hour rows can fill it
  useEffect(() => {
    if (!fullscreen || !gridBoxRef.current || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(([entry]) => setGridHeight(entry.contentRect.height));
    ro.observe(gridBoxRef.current);
    return () => ro.disconnect();
  }, [fullscreen]);
  const [history, setHistory] = useState([]);
  const [historyIndex, setHistoryIndex] = useState(-1);

  // Faculty pre-assigned to a subject card BEFORE it's dragged. Dragging is
  // disabled until this is set, and selecting it eagerly fetches that
  // faculty's existing schedule so drag-hover can warn about a real conflict
  // without a round-trip on every hovered cell.
  const [subjectFaculty, setSubjectFaculty] = useState({});
  // Names of borrowed teachers from other programs (not in this program's
  // `faculty` list), so their subject card shows the name, not just "Assigned".
  const [borrowedNames, setBorrowedNames] = useState({});
  const [facultySchedules, setFacultySchedules] = useState({});
  // Room usage across ALL sections/programs, keyed by room id. Lets the grid
  // warn that a room is taken elsewhere before you drop, so a green cell really
  // saves. Mirrors facultySchedules.
  const [roomSchedules, setRoomSchedules] = useState({});
  // Subject whose faculty picker is open, or null.
  const [pickerSubject, setPickerSubject] = useState(null);

  /** The sidebar subject being dragged, if the drag started there. */
  const draggedSubject = drag?.kind === 'subject' ? drag.subject : null;

  /**
   * Hours the drop would occupy: the toolbar duration for a new subject, the
   * card's own length when an existing card is being moved.
   */
  const dragHours = !drag ? 0 : drag.kind === 'subject' ? selectedHours : drag.hours;

  // The night program runs Mon–Fri 4–10 PM but Saturday is a full day (7 AM–7 PM),
  // so night sections use the whole 7 AM–10 PM range and gate cells per day
  // (`nightCellBlocked`). Day stays 7 AM–4 PM.
  const TIME_SLOTS = useMemo(() => (
    filters.shift === 'Day'
      ? ALL_TIME_SLOTS.filter(s => parseInt(s.time) <= 15)
      : ALL_TIME_SLOTS
  ), [filters.shift]);

  /** A night cell the shift doesn't use: weekdays before 4 PM, Saturday from 7 PM. */
  const nightCellBlocked = useCallback((day, timeStr) => {
    if (filters.shift !== 'Night') return false;
    const h = parseInt(timeStr, 10);
    return day === 'Saturday' ? !(h >= 7 && h < 19) : !(h >= 16 && h < 22);
  }, [filters.shift]);

  /**
   * Occupancy map: `${day}-${HH:MM}` -> { schedule, pending, isStart }
   * for EVERY hour a class covers, not just its start hour.
   *
   * This is the single source of truth for what sits in a cell. It replaces:
   *  - the conflict lookup in handleDrop, which built its key as
   *    `day-start-end` while the grid was stored under `day-start`, so a
   *    collision with an already-saved class was never detected;
   *  - isMiddleCell, which scanned every schedule for every one of the ~90
   *    cells on every render (including each drag-hover tick);
   *  - the rowSpan calculation.
   */
  const occupancy = useMemo(() => {
    const map = new Map();

    const cover = (day, startTime, endTime, payload) => {
      const [sh, sm] = String(startTime).split(':').map(Number);
      const [eh, em] = String(endTime).split(':').map(Number);
      if ([sh, sm, eh, em].some(Number.isNaN)) return;

      const startMin = sh * 60 + sm;
      const endMin = eh * 60 + em;

      for (let h = Math.floor(startMin / 60); h < Math.ceil(endMin / 60); h++) {
        const key = `${day}-${String(h).padStart(2, '0')}:00`;
        const existing = map.get(key);
        const entry = { ...payload, isStart: h === Math.floor(startMin / 60) };
        if (existing) existing.push(entry);
        else map.set(key, [entry]);
      }
    };

    // Saved schedules. Every timeSlot is covered, so a Mon+Wed class occupies
    // both days rather than rendering Wednesday with Monday's hours. Each
    // schedule is visited exactly once, so each meeting produces one entry.
    savedSchedules.forEach(schedule => {
      (schedule.timeSlots || []).forEach(slot => {
        cover(slot.day, slot.startTime, slot.endTime, { schedule, kind: 'saved', slot });
      });
    });

    // Pending (unsaved) cards
    pendingSchedules.forEach(pending => {
      (pending.timeSlots || []).forEach(slot => {
        cover(slot.day, slot.startTime, slot.endTime, { pending, kind: 'pending', slot });
      });
    });

    return map;
  }, [savedSchedules, pendingSchedules]);

  /** Entries occupying a given cell, or an empty array. */
  const entriesAt = useCallback(
    (day, hhmm) => occupancy.get(`${day}-${hhmm}`) || [],
    [occupancy]
  );

  /**
   * A section takes a subject at most once a day: two sessions of the same
   * subject must fall on different days, even at different times (e.g. CC 101
   * cannot sit at 8–9 AM and again at 11–12 on the same day). Returns the time
   * range of the session already on `day`, or null if there is none. The
   * generator already enforces this; this brings the manual builder in line.
   */
  const sameSubjectOnDay = useCallback((day, subjectKey, ignore) => {
    if (!subjectKey || (!subjectKey.id && !subjectKey.code)) return null;
    const matches = (sid, scode) =>
      (subjectKey.id && sid && String(sid) === String(subjectKey.id)) ||
      (subjectKey.code && scode && String(scode).toUpperCase() === String(subjectKey.code).toUpperCase());
    const onDay = (timeSlots) => (timeSlots || []).find((ts) => ts.day === day);

    for (const p of pendingSchedules) {
      if (ignore && ignore.kind === 'pending' && String(p.tempId) === String(ignore.id)) continue;
      if (matches(p.subject, p.subjectData?.subjectCode)) {
        const ts = onDay(p.timeSlots);
        if (ts) return `${ts.startTime}–${ts.endTime}`;
      }
    }
    for (const s of savedSchedules) {
      if (ignore && ignore.kind === 'saved' && String(s._id) === String(ignore.id)) continue;
      if (matches(s.subject?._id || s.subject, s.subject?.subjectCode)) {
        const ts = onDay(s.timeSlots);
        if (ts) return `${ts.startTime}–${ts.endTime}`;
      }
    }
    return null;
  }, [pendingSchedules, savedSchedules]);

  /**
   * Monotonic temp id. `Date.now()` collided when two drops landed in the same
   * millisecond, and removing one then removed both.
   */
  const tempIdRef = useRef(0);
  const nextTempId = () => {
    tempIdRef.current += 1;
    return `tmp-${Date.now()}-${tempIdRef.current}`;
  };

  /**
   * Once the manager picks a duration explicitly, stop auto-suggesting one on
   * drag start. Without this their choice was overwritten on every drag.
   */
  const durationTouchedRef = useRef(false);
  const [durationLocked, setDurationLocked] = useState(false);

  const pickDuration = (hours) => {
    durationTouchedRef.current = true;
    setDurationLocked(true);
    setSelectedHours(hours);
  };

  /** Hand duration back to the per-subject suggestion. */
  const releaseDuration = () => {
    durationTouchedRef.current = false;
    setDurationLocked(false);
  };

  /**
   * Validate a candidate placement and return its time range.
   *
   * @param {string} day
   * @param {number} slotIndex index into TIME_SLOTS
   * @param {number} hours     how many hours the class should occupy
   * @param {{kind: 'pending'|'saved', id: string}} [ignore]
   *        the card being moved, so it doesn't collide with its own current
   *        footprint. This used to take a bare tempId and only ever matched
   *        PENDING entries, so dragging a SAVED card anywhere overlapping where
   *        it already sat was rejected as "already taken" - by itself.
   * @returns {{ok: true, startTime: string, endTime: string} | {ok: false, reason: string}}
   */
  const resolveRange = useCallback((day, slotIndex, hours, ignore = null, subjectKey = null) => {
    const startSlot = TIME_SLOTS[slotIndex];
    if (!startSlot) return { ok: false, reason: 'Invalid time slot' };
    if (startSlot.isLunch) return { ok: false, reason: 'Cannot schedule over lunch break' };

    // One session per subject per day: a repeat of the same subject has to go
    // on a different day, whatever the time.
    const existingOnDay = sameSubjectOnDay(day, subjectKey, ignore);
    if (existingOnDay) {
      return {
        ok: false,
        reason: `${subjectKey?.code || 'This course'} is already on ${day} (${existingOnDay}). A course can meet only once a day — place the next session on another day.`,
      };
    }

    const startTime = startSlot.time.split('-')[0];
    let endTime = startSlot.time.split('-')[1];

    const isIgnored = (entry) => {
      if (!ignore) return false;
      if (ignore.kind === 'pending' && entry.kind === 'pending') {
        return String(entry.pending.tempId) === String(ignore.id);
      }
      if (ignore.kind === 'saved' && entry.kind === 'saved') {
        return String(entry.schedule._id) === String(ignore.id);
      }
      return false;
    };

    for (let i = 0; i < hours; i++) {
      const t = TIME_SLOTS[slotIndex + i];
      if (!t) return { ok: false, reason: `Not enough room before the day ends — needs ${hours}h` };
      if (t.isLunch) return { ok: false, reason: 'Cannot schedule through lunch break' };

      const hhmm = t.time.split('-')[0];
      if (nightCellBlocked(day, hhmm)) {
        return { ok: false, reason: day === 'Saturday' ? 'Evening Saturday runs 7 AM–7 PM' : 'Evening classes run 4–10 PM on weekdays' };
      }
      const blocking = entriesAt(day, hhmm).filter(entry => !isIgnored(entry));

      if (blocking.length > 0) {
        const first = blocking[0];
        const code = first.kind === 'saved'
          ? first.schedule.subject?.subjectCode
          : first.pending.subjectData?.subjectCode;
        return {
          ok: false,
          reason: `${day} ${hhmm} is already taken by ${code || 'another class'}`,
        };
      }

      endTime = t.time.split('-')[1];
    }

    return { ok: true, startTime, endTime };
  }, [TIME_SLOTS, entriesAt, nightCellBlocked, sameSubjectOnDay]);

  /** Move an already-placed pending card to a new day/slot. */
  const movePending = useCallback((tempId, day, slotIndex) => {
    const card = pendingSchedules.find(p => String(p.tempId) === String(tempId));
    if (!card) return;

    const hours = getDurationHours(card);
    const range = resolveRange(day, slotIndex, hours, { kind: 'pending', id: card.tempId },
      { id: card.subject, code: card.subjectData?.subjectCode });
    if (!range.ok) {
      toast.error(range.reason);
      return;
    }

    const slot = card.timeSlots?.[0];
    if (slot && slot.day === day && slot.startTime === range.startTime) return; // no-op

    const next = pendingSchedules.map(p =>
      String(p.tempId) === String(tempId)
        ? { ...p, timeSlots: [{ day, startTime: range.startTime, endTime: range.endTime }] }
        : p
    );
    setPendingSchedules(next);
    pushHistory(next);
    toast.success(`Moved to ${day} ${range.startTime}`);
  }, [pendingSchedules, resolveRange]);

  /** Move an already-saved schedule to a new day/slot. */
  const moveSavedSchedule = useCallback(async (scheduleId, day, slotIndex) => {
    const schedule = savedSchedules.find(s => String(s._id) === String(scheduleId));
    if (!schedule) return;

    // Duration comes from the slot's own times. The old version looked the
    // start/end up in TIME_SLOTS, whose `time` is a RANGE ("10:00-11:00") and
    // never equals a bare "10:00" - so both lookups returned -1, hours came out
    // 0, and every move silently collapsed the class to a single hour.
    const slot = schedule.timeSlots?.[0];
    if (!slot) return;

    const hours = slotDuration(slot);

    const range = resolveRange(day, slotIndex, hours, { kind: 'saved', id: scheduleId },
      { id: schedule.subject?._id || schedule.subject, code: schedule.subject?.subjectCode });
    if (!range.ok) {
      toast.error(range.reason);
      return;
    }

    // Check if it's the same location (no-op)
    if (slot.day === day && slot.startTime === range.startTime) return;

    try {
      // Update the schedule in the database
      await scheduleAPI.update(scheduleId, {
        timeSlots: [{ day, startTime: range.startTime, endTime: range.endTime }]
      });
      
      toast.success(`Moved to ${day} ${range.startTime}`);
      
      // Update local state immediately for better UX
      setSavedSchedules(prev => prev.map(s => 
        String(s._id) === String(scheduleId)
          ? { ...s, timeSlots: [{ day, startTime: range.startTime, endTime: range.endTime }] }
          : s
      ));
    } catch (error) {
      console.error('Failed to move schedule:', error);
      toast.error(conflictReason(error, 'Failed to move schedule'));
    }
  }, [savedSchedules, resolveRange]);

  // ── Faculty pre-assignment & conflict preview ─────────────────────────────
  const timesOverlap = (aStart, aEnd, bStart, bEnd) => {
    const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
    return toMin(aStart) < toMin(bEnd) && toMin(bStart) < toMin(aEnd);
  };

  /** Minutes between two same-day slots: 0 back-to-back, -1 if overlapping. */
  const gapMinutes = (aStart, aEnd, bStart, bEnd) => {
    const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
    const aS = toMin(aStart); const aE = toMin(aEnd);
    const bS = toMin(bStart); const bE = toMin(bEnd);
    if (aS >= bE) return aS - bE;
    if (bS >= aE) return bS - aE;
    return -1;
  };

  /** Fetch (or refresh) a faculty's full schedule so drag-hover can warn about
   *  a real conflict elsewhere without a round-trip per hovered cell. */
  const loadFacultySchedule = useCallback(async (facultyId) => {
    if (!facultyId) return;
    try {
      const res = await scheduleAPI.getFacultySchedule(facultyId, {
        academicYear: filters.academicYear,
        semester: selectedSection?.semester || filters.semester,
      });
      const flat = (res.data.data || []).flatMap(s =>
        (s.timeSlots || []).map(slot => ({
          day: slot.day,
          startTime: slot.startTime,
          endTime: slot.endTime,
          subjectCode: s.subject?.subjectCode,
          sectionCode: s.sectionCode,
        }))
      );
      setFacultySchedules(prev => ({ ...prev, [facultyId]: flat }));
    } catch (err) {
      console.error('Failed to load faculty schedule:', err);
    }
  }, [filters.academicYear, filters.semester, selectedSection?.semester]);

  /** Assign (or clear) the faculty for a subject card in the sidebar. */
  const assignSubjectFaculty = (subjectId, facultyId, fac) => {
    setSubjectFaculty(prev => ({ ...prev, [subjectId]: facultyId || null }));
    // Remember the name of a borrowed teacher who isn't in this program's list.
    if (facultyId && fac?.user && !faculty.find(x => String(x._id) === String(facultyId))) {
      const name = `${fac.user.firstName || ''} ${fac.user.lastName || ''}`.trim();
      if (name) setBorrowedNames(prev => ({ ...prev, [String(facultyId)]: name }));
    }
    if (facultyId && !facultySchedules[facultyId]) loadFacultySchedule(facultyId);
  };

  /** Display name for a faculty id, or '' when unset/unknown. */
  const facultyName = useCallback((facultyId) => {
    if (!facultyId) return '';
    const f = faculty.find(x => String(x._id) === String(facultyId));
    if (f) return f.user ? `${f.user.firstName} ${f.user.lastName}` : f.employeeId;
    return borrowedNames[String(facultyId)] || 'Assigned';
  }, [faculty, borrowedNames]);

  // NSTP is a combined class (one teacher/room across first-year sections);
  // detected by subject code or name, mirroring the server.
  const isNstpLabel = (code, name) => /NSTP/i.test(`${code || ''} ${name || ''}`);

  /**
   * A booking for `facultyId` that clashes with this slot from OUTSIDE this
   * section's own grid (another section or program). Reports two kinds:
   * `overlap` (teaching two classes at once) and `gap` (too little time to
   * prepare between classes — PREP_GAP_MINUTES, matching the solver).
   */
  const findFacultyConflict = useCallback((facultyId, day, startTime, endTime, placedIsNstp = false) => {
    const entries = facultySchedules[facultyId];
    if (!entries) return null;
    // Combined NSTP: one instructor takes several first-year NSTP sections at the
    // same hour, so when the class being placed is NSTP, the teacher's other NSTP
    // classes are not a clash. Mirrors the server's combined-NSTP exception.
    const sameDay = entries.filter(e => e.day === day
      && !(placedIsNstp && isNstpLabel(e.subjectCode)));
    const overlap = sameDay.find(e => timesOverlap(startTime, endTime, e.startTime, e.endTime));
    if (overlap) return { ...overlap, kind: 'overlap' };
    if (PREP_GAP_MINUTES > 0) {
      const tooClose = sameDay.find(e => {
        const g = gapMinutes(startTime, endTime, e.startTime, e.endTime);
        return g >= 0 && g < PREP_GAP_MINUTES;
      });
      if (tooClose) return { ...tooClose, kind: 'gap' };
    }
    return null;
  }, [facultySchedules]);

  /** Re-pull every faculty schedule we've cached so the conflict preview stays
   *  in sync after schedules are created/updated/deleted. Without this the
   *  cache keeps a pre-save snapshot and stops warning about classes saved in
   *  this very session. */
  const refreshFacultySchedules = useCallback(async () => {
    const ids = Object.keys(facultySchedules);
    if (ids.length) await Promise.all(ids.map(id => loadFacultySchedule(id)));
  }, [facultySchedules, loadFacultySchedule]);

  /** Fetch (or refresh) how a room is used across every section/program, so the
   *  grid can tell that the room is already booked elsewhere. Mirrors
   *  loadFacultySchedule. The endpoint returns other programs' classes as
   *  booked-but-hidden, which still counts as the room being busy. */
  const loadRoomSchedule = useCallback(async (roomId) => {
    if (!roomId) return;
    try {
      const res = await roomAPI.getSchedule(roomId, {
        academicYear: filters.academicYear,
        semester: selectedSection?.semester || filters.semester,
      });
      const flat = (res.data.data?.classes || []).flatMap(c =>
        (c.timeSlots || []).map(slot => ({
          day: slot.day,
          startTime: slot.startTime,
          endTime: slot.endTime,
          subjectCode: c.subjectCode,
          sectionCode: c.sectionCode,
        }))
      );
      setRoomSchedules(prev => ({ ...prev, [roomId]: flat }));
    } catch (err) {
      console.error('Failed to load room schedule:', err);
    }
  }, [filters.academicYear, filters.semester, selectedSection?.semester]);

  /**
   * A booking for `roomId` that overlaps this slot and belongs to a DIFFERENT
   * section. The section's own classes legitimately fill its home room, so they
   * are not a clash (the grid's own occupancy check covers self-overlap).
   * Rooms have no preparation gap, so only true overlaps count.
   */
  const findRoomConflict = useCallback((roomId, day, startTime, endTime, ownSectionCode, placedIsNstp = false) => {
    const entries = roomSchedules[roomId];
    if (!entries) return null;
    const hit = entries.find(e => e.day === day
      && timesOverlap(startTime, endTime, e.startTime, e.endTime)
      && String(e.sectionCode || '') !== String(ownSectionCode || '')
      // Combined NSTP may share a venue across sections — not a clash.
      && !(placedIsNstp && isNstpLabel(e.subjectCode)));
    return hit ? { ...hit, kind: 'room' } : null;
  }, [roomSchedules]);

  const refreshRoomSchedules = useCallback(async () => {
    const ids = Object.keys(roomSchedules);
    if (ids.length) await Promise.all(ids.map(id => loadRoomSchedule(id)));
  }, [roomSchedules, loadRoomSchedule]);

  // ── Load data ──────────────────────────────────────────────────────────────
  // Also re-runs when the section changes, since the grid is scoped to it.
  useEffect(() => { loadData(); }, [filters, selectedSection?.sectionCode]);

  // Preload room usage for the rooms this section relies on — its home room and
  // any room its saved classes already use — so the grid can flag a room that
  // is booked by another section before you drop onto a green-looking cell.
  useEffect(() => {
    const ids = new Set();
    if (selectedSection?.room) ids.add(String(selectedSection.room));
    for (const s of savedSchedules) if (s.room) ids.add(String(s.room));
    ids.forEach(id => { if (!roomSchedules[id]) loadRoomSchedule(id); });
    // roomSchedules intentionally omitted: it's a cache guard, not a trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSection?.sectionCode, savedSchedules, loadRoomSchedule]);

  // The page supplies subjects/faculty/rooms and loads them asynchronously.
  // loadData copies them, but it doesn't re-run when those props arrive AFTER a
  // section is picked (they aren't in its deps), so the panel sat on
  // "No subjects found" until a manual refresh. Keep the local copies in step
  // with the props so the list fills as soon as the page has the data.
  useEffect(() => { if (propSubjects) setSubjects(propSubjects); }, [propSubjects]);
  useEffect(() => { if (propFaculty) setFaculty(propFaculty); }, [propFaculty]);
  useEffect(() => { if (propRooms) setRooms(propRooms); }, [propRooms]);

  // ── Keyboard shortcuts ─────────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (e) => {
      // Escape closes the faculty picker; undo/redo stay out of its way while
      // it is open, since the grid behind it isn't what's being edited.
      if (e.key === 'Escape' && pickerSubject) { setPickerSubject(null); return; }
      if (pickerSubject) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return; // a modal is open
      if (e.ctrlKey && e.key === 'z' && !e.shiftKey) { e.preventDefault(); handleUndo(); }
      if ((e.ctrlKey && e.key === 'y') || (e.ctrlKey && e.shiftKey && e.key === 'Z')) { e.preventDefault(); handleRedo(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [historyIndex, history, pickerSubject]);

  const loadData = async () => {
    try {
      setLoading(true);
      const params = {};
      if (filters.program) params.program = filters.program;
      if (filters.yearLevel) params.yearLevel = filters.yearLevel;
      if (filters.semester) params.semester = filters.semester;
      if (filters.academicYear) params.academicYear = filters.academicYear;
      if (filters.shift) params.shift = filters.shift;

      // Scope the grid to the section being built. Without this the builder
      // loaded every section of the year level, so the grid looked fully booked
      // with other sections' classes and refused drops.
      if (selectedSection?.sectionCode) params.sectionCode = selectedSection.sectionCode;

      // Fire the section's schedules and (when the page didn't supply them) the
      // reference data together, so the grid isn't waiting on one then the other.
      const facultyParams = {};
      if (filters.program) facultyParams.program = filters.program;
      const needRefs = !(propSubjects && propFaculty && propRooms);

      const [res, refs] = await Promise.all([
        scheduleAPI.getAll(params),
        needRefs
          ? Promise.all([subjectAPI.getAll(params), facultyAPI.getAll(facultyParams), roomAPI.getAll()])
          : Promise.resolve(null),
      ]);

      const saved = res.data.data || [];
      setSavedSchedules(saved);

      // Reflect the faculty already on saved classes in the sidebar, so a class
      // that's placed with an instructor shows it instead of "Assign faculty
      // first". Only fills gaps — an unsaved in-session pick is never clobbered.
      setSubjectFaculty(prev => {
        const next = { ...prev };
        for (const s of saved) {
          const subjId = s.subject?._id || s.subject;
          const facId = s.faculty?._id || s.faculty;
          if (subjId && facId && !next[String(subjId)]) next[String(subjId)] = String(facId);
        }
        return next;
      });
      // Remember names of saved faculty who aren't in this program's list (e.g.
      // borrowed from another department) so facultyName() can show them.
      setBorrowedNames(prev => {
        const next = { ...prev };
        for (const s of saved) {
          const facId = String(s.faculty?._id || s.faculty || '');
          const u = s.faculty?.user;
          if (facId && u && !next[facId]) {
            const name = `${u.firstName || ''} ${u.lastName || ''}`.trim();
            if (name) next[facId] = name;
          }
        }
        return next;
      });

      if (needRefs) {
        const [subRes, facRes, roomRes] = refs;
        setSubjects(subRes.data.data || []);
        setFaculty(facRes.data.data || []);
        setRooms(roomRes.data.data || []);
      } else {
        setSubjects(propSubjects);
        setFaculty(propFaculty);
        setRooms(propRooms);
      }

      // Re-fetch the conflict data for every faculty already pinned to a
      // subject. loadData runs on a section/filter change and after each save,
      // which are exactly the moments a cached faculty schedule goes stale -
      // without this, a class saved moments ago is missing from the preview and
      // a real clash shows green.
      const savedFacultyIds = saved.map(s => String(s.faculty?._id || s.faculty || '')).filter(Boolean);
      [...new Set([...Object.values(subjectFaculty).filter(Boolean), ...savedFacultyIds])]
        .forEach(id => loadFacultySchedule(id));
    } catch (err) {
      console.error('Load data error:', err);
      toast.error(err.response?.data?.message || 'Failed to load schedule data');
    } finally {
      setLoading(false);
    }
  };



  // ── History ────────────────────────────────────────────────────────────────
  // Seeded with the empty state so the FIRST action is undoable. Previously
  // historyIndex started at -1 and the first push set it to 0, while handleUndo
  // required index > 0 - so the first drop could never be undone.
  const MAX_HISTORY = 50;

  const pushHistory = (schedules) => {
    setHistory(prev => {
      const base = prev.length === 0 ? [[]] : prev;
      const truncated = base.slice(0, historyIndex + 1 || 1);
      const next = [...truncated, JSON.parse(JSON.stringify(schedules))];
      // Bound it: this deep-clones on every drop and used to grow without limit
      const trimmed = next.length > MAX_HISTORY ? next.slice(next.length - MAX_HISTORY) : next;
      setHistoryIndex(trimmed.length - 1);
      return trimmed;
    });
  };

  const handleUndo = () => {
    if (historyIndex > 0) {
      setPendingSchedules(JSON.parse(JSON.stringify(history[historyIndex - 1])));
      setHistoryIndex(historyIndex - 1);
    } else toast('Nothing to undo');
  };

  const handleRedo = () => {
    if (historyIndex < history.length - 1) {
      setPendingSchedules(JSON.parse(JSON.stringify(history[historyIndex + 1])));
      setHistoryIndex(historyIndex + 1);
    } else toast('Nothing to redo');
  };

  // ── Drag ───────────────────────────────────────────────────────────────────

  /**
   * Replace the browser's default drag ghost with a compact chip.
   *
   * The default is a screenshot of the whole source element, which for a
   * sidebar card is a tall block of subject name, hours and the faculty button -
   * it covers the very cells you are aiming at.
   */
  const setDragChip = (e, label, hours) => {
    const chip = document.createElement('div');
    chip.textContent = hours ? `${label} · ${hours}h` : label;
    chip.style.cssText = [
      'position:fixed', 'top:-1000px', 'left:-1000px',
      'padding:6px 12px', 'border-radius:9999px',
      'background:#111827', 'color:#ffffff',
      'font:600 12px/1.2 system-ui,-apple-system,sans-serif',
      'box-shadow:0 8px 20px rgba(0,0,0,.25)', 'white-space:nowrap',
    ].join(';');
    document.body.appendChild(chip);
    // The browser snapshots this synchronously, so it can be removed right after.
    e.dataTransfer.setDragImage(chip, 14, 16);
    setTimeout(() => chip.remove(), 0);
  };

  const handleSubjectDragStart = (e, subject) => {
    e.dataTransfer.effectAllowed = 'copy';
    // Mark the payload so a cell can tell a subject drag from a card move
    e.dataTransfer.setData('kind', 'subject');

    // Default each drop to 1 hour (the shortest block). The manager can bump it
    // to 2h/3h, which then sticks until they release back to auto. Previously it
    // auto-suggested the subject's whole remaining hours, which surprised people
    // by defaulting to 2h/3h.
    const hours = durationTouchedRef.current ? selectedHours : 1;

    if (!durationTouchedRef.current) setSelectedHours(1);

    // The room this subject would land in (the section's home room, by the
    // policy that every subject of a section uses that one room). Load its usage
    // so the hover can warn if it's taken by another section.
    const dropRoomId = defaultRoomFor(subject).roomId;
    if (dropRoomId && !roomSchedules[dropRoomId]) loadRoomSchedule(dropRoomId);

    setDrag({
      kind: 'subject',
      subject,
      facultyId: subjectFaculty[String(subject._id)] || null,
      roomId: dropRoomId,
    });
    setDragChip(e, subject.subjectCode, hours);
  };

  /** Begin moving a card already on the grid (pending or saved). */
  const handleCardDragStart = (e, { kind, id, hours, facultyId, roomId, code }) => {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('kind', kind);
    e.dataTransfer.setData(kind === 'pending' ? 'pendingId' : 'scheduleId', String(id));
    // The room this card uses: load its usage so the hover can warn if the new
    // slot is already taken in that room by another section. Without this, a
    // card move skipped the room check and a green-looking slot failed on save.
    if (roomId && !roomSchedules[String(roomId)]) loadRoomSchedule(String(roomId));
    setDrag({ kind, id: String(id), hours, facultyId: facultyId || null, roomId: roomId ? String(roomId) : null, code });
    setDragChip(e, code || 'Class', hours);
  };

  const handleDragEnd = () => {
    setDrag(null);
    setHover(null);
  };

  // ── Duration ───────────────────────────────────────────────────────────────
  /**
   * Grow or shrink a placed card by whole hours.
   *
   * Reuses resolveRange, so extending is blocked by exactly the same rules as
   * dropping: lunch, end of day, and any occupied cell.
   *
   * @param {object} ps    the pending card
   * @param {number} delta +1 or -1 hours
   */
  const changeDuration = (ps, delta) => {
    const slot = ps.timeSlots?.[0];
    if (!slot) return;

    const current = getDurationHours(ps);
    const target = current + delta;

    if (target < 1) return;

    // Don't let extending push the course past its weekly hours. `scheduledHours
    // BySubject` already counts this card, so the new total is simply +delta.
    if (delta > 0) {
      const sd = ps.subjectData || {};
      const required = (Number(sd.lectureHours) || 0) + (Number(sd.labHours) || 0) || Number(sd.units) || 0;
      const placed = scheduledHoursBySubject.get(String(ps.subject)) || 0;
      if (required > 0 && placed + delta > required) {
        // Shared id: spamming the + button replaces this toast instead of
        // stacking a new one each press.
        toast.error(`${sd.subjectCode || 'This course'} needs ${required}h a week and already has ${placed}h placed — can’t add more.`, { id: 'course-hours-limit' });
        return;
      }
    }

    const slotIndex = TIME_SLOTS.findIndex(t => t.time.split('-')[0] === slot.startTime);
    if (slotIndex === -1) return;

    const range = resolveRange(slot.day, slotIndex, target, { kind: 'pending', id: ps.tempId },
      { id: ps.subject, code: ps.subjectData?.subjectCode });
    if (!range.ok) {
      toast.error(range.reason);
      return;
    }

    const next = pendingSchedules.map(p =>
      String(p.tempId) === String(ps.tempId)
        ? { ...p, timeSlots: [{ day: slot.day, startTime: range.startTime, endTime: range.endTime }] }
        : p
    );
    setPendingSchedules(next);
    pushHistory(next);
  };

  const handleDragOver = (e) => {
    e.preventDefault();
    // Show the "no entry" cursor when the drop would be refused, instead of
    // inviting a drop that only fails once released.
    e.dataTransfer.dropEffect = hover && !hover.ok
      ? 'none'
      : drag?.kind === 'subject' ? 'copy' : 'move';
  };

  const handleDragEnter = (e, day, slotIndex) => {
    e.preventDefault();
    if (!drag) return;

    const hours = dragHours;

    // Cells the placement would cover. Computed independently of validity so a
    // refused range still lights up across its whole span.
    const cells = [];
    for (let i = 0; i < hours; i++) {
      const t = TIME_SLOTS[slotIndex + i];
      if (t && !t.isLunch) cells.push(`${day}-${t.time}`);
    }

    // A card being moved must not collide with the spot it currently occupies.
    const ignore = drag.kind === 'subject' ? null : { kind: drag.kind, id: drag.id };
    const subjectKey = drag.kind === 'subject'
      ? { id: drag.subject?._id, code: drag.subject?.subjectCode }
      : { id: null, code: drag.code };
    const range = resolveRange(day, slotIndex, hours, ignore, subjectKey);

    if (!range.ok) {
      setHover({ day, cells, ok: false, reason: range.reason });
      return;
    }

    // Is this instructor already teaching elsewhere at this time? Only
    // answerable once a faculty is attached to whatever is being dragged.
    // NSTP is combined, so another NSTP class on the same teacher/room is fine.
    const draggedIsNstp = isNstpLabel(drag.subject?.subjectCode || drag.code, drag.subject?.subjectName);
    const hit = drag.facultyId
      ? findFacultyConflict(drag.facultyId, day, range.startTime, range.endTime, draggedIsNstp)
      : null;
    // Is the room this would use already booked by another section? (Only check
    // when the instructor isn't already the reason, so we show one clear cause.)
    const roomHit = (!hit && drag.roomId)
      ? findRoomConflict(drag.roomId, day, range.startTime, range.endTime, selectedSection?.sectionCode, draggedIsNstp)
      : null;
    const clash = hit || roomHit;

    setHover({
      day,
      cells,
      ok: true,
      hours,
      conflict: clash ? { startTime: range.startTime, endTime: range.endTime, with: clash } : null,
    });
  };

  const handleDrop = async (e, day, slotIndex) => {
    e.preventDefault();
    setHover(null);

    // Check what kind of item is being dropped
    const kind = e.dataTransfer.getData('kind');
    
    // Dropping a pending schedule card onto a grid cell MOVES it.
    const pendingId = e.dataTransfer.getData('pendingId');
    if (pendingId && kind === 'pending') {
      movePending(pendingId, day, slotIndex);
      return;
    }

    // Dropping a saved schedule card onto a grid cell MOVES it.
    const scheduleId = e.dataTransfer.getData('scheduleId');
    if (scheduleId && kind === 'saved') {
      moveSavedSchedule(scheduleId, day, slotIndex);
      return;
    }

    if (!draggedSubject) return;
    
    if (!filters.program || !filters.yearLevel || !filters.semester) {
      // More specific message for missing section
      if (filters.program && (!filters.yearLevel || !filters.shift)) {
        toast.error('Please select a section first from the dropdown above');
      } else {
        toast.error('Select Program, Year Level and Semester first');
      }
      return;
    }

    const startSlot = TIME_SLOTS[slotIndex];
    if (!startSlot || startSlot.isLunch) {
      toast.error('Cannot drop on lunch break');
      return;
    }

    const range = resolveRange(day, slotIndex, selectedHours, null,
      { id: draggedSubject._id, code: draggedSubject.subjectCode });
    if (!range.ok) {
      toast.error(range.reason);
      return;
    }
    const { startTime, endTime } = range;

    // Keep the course within its weekly hours: a block that would push the
    // subject's placed total past lecture+lab hours is refused, so you can't
    // over-allocate (e.g. two 3h blocks on a 5h course).
    const reqHrs = (Number(draggedSubject.lectureHours) || 0) + (Number(draggedSubject.labHours) || 0) || Number(draggedSubject.units) || 0;
    if (reqHrs > 0) {
      const placed = scheduledHoursBySubject.get(String(draggedSubject._id)) || 0;
      if (placed + selectedHours > reqHrs) {
        const left = Math.max(0, reqHrs - placed);
        toast.error(
          `${draggedSubject.subjectCode} needs ${reqHrs}h a week${placed ? ` and already has ${placed}h placed` : ''}` +
          (left > 0 ? ` — only ${left}h left, so a ${selectedHours}h block won’t fit.` : ' — it’s already fully placed.'),
          { id: 'course-hours-limit' }
        );
        return;
      }
    }

    const assignedFacultyId = subjectFaculty[String(draggedSubject._id)] || null;
    // NSTP is a combined class, so its teacher/room may be shared with another
    // NSTP section — not a conflict.
    const draggedIsNstp = isNstpLabel(draggedSubject.subjectCode, draggedSubject.subjectName);

    // Enforce the cross-section instructor conflict that the grid only
    // previewed (the orange cell) until now. Soft block: a manager may
    // legitimately double-book one instructor across sections (e.g. a
    // combined/NSTP class), so warn and let them confirm rather than refuse.
    const facultyHit = assignedFacultyId
      ? findFacultyConflict(assignedFacultyId, day, startTime, endTime, draggedIsNstp)
      : null;
    if (facultyHit) {
      const who = facultyName(assignedFacultyId) || 'This instructor';
      const where = `${facultyHit.subjectCode || 'a class'} (${facultyHit.sectionCode || '—'}) on ${day} ${facultyHit.startTime}–${facultyHit.endTime}`;
      const proceed = await confirm({
        title: facultyHit.kind === 'gap' ? 'Not enough time to prepare' : 'Instructor already busy',
        message: facultyHit.kind === 'gap'
          ? `${who} teaches ${where}. Teachers need an hour between classes, so this slot is too close. `
            + 'Schedule them here anyway?'
          : `${who} already teaches ${where}. `
            + 'Schedule them here anyway? Only do this for a combined class.',
        confirmText: 'Schedule anyway',
        cancelText: 'Pick another slot',
      });
      if (!proceed) return;
    }

    const { roomId: defaultRoomId, room: defaultRoom } = defaultRoomFor(draggedSubject);

    // The room this section uses may already be booked by another section at
    // this time. The server refuses that on save, so warn before adding rather
    // than letting a green-looking cell fail later.
    const roomHit = defaultRoomId
      ? findRoomConflict(defaultRoomId, day, startTime, endTime, selectedSection?.sectionCode, draggedIsNstp)
      : null;
    if (roomHit) {
      const roomName = defaultRoom ? (defaultRoom.roomCode || defaultRoom.roomNumber) : 'That room';
      const proceed = await confirm({
        title: 'Room already in use',
        message: `${roomName} is already booked by ${roomHit.sectionCode || 'another section'} on ${day} ${roomHit.startTime}–${roomHit.endTime}. `
          + 'Saving will be refused unless you free the room or change the time. Add it anyway?',
        confirmText: 'Add anyway',
        cancelText: 'Pick another slot',
      });
      if (!proceed) return;
    }

    const newSchedule = {
      tempId: nextTempId(),
      subject: draggedSubject._id,
      subjectData: draggedSubject,
      faculty: assignedFacultyId,
      room: defaultRoomId,
      program: filters.program,
      yearLevel: selectedSection?.yearLevel || filters.yearLevel,
      section: selectedSection?.sectionLetter || 'A',
      sectionCode: selectedSection?.sectionCode || null,
      shift: selectedSection?.shift || filters.shift || 'Day',
      semester: selectedSection?.semester || filters.semester,
      academicYear: filters.academicYear,
      // No `type` key: the Schedule.timeSlots sub-schema has no such field, so
      // Mongoose silently strips it.
      timeSlots: [{ day, startTime, endTime }],
      maxStudents: selectedSection?.maxStudents || 40,
      isPublished: false,
    };

    const next = [...pendingSchedules, newSchedule];
    setPendingSchedules(next);
    pushHistory(next);
    const roomLabel = defaultRoom ? (defaultRoom.roomCode || defaultRoom.roomNumber) : null;
    const missing = [!assignedFacultyId && 'faculty', !defaultRoomId && 'room'].filter(Boolean);
    toast.success(
      `Added ${draggedSubject.subjectCode} (${selectedHours}h)` +
        (roomLabel ? ` in ${roomLabel}` : '') +
        (missing.length ? ` — assign ${missing.join(' & ')}` : ' — ready to save')
    );
  };

  const defaultRoomFor = (subject) =>
    pickDefaultRoom({ subject, section: selectedSection, rooms, schedules: savedSchedules });

  // Every class of a section with an active home room is held there
  const homeRoomId = (() => {
    const home = selectedSection?.room && rooms.find((r) => String(r._id) === String(selectedSection.room));
    return home && home.isActive !== false ? String(home._id) : null;
  })();

  const removePending = (tempId) => {
    // Compare as strings: temp ids are now strings, and dataTransfer values
    // always arrive as strings.
    const next = pendingSchedules.filter(s => String(s.tempId) !== String(tempId));
    setPendingSchedules(next);
    pushHistory(next);
  };

  const updatePending = (tempId, field, value) => {
    setPendingSchedules(prev => prev.map(s => {
      if (s.tempId === tempId) {
        const updated = { ...s, [field]: value };
        // Also update editingSchedule if it's the same schedule
        if (editingSchedule?.tempId === tempId) {
          setEditingSchedule(updated);
        }
        return updated;
      }
      return s;
    }));
  };

  const updateSaved = (scheduleId, field, value) => {
    // Update the editingSavedSchedule state
    if (editingSavedSchedule?._id === scheduleId) {
      setEditingSavedSchedule(prev => ({ ...prev, [field]: value }));
    }
  };

  const handleEditSavedSchedule = (schedule) => {
    // Convert saved schedule to editable format
    const editable = {
      ...schedule,
      subject: schedule.subject?._id || schedule.subject,
      subjectData: schedule.subject,
      faculty: schedule.faculty?._id || schedule.faculty,
      room: schedule.room?._id || schedule.room,
    };
    setEditingSavedSchedule(editable);
  };

  // ── Save ───────────────────────────────────────────────────────────────────
  // Fast lookup: which pending card (tempId) has a save conflict, and its reason.
  const saveErrorByTemp = useMemo(
    () => Object.fromEntries(saveErrors.map((e) => [String(e.tempId), e])),
    [saveErrors]
  );
  // Any edit to the pending layout (move, resize, add, remove) may have resolved
  // a conflict, so the previous save errors no longer describe the grid — drop
  // them. A failed save does not touch pendingSchedules, so its errors survive.
  useEffect(() => { setSaveErrors([]); }, [pendingSchedules]);

  // ── Leave guard ────────────────────────────────────────────────────────────
  // Unsaved cards are easy to lose by refreshing, closing the tab, or clicking
  // away to another page (Rooms, Faculty…). Warn before a refresh/close with the
  // browser's native dialog, and before an in-app link navigation with our own
  // confirm — unless nothing is pending.
  const unsavedRef = useRef({ has: false, count: 0 });
  useEffect(() => {
    unsavedRef.current = { has: pendingSchedules.length > 0, count: pendingSchedules.length };
  }, [pendingSchedules]);

  useEffect(() => {
    const onBeforeUnload = (e) => {
      if (!unsavedRef.current.has) return undefined;
      e.preventDefault();
      e.returnValue = ''; // Chrome shows its native "Leave site?" only if this is set
      return '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  useEffect(() => {
    // Catch clicks on in-app links (the sidebar, the "Schedules" back link…)
    // in the capture phase and stop React Router before it navigates, so we can
    // ask first and only leave if they confirm.
    const onCapture = (e) => {
      if (!unsavedRef.current.has) return;
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = e.target.closest && e.target.closest('a[href]');
      if (!a || a.target === '_blank') return;
      const href = a.getAttribute('href');
      if (!href || !href.startsWith('/')) return; // internal SPA routes only
      if (href === window.location.pathname + window.location.search) return; // same page
      e.preventDefault();
      e.stopPropagation();
      const count = unsavedRef.current.count;
      confirm({
        title: 'Leave the schedule builder?',
        message: `You have ${count} unsaved card${count === 1 ? '' : 's'}. They’ll be lost if you leave the builder without saving.`,
        confirmText: 'Leave without saving',
        cancelText: 'Stay here',
        type: 'danger',
      }).then((ok) => {
        if (ok) {
          unsavedRef.current.has = false; // don't re-prompt on the navigation we're about to do
          navigate(href);
        }
      });
    };
    document.addEventListener('click', onCapture, true);
    return () => document.removeEventListener('click', onCapture, true);
  }, [confirm, navigate]);

  const handleSaveAll = async () => {
    if (!pendingSchedules.length) return;
    const invalid = pendingSchedules.filter(s => !s.faculty || !s.room);
    if (invalid.length) {
      toast.error(`${invalid.length} schedule(s) still missing faculty or room`);
      return;
    }
    setSaving(true);
    try {
      // One bulk request instead of a sequential loop of creates.
      // The old loop aborted on the first failure with earlier rows already
      // persisted but still in the pending list, so pressing Save All again
      // duplicated them and double-counted faculty load. The bulk endpoint
      // validates everything first and writes all-or-nothing.
      const res = await scheduleAPI.bulkCreate(
        pendingSchedules.map(p => ({
          subject: p.subject,
          subjectCode: p.subjectData?.subjectCode,
          faculty: p.faculty,
          room: p.room,
          program: p.program,
          yearLevel: p.yearLevel,
          section: p.section,
          sectionCode: p.sectionCode,
          shift: p.shift,
          semester: p.semester,
          academicYear: p.academicYear,
          timeSlots: p.timeSlots,
          maxStudents: p.maxStudents,
        }))
      );

      toast.success(res.data.message || `Saved ${pendingSchedules.length} schedule(s)`);
      setSaveErrors([]);
      setPendingSchedules([]);
      setHistory([]);
      setHistoryIndex(-1);
      await loadData();
      await refreshFacultySchedules();
      await refreshRoomSchedules();
      onAssignmentChange?.();
    } catch (err) {
      const data = err.response?.data;
      // Pin each conflict to the pending card it came from (by its request
      // index), so the grid can flag that exact class and a panel can explain
      // what clashed — far clearer than a one-off toast. Nothing was written, so
      // the pending list is deliberately left intact for the user to fix.
      if (data?.errors?.length) {
        const mapped = data.errors.map((e) => {
          const card = typeof e.index === 'number' ? pendingSchedules[e.index] : null;
          const slot = card?.timeSlots?.[0];
          return {
            tempId: card?.tempId ?? null,
            code: card?.subjectData?.subjectCode || e.subject || 'Class',
            when: slot ? `${slot.day} ${slot.startTime}–${slot.endTime}` : '',
            error: e.error || 'Schedule conflict',
          };
        });
        setSaveErrors(mapped);
        toast.error(`${data.errors.length} class${data.errors.length === 1 ? '' : 'es'} couldn’t be saved — see the details on the grid`);
      } else {
        setSaveErrors([]);
        toast.error(data?.message || 'Failed to save schedules');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSaveOne = async (schedule) => {
    if (!schedule.faculty || !schedule.room) {
      toast.error('Assign faculty and room before saving');
      return;
    }
    setSaving(true);
    try {
      await scheduleAPI.create({
        subject: schedule.subject,
        faculty: schedule.faculty,
        room: schedule.room,
        program: schedule.program,
        yearLevel: schedule.yearLevel,
        section: schedule.section,
        sectionCode: schedule.sectionCode,
        shift: schedule.shift,
        semester: schedule.semester,
        academicYear: schedule.academicYear,
        timeSlots: schedule.timeSlots,
        maxStudents: schedule.maxStudents,
        isPublished: schedule.isPublished,
      });
      toast.success('Schedule saved');
      removePending(schedule.tempId);
      setEditingSchedule(null);
      await loadData();
      await refreshFacultySchedules();
      await refreshRoomSchedules();
      onAssignmentChange?.();
    } catch (err) {
      toast.error(conflictReason(err, 'Failed to save'));
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateSaved = async (schedule) => {
    if (!schedule.faculty || !schedule.room) {
      toast.error('Faculty and room are required');
      return;
    }
    setSaving(true);
    try {
      const updateData = {
        faculty: schedule.faculty,
        room: schedule.room,
        timeSlots: schedule.timeSlots,
        maxStudents: schedule.maxStudents,
      };
      
      await scheduleAPI.update(schedule._id, updateData);
      toast.success('Schedule updated');
      setEditingSavedSchedule(null);

      // No artificial delay: the update response is already committed, so
      // refetching immediately returns the new values.
      await loadData();
      await refreshFacultySchedules();
      await refreshRoomSchedules();
      onAssignmentChange?.();
    } catch (err) {
      console.error('Update error:', err);
      toast.error(conflictReason(err, 'Failed to update schedule'));
    } finally {
      setSaving(false);
    }
  };

  // Confirmed in EditScheduleModal before this runs
  const handleDeleteSaved = async (scheduleId) => {
    setSaving(true);
    try {
      await scheduleAPI.delete(scheduleId);
      toast.success('Schedule deleted');
      setEditingSavedSchedule(null);
      await loadData();
      await refreshFacultySchedules();
      await refreshRoomSchedules();
      onAssignmentChange?.();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to delete schedule');
    } finally {
      setSaving(false);
    }
  };

  // ── Helpers ────────────────────────────────────────────────────────────────
  // All three read the precomputed occupancy map instead of rescanning every
  // schedule per cell, which is what made dragging stutter.

  /** Saved schedules that START in this cell. */
  const getCellSchedules = useCallback((day, slot) => {
    const hhmm = slot.time.split('-')[0];
    return entriesAt(day, hhmm)
      .filter(e => e.kind === 'saved' && e.isStart)
      .map(e => ({ ...e.schedule, _slot: e.slot }));
  }, [entriesAt]);

  /** Pending cards that START in this cell. */
  const getPendingForCell = useCallback((day, slot) => {
    const hhmm = slot.time.split('-')[0];
    return entriesAt(day, hhmm)
      .filter(e => e.kind === 'pending' && e.isStart)
      .map(e => e.pending);
  }, [entriesAt]);

  /** Cell is covered by a class that started earlier, so it has no own <td>. */
  const isMiddleCell = useCallback((day, slot) => {
    const hhmm = slot.time.split('-')[0];
    const entries = entriesAt(day, hhmm);
    return entries.length > 0 && entries.every(e => !e.isStart);
  }, [entriesAt]);

  const getDurationHours = (ps) => {
    const slot = ps?.timeSlots?.[0];
    if (!slot) return 1;
    const [sh, sm] = String(slot.startTime).split(':').map(Number);
    const [eh, em] = String(slot.endTime).split(':').map(Number);
    if ([sh, sm, eh, em].some(Number.isNaN)) return 1;
    return Math.max(1, Math.ceil(((eh * 60 + em) - (sh * 60 + sm)) / 60));
  };

  /** Duration of the slot that actually renders in this cell. */
  const slotDuration = (slot) => {
    if (!slot) return 1;
    const [sh, sm] = String(slot.startTime).split(':').map(Number);
    const [eh, em] = String(slot.endTime).split(':').map(Number);
    if ([sh, sm, eh, em].some(Number.isNaN)) return 1;
    return Math.max(1, Math.ceil(((eh * 60 + em) - (sh * 60 + sm)) / 60));
  };

  // Hours each teacher already carries from UNSAVED cards on the grid, keyed by
  // faculty id. Passed to the faculty picker so its load is live — a draft that
  // uses a teacher raises their hours there before it is ever saved.
  const pendingHoursByFaculty = useMemo(() => {
    const hoursOf = (s) => {
      if (!s) return 0;
      const [sh, sm] = String(s.startTime).split(':').map(Number);
      const [eh, em] = String(s.endTime).split(':').map(Number);
      if ([sh, sm, eh, em].some(Number.isNaN)) return 1;
      return Math.max(1, Math.ceil(((eh * 60 + em) - (sh * 60 + sm)) / 60));
    };
    const m = {};
    for (const ps of pendingSchedules) {
      const fid = typeof ps.faculty === 'object' ? ps.faculty?._id : ps.faculty;
      if (!fid) continue;
      const total = (ps.timeSlots || []).reduce((n, s) => n + hoursOf(s), 0);
      m[String(fid)] = (m[String(fid)] || 0) + total;
    }
    return m;
  }, [pendingSchedules]);

  const pendingCount = pendingSchedules.length;
  const readyCount = useMemo(
    () => pendingSchedules.filter(s => s.faculty && s.room).length,
    [pendingSchedules]
  );
  const filteredSubjects = useMemo(() => {
    // Read the page's live subjects prop directly: the local `subjects` copy
    // can lag one render behind an async load, which left the panel empty
    // until a manual refresh. Falls back to the local list in standalone use.
    let filtered = propSubjects || subjects;

    // Filter by section's program and year level if a section is selected
    if (selectedSection) {
      filtered = filtered.filter(s => {
        const matchesProgram = s.program === selectedSection.program;
        const matchesYear = s.yearLevel === selectedSection.yearLevel;
        const matchesSemester = s.semester === selectedSection.semester;
        return matchesProgram && matchesYear && matchesSemester;
      });
    } else if (filters.program || filters.yearLevel) {
      // Fallback to filters if no section selected
      filtered = filtered.filter(s => {
        if (filters.program && s.program !== filters.program) return false;
        if (filters.yearLevel && s.yearLevel !== filters.yearLevel) return false;
        return true;
      });
    }
    
    // Apply search filter
    const q = subjectSearch.trim().toLowerCase();
    if (q) {
      filtered = filtered.filter(s =>
        `${s.subjectCode} ${s.subjectName}`.toLowerCase().includes(q)
      );
    }
    
    return filtered;
  }, [propSubjects, subjects, subjectSearch, selectedSection, filters.program, filters.yearLevel]);

  /** How many hours of each subject are already placed (saved + pending). */
  const scheduledHoursBySubject = useMemo(() => {
    const totals = new Map();

    const add = (subjectId, hours) => {
      if (!subjectId) return;
      const key = String(subjectId);
      totals.set(key, (totals.get(key) || 0) + hours);
    };

    savedSchedules.forEach(s => {
      (s.timeSlots || []).forEach(slot => add(s.subject?._id || s.subject, slotDuration(slot)));
    });
    pendingSchedules.forEach(p => {
      (p.timeSlots || []).forEach(slot => add(p.subject, slotDuration(slot)));
    });

    return totals;
  }, [savedSchedules, pendingSchedules]);

  /** Section progress for the toolbar: subjects fully placed, hours to go. */
  const progress = useMemo(() => {
    const list = subjects.filter(s => (selectedSection
      ? s.program === selectedSection.program && s.yearLevel === selectedSection.yearLevel
        && s.semester === selectedSection.semester
      : (!filters.program || s.program === filters.program)
        && (!filters.yearLevel || s.yearLevel === filters.yearLevel)));
    let done = 0;
    let left = 0;
    list.forEach(s => {
      const need = (s.lectureHours || 0) + (s.labHours || 0) || s.units || 0;
      const have = scheduledHoursBySubject.get(String(s._id)) || 0;
      if (need > 0 && have >= need) done += 1;
      left += Math.max(0, need - have);
    });
    return { total: list.length, done, left };
  }, [subjects, selectedSection, filters.program, filters.yearLevel, scheduledHoursBySubject]);

  /** Switch section from the toolbar; unsaved cards belong to the old one. */
  const switchSection = async (id) => {
    if (!onSelectSection || !id || id === String(selectedSection?._id)) return;
    if (pendingSchedules.length && !(await confirm({
      title: 'Switch section?',
      message: `${pendingSchedules.length} unsaved card${pendingSchedules.length === 1 ? '' : 's'} for ${selectedSection?.sectionCode} will be discarded.`,
      confirmText: 'Discard and switch',
      cancelText: 'Stay here',
    }))) return;
    setPendingSchedules([]);
    setHistory([]);
    setHistoryIndex(-1);
    onSelectSection(id);
  };

  // Hour rows fill the screen in full-screen mode (header and lunch row aside)
  const teachingRows = TIME_SLOTS.filter(t => !t.isLunch).length || 1;
  const rowH = fullscreen && gridHeight
    ? Math.max(ROW_H, Math.floor((gridHeight - 44 - (TIME_SLOTS.length - teachingRows) * 30) / teachingRows))
    : ROW_H;

  // ── AI assistant ───────────────────────────────────────────────────────────
  // Latest unsaved cards, so several suggestions added in one go build on each
  // other instead of each starting from the same stale list.
  const pendingRef = useRef(pendingSchedules);
  pendingRef.current = pendingSchedules;

  const idOf = (v) => (v && typeof v === 'object' ? v._id : v) || null;
  const roomLabelOf = (v) => {
    if (!v) return '';
    const r = typeof v === 'object' ? v : rooms.find(x => String(x._id) === String(v));
    return r?.roomCode || r?.roomNumber || '';
  };

  /** Solver suggestions for the subjects not on the grid yet. */
  const askForSuggestions = async () => {
    if (!selectedSection) throw new Error('Choose a section first.');
    const res = await scheduleAPI.builderSuggest({
      academicYear: filters.academicYear,
      semester: selectedSection.semester || filters.semester,
      program: selectedSection.program || filters.program,
      yearLevel: selectedSection.yearLevel || filters.yearLevel,
      section: selectedSection.sectionLetter,
      sectionCode: selectedSection.sectionCode,
      shift: selectedSection.shift || filters.shift || 'Day',
      pending: pendingRef.current.map(p => ({
        subject: idOf(p.subject), faculty: idOf(p.faculty), room: idOf(p.room), timeSlots: p.timeSlots,
      })),
    });
    return { ...(res.data.data || {}), message: res.data.message };
  };

  /** Question for B-LO, with what's on the grid as context; streams the answer. */
  const askAssistant = async (question, onChunk, onEvent, signal) => {
    const placed = [
      ...savedSchedules.flatMap(s => (s.timeSlots || []).map(t => ({
        code: s.subject?.subjectCode, day: t.day, start: t.startTime, end: t.endTime,
        faculty: s.faculty?.user ? `${s.faculty.user.firstName} ${s.faculty.user.lastName}` : '',
        room: s.roomLabel || '', saved: true,
      }))),
      ...pendingRef.current.flatMap(p => (p.timeSlots || []).map(t => ({
        code: p.subjectData?.subjectCode, day: t.day, start: t.startTime, end: t.endTime,
        faculty: facultyName(idOf(p.faculty)), room: roomLabelOf(p.room), saved: false,
      }))),
    ];
    const remaining = subjects
      .filter(sub => (selectedSection
        ? sub.program === selectedSection.program && sub.yearLevel === selectedSection.yearLevel && sub.semester === selectedSection.semester
        : true))
      .map(sub => {
        const need = (sub.lectureHours || 0) + (sub.labHours || 0) || sub.units || 0;
        const have = scheduledHoursBySubject.get(String(sub._id)) || 0;
        return {
          code: sub.subjectCode, name: sub.subjectName, hoursLeft: Math.max(0, need - have),
          faculty: facultyName(subjectFaculty[sub._id]),
        };
      })
      .filter(r => r.hoursLeft > 0);

    return streamChat('/schedules/builder-assistant/stream', {
      question,
      state: {
        section: selectedSection ? {
          _id: selectedSection._id,
          sectionCode: selectedSection.sectionCode, program: selectedSection.program,
          yearLevel: selectedSection.yearLevel, semester: selectedSection.semester,
          academicYear: filters.academicYear, shift: selectedSection.shift,
        } : {},
        placed,
        remaining,
      },
    }, { onChunk, onEvent, signal });
  };

  /** Add one suggested class as unsaved cards (one per meeting). */
  const addSuggestion = (suggestion, facultyId) => {
    const subject = subjects.find(x => String(x._id) === String(suggestion.subject));
    if (!subject) { toast.error('That course isn’t in this section’s list'); return 0; }

    const cards = [];
    const skipped = [];
    for (const t of suggestion.timeSlots || []) {
      const slotIndex = TIME_SLOTS.findIndex(x => x.time.startsWith(`${t.startTime}-`));
      const hours = slotDuration(t);
      const range = slotIndex >= 0
        ? resolveRange(t.day, slotIndex, hours, null, { id: subject._id, code: subject.subjectCode })
        : { ok: false, reason: `${t.startTime} isn’t on this shift’s grid` };
      if (!range.ok) { skipped.push(`${t.day.slice(0, 3)} ${t.startTime}: ${range.reason}`); continue; }
      cards.push({
        tempId: nextTempId(),
        subject: subject._id,
        subjectData: subject,
        faculty: facultyId || suggestion.faculty || null,
        room: suggestion.room || defaultRoomFor(subject).roomId || null,
        program: filters.program,
        yearLevel: selectedSection?.yearLevel || filters.yearLevel,
        section: selectedSection?.sectionLetter || 'A',
        sectionCode: selectedSection?.sectionCode || null,
        shift: selectedSection?.shift || filters.shift || 'Day',
        semester: selectedSection?.semester || filters.semester,
        academicYear: filters.academicYear,
        timeSlots: [{ day: t.day, startTime: range.startTime, endTime: range.endTime }],
        maxStudents: selectedSection?.maxStudents || 40,
        isPublished: false,
      });
    }
    if (cards.length) {
      const next = [...pendingRef.current, ...cards];
      pendingRef.current = next;
      setPendingSchedules(next);
      pushHistory(next);
      if (facultyId) setSubjectFaculty(prev => ({ ...prev, [subject._id]: facultyId }));
      toast.success(`${subject.subjectCode} added. Review it, then Save All`);
    }
    if (skipped.length) toast.error(`Skipped ${skipped.length} meeting${skipped.length === 1 ? '' : 's'}: ${skipped[0]}`);
    return cards.length;
  };

  // ── Loading ────────────────────────────────────────────────────────────────
  if (loading && !subjects.length) {
    return (
      <div className="flex items-center justify-center py-24">
        <div className="text-center">
          <div className="w-12 h-12 border-4 border-blue-600 border-t-transparent rounded-full animate-spin mx-auto mb-3" />
          <p className="text-gray-500 dark:text-gray-400">Loading schedule builder...</p>
        </div>
      </div>
    );
  }

  return (
    <div
      className={fullscreen ? 'flex h-full min-h-0 flex-col gap-3' : 'space-y-4'}
    >

      {/* ── Top action bar ── */}
      <div className={`bg-white dark:bg-gray-800 rounded-2xl border border-gray-200 dark:border-gray-700 shadow-sm ${fullscreen ? 'flex-shrink-0 px-4 py-2.5' : 'px-5 py-4'}`}>
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className={`font-bold text-gray-900 dark:text-white ${fullscreen ? 'text-base' : 'text-lg'}`}>Schedule Builder</h2>
              {/* Switch section without leaving the builder */}
              {onSelectSection && sectionOptions.length > 1 && (
                <select
                  value={selectedSection?._id || ''}
                  onChange={e => switchSection(e.target.value)}
                  aria-label="Section being built"
                  className="rounded-lg border border-gray-300 bg-white px-2 py-1 text-xs font-semibold text-gray-800 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100"
                >
                  {sectionOptions.map(sec => (
                    <option key={sec._id} value={sec._id}>
                      {sec.sectionCode} · Y{sec.yearLevel} · Sem {sec.semester} · {sec.shift}
                    </option>
                  ))}
                </select>
              )}
              {progress.total > 0 && (
                <span
                  className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-semibold ${
                    progress.done === progress.total
                      ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200'
                      : 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200'
                  }`}
                  title="Courses with all their weekly hours placed (saved or pending)"
                >
                  {progress.done === progress.total && <CheckCircle className="h-3.5 w-3.5" />}
                  {progress.done}/{progress.total} courses placed
                  {progress.left > 0 && <span className="font-normal opacity-80">· {progress.left} h to go</span>}
                </span>
              )}
              {/* Always show which section is being edited, so it's never
                  ambiguous which timetable you're changing. */}
              {selectedSection && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-blue-600 text-white rounded-lg text-xs font-bold">
                  {selectedSection.sectionCode}
                  <span className="font-normal opacity-80">
                    · Year {selectedSection.yearLevel} · Sem {selectedSection.semester} · {selectedSection.shift}
                  </span>
                </span>
              )}
            </div>
            {/* Numbered steps rather than one run-on sentence */}
            <ol className={`${fullscreen ? 'hidden' : 'flex'} items-center gap-3 mt-1 text-xs text-gray-500 dark:text-gray-400 flex-wrap`}>
              <li className="flex items-center gap-1">
                <span className="w-4 h-4 rounded-full bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-300 text-[10px] font-bold flex items-center justify-center">1</span>
                Assign a faculty to a course
              </li>
              <li className="flex items-center gap-1">
                <span className="w-4 h-4 rounded-full bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-300 text-[10px] font-bold flex items-center justify-center">2</span>
                Pick a duration
              </li>
              <li className="flex items-center gap-1">
                <span className="w-4 h-4 rounded-full bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-300 text-[10px] font-bold flex items-center justify-center">3</span>
                Drag it onto a slot
              </li>
              <li className="flex items-center gap-1">
                <span className="w-4 h-4 rounded-full bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-300 text-[10px] font-bold flex items-center justify-center">4</span>
                Check the room (pre-filled from the section)
              </li>
              <li className="flex items-center gap-1">
                <span className="w-4 h-4 rounded-full bg-emerald-600 text-white text-[10px] font-bold flex items-center justify-center">5</span>
                Save All
              </li>
            </ol>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {/* Duration picker. Set this before dropping - it determines how
                many hours the class occupies. */}
            <div className="flex items-center gap-2 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-700 rounded-lg px-3 py-1.5">
              <Clock className="w-4 h-4 text-blue-600 flex-shrink-0" />
              <span className="text-xs text-blue-700 dark:text-blue-300 font-medium">Duration</span>
              <div className="flex rounded-md overflow-hidden border border-blue-300 dark:border-blue-700">
                {[1, 2, 3].map(h => (
                  <button
                    key={h}
                    type="button"
                    onClick={() => pickDuration(h)}
                    className={`px-2 py-0.5 text-xs font-semibold transition-colors ${
                      selectedHours === h
                        ? 'bg-blue-600 text-white'
                        : 'bg-white dark:bg-gray-800 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/40'
                    }`}
                  >
                    {h}h
                  </button>
                ))}
              </div>

              {/* Make it explicit whether the duration is locked to the choice or
                  still following each subject's remaining hours. */}
              {durationLocked ? (
                <button
                  type="button"
                  onClick={releaseDuration}
                  title="Reset to a 1-hour default on each drop"
                  className="text-[10px] text-blue-600 dark:text-blue-400 underline whitespace-nowrap"
                >
                  locked to {selectedHours}h
                </button>
              ) : (
                <span className="text-[10px] text-blue-600 dark:text-blue-400 whitespace-nowrap">
                  auto
                </span>
              )}

              {draggedSubject && (
                <span className="text-[10px] text-blue-500 dark:text-blue-400 whitespace-nowrap">
                  · {draggedSubject.subjectCode} needs{' '}
                  {(draggedSubject.lectureHours || 0) + (draggedSubject.labHours || 0) ||
                    draggedSubject.units || 1}h
                </span>
              )}
            </div>

            {/* Undo/Redo */}
            <button onClick={handleUndo} disabled={historyIndex <= 0}
              className="p-2 rounded-lg border border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-40 transition-colors"
              title="Undo (Ctrl+Z)">
              <Undo2 className="w-4 h-4" />
            </button>
            <button onClick={handleRedo} disabled={historyIndex >= history.length - 1}
              className="p-2 rounded-lg border border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-40 transition-colors"
              title="Redo (Ctrl+Y)">
              <Redo2 className="w-4 h-4" />
            </button>

            {pendingCount > 0 && (
              <>
                <button
                  onClick={async () => {
                    if (await confirm({
                      title: `Discard ${pendingCount} unsaved card${pendingCount === 1 ? '' : 's'}?`,
                      message: 'They are removed from the grid. Saved classes are not affected.',
                      confirmText: 'Discard',
                      type: 'danger',
                    })) {
                      // Record it, otherwise a later Ctrl+Z resurrected the
                      // discarded cards from a stale history entry.
                      setPendingSchedules([]);
                      pushHistory([]);
                    }
                  }}
                  className="flex items-center gap-2 px-4 py-2 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 text-sm font-medium transition-colors"
                >
                  <X className="w-4 h-4" />
                  Discard ({pendingCount})
                </button>
                <button
                  onClick={handleSaveAll}
                  disabled={saving || readyCount !== pendingCount}
                  className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-semibold transition-colors disabled:opacity-60"
                  title={readyCount !== pendingCount ? `${pendingCount - readyCount} still need faculty/room` : ''}
                >
                  {saving
                    ? <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                    : <Save className="w-4 h-4" />}
                  Save All ({readyCount}/{pendingCount})
                </button>
              </>
            )}

            {fullscreen && (
              <button
                type="button"
                onClick={() => toggleAssistant(!assistantOpen)}
                aria-pressed={assistantOpen}
                title={assistantOpen ? 'Hide B-LO' : 'Ask B-LO, your scheduling assistant'}
                className={`flex items-center gap-2 px-3 py-2 rounded-lg border text-sm font-medium transition-colors ${
                  assistantOpen
                    ? 'border-blue-600 bg-blue-50 text-blue-700 dark:border-blue-500 dark:bg-blue-900/30 dark:text-blue-200'
                    : 'border-gray-300 text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700'
                }`}
              >
                <Sparkles className="w-4 h-4" />
                B-LO
              </button>
            )}

            <button onClick={loadData} disabled={loading}
              className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-60">
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
              <span className={fullscreen ? 'sr-only' : ''}>Refresh</span>
            </button>
          </div>
        </div>

        {/* Hints */}
        <div className={`flex items-center gap-4 border-t border-gray-100 dark:border-gray-700 text-xs text-gray-500 dark:text-gray-400 flex-wrap ${fullscreen ? 'mt-2 pt-2' : 'mt-3 pt-3'}`}>
          <span className="text-gray-500 dark:text-gray-400">Drag a placed card to move it · drop it on the bin to remove</span>
          <div className="flex items-center gap-1.5 ml-auto text-gray-500 dark:text-gray-400">
            <kbd className="px-1 py-0.5 bg-gray-100 dark:bg-gray-700 rounded text-[10px] text-gray-600 dark:text-gray-300 border border-gray-200 dark:border-gray-600">Ctrl+Z</kbd>Undo
            <kbd className="px-1 py-0.5 bg-gray-100 dark:bg-gray-700 rounded text-[10px] text-gray-600 dark:text-gray-300 border border-gray-200 dark:border-gray-600 ml-1">Ctrl+Y</kbd>Redo
          </div>
        </div>
      </div>

      {/* Save conflicts: what the scheduler refused and why. Stays put (not a
          toast) so the user can read it while fixing the flagged cards. */}
      {saveErrors.length > 0 && (
        <div className="mb-3 overflow-hidden rounded-xl border border-red-300 bg-red-50 dark:border-red-700/70 dark:bg-red-900/20">
          <div className="flex items-center gap-2 border-b border-red-200 px-4 py-2.5 dark:border-red-800/60">
            <AlertCircle className="h-4 w-4 flex-shrink-0 text-red-600 dark:text-red-400" />
            <span className="text-sm font-bold text-red-800 dark:text-red-200">
              {saveErrors.length} class{saveErrors.length === 1 ? '' : 'es'} couldn’t be saved — nothing was written
            </span>
            <button
              type="button"
              onClick={() => setSaveErrors([])}
              className="ml-auto rounded p-1 text-red-500 hover:bg-red-100 hover:text-red-700 dark:hover:bg-red-800/40"
              title="Dismiss"
              aria-label="Dismiss conflicts"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <ul className="divide-y divide-red-100 dark:divide-red-800/50">
            {saveErrors.map((e, i) => {
              const card = e.tempId != null ? pendingSchedules.find((p) => String(p.tempId) === String(e.tempId)) : null;
              return (
                <li key={i}>
                  <button
                    type="button"
                    onClick={() => card && setEditingSchedule(card)}
                    disabled={!card}
                    className="flex w-full items-start gap-2.5 px-4 py-2 text-left text-sm hover:bg-red-100/60 disabled:cursor-default disabled:hover:bg-transparent dark:hover:bg-red-800/20"
                  >
                    <span className="mt-0.5 flex-shrink-0 rounded bg-red-200 px-1.5 py-0.5 text-[11px] font-bold text-red-800 dark:bg-red-800/50 dark:text-red-100">{e.code}</span>
                    <span className="min-w-0 flex-1">
                      <span className="text-red-900 dark:text-red-100">{e.error}</span>
                      {e.when && <span className="ml-1 text-xs text-red-600/80 dark:text-red-300/70">· {e.when}</span>}
                    </span>
                    {card && <span className="flex-shrink-0 text-xs font-medium text-red-600 dark:text-red-300">Fix →</span>}
                  </button>
                </li>
              );
            })}
          </ul>
          <p className="border-t border-red-200 px-4 py-2 text-xs text-red-600/90 dark:border-red-800/60 dark:text-red-300/80">
            Move a flagged class to a free slot, or change its room/teacher, then Save All again.
          </p>
        </div>
      )}

      {/* ── Main layout ── */}
      <div className={fullscreen ? 'flex min-h-0 flex-1 items-stretch gap-3' : 'flex gap-4 items-start'}>

        {/* Collapsed subject list: one slim button brings it back */}
        {fullscreen && !sidebarOpen && (
          <button
            type="button"
            onClick={() => setSidebarOpen(true)}
            title="Show courses"
            className="flex w-10 flex-shrink-0 flex-col items-center gap-2 rounded-2xl border border-gray-200 bg-white py-3 text-gray-600 shadow-sm hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
          >
            <PanelLeftOpen className="h-4 w-4" />
            <span className="text-[10px] font-semibold [writing-mode:vertical-rl]">Courses</span>
          </button>
        )}

        {/* Subject sidebar */}
        <div className={fullscreen ? `${sidebarOpen ? 'flex' : 'hidden'} w-64 flex-shrink-0 min-h-0` : 'w-60 flex-shrink-0'}>
          <div
            className={`bg-white dark:bg-gray-800 rounded-2xl border border-gray-200 dark:border-gray-700 shadow-sm overflow-hidden ${fullscreen ? 'flex w-full min-h-0 flex-col' : 'sticky top-4'}`}
            onDragOver={e => { e.preventDefault(); }}
            onDrop={e => {
              e.preventDefault();
              // temp ids are strings now, so no parseInt (which produced NaN)
              const pendingId = e.dataTransfer.getData('pendingId');
              if (pendingId) { removePending(pendingId); toast('Removed from grid'); }
            }}
          >
            <div className="px-4 pt-4 pb-3 border-b border-gray-100 dark:border-gray-700">
              <div className="flex items-center gap-2 mb-3">
                <BookOpen className="w-4 h-4 text-blue-600" />
                <span className="font-semibold text-gray-900 dark:text-white text-sm">
                  Courses ({filteredSubjects.length})
                </span>
                <label className="ml-auto flex cursor-pointer items-center gap-1 text-[10px] text-gray-500 dark:text-gray-400" title="Hide courses whose hours are all placed">
                  <input type="checkbox" checked={hideDone} onChange={e => setHideDone(e.target.checked)} className="h-3 w-3 rounded border-gray-300" />
                  Hide done
                </label>
                {fullscreen && (
                  <button
                    type="button"
                    onClick={() => setSidebarOpen(false)}
                    title="Hide courses for a wider grid"
                    className="rounded p-0.5 text-gray-400 hover:bg-gray-100 hover:text-gray-700 dark:hover:bg-gray-700 dark:hover:text-gray-200"
                  >
                    <PanelLeftClose className="h-4 w-4" />
                  </button>
                )}
              </div>
              <div className="relative">
                <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400" />
                <input
                  type="text"
                  placeholder="Search courses..."
                  value={subjectSearch}
                  onChange={e => setSubjectSearch(e.target.value)}
                  className="w-full pl-8 pr-3 py-1.5 text-xs border border-gray-200 dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
            </div>

            <div className={`p-2 overflow-y-auto space-y-1.5 ${fullscreen ? 'min-h-0 flex-1' : 'max-h-[calc(100vh-340px)]'}`}>
              {filteredSubjects.length === 0 ? (
                <div className="text-center py-8">
                  <BookOpen className="w-8 h-8 text-gray-300 mx-auto mb-2" />
                  <p className="text-xs text-gray-500">No courses found</p>
                  {!filters.program && <p className="text-xs text-gray-400 mt-1">Select a program first</p>}
                </div>
              ) : filteredSubjects.map(subject => {
                const color = getSubjectColor(subject.subjectCode);

                // Hours already placed, from the memoized map. This used to
                // re-scan every schedule for every subject on every render
                // (including each drag-hover frame).
                const totalScheduled = scheduledHoursBySubject.get(String(subject._id)) || 0;

                // A subject needs as many hours as its lecture + lab hours;
                // fall back to units when those aren't set.
                const requiredHours =
                  (subject.lectureHours || 0) + (subject.labHours || 0) || subject.units || 0;
                const isLimitReached = requiredHours > 0 && totalScheduled >= requiredHours;
                if (hideDone && isLimitReached) return null;

                const isDragging = draggedSubject?._id === subject._id;
                const assignedFacultyId = subjectFaculty[subject._id] || '';
                const hasFaculty = !!assignedFacultyId;

                return (
                  <div
                    key={subject._id}
                    draggable={!isLimitReached && hasFaculty}
                    onDragStart={e => {
                      if (isLimitReached) {
                        e.preventDefault();
                        toast.error(`${subject.subjectCode} already has all ${requiredHours}h scheduled`);
                        return;
                      }
                      if (!hasFaculty) {
                        e.preventDefault();
                        toast.error(`Assign a faculty to ${subject.subjectCode} before dragging it`);
                        return;
                      }
                      handleSubjectDragStart(e, subject);
                    }}
                    onDragEnd={handleDragEnd}
                    className={`rounded-xl overflow-hidden border transition-all select-none ${
                      isLimitReached
                        ? 'opacity-40 cursor-not-allowed border-gray-300 dark:border-gray-600'
                        : isDragging
                        ? 'opacity-40 scale-95 border-blue-300 cursor-grab active:cursor-grabbing'
                        : !hasFaculty
                        ? `${color.border} opacity-70 cursor-not-allowed`
                        : `${color.border} hover:shadow-md hover:scale-[1.01] cursor-grab active:cursor-grabbing`
                    }`}
                  >
                    {/* Color top stripe */}
                    <div className={`${color.bg} px-3 py-1.5 flex items-center gap-2 ${isLimitReached ? 'opacity-60' : ''}`}>
                      <GripVertical className="w-3.5 h-3.5 text-white/70 flex-shrink-0" />
                      <span className="text-white text-xs font-bold truncate flex-1">{subject.subjectCode}</span>
                      {totalScheduled > 0 && (
                        <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full ${
                          isLimitReached
                            ? 'bg-red-500/80 text-white'
                            : 'bg-white/30 text-white'
                        }`}>
                          {totalScheduled}/{requiredHours}h
                        </span>
                      )}
                    </div>
                    {/* Subject info */}
                    <div className={`${color.light} px-3 py-2 ${isLimitReached ? 'opacity-60' : ''}`}>
                      <p className={`text-[11px] font-medium ${color.text} line-clamp-2 leading-tight`}>
                        {subject.subjectName}
                      </p>
                      <div className="flex items-center justify-between mt-0.5">
                        <p className="text-[10px] text-gray-500 dark:text-gray-400">
                          {subject.units} units · {(subject.lectureHours || 0) + (subject.labHours || 0)}h/wk
                          {subject.lectureHours > 0 && subject.labHours > 0 && ` (${subject.lectureHours}L+${subject.labHours}Lab)`}
                        </p>
                        {isLimitReached && (
                          <span className="text-[9px] text-red-600 dark:text-red-400 font-semibold uppercase">Full</span>
                        )}
                      </div>

                      {/* Faculty must be set here BEFORE the card can be
                          dragged - this is what lets drag-hover warn about a
                          real conflict for that specific instructor. Opens the
                          same ranked picker the assign-room panel uses, so the
                          choice is made with teaching history in view. */}
                      <div className="mt-1.5" onMouseDown={e => e.stopPropagation()}>
                        <button
                          type="button"
                          onClick={e => { e.stopPropagation(); setPickerSubject(subject); }}
                          className={`flex w-full items-center gap-1.5 rounded-md border px-1.5 py-1 text-left text-[10px] transition-colors ${
                            hasFaculty
                              ? 'border-gray-200 bg-white text-gray-700 hover:border-gray-300 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200'
                              : 'border-orange-400 bg-orange-50 text-orange-700 hover:bg-orange-100 dark:border-orange-600 dark:bg-orange-900/20 dark:text-orange-300'
                          }`}
                        >
                          <User className="h-3 w-3 flex-shrink-0" />
                          <span className="truncate">
                            {facultyName(assignedFacultyId) || 'Assign faculty first'}
                          </span>
                          <ChevronDown className="ml-auto h-3 w-3 flex-shrink-0 opacity-60" />
                        </button>
                        {!hasFaculty && !isLimitReached && (
                          <p className="text-[9px] text-orange-600 dark:text-orange-400 mt-0.5">
                            Set a faculty to enable dragging
                          </p>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
              {/* Removal drop zone. This is now the only place a drag deletes a
                  card - dropping on the grid moves it instead. */}
              <div
                onDragOver={e => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; }}
                onDrop={e => {
                  e.preventDefault();
                  const tempId = e.dataTransfer.getData('pendingId');
                  if (tempId) removePending(tempId);
                }}
                className="mt-2 border-2 border-dashed border-gray-300 dark:border-gray-600 rounded-xl p-3 text-center hover:border-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors"
              >
                <Trash2 className="w-4 h-4 text-gray-400 mx-auto mb-1" />
                <p className="text-[10px] text-gray-500 dark:text-gray-400">Drop a card here to remove it</p>
              </div>
            </div>
          </div>
        </div>

        {/* Timetable grid */}
        <div className={`flex-1 min-w-0 ${fullscreen ? 'flex min-h-0 flex-col' : ''}`}>
          <div className={`bg-white dark:bg-gray-800 rounded-2xl border border-gray-200 dark:border-gray-700 shadow-sm overflow-hidden ${fullscreen ? 'flex min-h-0 flex-1 flex-col' : ''}`}>
            <div ref={gridBoxRef} className={fullscreen ? 'min-h-0 flex-1 overflow-auto' : 'overflow-x-auto'}>
              <table className="w-full border-collapse" style={{ minWidth: '760px' }}>
                <thead>
                  <tr>
                    <th className={`w-28 px-3 py-3 text-left bg-gray-50 dark:bg-gray-700 border-b border-r border-gray-200 dark:border-gray-600 ${fullscreen ? 'sticky top-0 z-10' : ''}`}>
                      <span className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide">Time</span>
                    </th>
                    {DAYS.map(day => (
                      <th key={day} className={`px-2 py-3 text-center bg-gray-50 dark:bg-gray-700 border-b border-r border-gray-200 dark:border-gray-600 last:border-r-0 ${fullscreen ? 'sticky top-0 z-10' : ''}`}>
                        <span className="text-xs font-bold text-gray-700 dark:text-gray-300 uppercase tracking-wide">
                          {day.substring(0, 3)}
                        </span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {TIME_SLOTS.map((slot, slotIndex) => {
                    if (slot.isLunch) {
                      return (
                        <tr key={slot.time}>
                          <td colSpan={DAYS.length + 1}
                            className="px-3 py-1.5 text-center text-xs font-semibold text-orange-700 dark:text-orange-300 bg-orange-50 dark:bg-orange-900/20 border-b border-gray-200 dark:border-gray-600">
                            🍽 Lunch Break — 12:00 PM – 1:00 PM
                          </td>
                        </tr>
                      );
                    }

                    return (
                      <tr key={slot.time} className={slotIndex % 2 === 0 ? 'bg-white dark:bg-gray-800' : 'bg-gray-50/60 dark:bg-gray-800/60'}>
                        {/* Time label.
                            The fixed height here is what keeps the grid aligned.
                            Without it each row sized itself to its tallest card
                            while rows fully covered by a rowSpan collapsed to
                            near-zero, so a 2h block never lined up with the two
                            hour labels it was supposed to cover. */}
                        <td
                          className="px-2 py-1 border-b border-r border-gray-100 bg-gray-50/70 align-top dark:border-gray-700 dark:bg-gray-800/60"
                          style={{ height: rowH, width: '112px' }}
                        >
                          <span className="block text-right text-[11px] font-medium tabular-nums text-gray-600 dark:text-gray-300 whitespace-nowrap">
                            {fmtRange(slot.time)}
                          </span>
                        </td>

                        {/* Day cells */}
                        {DAYS.map(day => {
                          if (isMiddleCell(day, slot)) {
                            return null; // Spanned by rowSpan above
                          }

                          const existingSchedules = getCellSchedules(day, slot);
                          const pendingHere = getPendingForCell(day, slot);
                          const cellKey = `${day}-${slot.time}`;
                          const isHovered = !!hover?.cells.includes(cellKey);
                          const isDragging = !!drag;
                          const isEmpty = existingSchedules.length === 0 && pendingHere.length === 0;
                          // Night grid: weekday mornings and Saturday evenings aren't used.
                          const cellBlocked = nightCellBlocked(day, slot.time.split('-')[0]);

                          // Three mutually exclusive hover outcomes, all read
                          // off the same resolveRange the drop itself runs:
                          //   blocked  - the drop would be refused, and why
                          //   clashing - allowed here, but the instructor is
                          //              already teaching elsewhere then
                          //   free     - good to drop
                          const blocked = isHovered && !hover.ok;
                          const clashing = isHovered && hover.ok && !!hover.conflict;
                          const free = isHovered && hover.ok && !hover.conflict;

                          // rowSpan is the longest class starting in this cell,
                          // clamped so it can't run past the rendered slots (a
                          // 3h class starting in the last visible row used to
                          // emit a rowSpan that shifted every column after it).
                          const remainingRows = TIME_SLOTS.length - slotIndex;
                          const longest = Math.max(
                            1,
                            ...existingSchedules.map(s => slotDuration(s._slot)),
                            ...pendingHere.map(p => getDurationHours(p))
                          );
                          const cellRowSpan = Math.min(longest, remainingRows);

                          return (
                            <td
                              key={day}
                              rowSpan={cellRowSpan}
                              onDragOver={handleDragOver}
                              onDragEnter={e => handleDragEnter(e, day, slotIndex)}
                              // Only clear when the pointer actually leaves this
                              // cell. `onDragLeave` also fires when crossing into
                              // a child element, which made hover state thrash
                              // enter/leave/enter and re-render the whole table
                              // on every frame.
                              onDragLeave={e => {
                                if (!e.currentTarget.contains(e.relatedTarget)) {
                                  setHover(null);
                                }
                              }}
                              onDrop={e => handleDrop(e, day, slotIndex)}
                              className={`px-1.5 py-1.5 border-b border-r border-gray-100 dark:border-gray-700 last:border-r-0 align-top transition-colors ${
                                cellBlocked && isEmpty
                                  ? 'bg-gray-100/70 dark:bg-gray-900/40 cursor-not-allowed'
                                  : blocked
                                  ? 'bg-red-50 dark:bg-red-900/20 ring-2 ring-inset ring-red-400 cursor-not-allowed'
                                  : clashing
                                  // Allowed here, but the instructor already has
                                  // a class elsewhere at this day and time.
                                  ? 'bg-orange-50 dark:bg-orange-900/20 ring-2 ring-inset ring-orange-500'
                                  : free
                                  ? 'bg-emerald-50 dark:bg-emerald-900/20 ring-2 ring-inset ring-emerald-500'
                                  : isDragging && isEmpty
                                  ? 'bg-blue-50/40 dark:bg-blue-900/10'
                                  : ''
                              }`}
                              style={{ minWidth: '110px', height: cellRowSpan * rowH }}
                              title={
                                blocked
                                  ? hover.reason
                                  : clashing
                                  ? (hover.conflict.with.kind === 'room'
                                      ? `Room already booked by ${hover.conflict.with.sectionCode || 'another section'} on ${hover.day} ${hover.conflict.with.startTime}-${hover.conflict.with.endTime} — pick another time or free the room`
                                      : `${hover.conflict.with.kind === 'gap' ? 'Too close to' : 'Instructor already has'} ${hover.conflict.with.subjectCode || 'a class'} (${hover.conflict.with.sectionCode || '—'}) on ${hover.day} ${hover.conflict.with.startTime}-${hover.conflict.with.endTime}${hover.conflict.with.kind === 'gap' ? ' — teachers need an hour between classes' : ''}`)
                                  : ''
                              }
                            >
                              {/* Column so multiple cards in one cell share the
                                  available height instead of overflowing it */}
                              <div className="flex flex-col gap-1 h-full">
                              {/* Existing schedules - NOW DRAGGABLE TO MOVE */}
                              {existingSchedules.map((sched) => {
                                const code = sched.subject?.subjectCode;
                                const color = getSubjectColor(code);
                                // Use the slot that actually renders here, so a
                                // Mon+Wed class shows Wednesday's own hours
                                // instead of Monday's.
                                const duration = slotDuration(sched._slot);

                                return (
                                  <div
                                    key={sched._id}
                                    draggable
                                    onDragStart={e => handleCardDragStart(e, {
                                      kind: 'saved',
                                      id: sched._id,
                                      hours: duration,
                                      facultyId: sched.faculty?._id || sched.faculty,
                                      roomId: sched.room,
                                      code,
                                    })}
                                    onDragEnd={handleDragEnd}
                                    onClick={() => handleEditSavedSchedule(sched)}
                                    // Stretches to fill the cell. It used to set
                                    // its own pixel height, which fought the row
                                    // heights and broke alignment.
                                    // Soft fill with a saturated left edge, the
                                    // same language as the generator's preview
                                    // week. The old card spent its top third on
                                    // a solid header bar, which at this row
                                    // height left no room for the detail.
                                    className={`flex-1 min-h-0 flex flex-col overflow-hidden rounded-md border-l-[3px] px-1.5 py-1 ${color.tile} ${color.edge} cursor-grab active:cursor-grabbing transition-all hover:brightness-95 hover:shadow-sm group ${
                                      drag?.kind === 'saved' && String(drag.id) === String(sched._id) ? 'opacity-40' : ''
                                    }`}
                                    title={`${code || 'Class'} · ${sched.faculty?.user ? `${sched.faculty.user.firstName} ${sched.faculty.user.lastName}` : 'No faculty'} · ${sched.roomLabel || 'TBA'} · ${duration}h — click to edit`}
                                  >
                                    <p className={`${color.ink} text-[11px] font-bold leading-tight truncate`}>
                                      {code || '—'}
                                    </p>
                                    <p className={`${color.ink} text-[9px] leading-tight truncate opacity-80`}>
                                      {sched.faculty?.user
                                        ? `${sched.faculty.user.firstName} ${sched.faculty.user.lastName}`
                                        : <span className="italic">No faculty</span>}
                                    </p>
                                    {/* roomLabel is resolved server-side:
                                        Schedule.room is a String holding a Room id,
                                        so it can't be populated. */}
                                    <p className={`${color.ink} text-[9px] leading-tight truncate opacity-60`}>
                                      {sched.roomLabel || 'TBA'}
                                    </p>
                                  </div>
                                );
                              })}

                              {/* Pending schedules */}
                              {pendingHere.map((ps) => {
                                const code = ps.subjectData?.subjectCode;
                                const color = getSubjectColor(code);
                                const hours = getDurationHours(ps);
                                const isReady = !!ps.faculty && !!ps.room;

                                return (
                                  <div
                                    key={ps.tempId}
                                    draggable
                                    onDragStart={e => handleCardDragStart(e, {
                                      kind: 'pending',
                                      id: ps.tempId,
                                      hours,
                                      facultyId: typeof ps.faculty === 'object' ? ps.faculty?._id : ps.faculty,
                                      roomId: typeof ps.room === 'object' ? ps.room?._id : ps.room,
                                      code,
                                    })}
                                    onDragEnd={handleDragEnd}
                                    onClick={() => setEditingSchedule(ps)}
                                    // Same tile as a saved class, so the week
                                    // reads as one timetable. Unsaved state is
                                    // carried by the coloured ring and the
                                    // status dot rather than a different shape.
                                    className={`relative flex-1 min-h-0 flex flex-col overflow-hidden rounded-md border-l-[3px] px-1.5 py-1 ${color.tile} ${color.edge} cursor-grab active:cursor-grabbing transition-all hover:brightness-95 hover:shadow-sm group ring-1 ${
                                      saveErrorByTemp[String(ps.tempId)] ? 'ring-2 ring-red-500' : isReady ? 'ring-emerald-500/70' : 'ring-orange-500/70'
                                    } ${
                                      drag?.kind === 'pending' && String(drag.id) === String(ps.tempId) ? 'opacity-40' : ''
                                    }`}
                                    title={saveErrorByTemp[String(ps.tempId)]
                                      ? `${code} — couldn’t be saved: ${saveErrorByTemp[String(ps.tempId)].error}`
                                      : `${code} · ${isReady ? 'ready to save' : 'needs faculty or room'} · ${hours}h ${ps.timeSlots[0]?.startTime}–${ps.timeSlots[0]?.endTime} — click to edit`}
                                  >
                                    <div className="flex items-start gap-1">
                                      <span
                                        aria-hidden="true"
                                        className={`mt-1 h-1.5 w-1.5 flex-shrink-0 rounded-full ${
                                          saveErrorByTemp[String(ps.tempId)] ? 'bg-red-500' : isReady ? 'bg-emerald-500' : 'bg-orange-500'
                                        }`}
                                      />
                                      <p className={`${color.ink} flex-1 text-[11px] font-bold leading-tight truncate`}>
                                        {code}
                                      </p>
                                      <button
                                        onClick={e => { e.stopPropagation(); removePending(ps.tempId); }}
                                        aria-label={`Remove ${code}`}
                                        className={`${color.ink} flex-shrink-0 opacity-0 transition-opacity hover:opacity-100 group-hover:opacity-60`}
                                      >
                                        <X className="w-3 h-3" />
                                      </button>
                                    </div>
                                    <p className={`${color.ink} text-[9px] leading-tight truncate opacity-80`}>
                                      {ps.faculty
                                        ? (typeof ps.faculty === 'object' && ps.faculty?.user?.firstName
                                            ? `${ps.faculty.user.firstName} ${ps.faculty.user.lastName}`
                                            : facultyName(typeof ps.faculty === 'object' ? ps.faculty?._id : ps.faculty))
                                        : <span className="italic">Needs faculty</span>}
                                    </p>
                                    <p className={`${color.ink} text-[9px] leading-tight truncate opacity-60`}>
                                      {/* roomCode first: these rooms have no
                                          roomNumber, so the old lookup fell
                                          through to printing the raw id. */}
                                      {ps.room
                                        ? (() => {
                                            const r = typeof ps.room === 'object'
                                              ? ps.room
                                              : rooms.find(x => String(x._id) === String(ps.room));
                                            return r?.roomCode || r?.roomNumber || 'Room set';
                                          })()
                                        : 'Needs room'}
                                    </p>

                                    {/* Duration stepper.
                                        This replaces a drag-to-resize handle that
                                        could not work: mousedown on a draggable
                                        element starts an HTML5 drag, so the
                                        "resize" became a drag (which deleted the
                                        card), and the trailing click opened the
                                        edit modal. */}
                                    <div className="absolute bottom-0.5 right-0.5 flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
                                      <button
                                        type="button"
                                        title="Shorten by 1 hour"
                                        onClick={e => { e.stopPropagation(); changeDuration(ps, -1); }}
                                        className="w-4 h-4 rounded bg-gray-900/60 text-white text-[10px] leading-none flex items-center justify-center hover:bg-gray-900"
                                      >
                                        −
                                      </button>
                                      <button
                                        type="button"
                                        title="Extend by 1 hour"
                                        onClick={e => { e.stopPropagation(); changeDuration(ps, 1); }}
                                        className="w-4 h-4 rounded bg-gray-900/60 text-white text-[10px] leading-none flex items-center justify-center hover:bg-gray-900"
                                      >
                                        +
                                      </button>
                                    </div>
                                  </div>
                                );
                              })}

                              {/* Drop hints while dragging.
                                  The idle hint is a bare outline now - it used
                                  to repeat the words "drop here" in every one
                                  of ~80 empty cells at once. */}
                              {isEmpty && isDragging && !isHovered && (
                                <div className="flex-1 min-h-0 border border-dashed border-blue-300/70 dark:border-blue-700/70 rounded-lg" />
                              )}
                              {isEmpty && blocked && (
                                <div className="flex-1 min-h-0 border-2 border-red-400 bg-red-100 dark:bg-red-900/40 rounded-lg flex items-center justify-center px-1 text-center">
                                  <span className="text-[9px] text-red-700 dark:text-red-300 font-bold leading-tight">
                                    {/* Only the first clause: the cell is too
                                        small for the full sentence, which the
                                        tooltip carries. */}
                                    {hover.reason.split('—')[0].trim()}
                                  </span>
                                </div>
                              )}
                              {isEmpty && clashing && (
                                <div className="flex-1 min-h-0 border-2 border-orange-500 bg-orange-100 dark:bg-orange-900/40 rounded-lg flex flex-col items-center justify-center px-1 text-center">
                                  <span className="text-[9px] text-orange-800 dark:text-orange-200 font-bold leading-tight">
                                    {hover.conflict.with.kind === 'room' ? '⚠ Room in use'
                                      : hover.conflict.with.kind === 'gap' ? '⚠ Needs prep time'
                                      : '⚠ Instructor busy'}
                                  </span>
                                  <span className="text-[8px] text-orange-700 dark:text-orange-300 leading-tight">
                                    {hover.conflict.with.kind === 'room'
                                      ? hover.conflict.with.sectionCode
                                      : `${hover.conflict.with.subjectCode} · ${hover.conflict.with.sectionCode}`}
                                  </span>
                                </div>
                              )}
                              {isEmpty && free && (
                                <div className="flex-1 min-h-0 border-2 border-emerald-500 bg-emerald-100 dark:bg-emerald-900/40 rounded-lg flex items-center justify-center">
                                  <span className="text-[10px] text-emerald-700 dark:text-emerald-300 font-bold">
                                    {hover.hours}h here
                                  </span>
                                </div>
                              )}
                              </div>{/* /cell column */}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Pending summary (the full-screen toolbar carries Save All instead) */}
          {pendingCount > 0 && !fullscreen && (
            <div className={`mt-4 rounded-2xl border p-4 ${
              readyCount === pendingCount
                ? 'bg-emerald-50 dark:bg-emerald-900/20 border-emerald-200 dark:border-emerald-700'
                : 'bg-orange-50 dark:bg-orange-900/20 border-orange-200 dark:border-orange-700'
            }`}>
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  {readyCount === pendingCount
                    ? <CheckCircle className="w-4 h-4 text-emerald-600" />
                    : <AlertCircle className="w-4 h-4 text-orange-600" />}
                  <span className={`text-sm font-bold ${readyCount === pendingCount ? 'text-emerald-900 dark:text-emerald-100' : 'text-orange-900 dark:text-orange-100'}`}>
                    {readyCount === pendingCount
                      ? `All ${pendingCount} schedule(s) ready to save`
                      : `${pendingCount - readyCount} of ${pendingCount} still need faculty/room`}
                  </span>
                </div>
                <button
                  onClick={handleSaveAll}
                  disabled={saving || readyCount !== pendingCount}
                  className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-semibold transition-colors disabled:opacity-50"
                >
                  {saving ? <div className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                  Save All
                </button>
              </div>
              <div className="space-y-1.5">
                {pendingSchedules.map((ps, i) => {
                  const isReady = !!ps.faculty && !!ps.room;
                  const code = ps.subjectData?.subjectCode;
                  const color = getSubjectColor(code);
                  return (
                    <div key={i} className={`flex items-center gap-2 text-sm rounded-lg px-3 py-2 ${isReady ? 'bg-emerald-100/60 dark:bg-emerald-900/20' : 'bg-orange-100/60 dark:bg-orange-900/20'}`}>
                      <div className={`w-2 h-2 rounded-full flex-shrink-0 ${color.bg}`} />
                      <span className="font-semibold text-gray-900 dark:text-white">{code}</span>
                      <span className="text-gray-500 text-xs">· {ps.timeSlots[0]?.day} {ps.timeSlots[0]?.startTime}–{ps.timeSlots[0]?.endTime}</span>
                      {isReady
                        ? <CheckCircle className="w-3.5 h-3.5 text-emerald-600 ml-auto" />
                        : <span className="text-orange-600 text-xs ml-auto">needs {!ps.faculty ? 'faculty' : ''}{!ps.faculty && !ps.room ? ' + ' : ''}{!ps.room ? 'room' : ''}</span>
                      }
                      <button onClick={() => setEditingSchedule(ps)} className="text-blue-600 text-xs hover:underline">Edit</button>
                      <button onClick={() => removePending(ps.tempId)} className="text-gray-400 hover:text-red-500 transition-colors"><X className="w-3.5 h-3.5" /></button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* B-LO, docked: solver suggestions + questions about this section */}
        {fullscreen && assistantOpen && (
          <BuilderAssistant
            sectionKey={selectedSection?._id || selectedSection?.sectionCode || 'none'}
            sectionLabel={selectedSection?.sectionCode || ''}
            onSuggest={askForSuggestions}
            onAsk={askAssistant}
            onAdd={addSuggestion}
            facultyName={facultyName}
            onClose={() => toggleAssistant(false)}
            disabled={!selectedSection}
          />
        )}
      </div>

      {/* Pre-drag faculty picker, opened from a subject card */}
      {pickerSubject && (() => {
        const code = pickerSubject.subjectCode;
        const color = getSubjectColor(code);
        const chosen = subjectFaculty[pickerSubject._id] || '';

        return (
          // A right-side drawer: picking a teacher is a quick aside to the
          // grid, not a full-screen task. Picking is a choice, not a form, so
          // no "discard changes?" for its search box.
          <ModalShell
            onClose={() => setPickerSubject(null)}
            size="md"
            variant="drawer"
            label={`Assign a teacher to ${code}`}
            guardDirty={false}
            panelClassName="bg-gray-50 dark:bg-gray-900"
          >
              {/* Compact subject header. One clear line of purpose, with the
                  current state as a chip — no separate status bar and no
                  duplicate "required" messages below. */}
              <div className={`${color.bg} flex-shrink-0 px-5 py-4`}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-white/70">Assign a teacher</p>
                    <h2 className="break-words text-xl font-bold text-white">{code}</h2>
                    <p className="mt-0.5 line-clamp-1 text-sm text-white/85">{pickerSubject.subjectName}</p>
                  </div>
                  <button
                    onClick={() => setPickerSubject(null)}
                    aria-label="Close"
                    className="rounded-full bg-white/15 p-2 text-white transition-colors hover:bg-white/25 focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
                <div className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-black/15 px-2.5 py-1 text-xs font-medium text-white">
                  {chosen ? (
                    <>
                      <CheckCircle className="h-3.5 w-3.5" />
                      {facultyName(chosen)} will teach {code} — drag it onto the week
                    </>
                  ) : (
                    <>
                      <AlertCircle className="h-3.5 w-3.5" />
                      Choose who teaches {code} to place it on the timetable
                    </>
                  )}
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-4">
                <FacultyPicker
                  faculty={faculty}
                  selectedFacultyId={chosen}
                  onSelect={(id, fac) => assignSubjectFaculty(pickerSubject._id, id, fac)}
                  subjectId={pickerSubject._id}
                  subjectCode={code}
                  subjectName={pickerSubject.subjectName}
                  hint="Ranked by fit for this course"
                  requiredWarning={false}
                  pendingHoursByFaculty={pendingHoursByFaculty}
                />
              </div>

              <div className="flex flex-shrink-0 items-center gap-3 border-t border-gray-200 bg-white px-5 py-3 dark:border-gray-700 dark:bg-gray-800">
                <button
                  onClick={() => assignSubjectFaculty(pickerSubject._id, null)}
                  disabled={!chosen}
                  className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-100 disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
                >
                  Clear
                </button>
                <button
                  onClick={() => setPickerSubject(null)}
                  className="flex-1 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700"
                >
                  Done
                </button>
              </div>
          </ModalShell>
        );
      })()}

      {/* Edit modal for pending schedules */}
      {editingSchedule && (
        <EditScheduleModal
          schedule={editingSchedule}
          faculty={faculty}
          rooms={rooms}
          homeRoomId={homeRoomId}
          onUpdate={updatePending}
          onClose={() => setEditingSchedule(null)}
          onSave={() => handleSaveOne(editingSchedule)}
        />
      )}

      {/* Edit modal for saved schedules */}
      {editingSavedSchedule && (
        <EditScheduleModal
          schedule={editingSavedSchedule}
          faculty={faculty}
          rooms={rooms}
          homeRoomId={homeRoomId}
          onUpdate={(id, field, value) => updateSaved(id, field, value)}
          onClose={() => setEditingSavedSchedule(null)}
          onSave={() => handleUpdateSaved(editingSavedSchedule)}
          onDelete={() => handleDeleteSaved(editingSavedSchedule._id)}
          isSaved={true}
        />
      )}
    </div>
  );
};

export default ScheduleBuilder;

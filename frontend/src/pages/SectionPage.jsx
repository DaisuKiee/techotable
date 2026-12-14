import React, { useState, useEffect, useMemo, useCallback } from 'react';
import Layout from '../components/Layout';
import SectionModal from '../components/SectionModal';
import ConfirmDialog from '../components/ConfirmDialog';
import { sectionAPI, facultyAPI, studentAPI, getErrorMessage } from '../services/api';
import useCachedData from '../hooks/useCachedData';
import toast from 'react-hot-toast';
import {
  Plus, Edit2, Trash2, Search, Sun, Moon,
  Users, BookOpen, GraduationCap, X, Download,
  Calendar, Grid3x3, List, RefreshCw, Copy, AlertTriangle, Link2,
  TrendingUp, UserCheck, DoorOpen
} from 'lucide-react';
import { ModalShell, ModalHeader, ModalBody, ModalFooter, ModalButton } from '../components/modal/ModalShell';
import { usePrograms } from '../hooks/usePrograms';
import StatCard from '../components/StatCard';
import { useAuth } from '../context/AuthContext';
import CurrentTermBar from '../components/CurrentTermBar';
import { Bone, SkeletonRegion } from '../components/ui/Skeleton';

/* ─── Helpers ────────────────────────────────────────────────────────────── */

const YEAR_LEVELS = [1, 2, 3, 4];

const SORT_OPTIONS = [
  { key: 'code', label: 'Section code' },
  { key: 'year', label: 'Year level' },
  { key: 'fill', label: 'Most full' },
  { key: 'students', label: 'Most students' },
];

/** Percentage of seats taken. Guards against a missing/zero capacity. */
const fillPct = (s) =>
  s?.maxStudents ? Math.min(100, Math.round(((s.currentStudents || 0) / s.maxStudents) * 100)) : 0;

const fillBarColor = (pct) =>
  pct >= 90 ? 'bg-red-600' : pct >= 70 ? 'bg-orange-500' : 'bg-emerald-600';

const adviserNameOf = (s) =>
  s?.adviser?.user ? `${s.adviser.user.firstName || ''} ${s.adviser.user.lastName || ''}`.trim() : '';

const avatarSrc = (path) =>
  path ? `${process.env.REACT_APP_API_URL?.replace('/api', '')}${path}` : null;

/**
 * Normalise whatever the roster endpoint returns into a flat student list.
 * Handles `[student]`, `[{ student }]` (enrollment records) and the wrapped
 * `{ data: [...] }` / `{ students: [...] }` shapes.
 */
const normaliseStudents = (payload) => {
  let list = payload;
  if (!Array.isArray(list)) {
    list = list?.students || list?.enrolledStudents || list?.data || [];
  }
  if (!Array.isArray(list)) list = list?.students || list?.enrolledStudents || [];

  return list
    .map((entry, i) => {
      const st = entry?.student || entry;
      const u = st?.user || st || {};
      return {
        id: st?._id || entry?._id || `row-${i}`,
        firstName: u.firstName || '',
        lastName: u.lastName || '',
        email: u.email || '',
        picture: u.profilePicture || null,
        studentId: st?.studentId || '',
        irregular: st?.studentType === 'irregular' || entry?.enrollmentType === 'subject',
      };
    })
    .sort(
      (a, b) =>
        a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName)
    );
};

/** Load the roster for one section: look up its code, then fetch students in that section. */
const fetchSectionStudents = async (sectionId) => {
  const sectionRes = await sectionAPI.getById(sectionId);
  const section = sectionRes.data?.data ?? sectionRes.data;

  if (!section?.sectionCode) {
    return [];
  }

  const studentsRes = await studentAPI.getAll({ section: section.sectionCode });
  return normaliseStudents(studentsRes.data?.data ?? studentsRes.data);
};

const downloadCsv = (filename, rows) => {
  const escape = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = rows.map((r) => r.map(escape).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.URL.revokeObjectURL(url);
};

const Chip = ({ children, onRemove }) => (
  <span className="inline-flex items-center gap-1 px-2 py-1 bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-300 text-xs rounded-md">
    {children}
    <X
      className="w-3 h-3 cursor-pointer hover:text-blue-900 dark:hover:text-blue-100"
      onClick={onRemove}
    />
  </span>
);

const ShiftBadge = ({ shift, solid = false }) => {
  const day = shift === 'Day';
  const cls = solid
    ? day ? 'bg-yellow-400 text-yellow-950' : 'bg-blue-600 text-white'
    : day
    ? 'bg-yellow-100 text-yellow-700 dark:bg-yellow-900 dark:text-yellow-300'
    : 'bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300';
  return (
    <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold ${solid ? 'shadow-sm' : ''} ${cls}`}>
      {day ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
      {shift}
    </span>
  );
};

/** Loading: cards laid out like the section card (code, enrollment code, capacity, details, actions). */
const GridSkeleton = () => (
  <SkeletonRegion label="Loading sections" className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
    {Array.from({ length: 6 }).map((_, i) => (
      <div key={i} className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-5 flex flex-col">
        <div className="flex items-start justify-between gap-3 mb-4">
          <div className="flex-1 min-w-0">
            <div className="flex h-7 items-center gap-2 mb-1"><Bone className="h-5 w-5" /><Bone className="h-5 w-28" /></div>
            <span className="flex h-5 items-center"><Bone className="h-3 w-28" /></span>
            <div className="mt-2 flex items-center gap-2">
              <Bone className="h-[58px] w-36 rounded-lg" />
              <div className="flex flex-col gap-1"><Bone className="h-8 w-8 rounded-lg" /><Bone className="h-8 w-8 rounded-lg" /></div>
            </div>
          </div>
          <Bone className="h-7 w-16 rounded-full" />
        </div>
        <div className="mb-4">
          <div className="mb-1.5 flex h-5 items-center justify-between"><Bone className="h-3 w-28" /><Bone className="h-3 w-12" /></div>
          <Bone className="h-2.5 rounded-full" />
        </div>
        <div className="space-y-2.5 mb-4 flex-1">
          {[0, 1, 2].map((r) => (
            <div key={r} className="flex items-center gap-2">
              <Bone className="h-6 w-6 flex-shrink-0 rounded-full" />
              <div className="flex-1 min-w-0">
                <span className="flex h-4 items-center"><Bone className="h-2.5 w-16" /></span>
                <span className="flex h-5 items-center"><Bone className="h-3" style={{ width: `${55 - r * 10}%` }} /></span>
              </div>
            </div>
          ))}
        </div>
        <div className="flex gap-2 pt-3 border-t border-gray-200 dark:border-gray-700">
          <Bone className="h-10 flex-1 rounded-lg" /><Bone className="h-10 flex-1 rounded-lg" /><Bone className="h-10 w-11 rounded-lg" />
        </div>
      </div>
    ))}
  </SkeletonRegion>
);

/* ─── Renew enrollment code ───────────────────────────────────────────────
 * A full section's code has expired. Renewing it then means making room:
 * the capacity goes above the head count (e.g. 40/40 -> 41) so the student
 * still waiting can join, and the new code expires again once that fills.
 */
const isSectionFull = (s) => (s?.currentStudents || 0) >= (s?.maxStudents || 0) && (s?.maxStudents || 0) > 0;

const RenewCodeModal = ({ section, onClose, onRenewed }) => {
  const current = section.currentStudents || 0;
  const full = isSectionFull(section);
  const [capacity, setCapacity] = useState(full ? current + 1 : section.maxStudents);
  const [busy, setBusy] = useState(false);
  const seats = section.homeRoom?.capacity;
  const value = Number(capacity);
  const invalid = full && (!Number.isInteger(value) || value <= current || value > 200);

  const submit = async () => {
    if (invalid) return;
    setBusy(true);
    try {
      const res = await sectionAPI.regenerateEnrollmentCode(section._id, full ? { maxStudents: value } : undefined);
      toast.success(res.data?.message || 'Enrollment code renewed');
      onRenewed();
    } catch (error) {
      toast.error(getErrorMessage(error, 'Could not renew the code'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell onClose={onClose} size="sm" label={`Renew enrollment code for ${section.sectionCode}`} busy={busy} guardDirty={false}>
      <ModalHeader
        icon={RefreshCw}
        tone={full ? 'amber' : 'blue'}
        title="Renew enrollment code"
        subtitle={`${section.sectionCode} · ${current}/${section.maxStudents} students`}
        onClose={onClose}
        closeDisabled={busy}
      />
      <ModalBody className="space-y-4">
        {full ? (
          <>
            <p className="rounded-lg border border-orange-200 bg-orange-50 p-3 text-sm text-orange-900 dark:border-orange-800/60 dark:bg-orange-900/20 dark:text-orange-200">
              {section.sectionCode} is full, so its code <span className="font-mono font-semibold line-through">{section.enrollmentCode}</span> has expired.
              To let another student join, raise the capacity. The new code stops working again once the section fills up.
            </p>
            <label className="block">
              <span className="mb-1.5 block text-sm font-medium text-gray-700 dark:text-gray-300">New capacity</span>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setCapacity((c) => Math.max(current + 1, Number(c) - 1))} className="h-10 w-10 rounded-lg border border-gray-300 text-lg font-semibold text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700" aria-label="One less seat">−</button>
                <input
                  type="number"
                  min={current + 1}
                  max={200}
                  value={capacity}
                  onChange={(e) => setCapacity(e.target.value)}
                  className="h-10 w-24 rounded-lg border border-gray-300 bg-white px-3 text-center text-base font-semibold text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-700 dark:text-white"
                  aria-describedby="renew-capacity-hint"
                />
                <button type="button" onClick={() => setCapacity((c) => Math.min(200, Number(c) + 1))} className="h-10 w-10 rounded-lg border border-gray-300 text-lg font-semibold text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700" aria-label="One more seat">+</button>
                <span className="text-sm text-gray-500 dark:text-gray-400">was {section.maxStudents}</span>
              </div>
              <span id="renew-capacity-hint" className={`mt-1.5 block text-xs ${invalid ? 'text-red-600 dark:text-red-400' : 'text-gray-500 dark:text-gray-400'}`}>
                {invalid
                  ? `Must be at least ${current + 1} (one more than the ${current} students already in).`
                  : `${value - current} seat${value - current === 1 ? '' : 's'} will open.`}
              </span>
            </label>
            {seats && value > seats && (
              <p className="text-xs text-orange-700 dark:text-orange-300">
                Home room {section.homeRoom.roomCode} has {seats} seats, fewer than {value}. Check the room can take them.
              </p>
            )}
          </>
        ) : (
          <p className="text-sm text-gray-700 dark:text-gray-300">
            {section.sectionCode} gets a new code and the current one, <span className="font-mono font-semibold">{section.enrollmentCode}</span>, stops working.
            Students already in the section are not affected.
          </p>
        )}
      </ModalBody>
      <ModalFooter>
        <ModalButton variant="secondary" onClick={onClose} disabled={busy}>Cancel</ModalButton>
        <ModalButton onClick={submit} loading={busy} disabled={invalid} icon={RefreshCw}>
          {full ? 'Raise capacity & renew' : 'Renew code'}
        </ModalButton>
      </ModalFooter>
    </ModalShell>
  );
};

/* ─── Students slide-over ────────────────────────────────────────────────── */

const SectionStudentsPanel = ({ section, onClose, onEdit, onCopyCode }) => {
  const [students, setStudents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [query, setQuery] = useState('');

  const sectionId = section._id;

  const load = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      setStudents(await fetchSectionStudents(sectionId));
    } catch (err) {
      console.error('Load section students error:', err);
      setError(err.response?.data?.message || 'Could not load the students in this section');
    } finally {
      setLoading(false);
    }
  }, [sectionId]);

  useEffect(() => {
    setQuery('');
    load();
  }, [load]);

  // Escape, focus and scroll lock come from ModalShell

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return students;
    return students.filter((s) =>
      `${s.firstName} ${s.lastName} ${s.studentId} ${s.email}`.toLowerCase().includes(q)
    );
  }, [students, query]);

  const pct = fillPct(section);
  const adviser = adviserNameOf(section);

  const handleExport = () => {
    if (students.length === 0) return;
    downloadCsv(`${section.sectionCode || 'section'}_students.csv`, [
      ['Student ID', 'Last name', 'First name', 'Email'],
      ...students.map((s) => [s.studentId, s.lastName, s.firstName, s.email]),
    ]);
    toast.success('Student list exported');
  };

  return (
    // Read-only roster: its search box shouldn't trigger "discard changes?"
    <ModalShell variant="drawer" size="sm" onClose={onClose} label={`Section ${section.sectionCode}`} guardDirty={false} focusFirstField={false}>
        {/* Header */}
        <div className="p-5 bg-gradient-to-br from-blue-600 to-blue-600 text-white">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs opacity-80">
                {section.program} · Year {section.yearLevel}
              </p>
              <h2 className="text-2xl font-bold break-words">{section.sectionCode}</h2>
              <p className="text-xs opacity-80 mt-0.5">
                {section.academicYear} · Sem {section.semester}
                {adviser && ` · Adviser: ${adviser}`}
              </p>
            </div>
            <button
              onClick={onClose}
              className="p-1.5 rounded-full bg-white/15 hover:bg-white/25 transition-colors flex-shrink-0"
              title="Close"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="mt-4">
            <div className="flex items-center justify-between text-xs mb-1">
              <span className="opacity-90">Capacity</span>
              <span className="font-semibold">
                {section.currentStudents || 0} / {section.maxStudents} ({pct}%)
              </span>
            </div>
            <div className="h-2 rounded-full bg-white/25 overflow-hidden">
              <div className="h-full rounded-full bg-white" style={{ width: `${pct}%` }} />
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <ShiftBadge shift={section.shift} solid />
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/15 text-xs font-medium" title="Home room">
              <DoorOpen className="w-3.5 h-3.5" />
              {section.homeRoom ? `${section.homeRoom.roomCode} · ${section.homeRoom.capacity} seats` : 'No home room'}
            </span>
            {section.enrollmentCode && (
              <button
                onClick={() => onCopyCode(section.enrollmentCode)}
                className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white/15 hover:bg-white/25 text-xs font-mono tracking-wider transition-colors"
                title="Copy enrollment code"
              >
                {section.enrollmentCode}
                <Copy className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Toolbar */}
        <div className="p-4 border-b border-gray-200 dark:border-gray-700 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-gray-900 dark:text-white flex items-center gap-2">
              <Users className="w-4 h-4 text-blue-600" />
              Enrolled students
              {!loading && !error && (
                <span className="px-2 py-0.5 rounded-full bg-gray-100 dark:bg-gray-700 text-xs text-gray-700 dark:text-gray-300">
                  {students.length}
                </span>
              )}
            </h3>
            <div className="flex items-center gap-1">
              <button
                onClick={load}
                title="Refresh"
                className="p-2 text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors"
              >
                <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
              </button>
              <button
                onClick={handleExport}
                disabled={students.length === 0}
                title="Export student list (CSV)"
                className="p-2 text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Download className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search by name, student ID or email..."
              className="w-full pl-9 pr-9 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            {query && (
              <button
                onClick={() => setQuery('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
                title="Clear search"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* Student list */}
        <div className="flex-1 overflow-y-auto p-3">
          {loading ? (
            <SkeletonRegion label="Loading students" className="space-y-2">
              {Array.from({ length: 7 }).map((_, i) => (
                <div key={i} className="flex items-center gap-3 p-3">
                  <Bone className="w-10 h-10 flex-shrink-0 rounded-full" />
                  <div className="flex-1 min-w-0">
                    <span className="flex h-5 items-center"><Bone className="h-3.5" style={{ width: `${60 - (i % 3) * 10}%` }} /></span>
                    <span className="flex h-4 items-center"><Bone className="h-2.5 w-24" /></span>
                  </div>
                </div>
              ))}
            </SkeletonRegion>
          ) : error ? (
            <div className="text-center py-12 px-4">
              <AlertTriangle className="w-10 h-10 text-red-500 mx-auto mb-3" />
              <p className="text-sm text-gray-700 dark:text-gray-300 mb-4">{error}</p>
              <button
                onClick={load}
                className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-medium transition-colors"
              >
                <RefreshCw className="w-4 h-4" /> Try again
              </button>
            </div>
          ) : students.length === 0 ? (
            <div className="text-center py-14 px-4">
              <Users className="w-12 h-12 text-gray-300 dark:text-gray-600 mx-auto mb-3" />
              <p className="font-medium text-gray-900 dark:text-white mb-1">No students enrolled yet</p>
              <p className="text-sm text-gray-500 dark:text-gray-400">
                Students appear here once they join this section with its enrollment code.
              </p>
            </div>
          ) : filtered.length === 0 ? (
            <p className="text-center text-sm text-gray-500 dark:text-gray-400 py-12">
              No students match "{query}".
            </p>
          ) : (
            <ul className="space-y-1">
              {filtered.map((s, i) => {
                const src = avatarSrc(s.picture);
                return (
                  <li
                    key={s.id}
                    className="flex items-center gap-3 p-3 rounded-xl hover:bg-gray-50 dark:hover:bg-gray-700/60 transition-colors"
                  >
                    <span className="w-6 text-right text-xs text-gray-400 flex-shrink-0">{i + 1}</span>
                    <div className="w-10 h-10 rounded-full overflow-hidden flex items-center justify-center bg-blue-100 dark:bg-blue-900/50 flex-shrink-0">
                      {src ? (
                        <img src={src} alt="" className="w-full h-full object-cover" />
                      ) : (
                        <span className="text-sm font-semibold text-blue-700 dark:text-blue-300">
                          {(s.firstName[0] || '?')}{s.lastName[0] || ''}
                        </span>
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-gray-900 dark:text-white truncate">
                        {s.lastName ? `${s.lastName}, ${s.firstName}` : s.firstName || 'Unnamed student'}
                      </p>
                      <p className="text-xs text-gray-500 dark:text-gray-400 truncate">
                        {s.studentId || s.email || '—'}
                      </p>
                    </div>
                    {s.irregular && (
                      <span className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300 flex-shrink-0">
                        IRREGULAR
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 border-t border-gray-200 dark:border-gray-700 flex gap-2">
          <button
            onClick={() => onEdit(section)}
            className="flex-1 flex items-center justify-center gap-2 px-3 py-2.5 text-sm bg-blue-600 hover:bg-blue-700 text-white rounded-lg transition-colors font-medium"
          >
            <Edit2 className="w-4 h-4" />
            Edit section
          </button>
          <button
            onClick={onClose}
            className="px-4 py-2.5 text-sm bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-200 rounded-lg transition-colors font-medium"
          >
            Close
          </button>
        </div>
    </ModalShell>
  );
};

/* ─── Page ───────────────────────────────────────────────────────────────── */

const SectionPage = () => {
  const [showModal, setShowModal] = useState(false);
  const [editingSection, setEditingSection] = useState(null);
  const [searchTerm, setSearchTerm] = useState('');
  const { user } = useAuth();
  // Program managers only ever work in their own program: the server already
  // limits them to it, so there's nothing to pick
  const lockedProgram = user?.role === 'program_manager' ? user?.program || '' : '';
  const [filterProgram, setFilterProgram] = useState('');
  const [filterShift, setFilterShift] = useState('');
  const [filterYear, setFilterYear] = useState('');
  const [sortKey, setSortKey] = useState('code');
  const [viewMode, setViewMode] = useState('grid'); // 'grid' or 'list'

  const [renewing, setRenewing] = useState(null); // section whose code is being renewed
  const [viewingId, setViewingId] = useState(null); // section whose students are open
  const [refreshing, setRefreshing] = useState(false);

  // Confirm dialog state
  const [confirmDialog, setConfirmDialog] = useState({
    isOpen: false,
    title: '',
    message: '',
    itemName: '',
    onConfirm: null
  });
  const closeConfirmDialog = () => setConfirmDialog((prev) => ({ ...prev, isOpen: false }));

  const { programCodes: programs } = usePrograms();

  // ✅ CACHE: Sections with 5-minute cache
  const {
    data: sectionsResponse,
    loading: sectionsLoading,
    error: sectionsError,
    refetch: reloadSections
  } = useCachedData(
    () => sectionAPI.getAll(),
    'sections-list',
    {
      cacheDuration: 5 * 60 * 1000, // 5 minutes
      enabled: true,
      onError: (err) => {
        console.error('Failed to load sections:', err);
        toast.error(getErrorMessage(err, 'Failed to load sections'));
      }
    }
  );

  // ✅ CACHE: Faculty list with 5-minute cache
  const {
    data: facultyResponse,
    loading: facultyLoading
  } = useCachedData(
    () => facultyAPI.getAll({ isActive: true }),
    'faculty-for-sections',
    {
      cacheDuration: 5 * 60 * 1000, // 5 minutes
      enabled: true,
      onError: (err) => {
        console.error('Failed to load faculty:', err);
      }
    }
  );

  // Extract data from responses
  const sections = useMemo(() => {
    if (!sectionsResponse) return [];
    const data = sectionsResponse.data || sectionsResponse;
    return data?.data || data || [];
  }, [sectionsResponse]);

  const faculty = useMemo(() => {
    if (!facultyResponse) return [];
    const data = facultyResponse.data || facultyResponse;
    return data?.data || data || [];
  }, [facultyResponse]);

  const loading = sectionsLoading || facultyLoading;

  // The open panel always reflects the latest section data (after edits/code changes)
  const viewingSection = useMemo(
    () => sections.find((s) => s._id === viewingId) || null,
    [sections, viewingId]
  );

  // Every section should have its own room
  const homeless = useMemo(
    () => sections.filter((s) => s.isActive !== false && (!s.homeRoom || s.homeRoom.isActive === false)),
    [sections]
  );
  const [assigningRooms, setAssigningRooms] = useState(false);
  const assignHomeRooms = async () => {
    setAssigningRooms(true);
    try {
      const res = await sectionAPI.assignHomeRooms();
      const { assigned = [], unassigned = [] } = res.data?.data || {};
      toast.success(res.data?.message || 'Home rooms assigned');
      if (assigned.length) toast(assigned.map((a) => `${a.sectionCode} → ${a.roomCode}`).join('\n'), { icon: '🚪', duration: 7000 });
      if (unassigned.length) toast.error(unassigned.map((u) => `${u.sectionCode}: ${u.reason}`).join('\n'), { duration: 9000 });
      await reloadSections();
    } catch (err) {
      toast.error(getErrorMessage(err, 'Could not assign home rooms'));
    } finally {
      setAssigningRooms(false);
    }
  };

  const refresh = async () => {
    setRefreshing(true);
    try {
      await reloadSections();
    } finally {
      setRefreshing(false);
    }
  };

  const handleSubmit = async (formData) => {
    try {
      const res = editingSection
        ? await sectionAPI.update(editingSection._id, formData)
        : await sectionAPI.create(formData);
      toast.success(editingSection ? 'Section updated successfully!' : 'Section created successfully!');
      // Which home room it got, or why it has none
      const note = res.data?.roomNote;
      if (note) toast(note, { icon: res.data?.data?.homeRoom ? '🚪' : '⚠️', duration: 6000 });

      handleCloseModal();
      reloadSections();
    } catch (error) {
      console.error('Error saving section:', error);
      toast.error(error.response?.data?.message || 'Failed to save section');
      throw error; // Re-throw to let modal handle it for field validation
    }
  };

  const handleEdit = (section) => {
    setEditingSection(section);
    setShowModal(true);
  };

  const handleDelete = (section) => {
    const enrolled = section.currentStudents || 0;
    setConfirmDialog({
      isOpen: true,
      title: 'Delete Section',
      message:
        enrolled > 0
          ? `This section has ${enrolled} enrolled student${enrolled === 1 ? '' : 's'}. Deleting it removes the section and all associated data.`
          : 'Are you sure you want to delete this section? All associated data will be removed.',
      itemName: `${section.sectionCode} (${section.program} ${section.yearLevel}-${section.sectionLetter})`,
      onConfirm: async () => {
        try {
          await sectionAPI.delete(section._id);
          toast.success('Section deleted successfully!');
          if (viewingId === section._id) setViewingId(null);
          reloadSections();
        } catch (error) {
          console.error('Error deleting section:', error);

          // Show specific error message from backend
          if (error.response?.status === 403) {
            const errorMessage = error.response?.data?.message;
            if (errorMessage?.includes('program')) {
              toast.error(errorMessage);
            } else {
              toast.error('You do not have permission to delete this section');
            }
          } else {
            toast.error(error.response?.data?.message || 'Failed to delete section');
          }
        } finally {
          closeConfirmDialog();
        }
      }
    });
  };

  const handleCloseModal = () => {
    setShowModal(false);
    setEditingSection(null);
  };

  // Opens the renew window; a full section has to raise its capacity there
  const handleRegenerateCode = (section) => setRenewing(section);

  const handleCopyCode = (code) => {
    navigator.clipboard?.writeText(code);
    toast.success('Enrollment code copied!');
  };

  // Share as a link instead: a student who opens it signs in and is enrolled
  // in the section automatically (see JoinSectionPage)
  const joinLinkFor = (code) => `${window.location.origin}/join/${code}`;
  const handleCopyLink = (section) => {
    navigator.clipboard?.writeText(joinLinkFor(section.enrollmentCode));
    toast.success(`Join link for ${section.sectionCode} copied`);
  };

  const clearFilters = () => {
    setSearchTerm('');
    setFilterProgram('');
    setFilterShift('');
    setFilterYear('');
  };

  const hasFilters = !!(searchTerm || filterProgram || filterShift || filterYear);

  const filteredSections = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    const rows = sections.filter((section) => {
      const matchesSearch =
        !q ||
        (section.sectionCode || '').toLowerCase().includes(q) ||
        (section.program || '').toLowerCase().includes(q) ||
        adviserNameOf(section).toLowerCase().includes(q) ||
        (section.enrollmentCode || '').toLowerCase().includes(q);
      const matchesProgram = lockedProgram
        ? section.program === lockedProgram
        : !filterProgram || section.program === filterProgram;
      const matchesShift = !filterShift || section.shift === filterShift;
      const matchesYear = !filterYear || section.yearLevel === parseInt(filterYear, 10);

      return matchesSearch && matchesProgram && matchesShift && matchesYear;
    });

    return [...rows].sort((a, b) => {
      switch (sortKey) {
        case 'year':
          return (a.yearLevel || 0) - (b.yearLevel || 0) ||
            (a.sectionCode || '').localeCompare(b.sectionCode || '');
        case 'fill':
          return fillPct(b) - fillPct(a);
        case 'students':
          return (b.currentStudents || 0) - (a.currentStudents || 0);
        case 'code':
        default:
          return (a.sectionCode || '').localeCompare(b.sectionCode || '');
      }
    });
  }, [sections, searchTerm, filterProgram, lockedProgram, filterShift, filterYear, sortKey]);

  // Calculate statistics
  const stats = useMemo(() => {
    const totalStudents = sections.reduce((sum, s) => sum + (s.currentStudents || 0), 0);
    const totalSeats = sections.reduce((sum, s) => sum + (s.maxStudents || 0), 0);
    return {
      total: sections.length,
      day: sections.filter(s => s.shift === 'Day').length,
      night: sections.filter(s => s.shift === 'Night').length,
      totalStudents,
      averageCapacity: totalSeats > 0 ? Math.round((totalStudents / totalSeats) * 100) : 0
    };
  }, [sections]);

  const toggleShift = (shift) => setFilterShift((cur) => (cur === shift ? '' : shift));

  const selectClass =
    'px-3 py-2.5 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 dark:bg-gray-700 dark:border-gray-600 dark:text-white text-sm transition-all';

  const stop = (fn) => (e) => {
    e.stopPropagation();
    fn();
  };

  const openStudents = (section) => setViewingId(section._id);

  const cardKeyDown = (section) => (e) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openStudents(section);
    }
  };

  return (
    <Layout>
      <div className="p-4 md:p-6 max-w-7xl mx-auto">
        {/* Header */}
        <div className="mb-6">
          <div className="flex items-center justify-between gap-3 mb-2">
            <h1 className="text-2xl md:text-3xl font-bold text-gray-900 dark:text-white">
              Section Management
            </h1>
            <div className="flex items-center gap-2">
              <button
                onClick={refresh}
                disabled={refreshing}
                title="Refresh sections"
                className="p-2.5 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 rounded-lg transition-colors disabled:opacity-60"
              >
                <RefreshCw className={`w-5 h-5 ${refreshing ? 'animate-spin' : ''}`} />
              </button>
              <button
                onClick={() => setShowModal(true)}
                className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg transition-colors shadow-md hover:shadow-lg"
              >
                <Plus className="w-5 h-5" />
                <span className="hidden sm:inline">Add Section</span>
              </button>
            </div>
          </div>
          <p className="text-gray-600 dark:text-gray-400 text-sm md:text-base">
            Create and manage sections with Day/Evening shift indicators. Click a section to see who is enrolled.
          </p>
          <CurrentTermBar />
          {!loading && homeless.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-3 rounded-lg border border-orange-200 bg-orange-50 px-3 py-2 text-sm text-orange-900 dark:border-orange-800/60 dark:bg-orange-900/20 dark:text-orange-100">
              <DoorOpen className="h-4 w-4 flex-shrink-0" />
              <span className="flex-1">
                <strong>{homeless.length} section{homeless.length === 1 ? ' has' : 's have'} no home room:</strong>{' '}
                {homeless.slice(0, 6).map((s) => s.sectionCode).join(', ')}{homeless.length > 6 ? '…' : ''}.
                {' '}Each section gets its own room, and all of its classes are held there.
              </span>
              <button
                type="button"
                onClick={assignHomeRooms}
                disabled={assigningRooms}
                className="inline-flex items-center gap-1.5 rounded-lg bg-orange-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-orange-700 disabled:opacity-60"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${assigningRooms ? 'animate-spin' : ''}`} />
                {assigningRooms ? 'Assigning…' : 'Assign home rooms'}
              </button>
            </div>
          )}
        </div>

        {/* Statistics Cards. Day and Evening double as quick shift filters. */}
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3 md:gap-4 mb-6">
          <StatCard loading={loading} icon={BookOpen} label="Total" value={stats.total} hint="Sections" tone="indigo" onClick={clearFilters} title="Show all sections" />

          <StatCard loading={loading} icon={Sun} label="Day" value={stats.day} hint="Day shift · click to filter" tone="yellow" active={filterShift === 'Day'} onClick={() => toggleShift('Day')} title="Filter Day shift" />

          <StatCard loading={loading} icon={Moon} label="Evening" value={stats.night} hint="Evening shift · click to filter" tone="blue" active={filterShift === 'Night'} onClick={() => toggleShift('Night')} title="Filter Evening shift" />

          <StatCard loading={loading} icon={Users} label="Students" value={stats.totalStudents} hint="Total Enrolled" tone="blue" />

          <StatCard loading={loading} icon={TrendingUp} label="Capacity" value={<>{stats.averageCapacity}%</>} hint="Avg. Filled" tone="blue" className="col-span-2 md:col-span-1" />
        </div>

        {/* Search and Filters */}
        <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-4 mb-6 shadow-sm">
          <div className="flex flex-col lg:flex-row gap-4">
            {/* Search */}
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 w-5 h-5 pointer-events-none" />
              <input
                type="text"
                placeholder="Search by section code, program, adviser or enrollment code..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full pl-10 pr-10 py-2.5 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 dark:bg-gray-700 dark:border-gray-600 dark:text-white transition-all"
              />
              {searchTerm && (
                <button
                  onClick={() => setSearchTerm('')}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
                  title="Clear search"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            {/* Filters */}
            <div className="flex flex-wrap gap-2">
              {!lockedProgram && (
                <select
                  value={filterProgram}
                  onChange={(e) => setFilterProgram(e.target.value)}
                  title="Program"
                  aria-label="Program"
                  className={selectClass}
                >
                  <option value="">All Programs</option>
                  {programs.map(prog => (
                    <option key={prog} value={prog}>{prog}</option>
                  ))}
                </select>
              )}

              <select
                value={filterYear}
                onChange={(e) => setFilterYear(e.target.value)}
                title="Year level"
                className={selectClass}
              >
                <option value="">All Years</option>
                {YEAR_LEVELS.map(year => (
                  <option key={year} value={year}>Year {year}</option>
                ))}
              </select>

              <select
                value={filterShift}
                onChange={(e) => setFilterShift(e.target.value)}
                title="Shift"
                className={selectClass}
              >
                <option value="">All Shifts</option>
                <option value="Day">Day</option>
                <option value="Night">Evening</option>
              </select>

              <select
                value={sortKey}
                onChange={(e) => setSortKey(e.target.value)}
                title="Sort by"
                className={selectClass}
              >
                {SORT_OPTIONS.map(o => (
                  <option key={o.key} value={o.key}>Sort: {o.label}</option>
                ))}
              </select>

              {/* View Toggle */}
              <div className="flex border border-gray-300 dark:border-gray-600 rounded-lg overflow-hidden">
                <button
                  onClick={() => setViewMode('grid')}
                  className={`px-3 py-2 transition-colors ${
                    viewMode === 'grid'
                      ? 'bg-blue-600 text-white'
                      : 'bg-white dark:bg-gray-700 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-600'
                  }`}
                  title="Grid View"
                >
                  <Grid3x3 className="w-5 h-5" />
                </button>
                <button
                  onClick={() => setViewMode('list')}
                  className={`px-3 py-2 border-l border-gray-300 dark:border-gray-600 transition-colors ${
                    viewMode === 'list'
                      ? 'bg-blue-600 text-white'
                      : 'bg-white dark:bg-gray-700 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-600'
                  }`}
                  title="List View"
                >
                  <List className="w-5 h-5" />
                </button>
              </div>
            </div>
          </div>

          {/* Active Filters */}
          {hasFilters && (
            <div className="flex flex-wrap items-center gap-2 mt-3 pt-3 border-t border-gray-200 dark:border-gray-700">
              <span className="text-sm text-gray-600 dark:text-gray-400">Active filters:</span>
              {searchTerm && <Chip onRemove={() => setSearchTerm('')}>Search: {searchTerm}</Chip>}
              {filterProgram && <Chip onRemove={() => setFilterProgram('')}>Program: {filterProgram}</Chip>}
              {filterYear && <Chip onRemove={() => setFilterYear('')}>Year: {filterYear}</Chip>}
              {filterShift && <Chip onRemove={() => setFilterShift('')}>Shift: {filterShift}</Chip>}
              <button
                onClick={clearFilters}
                className="text-xs text-red-600 dark:text-red-400 hover:underline"
              >
                Clear all
              </button>
              <span className="ml-auto text-xs text-gray-500 dark:text-gray-400">
                {filteredSections.length} of {sections.length}
              </span>
            </div>
          )}
        </div>

        {/* Sections Grid or List */}
        {loading ? (
          <GridSkeleton />
        ) : sectionsError && sections.length === 0 ? (
          <div className="text-center py-16 bg-white dark:bg-gray-800 rounded-xl border border-red-200 dark:border-red-800">
            <AlertTriangle className="w-14 h-14 text-red-500 mx-auto mb-4" />
            <h3 className="text-xl font-semibold text-gray-900 dark:text-white mb-2">
              Couldn't load sections
            </h3>
            <p className="text-gray-600 dark:text-gray-400 mb-6">Check your connection and try again.</p>
            <button
              onClick={refresh}
              className="px-5 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg transition-colors inline-flex items-center gap-2 text-sm font-medium"
            >
              <RefreshCw className="w-4 h-4" /> Retry
            </button>
          </div>
        ) : filteredSections.length === 0 ? (
          <div className="text-center py-16 bg-white dark:bg-gray-800 rounded-xl border-2 border-dashed border-gray-300 dark:border-gray-600">
            <BookOpen className="w-20 h-20 text-gray-400 mx-auto mb-4" />
            <h3 className="text-xl font-semibold text-gray-900 dark:text-white mb-2">
              {sections.length === 0 ? 'No sections created yet' : 'No sections match your filters'}
            </h3>
            <p className="text-gray-600 dark:text-gray-400 mb-6">
              {sections.length === 0
                ? 'Get started by creating your first section'
                : 'Try adjusting your search or filter criteria'
              }
            </p>
            {sections.length === 0 ? (
              <button
                onClick={() => setShowModal(true)}
                className="px-6 py-3 bg-blue-600 hover:bg-blue-700 text-white rounded-lg transition-colors inline-flex items-center gap-2"
              >
                <Plus className="w-5 h-5" />
                Create First Section
              </button>
            ) : (
              <button
                onClick={clearFilters}
                className="px-5 py-2.5 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-600 rounded-lg transition-colors text-sm font-medium"
              >
                Clear filters
              </button>
            )}
          </div>
        ) : viewMode === 'grid' ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 sk-stagger">
            {filteredSections.map((section) => {
              const pct = fillPct(section);
              const adviserName = adviserNameOf(section);
              return (
                <div
                  key={section._id}
                  role="button"
                  tabIndex={0}
                  onClick={() => openStudents(section)}
                  onKeyDown={cardKeyDown(section)}
                  title="Click to see enrolled students"
                  className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-5 hover:shadow-xl hover:border-blue-300 dark:hover:border-blue-700 transition-all duration-200 cursor-pointer focus:outline-none focus:ring-2 focus:ring-blue-500 flex flex-col"
                >
                  {/* Section Header */}
                  <div className="flex items-start justify-between gap-3 mb-4">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-1">
                        <GraduationCap className="w-5 h-5 text-blue-600 dark:text-blue-400 flex-shrink-0" />
                        <h3 className="text-xl font-bold text-gray-900 dark:text-white truncate">
                          {section.sectionCode}
                        </h3>
                      </div>
                      <p className="text-sm text-gray-600 dark:text-gray-400 font-medium">
                        {section.program} • Year {section.yearLevel}
                      </p>
                      {/* Enrollment Code Badge */}
                      {section.enrollmentCode ? (() => {
                        const expired = isSectionFull(section);
                        return (
                        <div>
                        <div className="mt-2 flex items-center gap-2">
                          <div className={`rounded-lg border border-dashed px-3 py-1.5 ${expired ? 'border-orange-300 bg-orange-50 dark:border-orange-700 dark:bg-orange-900/20' : 'border-gray-300 bg-gray-50 dark:border-gray-600 dark:bg-gray-900/40'}`}>
                            <p className={`text-xs font-medium ${expired ? 'text-orange-700 dark:text-orange-300' : 'text-gray-500 dark:text-gray-400'}`}>
                              {expired ? 'Code expired · section full' : 'Enrollment Code:'}
                            </p>
                            <p className={`text-lg font-bold font-mono tracking-wider ${expired ? 'text-gray-400 line-through dark:text-gray-500' : 'text-gray-900 dark:text-white'}`}>{section.enrollmentCode}</p>
                          </div>
                          <div className="flex flex-col gap-1">
                            <button
                              onClick={stop(() => handleRegenerateCode(section))}
                              className={`p-2 rounded-lg transition-colors ${expired ? 'bg-orange-100 text-orange-700 hover:bg-orange-200 dark:bg-orange-900/40 dark:text-orange-300 dark:hover:bg-orange-900/60' : 'text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700'}`}
                              title={expired ? 'Renew the code (raise capacity)' : 'Renew code'}
                            >
                              <RefreshCw className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                        {/* Share either the code or a join link */}
                        <div className="mt-2 inline-flex overflow-hidden rounded-lg border border-gray-200 text-xs font-medium dark:border-gray-600" role="group" aria-label={`Share ${section.sectionCode}`}>
                          <button
                            type="button"
                            onClick={stop(() => handleCopyCode(section.enrollmentCode))}
                            disabled={expired}
                            title={expired ? 'This code no longer works' : 'Copy the code for students to type in'}
                            className="flex items-center gap-1.5 px-2.5 py-1.5 text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent dark:text-gray-200 dark:hover:bg-gray-700"
                          >
                            <Copy className="h-3.5 w-3.5" /> Copy code
                          </button>
                          <button
                            type="button"
                            onClick={stop(() => handleCopyLink(section))}
                            disabled={expired}
                            title={expired ? 'This link no longer works' : 'Copy a link: students sign in and are enrolled automatically'}
                            className="flex items-center gap-1.5 border-l border-gray-200 px-2.5 py-1.5 text-blue-700 hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent dark:border-gray-600 dark:text-blue-300 dark:hover:bg-blue-900/30"
                          >
                            <Link2 className="h-3.5 w-3.5" /> Copy link
                          </button>
                        </div>
                        </div>
                        );
                      })() : (
                        <div className="mt-2 inline-block">
                          <div className="bg-gray-100 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg px-3 py-1.5">
                            <p className="text-xs text-gray-500 font-medium">Enrollment Code:</p>
                            <p className="text-sm text-gray-400 italic">Not generated yet</p>
                          </div>
                        </div>
                      )}
                    </div>

                    <ShiftBadge shift={section.shift} solid />
                  </div>

                  {/* Capacity */}
                  <div className="mb-4">
                    <div className="flex items-center justify-between text-sm mb-1.5">
                      <span className="text-gray-600 dark:text-gray-400 font-medium flex items-center gap-2">
                        Student Capacity
                        {pct >= 100 && (
                          <span className="px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300 text-[10px] font-bold">
                            FULL
                          </span>
                        )}
                      </span>
                      <span className="font-semibold text-gray-900 dark:text-white">
                        {section.currentStudents || 0} / {section.maxStudents}
                      </span>
                    </div>
                    <div className="w-full bg-gray-200 dark:bg-gray-700 rounded-full h-2.5 overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-500 ${fillBarColor(pct)}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>

                  {/* Section Details */}
                  <div className="space-y-2.5 mb-4 flex-1">
                    {adviserName && (
                      <div className="flex items-center gap-2 text-sm">
                        <div className="w-6 h-6 bg-blue-100 dark:bg-blue-900 rounded-full flex items-center justify-center flex-shrink-0">
                          <UserCheck className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-gray-600 dark:text-gray-400 text-xs">Adviser</p>
                          <p className="font-medium text-gray-900 dark:text-white truncate">{adviserName}</p>
                        </div>
                      </div>
                    )}

                    <div className="flex items-center gap-2 text-sm">
                      <div className={`w-6 h-6 rounded-full flex items-center justify-center flex-shrink-0 ${section.homeRoom?.isActive !== false && section.homeRoom ? 'bg-blue-100 dark:bg-blue-900' : 'bg-orange-100 dark:bg-orange-900/50'}`}>
                        <DoorOpen className={`w-3.5 h-3.5 ${section.homeRoom?.isActive !== false && section.homeRoom ? 'text-blue-600 dark:text-blue-400' : 'text-orange-600 dark:text-orange-400'}`} />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-gray-600 dark:text-gray-400 text-xs">Home Room</p>
                        {section.homeRoom ? (
                          <p className="font-medium text-gray-900 dark:text-white truncate">
                            {section.homeRoom.roomCode}
                            <span className="text-xs font-normal text-gray-500 dark:text-gray-400"> · {section.homeRoom.capacity} seats</span>
                            {section.homeRoom.isActive === false && <span className="text-xs font-semibold text-orange-600"> · deactivated</span>}
                            {section.homeRoom.capacity < section.maxStudents && <span className="text-xs font-semibold text-red-600 dark:text-red-400"> · too small</span>}
                          </p>
                        ) : (
                          <p className="font-medium text-orange-700 dark:text-orange-400">Not assigned</p>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 text-sm">
                      <div className="w-6 h-6 bg-gray-100 dark:bg-gray-700 rounded-full flex items-center justify-center flex-shrink-0">
                        <Calendar className="w-3.5 h-3.5 text-gray-500 dark:text-gray-400" />
                      </div>
                      <div className="flex-1">
                        <p className="text-gray-600 dark:text-gray-400 text-xs">Academic Period</p>
                        <p className="font-medium text-gray-900 dark:text-white">
                          {section.academicYear} • Sem {section.semester}
                        </p>
                      </div>
                    </div>
                  </div>

                  {/* Actions */}
                  <div className="flex gap-2 pt-3 border-t border-gray-200 dark:border-gray-700">
                    <button
                      onClick={stop(() => openStudents(section))}
                      className="flex-1 flex items-center justify-center gap-1.5 px-2 py-2.5 text-sm bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/50 rounded-lg transition-colors font-medium"
                    >
                      <Users className="w-4 h-4" />
                      Students
                    </button>
                    <button
                      onClick={stop(() => handleEdit(section))}
                      className="flex-1 flex items-center justify-center gap-1.5 px-2 py-2.5 text-sm bg-blue-600 hover:bg-blue-700 text-white rounded-lg transition-all shadow-sm hover:shadow-md font-medium"
                    >
                      <Edit2 className="w-4 h-4" />
                      Edit
                    </button>
                    <button
                      onClick={stop(() => handleDelete(section))}
                      className="flex items-center justify-center px-3 py-2.5 text-sm bg-red-600 hover:bg-red-700 text-white rounded-lg transition-all shadow-sm hover:shadow-md"
                      title="Delete"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 overflow-hidden shadow-sm">
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead className="bg-gray-50 dark:bg-gray-700 border-b border-gray-200 dark:border-gray-600">
                  <tr>
                    {['Section', 'Program & Year', 'Shift', 'Students', 'Adviser', 'Academic Year', 'Code'].map((h) => (
                      <th
                        key={h}
                        className="px-4 py-3 text-left text-xs font-semibold text-gray-700 dark:text-gray-300 uppercase tracking-wider"
                      >
                        {h}
                      </th>
                    ))}
                    <th className="px-4 py-3 text-right text-xs font-semibold text-gray-700 dark:text-gray-300 uppercase tracking-wider">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                  {filteredSections.map((section) => {
                    const pct = fillPct(section);
                    const adviserName = adviserNameOf(section);
                    return (
                      <tr
                        key={section._id}
                        onClick={() => openStudents(section)}
                        className="hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors cursor-pointer"
                        title="Click to see enrolled students"
                      >
                        <td className="px-4 py-4 whitespace-nowrap">
                          <div className="flex items-center gap-2">
                            <GraduationCap className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                            <span>
                              <span className="block font-semibold text-gray-900 dark:text-white">
                                {section.sectionCode}
                              </span>
                              <span className={`flex items-center gap-1 text-xs ${section.homeRoom && section.homeRoom.isActive !== false ? 'text-gray-500 dark:text-gray-400' : 'text-orange-600 dark:text-orange-400'}`}>
                                <DoorOpen className="w-3 h-3" />
                                {section.homeRoom ? section.homeRoom.roomCode : 'No home room'}
                              </span>
                            </span>
                          </div>
                        </td>
                        <td className="px-4 py-4 whitespace-nowrap">
                          <div className="text-sm">
                            <div className="font-medium text-gray-900 dark:text-white">{section.program}</div>
                            <div className="text-gray-600 dark:text-gray-400">Year {section.yearLevel}</div>
                          </div>
                        </td>
                        <td className="px-4 py-4 whitespace-nowrap">
                          <ShiftBadge shift={section.shift} />
                        </td>
                        <td className="px-4 py-4 whitespace-nowrap">
                          <div className="flex items-center gap-2">
                            <Users className="w-4 h-4 text-gray-400" />
                            <span className="text-sm text-gray-900 dark:text-white font-medium">
                              {section.currentStudents || 0} / {section.maxStudents}
                            </span>
                          </div>
                          <div className="mt-1 w-24 bg-gray-200 dark:bg-gray-700 rounded-full h-1.5 overflow-hidden">
                            <div className={`h-full rounded-full ${fillBarColor(pct)}`} style={{ width: `${pct}%` }} />
                          </div>
                        </td>
                        <td className="px-4 py-4">
                          {adviserName ? (
                            <div className="text-sm text-gray-900 dark:text-white">{adviserName}</div>
                          ) : (
                            <span className="text-sm text-gray-400 italic">No adviser</span>
                          )}
                        </td>
                        <td className="px-4 py-4 whitespace-nowrap">
                          <div className="text-sm text-gray-900 dark:text-white">
                            {section.academicYear}
                          </div>
                          <div className="text-xs text-gray-600 dark:text-gray-400">
                            Semester {section.semester}
                          </div>
                        </td>
                        <td className="px-4 py-4 whitespace-nowrap">
                          {section.enrollmentCode && isSectionFull(section) ? (
                            <button
                              onClick={stop(() => handleRegenerateCode(section))}
                              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-orange-100 dark:bg-orange-900/40 text-orange-800 dark:text-orange-200 text-xs font-medium hover:bg-orange-200 dark:hover:bg-orange-900/60 transition-colors"
                              title="Section full: the code expired. Click to raise capacity and renew."
                            >
                              <span className="font-mono line-through opacity-70">{section.enrollmentCode}</span> Expired · Renew
                            </button>
                          ) : section.enrollmentCode ? (
                            <>
                            <button
                              onClick={stop(() => handleCopyCode(section.enrollmentCode))}
                              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-gray-100 dark:bg-gray-700/60 text-gray-800 dark:text-gray-200 font-mono text-xs tracking-wider hover:bg-emerald-200 dark:hover:bg-emerald-900/60 transition-colors"
                              title="Copy enrollment code"
                            >
                              {section.enrollmentCode}
                              <Copy className="w-3 h-3" />
                            </button>
                            <button
                              onClick={stop(() => handleCopyLink(section))}
                              className="ml-1 inline-flex items-center rounded-md p-1 text-blue-700 hover:bg-blue-50 dark:text-blue-300 dark:hover:bg-blue-900/30"
                              title="Copy join link"
                              aria-label={`Copy join link for ${section.sectionCode}`}
                            >
                              <Link2 className="w-3.5 h-3.5" />
                            </button>
                            </>
                          ) : (
                            <span className="text-xs text-gray-400 italic">None</span>
                          )}
                        </td>
                        <td className="px-4 py-4 whitespace-nowrap text-right">
                          <div className="flex items-center justify-end gap-1">
                            <button
                              onClick={stop(() => openStudents(section))}
                              className="p-2 text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-900 rounded-lg transition-colors"
                              title="View students"
                            >
                              <Users className="w-4 h-4" />
                            </button>
                            <button
                              onClick={stop(() => handleEdit(section))}
                              className="p-2 text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-900 rounded-lg transition-colors"
                              title="Edit"
                            >
                              <Edit2 className="w-4 h-4" />
                            </button>
                            <button
                              onClick={stop(() => handleDelete(section))}
                              className="p-2 text-red-600 hover:bg-red-50 dark:hover:bg-red-900 rounded-lg transition-colors"
                              title="Delete"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Enrolled students panel */}
        {viewingSection && (
          <SectionStudentsPanel
            section={viewingSection}
            onClose={() => setViewingId(null)}
            onEdit={(s) => {
              setViewingId(null);
              handleEdit(s);
            }}
            onCopyCode={handleCopyCode}
          />
        )}

        {/* Create/Edit Modal */}
        {showModal && (
          <SectionModal
            section={editingSection}
            faculty={faculty}
            onClose={handleCloseModal}
            onSubmit={handleSubmit}
          />
        )}

        {/* Confirm Dialog */}
        {renewing && (
          <RenewCodeModal
            section={renewing}
            onClose={() => setRenewing(null)}
            onRenewed={() => { setRenewing(null); reloadSections(); }}
          />
        )}
        <ConfirmDialog
          isOpen={confirmDialog.isOpen}
          onClose={closeConfirmDialog}
          onConfirm={confirmDialog.onConfirm}
          title={confirmDialog.title}
          message={confirmDialog.message}
          itemName={confirmDialog.itemName}
          type={confirmDialog.type}
          confirmText={confirmDialog.confirmText}
        />
      </div>
    </Layout>
  );
};

export default SectionPage;
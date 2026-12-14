import React, { useCallback, useEffect, useState } from 'react';
import {
  X, AlertTriangle, CheckCircle, Clock, MapPin, User, Wand2,
  RefreshCw, Loader2, ShieldAlert
} from 'lucide-react';
import { scheduleAPI, getErrorMessage } from '../services/api';
import toast from 'react-hot-toast';

/**
 * Automatic conflict resolution (panelist recommendation #5, ROI).
 *
 * Loads detected conflicts together with the conflict-free fixes the backend
 * proposed for each, lets the scheduling officer review and apply one, then
 * re-validates. Published classes require an explicit confirmation before they
 * are changed, because students and faculty already see them.
 */

const TYPE_META = {
  FACULTY_DOUBLE_BOOKING: { icon: User, label: 'Teacher double-booked' },
  ROOM_DOUBLE_BOOKING: { icon: MapPin, label: 'Room double-booked' },
  SECTION_DOUBLE_BOOKING: { icon: Clock, label: 'Section double-booked' }
};

const ConflictResolverModal = ({ open, onClose, academicYear, semester, onApplied }) => {
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [applyingKey, setApplyingKey] = useState(null);
  // A proposal waiting on confirmation because it touches a published class.
  const [pendingConfirm, setPendingConfirm] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const params = {};
      if (academicYear) params.academicYear = academicYear;
      if (semester !== undefined && semester !== null) params.semester = semester;
      const res = await scheduleAPI.getConflictResolutions(params);
      setData(res.data?.data || null);
    } catch (err) {
      setError(getErrorMessage(err) || 'Could not load conflict resolutions.');
    } finally {
      setLoading(false);
    }
  }, [academicYear, semester]);

  useEffect(() => {
    if (open) {
      setPendingConfirm(null);
      load();
    }
  }, [open, load]);

  const applyOption = useCallback(async (option, { confirm = false } = {}) => {
    const key = `${option.scheduleId}-${option.kind}-${option.newRoom || ''}-${option.newDay || ''}-${option.newStartTime || ''}`;
    setApplyingKey(key);
    try {
      await scheduleAPI.resolveConflict({ ...option, confirm });
      toast.success('Conflict resolved.');
      setPendingConfirm(null);
      await load();
      if (onApplied) onApplied();
    } catch (err) {
      const resp = err?.response?.data;
      if (resp?.requiresConfirmation) {
        // Published class — surface an explicit confirmation step.
        setPendingConfirm({ option, message: resp.message });
      } else {
        toast.error(getErrorMessage(err) || 'Could not apply this fix.');
        // The timetable may have shifted under us; reload the proposals.
        await load();
      }
    } finally {
      setApplyingKey(null);
    }
  }, [load, onApplied]);

  if (!open) return null;

  const items = data?.items || [];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true">
      <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-2xl w-full max-w-3xl max-h-[85vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between p-5 border-b border-gray-200 dark:border-gray-700">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-blue-50 dark:bg-blue-900/40">
              <Wand2 className="text-blue-600 dark:text-blue-300" size={22} />
            </div>
            <div>
              <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Automatic Conflict Resolution</h2>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                Review the suggested conflict-free fixes and apply the one you want.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={load}
              disabled={loading}
              className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-50"
              aria-label="Refresh"
              title="Re-check conflicts"
            >
              <RefreshCw size={18} className={loading ? 'animate-spin' : ''} />
            </button>
            <button
              onClick={onClose}
              className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700"
              aria-label="Close"
            >
              <X size={20} />
            </button>
          </div>
        </div>

        {/* Summary strip */}
        {data && !loading && (
          <div className="flex flex-wrap gap-4 px-5 py-3 text-sm border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/40">
            <span className="text-gray-700 dark:text-gray-200">
              <strong>{data.totalConflicts}</strong> conflict{data.totalConflicts !== 1 ? 's' : ''}
            </span>
            <span className="text-green-700 dark:text-green-400">
              <strong>{data.resolvable}</strong> auto-resolvable
            </span>
            {data.unresolvable > 0 && (
              <span className="text-orange-700 dark:text-orange-400">
                <strong>{data.unresolvable}</strong> need a manual change
              </span>
            )}
          </div>
        )}

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {loading && (
            <div className="flex flex-col items-center justify-center py-16 text-gray-500 dark:text-gray-400">
              <Loader2 className="animate-spin mb-3" size={28} />
              <p className="text-sm">Analysing the timetable…</p>
            </div>
          )}

          {!loading && error && (
            <div className="flex items-start gap-3 p-4 rounded-lg bg-red-50 border border-red-200 dark:bg-red-900/30 dark:border-red-700">
              <AlertTriangle className="text-red-600 dark:text-red-400 mt-0.5" size={20} />
              <p className="text-sm text-red-800 dark:text-red-200">{error}</p>
            </div>
          )}

          {!loading && !error && items.length === 0 && (
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <CheckCircle className="text-green-500 mb-3" size={40} />
              <h3 className="font-semibold text-gray-900 dark:text-white">No conflicts to resolve</h3>
              <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
                This term&apos;s timetable is conflict-free.
              </p>
            </div>
          )}

          {!loading && !error && items.map((item, idx) => {
            const meta = TYPE_META[item.conflict?.type] || { icon: AlertTriangle, label: item.conflict?.type || 'Conflict' };
            const Icon = meta.icon;
            const mover = item.mover;
            return (
              <div key={idx} className="rounded-xl border border-gray-200 dark:border-gray-700 overflow-hidden">
                {/* Conflict header */}
                <div className="flex items-start gap-3 p-4 bg-red-50 dark:bg-red-900/20 border-b border-gray-200 dark:border-gray-700">
                  <Icon className="text-red-600 dark:text-red-400 mt-0.5 shrink-0" size={18} />
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-semibold text-red-900 dark:text-red-100">{meta.label}</p>
                    <p className="text-xs text-red-800 dark:text-red-200 mt-0.5">
                      {item.conflict?.day} · {item.conflict?.timeRange}
                    </p>
                    {item.conflict?.message && (
                      <p className="text-xs text-gray-600 dark:text-gray-300 mt-1">{item.conflict.message}</p>
                    )}
                  </div>
                </div>

                {/* Proposed fixes */}
                <div className="p-4 space-y-2">
                  {mover && (
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      Suggested to move:{' '}
                      <span className="font-medium text-gray-700 dark:text-gray-200">
                        {mover.subject} — {mover.section}
                      </span>
                      {mover.published && (
                        <span className="ml-2 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300 text-[11px] font-medium">
                          Published
                        </span>
                      )}
                    </p>
                  )}

                  {item.options && item.options.length > 0 ? (
                    <div className="flex flex-col gap-2">
                      {item.options.map((option, oidx) => {
                        const key = `${option.scheduleId}-${option.kind}-${option.newRoom || ''}-${option.newDay || ''}-${option.newStartTime || ''}`;
                        const busy = applyingKey === key;
                        return (
                          <button
                            key={oidx}
                            onClick={() => applyOption(option)}
                            disabled={!!applyingKey}
                            className="flex items-center justify-between gap-3 w-full text-left px-3 py-2 rounded-lg border border-gray-200 dark:border-gray-600 hover:border-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/20 disabled:opacity-50 transition-colors"
                          >
                            <span className="flex items-center gap-2 text-sm text-gray-800 dark:text-gray-100">
                              {option.kind === 'room' ? <MapPin size={15} /> : <Clock size={15} />}
                              {option.label}
                            </span>
                            {busy ? (
                              <Loader2 size={15} className="animate-spin text-blue-600" />
                            ) : (
                              <span className="text-xs font-medium text-blue-600 dark:text-blue-400">Apply</span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="flex items-start gap-2 p-2.5 rounded-lg bg-orange-50 dark:bg-orange-900/20 border border-orange-200 dark:border-orange-700">
                      <AlertTriangle className="text-orange-600 dark:text-orange-400 mt-0.5 shrink-0" size={15} />
                      <p className="text-xs text-orange-800 dark:text-orange-200">
                        {item.reason || 'No automatic fix was found — this one needs a manual change.'}
                      </p>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Footer */}
        <div className="p-4 border-t border-gray-200 dark:border-gray-700 flex justify-end">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium rounded-lg bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-gray-600"
          >
            Close
          </button>
        </div>
      </div>

      {/* Published-class confirmation */}
      {pendingConfirm && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-2xl w-full max-w-md p-6">
            <div className="flex items-start gap-3">
              <div className="p-2 rounded-lg bg-blue-50 dark:bg-blue-900/40 shrink-0">
                <ShieldAlert className="text-blue-600 dark:text-blue-300" size={22} />
              </div>
              <div>
                <h3 className="text-base font-semibold text-gray-900 dark:text-white">Change a published class?</h3>
                <p className="text-sm text-gray-600 dark:text-gray-300 mt-1">
                  {pendingConfirm.message || 'This class is published — students and faculty already see it.'}
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2 mt-6">
              <button
                onClick={() => setPendingConfirm(null)}
                disabled={!!applyingKey}
                className="px-4 py-2 text-sm font-medium rounded-lg bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-gray-600 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={() => applyOption(pendingConfirm.option, { confirm: true })}
                disabled={!!applyingKey}
                className="px-4 py-2 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 inline-flex items-center gap-2"
              >
                {applyingKey && <Loader2 size={15} className="animate-spin" />}
                Change it anyway
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ConflictResolverModal;

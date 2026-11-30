import React, { useState, useEffect } from 'react';
import { UserX, CheckCircle2, Clock, Mail, Building2, GraduationCap, XCircle, RefreshCw, Search } from 'lucide-react';
import { ModalShell, ModalHeader, ModalBody, ModalFooter, ModalButton } from '../components/modal/ModalShell';
import toast from 'react-hot-toast';
import api from '../services/api';
import Layout from '../components/Layout';
import AnimatedCheckIcon from '../components/AnimatedCheckIcon';
import { Bone, SkeletonRegion } from '../components/ui/Skeleton';
import dashboardBg from '../assets/images/backgrounds/bg.jpg';
import { useConfirm } from '../context/ConfirmContext';

import { getErrorMessage } from '../services/api';
const REJECT_REASONS = [
  'Not a CTU Daanbantayan faculty member',
  'Duplicate of an existing account',
  'Details are incomplete or incorrect',
];

const FacultyApprovalPage = () => {
  const confirm = useConfirm();
  const [pendingFaculty, setPendingFaculty] = useState([]);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState(null);
  const [showRejectModal, setShowRejectModal] = useState(false);
  const [selectedFaculty, setSelectedFaculty] = useState(null);
  const [rejectionReason, setRejectionReason] = useState('');
  const [search, setSearch] = useState('');

  useEffect(() => {
    fetchPendingFaculty();
  }, []);

  const fetchPendingFaculty = async () => {
    try {
      setLoading(true);
      const response = await api.get('/faculty/pending');
      setPendingFaculty(response.data.data || []);
    } catch (error) {
      console.error('Error fetching pending faculty:', error);
      toast.error(getErrorMessage(error, 'Failed to load pending faculty accounts'));
    } finally {
      setLoading(false);
    }
  };

  const handleApprove = async (facultyId, facultyName) => {
    if (!(await confirm({
      title: `Approve ${facultyName}?`,
      message: 'They can sign in right away and will appear in Faculty and the schedule generator.',
      confirmText: 'Approve',
      footnote: null,
    }))) {
      return;
    }

    try {
      setActionLoading(facultyId);
      await api.put(`/faculty/${facultyId}/approve`);
      toast.success(`${facultyName} has been approved!`);
      
      // Remove from list
      setPendingFaculty(prev => prev.filter(f => f._id !== facultyId));
    } catch (error) {
      console.error('Error approving faculty:', error);
      toast.error(error.response?.data?.message || 'Failed to approve faculty account');
    } finally {
      setActionLoading(null);
    }
  };

  const handleRejectClick = (faculty) => {
    setSelectedFaculty(faculty);
    setRejectionReason('');
    setShowRejectModal(true);
  };

  const handleRejectConfirm = async () => {
    if (!rejectionReason.trim()) {
      toast.error('Please provide a reason for rejection');
      return;
    }

    try {
      setActionLoading(selectedFaculty._id);
      await api.put(`/faculty/${selectedFaculty._id}/reject`, {
        reason: rejectionReason.trim()
      });
      toast.success(`${selectedFaculty.fullName} has been rejected`);
      
      // Remove from list
      setPendingFaculty(prev => prev.filter(f => f._id !== selectedFaculty._id));
      setShowRejectModal(false);
      setSelectedFaculty(null);
      setRejectionReason('');
    } catch (error) {
      console.error('Error rejecting faculty:', error);
      toast.error(error.response?.data?.message || 'Failed to reject faculty account');
    } finally {
      setActionLoading(null);
    }
  };

  const formatDate = (dateString) => {
    if (!dateString) return 'N/A';
    const date = new Date(dateString);
    return date.toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  };

  const closeReject = () => {
    setShowRejectModal(false);
    setSelectedFaculty(null);
    setRejectionReason('');
  };

  const q = search.trim().toLowerCase();
  const filtered = q
    ? pendingFaculty.filter((f) => [
        f.fullName, f.firstName, f.lastName, f.email,
        f.facultyProfile?.department, f.facultyProfile?.qualification,
      ].filter(Boolean).join(' ').toLowerCase().includes(q))
    : pendingFaculty;

  return (
    <Layout>
      <div className="mx-auto max-w-6xl">
        {/* Header: stacks on phones, side by side from small tablets up */}
        <div className="mb-6 sm:mb-8">
          <div
            className="rounded-2xl shadow-xl p-5 sm:p-8 text-white bg-cover bg-center relative overflow-hidden"
            style={{
              backgroundImage: `linear-gradient(rgba(0, 0, 0, 0.6), rgba(0, 0, 0, 0.7)), url(${dashboardBg})`
            }}
          >
            <div className="relative z-10 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <h1 className="mb-1 text-2xl font-bold sm:mb-2 sm:text-3xl lg:text-4xl">
                  Faculty Approval Queue
                </h1>
                <p className="text-sm text-white/90 sm:text-lg">
                  Review and approve pending faculty registrations
                </p>
              </div>
              <div className="flex items-baseline gap-2 self-start rounded-xl bg-white/10 px-4 py-2 sm:block sm:self-auto sm:bg-transparent sm:p-0 sm:text-right">
                <div className="text-3xl font-bold sm:text-5xl">{loading ? <span className="inline-block h-12 w-14 rounded-lg bg-white/20 align-middle" aria-hidden="true" /> : pendingFaculty.length}</div>
                <div className="text-sm text-white/80 sm:text-base">Pending</div>
              </div>
            </div>
          </div>
        </div>

        {/* Content */}
        <div>
          {loading ? (
            <SkeletonRegion label="Loading pending approvals" className="space-y-2.5">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="flex items-center gap-3 rounded-xl border border-gray-200 bg-white p-3 dark:border-gray-700 dark:bg-gray-800">
                  <Bone className="h-11 w-11 flex-shrink-0 rounded-lg" />
                  <div className="min-w-0 flex-1">
                    <span className="flex h-4 items-center"><Bone className="h-3.5 w-40" /></span>
                    <span className="mt-1.5 flex h-3 items-center"><Bone className="h-2.5 w-56 max-w-full" /></span>
                  </div>
                  <Bone className="hidden h-9 w-24 rounded-lg sm:block" />
                  <Bone className="hidden h-9 w-24 rounded-lg sm:block" />
                </div>
              ))}
            </SkeletonRegion>
          ) : pendingFaculty.length === 0 ? (
            <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-lg px-6 py-10 sm:p-12 text-center">
              <div className="w-20 h-20 mx-auto mb-4">
                <AnimatedCheckIcon className="w-20 h-20" variant="solid" />
              </div>
              <h2 className="text-xl sm:text-2xl font-bold text-gray-900 dark:text-white mb-2">
                All Caught Up!
              </h2>
              <p className="text-gray-600 dark:text-gray-400">
                There are no pending faculty registrations at the moment.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {/* Search — the queue stays usable when there are many pending */}
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search by name, email or department…"
                  className="w-full rounded-xl border border-gray-200 bg-white py-2.5 pl-10 pr-20 text-sm text-gray-900 placeholder-gray-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20 dark:border-gray-700 dark:bg-gray-800 dark:text-white"
                />
                {search && (
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-400">
                    {filtered.length} of {pendingFaculty.length}
                  </span>
                )}
              </div>

              {filtered.length === 0 ? (
                <div className="rounded-xl border border-dashed border-gray-300 py-10 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
                  No pending faculty match “{search}”.
                </div>
              ) : (
                <div className="space-y-2.5 sk-stagger">
                  {filtered.map((faculty) => {
                    const name = faculty.fullName || `${faculty.firstName} ${faculty.lastName}`;
                    const busy = actionLoading === faculty._id;
                    const qualification = faculty.facultyProfile?.qualification;
                    return (
                      <div
                        key={faculty._id}
                        className="flex flex-col gap-3 rounded-xl border border-orange-200/70 bg-white p-3 shadow-sm transition-shadow hover:shadow-md dark:border-orange-900/40 dark:bg-gray-800 sm:flex-row sm:items-center sm:gap-4"
                      >
                        {/* Identity */}
                        <div className="flex min-w-0 flex-1 items-center gap-3">
                          <div className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-blue-500 to-blue-600 font-bold text-white">
                            {faculty.firstName?.charAt(0)}{faculty.lastName?.charAt(0)}
                          </div>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                              <h3 className="truncate font-semibold text-gray-900 dark:text-white">{name}</h3>
                              <span className="inline-flex flex-shrink-0 items-center gap-1 rounded-full bg-orange-100 px-2 py-0.5 text-[11px] font-medium text-orange-700 dark:bg-orange-900/30 dark:text-orange-300">
                                <Clock className="h-3 w-3" /> {formatDate(faculty.pendingApprovalDate)}
                              </span>
                            </div>
                            <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-gray-500 dark:text-gray-400">
                              <span className="inline-flex min-w-0 items-center gap-1">
                                <Mail className="h-3.5 w-3.5 flex-shrink-0" /><span className="truncate">{faculty.email}</span>
                              </span>
                              <span className="opacity-40">·</span>
                              <span className="inline-flex items-center gap-1">
                                <Building2 className="h-3.5 w-3.5 flex-shrink-0" />{faculty.facultyProfile?.department || 'Not specified'}
                              </span>
                              {qualification && qualification !== 'Not specified' && (
                                <>
                                  <span className="opacity-40">·</span>
                                  <span className="inline-flex items-center gap-1">
                                    <GraduationCap className="h-3.5 w-3.5 flex-shrink-0" />{qualification}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>

                        {/* Actions */}
                        <div className="flex items-center gap-2 sm:flex-shrink-0">
                          <button
                            onClick={() => handleApprove(faculty._id, name)}
                            disabled={busy}
                            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-sm font-semibold text-white transition-colors hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50 sm:flex-none"
                          >
                            {busy ? <RefreshCw className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" aria-hidden="true" />}
                            <span>Approve</span>
                          </button>
                          <button
                            onClick={() => handleRejectClick(faculty)}
                            disabled={busy}
                            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2 text-sm font-semibold text-red-700 transition-colors hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-red-900/50 dark:bg-red-900/20 dark:text-red-300 dark:hover:bg-red-900/30 sm:flex-none"
                          >
                            <XCircle className="h-4 w-4" />
                            <span>Reject</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Reject Modal */}
        {showRejectModal && selectedFaculty && (
          <ModalShell onClose={closeReject} size="sm" label="Reject faculty account" busy={actionLoading === selectedFaculty._id}>
            <ModalHeader
              icon={UserX}
              tone="red"
              title="Reject faculty account"
              subtitle={selectedFaculty.fullName || `${selectedFaculty.firstName} ${selectedFaculty.lastName}`}
              onClose={closeReject}
              closeDisabled={actionLoading === selectedFaculty._id}
            />
            <ModalBody className="space-y-3">
              <label htmlFor="reject-reason" className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                Reason
              </label>
              {/* One tap for the usual reasons; still editable */}
              <div className="flex flex-wrap gap-2">
                {REJECT_REASONS.map((reason) => (
                  <button
                    key={reason}
                    type="button"
                    onClick={() => setRejectionReason(reason)}
                    aria-pressed={rejectionReason === reason}
                    className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                      rejectionReason === reason
                        ? 'border-red-500 bg-red-50 text-red-700 dark:bg-red-500/15 dark:text-red-300'
                        : 'border-gray-300 text-gray-600 hover:border-red-300 hover:text-red-700 dark:border-gray-600 dark:text-gray-300'
                    }`}
                  >
                    {reason}
                  </button>
                ))}
              </div>
              <textarea
                id="reject-reason"
                value={rejectionReason}
                onChange={(e) => setRejectionReason(e.target.value)}
                placeholder="Or write a reason..."
                rows={4}
                className="w-full resize-y rounded-lg border border-gray-300 px-3.5 py-2.5 text-sm focus:border-red-500 focus:outline-none focus:ring-2 focus:ring-red-500/30 dark:border-gray-600 dark:bg-gray-700 dark:text-white"
              />
              <p className="text-xs text-gray-500 dark:text-gray-400">
                Recorded in the activity log. The applicant's login is not created.
              </p>
            </ModalBody>
            <ModalFooter>
              <ModalButton variant="secondary" onClick={closeReject} disabled={actionLoading === selectedFaculty._id}>Cancel</ModalButton>
              <ModalButton
                variant="danger"
                onClick={handleRejectConfirm}
                disabled={!rejectionReason.trim()}
                loading={actionLoading === selectedFaculty._id}
                loadingText="Rejecting..."
              >
                Reject account
              </ModalButton>
            </ModalFooter>
          </ModalShell>
        )}
      </div>
    </Layout>
  );
};

export default FacultyApprovalPage;

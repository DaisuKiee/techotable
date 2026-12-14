import axios from 'axios';

// Create axios instance with default config
const api = axios.create({
  baseURL: process.env.REACT_APP_API_URL || 'http://localhost:5000/api',
  timeout: 60000, // Increased to 60 seconds for Render free tier spin-up
  headers: {
    'Content-Type': 'application/json'
  }
});

// Request interceptor - Add auth token to requests
api.interceptors.request.use(
  (config) => {
    const token = localStorage.getItem('token');
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  },
  (error) => {
    return Promise.reject(error);
  }
);

// Response interceptor - Handle errors globally
const AUTH_ENDPOINTS = ['/auth/login', '/auth/register', '/auth/signup', '/auth/faculty-signup',
  '/auth/forgot-password', '/auth/reset-password', '/auth/verify-email', '/auth/resend-verification',
  '/auth/logout'];

const STATUS_MESSAGES = {
  0: 'Cannot reach the server. Check your connection and try again.',
  408: 'The server took too long to respond. Please try again.',
  413: 'That upload is too large.',
  429: 'Too many requests. Please wait a moment and try again.',
  500: 'Something went wrong on the server. Please try again.',
  502: 'The server is restarting or unavailable. Please try again in a moment.',
  503: 'The server is temporarily unavailable. Please try again in a moment.',
  504: 'The server took too long to respond. Please try again.',
};

/**
 * The one message to show for a failed request. Pages read
 * error.response.data.message, so every failure - including a dead server,
 * a timeout or an HTML error page from a proxy - is given one.
 */
export const getErrorMessage = (error, fallback = 'Something went wrong. Please try again.') => {
  const data = error?.response?.data;
  if (data && typeof data === 'object' && data.message) return data.message;
  return error?.userMessage || fallback;
};

let sessionExpiredHandled = false;

api.interceptors.response.use(
  (response) => response,
  (error) => {
    // Cancelled on purpose (AbortController) - nothing to report
    if (axios.isCancel(error)) return Promise.reject(error);

    const timedOut = error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT';

    if (!error.response) {
      // No response at all: offline, server down, CORS, or timeout. Give it a
      // response-shaped body so `error.response?.data?.message` works everywhere.
      error.isNetworkError = !timedOut;
      error.userMessage = timedOut ? STATUS_MESSAGES[408] : STATUS_MESSAGES[0];
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        error.userMessage = 'You are offline. Reconnect and try again.';
      }
      error.response = {
        status: 0,
        data: { success: false, code: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR', message: error.userMessage },
        headers: {},
        config: error.config,
      };
      return Promise.reject(error);
    }

    const { status } = error.response;

    // Proxies and crashes can answer with HTML or an empty body
    if (!error.response.data || typeof error.response.data !== 'object' || !error.response.data.message) {
      const base = error.response.data && typeof error.response.data === 'object' ? error.response.data : {};
      error.response.data = {
        ...base,
        success: false,
        message: STATUS_MESSAGES[status] || (status >= 500 ? STATUS_MESSAGES[500] : `Request failed (${status}).`),
      };
    }
    error.userMessage = error.response.data.message;
    error.requestId = error.response.data.requestId || error.response.headers?.['x-request-id'];

    if (status >= 500) {
      console.error(`API ${status} on ${error.config?.method?.toUpperCase()} ${error.config?.url}`
        + (error.requestId ? ` (request ${error.requestId})` : ''), error.response.data);
    }

    if (status === 401) {
      // Wrong password etc. on the auth pages is handled by the page itself.
      // Anywhere else a 401 means the saved session is no longer valid.
      const url = error.config?.url || '';
      const isAuthEndpoint = AUTH_ENDPOINTS.some((p) => url.includes(p));

      if (!isAuthEndpoint && localStorage.getItem('token') && !sessionExpiredHandled) {
        sessionExpiredHandled = true;
        localStorage.removeItem('token');
        localStorage.removeItem('user');
        try {
          const { code, message } = error.response.data;
          // Signed out from another device, or by a password change: say so
          sessionStorage.setItem('authNotice', code === 'SESSION_REVOKED' || code === 'SESSION_ENDED'
            ? message
            : code === 'TOKEN_EXPIRED' || /expired/i.test(message)
              ? 'Your session has expired. Please sign in again.'
              : 'Please sign in again to continue.');
        } catch (_) { /* storage blocked */ }
        window.location.href = '/login';
      }
    } else if (status === 403) {
      // Let individual pages handle 403s; keep details for the access-denied page
      console.warn('403 Forbidden:', {
        url: error.config?.url,
        method: error.config?.method,
        message: error.response.data.message
      });
      try {
        sessionStorage.setItem('lastAccessDeniedDetails', JSON.stringify({
          url: error.config?.url,
          resourceType: error.response.data.resource?.type || null,
          resourceProgram: error.response.data.resource?.program || null,
          userProgram: error.response.data.userProgram || null,
          message: error.response.data.message
        }));
      } catch (_) { /* storage blocked */ }
    }

    return Promise.reject(error);
  }
);

// ============== FACULTY INVITE LINKS ==============
export const facultyInviteAPI = {
  list: (params) => api.get('/faculty-invites', { params }),
  create: (data) => api.post('/faculty-invites', data),
  revoke: (id) => api.delete(`/faculty-invites/${id}`),
};

// ============== AUTH ENDPOINTS ==============
export const authAPI = {
  login: (credentials) => api.post('/auth/login', credentials),
  register: (userData) => api.post('/auth/register', userData),
  getMe: () => api.get('/auth/me'),
  updateProfile: (data) => api.put('/auth/profile', data),
  changePassword: (data) => api.put('/auth/change-password', data),
  getSettings: () => api.get('/auth/settings'),
  updateSettings: (data) => api.put('/auth/settings', data),
  // The token is passed explicitly: logout clears it from storage right away
  logout: (token) => api.post('/auth/logout', null, token ? { headers: { Authorization: `Bearer ${token}` } } : undefined),
  getSessions: () => api.get('/auth/sessions'),
  revokeSession: (id) => api.delete(`/auth/sessions/${id}`),
  revokeOtherSessions: () => api.post('/auth/sessions/revoke-others'),
  getLoginActivity: () => api.get('/auth/login-activity'),
  forgotPassword: (data) => api.post('/auth/forgot-password', data),
  resetPassword: (token, data) => api.post(`/auth/reset-password/${token}`, data),
  checkFacultyInvite: (token) => api.get(`/auth/faculty-invite/${encodeURIComponent(token)}`),
  acceptTerms: (version) => api.post('/auth/accept-terms', { version }),

  // ---- two-factor: finishing a sign-in -------------------------------
  // These carry a short-lived challenge token instead of a session, so they
  // deliberately do not use the Authorization header.
  twoFactorVerify: (payload) => api.post('/auth/2fa/verify', payload),
  twoFactorSendCode: (challengeToken) => api.post('/auth/2fa/send-code', { challengeToken }),
  twoFactorPasskeyOptions: (challengeToken) => api.post('/auth/2fa/passkey/options', { challengeToken }),
  twoFactorPasskeyVerify: (payload) => api.post('/auth/2fa/passkey/verify', payload),

  // ---- signing in with a passkey and no password ----------------------
  passkeyLoginOptions: () => api.post('/auth/passkey/options'),
  passkeyLogin: (payload) => api.post('/auth/passkey/login', payload),

  // ---- managing your own factors --------------------------------------
  twoFactorStatus: () => api.get('/auth/2fa'),
  totpSetup: () => api.post('/auth/2fa/totp/setup'),
  totpEnable: (code) => api.post('/auth/2fa/totp/enable', { code }),
  totpDisable: (password) => api.delete('/auth/2fa/totp', { data: { password } }),
  emailFactorEnable: () => api.post('/auth/2fa/email/enable'),
  emailFactorDisable: () => api.post('/auth/2fa/email/disable'),
  regenerateRecoveryCodes: (password) => api.post('/auth/2fa/recovery', { password }),
  listPasskeys: () => api.get('/auth/2fa/passkeys'),
  passkeyRegisterOptions: () => api.post('/auth/2fa/passkeys/options'),
  passkeyRegister: (payload) => api.post('/auth/2fa/passkeys', payload),
  renamePasskey: (id, name) => api.patch(`/auth/2fa/passkeys/${id}`, { name }),
  deletePasskey: (id, password) => api.delete(`/auth/2fa/passkeys/${id}`, { data: { password } })
};

// ============== USER ENDPOINTS ==============
export const userAPI = {
  getAll: (params) => api.get('/users', { params }),
  getById: (id) => api.get(`/users/${id}`),
  update: (id, data) => api.put(`/users/${id}`, data),
  delete: (id) => api.delete(`/users/${id}`),
  getByRole: (role) => api.get(`/users/role/${role}`),
  changePassword: (id, data) => api.put(`/users/${id}/password`, data),
  uploadAvatar: (id, formData) => api.post(`/users/${id}/avatar`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' }
  }),
  deleteAvatar: (id) => api.delete(`/users/${id}/avatar`)
};

// ============== STUDENT ENDPOINTS ==============
export const studentAPI = {
  getAll: (params) => api.get('/students', { params }),
  getById: (id) => api.get(`/students/${id}`),
  getMyProfile: () => api.get('/students/profile'), // Get current student's profile
  create: (data) => api.post('/students', data),
  update: (id, data) => api.put(`/students/${id}`, data),
  delete: (id) => api.delete(`/students/${id}`),
  getStats: () => api.get('/students/stats'),
  bulkImport: (formData) => api.post('/students/bulk-import', formData, {
    headers: { 'Content-Type': 'multipart/form-data' }
  }),
  assignSectionCode: (id, data) => api.put(`/students/${id}/assign-section`, data)
};

// ============== ACTIVITY LOG ENDPOINTS ==============
export const activityLogAPI = {
  getAll: (params) => api.get('/activity-logs', { params }),
  getStats: (params) => api.get('/activity-logs/stats', { params }),
  getUserSummary: (userId) => api.get(`/activity-logs/user/${userId}`),
  cleanup: (data) => api.delete('/activity-logs/cleanup', { data })
};

// ============== FACULTY ENDPOINTS ==============
export const facultyAPI = {
  getAll: (params) => api.get('/faculty', { params }),
  getPending: () => api.get('/faculty/pending'),
  getById: (id) => api.get(`/faculty/${id}`),
  create: (data) => api.post('/faculty', data),
  update: (id, data) => api.put(`/faculty/${id}`, data),
  delete: (id) => api.delete(`/faculty/${id}`),
  addQualification: (id, data) => api.post(`/faculty/${id}/qualifications`, data),
  addTeachingHistory: (id, data) => api.post(`/faculty/${id}/teaching-history`, data),
  getWorkload: (id) => api.get(`/faculty/${id}/workload`),
  getBySpecialization: (specialization) => api.get(`/faculty/specialization/${specialization}`),
  getAvailable: (params) => api.get('/faculty/available', { params }),
  updateLoad: (id, data) => api.put(`/faculty/${id}/load`, data),
  getBackgroundSummary: (id) => api.get(`/faculty/${id}/background-summary`),
  analyzeSubjectCompatibility: (id, data) => api.post(`/faculty/${id}/analyze-subject-compatibility`, data)
};

// ============== SUBJECT ENDPOINTS ==============
export const subjectAPI = {
  getAll: (params) => api.get('/subjects', { params }),
  getById: (id) => api.get(`/subjects/${id}`),
  // Teachers from other departments approved for this subject only
  addGuestFaculty: (id, facultyId) => api.post(`/subjects/${id}/guest-faculty`, { facultyId }),
  removeGuestFaculty: (id, facultyId) => api.delete(`/subjects/${id}/guest-faculty/${facultyId}`),
  create: (data) => api.post('/subjects', data),
  update: (id, data) => api.put(`/subjects/${id}`, data),
  delete: (id) => api.delete(`/subjects/${id}`),
  getByProgramAndYear: (program, year) => api.get(`/subjects/program/${program}/year/${year}`),
  getStats: () => api.get('/subjects/stats'),
  bulkImport: (data) => api.post('/subjects/bulk-import', data),
  getByQualification: (qualification) => api.get(`/subjects/qualification/${qualification}`),
  generateCode: () => api.post('/subjects/generate-code'),
  regenerateSubjectCode: (id) => api.put(`/subjects/${id}/regenerate-code`)
};

// ============== ROOM ENDPOINTS ==============
export const roomAPI = {
  getAll: (params) => api.get('/rooms', { params }),
  getById: (id) => api.get(`/rooms/${id}`),
  create: (data) => api.post('/rooms', data),
  update: (id, data) => api.put(`/rooms/${id}`, data),
  // Deactivates; { force: true } when classes still use it, { permanent: true } for a never-used room
  delete: (id, params) => api.delete(`/rooms/${id}`, { params }),
  restore: (id) => api.patch(`/rooms/${id}/restore`),
  getSchedule: (id, params) => api.get(`/rooms/${id}/schedule`, { params }),
  getImpact: (id) => api.get(`/rooms/${id}/impact`),
  getByType: (type) => api.get(`/rooms/type/${type}`),
  // Free at a time: { day, startTime, endTime, minCapacity?, roomType?, labOnly? }
  getAvailable: (params) => api.get('/rooms/available', { params }),
  getStats: () => api.get('/rooms/stats')
};

// ============== PROGRAM ENDPOINTS ==============
// Official-export signatories, resolved from live accounts (Dean, Campus
// Director, and each program's Chairperson). No names are stored/manual.
export const signatoryAPI = {
  get: () => api.get('/signatories'),
  // Dean / Campus Director names shown on official exports
  getInstitution: () => api.get('/signatories/institution'),
  updateInstitution: (data) => api.put('/signatories/institution', data),
};

export const programAPI = {
  getAll: (params) => api.get('/programs', { params }),
  getById: (id) => api.get(`/programs/${id}`),
  create: (data) => api.post('/programs', data),
  update: (id, data) => api.put(`/programs/${id}`, data),
  delete: (id) => api.delete(`/programs/${id}`)
};

/**
 * Client timeout for a solver-backed request: the solver's own budget plus
 * headroom for data loading, the Python process and JSON transfer.
 */
const solverTimeout = (data) => {
  const limit = Number(data?.timeLimit) || 60;
  return (limit + 45) * 1000;
};

// ============== SCHEDULE ENDPOINTS ==============
// ============== ACADEMIC TERMS (semesters) ==============
// Semesters are per program (program managers: always their own)
export const termAPI = {
  list: (params) => api.get('/terms', { params }),
  current: (params) => api.get('/terms/current', { params }),
  previewSchoolYear: (data) => api.post('/terms/school-year/preview', data),
  saveSchoolYear: (data) => api.put('/terms/school-year', data),
  delete: (id) => api.delete(`/terms/${id}`),
  archiveTerms: (params) => api.get('/terms/archive/terms', { params }),
  archive: (params) => api.get('/terms/archive', { params }),
};

export const scheduleAPI = {
  getAll: (params) => api.get('/schedules', { params }),
  getGenerationInfo: (sectionId) => api.get(`/schedules/generation-info/${sectionId}`),
  getById: (id) => api.get(`/schedules/${id}`),
  create: (data) => api.post('/schedules', data),
  // Validates the whole batch and writes all-or-nothing, so a partial failure
  // can't leave some rows saved while the client still holds them as pending.
  bulkCreate: (schedules) => api.post('/schedules/bulk', { schedules }),
  update: (id, data) => api.put(`/schedules/${id}`, data),
  delete: (id) => api.delete(`/schedules/${id}`),
  batchDelete: (ids) => api.post('/schedules/batch-delete', { ids }),
  getByProgramAndYear: (program, year, params) => 
    api.get(`/schedules/program/${program}/year/${year}`, { params }),
  getFacultySchedule: (facultyId, params) => 
    api.get(`/schedules/faculty/${facultyId}`, { params }),
  checkConflicts: (data) => api.post('/schedules/check-conflicts', data),
  // { ids } or { program, yearLevel, semester, academicYear[, sectionCode] }.
  // Publishing makes classes official and notifies their teachers and students.
  publish: (data) => api.post('/schedules/publish', data),
  // Same body; moves published classes back to draft (hidden again, people told)
  unpublish: (data) => api.post('/schedules/unpublish', data),
  // Schedule generation runs a constraint solver server-side for up to
  // `timeLimit` seconds, so the client has to wait longer than the 30s default
  // or the request is aborted before the solver can possibly answer
  // ("timeout of 30000ms exceeded" with the default 60s limit).
  generate: (data) => api.post('/schedules/generate', data, { timeout: solverTimeout(data) }),
  preview: (data) => api.post('/schedules/preview', data, { timeout: solverTimeout(data) }),
  savePreview: (data) => api.post('/schedules/save-preview', data),
  // Schedule builder assistant: solver suggestions for what's left, and AI Q&A
  builderSuggest: (data) => api.post('/schedules/builder-suggest', data, { timeout: 90000 }),
  builderAssistant: (data) => api.post('/schedules/builder-assistant', data, { timeout: 60000 }),
  // B-LO's memory: saved conversation per section + notes it keeps about you
  getBuilderMemory: (key) => api.get('/schedules/builder-assistant/memory', { params: { key } }),
  clearBuilderConversation: (key) => api.delete('/schedules/builder-assistant/memory/conversation', { params: { key } }),
  deleteBuilderNote: (noteId) => api.delete(`/schedules/builder-assistant/memory/notes/${noteId}`),
  clearBuilderNotes: () => api.delete('/schedules/builder-assistant/memory/notes'),
  checkORToolsStatus: () => api.get('/schedules/ortools-status'),
  getConflicts: (summary = false) => api.get(`/schedules/conflicts${summary ? '?summary=true' : ''}`),
  // Automatic conflict resolution: propose conflict-free fixes, then apply one
  getConflictResolutions: (params) => api.get('/schedules/conflicts/resolutions', { params }),
  resolveConflict: (data) => api.post('/schedules/conflicts/resolve', data)
};

// ============== AI ENDPOINTS ==============
export const aiAPI = {
  recommendInstructor: (data) => api.post('/ai/recommend-instructor', data),
  recommendCurriculum: (data) => api.post('/ai/recommend-curriculum', data),
  analyzeWorkload: (data) => api.post('/ai/analyze-workload', data),
  predictScheduleQuality: (data) => api.post('/ai/predict-schedule-quality', data),
  getInsights: (params) => api.get('/ai/insights', { params })
};

// ============== AI CHAT ENDPOINTS ==============
export const aiChatAPI = {
  sendMessage: (data) => api.post('/ai/chat', data),
  getRecommendation: (data) => api.post('/ai/recommend', data),
  recommendFaculty: (data) => api.post('/ai/recommend-faculty', data),
  getStats: () => api.get('/ai/stats'),
  getQuickHelp: () => api.get('/ai/help')
};

// ============== IMPORT ENDPOINTS ==============
export const importAPI = {
  importData: (type, formData) => api.post(`/import/${type}`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' }
  }),
  downloadTemplate: (type) => api.get(`/import/template/${type}`, {
    responseType: 'blob'
  })
};

// ============== CLASS SPACE ENDPOINTS ==============
export const classSpaceAPI = {
  getAll: (params) => api.get('/classSpaces', { params }),
  getById: (id) => api.get(`/classSpaces/${id}`),
  getMyClasses: () => api.get('/classSpaces/my-classes'),
  create: (data) => api.post('/classSpaces', data),
  update: (id, data) => api.put(`/classSpaces/${id}`, data),
  delete: (id) => api.delete(`/classSpaces/${id}`),
  regenerateClassCode: (id) => api.put(`/classSpaces/${id}/regenerate-code`),

  // Announcements
  postAnnouncement: (id, data) => api.post(`/classSpaces/${id}/announcements`, data),
  updateAnnouncement: (id, announcementId, data) =>
    api.put(`/classSpaces/${id}/announcements/${announcementId}`, data),
  deleteAnnouncement: (id, announcementId) =>
    api.delete(`/classSpaces/${id}/announcements/${announcementId}`),

  // Materials
  uploadMaterial: (id, formData) =>
    api.post(`/classSpaces/${id}/materials`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' }
    }),
  deleteMaterial: (id, materialId) =>
    api.delete(`/classSpaces/${id}/materials/${materialId}`),

  // Enrollment.
  // Regular students pass a SECTION enrollment code; irregular students pass a
  // SUBJECT class code. The backend routes on the student's studentType.
  join: (code) => api.post('/classSpaces/join', { code }),
  joinPreview: (code) => api.get(`/classSpaces/join-preview/${encodeURIComponent(code)}`),
  leave: (id) => api.post(`/classSpaces/${id}/leave`),
  leaveSection: () => api.post('/classSpaces/leave-section'),
  
  // Self-enrollment with class code (for irregular students)
  enrollByCode: (classCode) => api.post('/classSpaces/enroll-by-code', { classCode }),
  unenroll: (id) => api.delete(`/classSpaces/${id}/unenroll`)
};

/** Absolute URL for an uploaded material. */
export const resolveUploadUrl = (fileUrl) => {
  if (!fileUrl) return '';
  if (/^https?:\/\//i.test(fileUrl)) return fileUrl;
  // API_URL ends with /api; uploads are served from the server root.
  const apiUrl = process.env.REACT_APP_API_URL || 'http://localhost:5000/api';
  return `${apiUrl.replace(/\/api\/?$/, '')}${fileUrl}`;
};

// ============== SECTION ENDPOINTS ==============
export const sectionAPI = {
  getAll: (params) => api.get('/sections', { params }),
  getAllLightweight: () => api.get('/sections', { params: { lightweight: 'true' } }), // Fast, minimal data
  // Home-room occupancy across ALL programs (not program-scoped), so the section
  // modal can show that a room is taken by another program.
  getRoomUsage: (params) => api.get('/sections/room-usage', { params }),
  getById: (id) => api.get(`/sections/${id}`),
  create: (data) => api.post('/sections', data),
  update: (id, data) => api.put(`/sections/${id}`, data),
  delete: (id) => api.delete(`/sections/${id}`),
  getByProgramAndYear: (program, year, params) => 
    api.get(`/sections/program/${program}/year/${year}`, { params }),
  getStats: () => api.get('/sections/stats'),
  // `data.maxStudents` raises capacity; required when the section is full
  regenerateEnrollmentCode: (id, data) => api.put(`/sections/${id}/regenerate-code`, data || {}),
  // Give every active section without a valid home room its own room
  assignHomeRooms: (data) => api.post('/sections/home-rooms/assign', data)
};

export default api;


// ============== NOTIFICATION ENDPOINTS ==============
export const notificationAPI = {
  getAll: (params) => api.get('/notifications', { params }),
  getUnreadCount: () => api.get('/notifications/unread-count'),
  markAsRead: (id) => api.put(`/notifications/${id}/read`),
  markAllAsRead: () => api.put('/notifications/mark-all-read'),
  delete: (id) => api.delete(`/notifications/${id}`),
  clearRead: () => api.delete('/notifications/read'),
};


// ============== DASHBOARD ENDPOINTS ==============
export const dashboardAPI = {
  getStats: () => api.get('/dashboard/stats')
};

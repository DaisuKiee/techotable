const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const {
  getAllSchedules,
  getScheduleById,
  createSchedule,
  updateSchedule,
  deleteSchedule,
  getSchedulesByProgramAndYear,
  getFacultySchedule,
  checkConflicts,
  publishSchedule,
  batchPublishSchedules,
  batchUnpublishSchedules,
  batchDeleteSchedules,
  generateSchedule,
  previewSchedule,
  builderSuggest,
  builderAssistant,
  builderAssistantStream,
  getBuilderMemory,
  clearBuilderConversation,
  deleteBuilderNotes,
  savePreviewedSchedules,
  bulkCreateSchedules,
  checkORToolsStatus,
  getConflicts,
  getConflictResolutions,
  applyConflictResolution
} = require('../controllers/schedule.controller');
const { protect, authorize } = require('../middleware/auth.middleware');
const { checkProgramAccess } = require('../middleware/programAccess.middleware');
const { restrictProgramParam } = require('../utils/programScope');

// Validation middleware
const createScheduleValidation = [
  body('academicYear').notEmpty().withMessage('Academic year is required'),
  body('semester').isIn([1, 2]).withMessage('Semester must be 1 or 2'),
  body('program').notEmpty().withMessage('Program is required'),
  body('yearLevel').isInt({ min: 1, max: 4 }).withMessage('Year level must be 1-4'),
  body('section').notEmpty().withMessage('Section is required'),
  body('sectionCode').notEmpty().withMessage('Section code is required'),
  body('subject').notEmpty().withMessage('Subject is required'),
  body('faculty').notEmpty().withMessage('Faculty is required'),
  body('room').notEmpty().withMessage('Room is required'),
  body('timeSlots').isArray({ min: 1 }).withMessage('At least one time slot is required')
];

// All routes require authentication
router.use(protect);

// Apply program access control for program managers
router.use(checkProgramAccess('Schedule'));

// Any successful write to a schedule can change what the AI assistant should
// answer, so drop its cached RAG context when one happens. Reads are left
// alone. Keyed by nothing in particular - the cache is tiny, so clearing all
// scopes is simpler and safe.
const { invalidateRAGContextCache } = require('../controllers/aiChat.controller');
router.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.on('finish', () => {
      if (res.statusCode < 400) invalidateRAGContextCache();
    });
  }
  next();
});

// Public schedule routes
router.get('/', getAllSchedules);
router.get('/ortools-status', checkORToolsStatus);
router.get('/program/:program/:yearLevel', restrictProgramParam(), getSchedulesByProgramAndYear);
router.get('/faculty/:facultyId', getFacultySchedule);
// Must stay ABOVE '/:id'. Express matches in order, so when this was declared
// further down, GET /conflicts was captured by '/:id' and ran
// findById('conflicts') - a CastError and a 500 on every dashboard load.
router.get('/conflicts', authorize('admin', 'scheduling_officer'), getConflicts);
// Automatic conflict resolution — must also stay ABOVE '/:id'.
router.get('/conflicts/resolutions', authorize('admin', 'scheduling_officer'), getConflictResolutions);
router.post('/conflicts/resolve', authorize('admin', 'scheduling_officer'), applyConflictResolution);
router.get('/generation-info/:sectionId', authorize('admin', 'scheduling_officer', 'program_manager'), require('../controllers/generationInfo.controller').getGenerationInfo);
router.get('/:id', getScheduleById);
router.post('/check-conflicts', checkConflicts);

// Admin/Scheduling Officer/Program Manager routes
router.post('/', authorize('admin', 'scheduling_officer', 'program_manager'), createScheduleValidation, createSchedule);
router.post('/generate', authorize('admin', 'scheduling_officer', 'program_manager'), generateSchedule);
router.post('/preview', authorize('admin', 'scheduling_officer', 'program_manager'), previewSchedule);
router.post('/builder-suggest', authorize('admin', 'scheduling_officer', 'program_manager'), builderSuggest);
router.post('/builder-assistant', authorize('admin', 'scheduling_officer', 'program_manager'), builderAssistant);
router.post('/builder-assistant/stream', authorize('admin', 'scheduling_officer', 'program_manager'), builderAssistantStream);
const builderRoles = authorize('admin', 'scheduling_officer', 'program_manager');
router.get('/builder-assistant/memory', builderRoles, getBuilderMemory);
router.delete('/builder-assistant/memory/conversation', builderRoles, clearBuilderConversation);
router.delete('/builder-assistant/memory/notes', builderRoles, deleteBuilderNotes);
router.delete('/builder-assistant/memory/notes/:noteId', builderRoles, deleteBuilderNotes);
router.post('/save-preview', authorize('admin', 'scheduling_officer', 'program_manager'), savePreviewedSchedules);
// Schedule builder "Save All": validates the whole batch, then writes all or nothing
router.post('/bulk', authorize('admin', 'scheduling_officer', 'program_manager'), bulkCreateSchedules);
router.post('/publish', authorize('admin', 'scheduling_officer', 'program_manager'), batchPublishSchedules);
router.post('/unpublish', authorize('admin', 'scheduling_officer', 'program_manager'), batchUnpublishSchedules);
router.post('/batch-delete', authorize('admin', 'scheduling_officer', 'program_manager'), batchDeleteSchedules);
router.put('/:id', authorize('admin', 'scheduling_officer', 'program_manager'), updateSchedule);
router.put('/:id/publish', authorize('admin', 'scheduling_officer', 'program_manager'), publishSchedule);
router.delete('/:id', authorize('admin', 'scheduling_officer', 'program_manager'), deleteSchedule);

module.exports = router;

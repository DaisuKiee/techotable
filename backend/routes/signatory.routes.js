const express = require('express');
const router = express.Router();
const {
  getSignatories,
  getInstitutionSignatories,
  updateInstitutionSignatories,
} = require('../controllers/signatory.controller');
const { protect, authorize } = require('../middleware/auth.middleware');

router.use(protect);

// Staff who can export official forms may read the resolved signatories.
router.get('/', authorize('admin', 'scheduling_officer', 'program_manager'), getSignatories);

// Dean / Campus Director names: staff can read them; the scheduling office edits.
router.get('/institution', authorize('admin', 'scheduling_officer', 'program_manager'), getInstitutionSignatories);
router.put('/institution', authorize('admin', 'scheduling_officer', 'program_manager'), updateInstitutionSignatories);

module.exports = router;

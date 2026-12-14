const User = require('../models/User.model');
const Faculty = require('../models/Faculty.model');
const Program = require('../models/Program.model');
const InstitutionSignatory = require('../models/InstitutionSignatory.model');
const { sendError } = require('../middleware/error.middleware');

// The single institution-signatory document (Dean / Campus Director overrides).
const loadInstitution = () => InstitutionSignatory.findOne({ key: 'default' }).lean();

// Build a person's printed name from their user account, in the ALL-CAPS style
// the official CTU form uses. Returns '' when nothing usable is found.
const formatName = (user) => {
  if (!user) return '';
  const parts = [user.firstName, user.middleName, user.lastName].filter(Boolean);
  return parts.join(' ').trim().toUpperCase();
};

// The faculty member holding a given position (Dean, CD, ...). The display name
// comes from their linked user account — nothing is hard-coded.
const nameForPosition = async (position) => {
  const fac = await Faculty.findOne({ position, isActive: true }).populate('user');
  return formatName(fac?.user);
};

// The account assigned as a program's Chairperson / Scheduling Officer.
// A program_manager is the program's chairperson; a scheduling_officer tied to
// the program is the fallback. Matched by the program code on the user account.
const chairpersonForProgram = async (code) => {
  if (!code) return '';
  const upper = String(code).toUpperCase();
  const manager = await User.findOne({
    role: 'program_manager', isActive: true,
    program: { $regex: `^${upper}$`, $options: 'i' },
  });
  if (manager) return formatName(manager);
  const officer = await User.findOne({
    role: 'scheduling_officer', isActive: true,
    program: { $regex: `^${upper}$`, $options: 'i' },
  });
  return formatName(officer);
};

// @desc    Resolve the official-export signatories from live accounts/records
// @route   GET /api/signatories
// @access  Private (staff)
//
// Returns the Dean and Campus Director (from Faculty.position records) and a
// map of every active program's Chairperson/Scheduling Officer name, keyed by
// program code. The frontend picks the right chairperson per section, or — for
// Program by Teacher — the chairperson of the program where the teacher carries
// the most units. Missing records come back as '' (the form prints a blank
// line); nothing is hard-coded.
exports.getSignatories = async (req, res) => {
  try {
    const [institution, deanFromRecord, cdFromRecord, programs] = await Promise.all([
      loadInstitution(),
      nameForPosition('Dean'),
      nameForPosition('CD'),
      Program.find({ isActive: true }).select('code').lean(),
    ]);

    // Prefer the name the scheduling office set explicitly; fall back to the
    // Faculty.position record; then to a blank line.
    const dean = (institution?.deanName || '').trim().toUpperCase() || deanFromRecord;
    const campusDirector = (institution?.campusDirectorName || '').trim().toUpperCase() || cdFromRecord;

    const chairpersons = {};
    await Promise.all(
      (programs || []).map(async (p) => {
        const code = String(p.code || '').toUpperCase();
        if (code) chairpersons[code] = await chairpersonForProgram(code);
      })
    );

    res.status(200).json({
      success: true,
      data: { dean, campusDirector, chairpersons },
    });
  } catch (error) {
    sendError(res, error, 'Error resolving signatories');
  }
};

// @desc    Get the stored Dean / Campus Director names, plus what the
//          Faculty.position records would resolve to (shown as the fallback).
// @route   GET /api/signatories/institution
// @access  Private (staff)
exports.getInstitutionSignatories = async (req, res) => {
  try {
    const [institution, deanFromRecord, cdFromRecord] = await Promise.all([
      loadInstitution(),
      nameForPosition('Dean'),
      nameForPosition('CD'),
    ]);
    res.status(200).json({
      success: true,
      data: {
        deanName: institution?.deanName || '',
        campusDirectorName: institution?.campusDirectorName || '',
        // What exports would use if the fields above are left blank.
        resolvedDean: deanFromRecord,
        resolvedCampusDirector: cdFromRecord,
        updatedAt: institution?.updatedAt || null,
      },
    });
  } catch (error) {
    sendError(res, error, 'Error loading institution signatories');
  }
};

// @desc    Set the Dean / Campus Director names used on official exports.
//          Blank clears the override (exports fall back to the position record).
// @route   PUT /api/signatories/institution
// @access  Private (admin, scheduling_officer)
exports.updateInstitutionSignatories = async (req, res) => {
  try {
    const deanName = typeof req.body.deanName === 'string' ? req.body.deanName.trim() : '';
    const campusDirectorName =
      typeof req.body.campusDirectorName === 'string' ? req.body.campusDirectorName.trim() : '';

    const doc = await InstitutionSignatory.findOneAndUpdate(
      { key: 'default' },
      { deanName, campusDirectorName, updatedBy: req.user?._id, key: 'default' },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    res.status(200).json({
      success: true,
      message: 'Signatory names updated.',
      data: { deanName: doc.deanName, campusDirectorName: doc.campusDirectorName },
    });
  } catch (error) {
    sendError(res, error, 'Error updating institution signatories');
  }
};

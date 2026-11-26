const Faculty = require('../models/Faculty.model');
const User = require('../models/User.model');
const Schedule = require('../models/Schedule.model');
const Subject = require('../models/Subject.model');
const Section = require('../models/Section.model');
const ClassSpace = require('../models/ClassSpace.model');
const { validationResult } = require('express-validator');

const { getFacultyLoads, EMPTY_LOAD } = require('../utils/facultyLoad');
const { sendError, sendValidationErrors } = require('../middleware/error.middleware');
const { notifyAccountApproved } = require('../services/inAppNotification.service');
const { hardDeleteClassSpaceForSchedule } = require('../services/classSpace.service');

/**
 * Attach the real load (computed from saved classes) to faculty documents.
 *
 * This used to run one Schedule query per faculty member - 81 extra round
 * trips for the faculty list - and added each subject's nominal hours rather
 * than the time actually scheduled. One aggregate now covers the whole list.
 */
/**
 * The stored currentTeachingHours is a leftover counter that drifted negative
 * on 18 profiles. Load is computed now, so the stored value is meaningless -
 * but Mongoose still validated it (min: 0) on every save, which made those
 * profiles impossible to edit or deactivate. Zero it before saving.
 */
const clearStoredLoad = (faculty) => {
  if (!(faculty.currentTeachingHours >= 0)) faculty.currentTeachingHours = 0;
};

const withLoads = async (docs) => {
  const loads = await getFacultyLoads({ facultyIds: docs.map((f) => f._id) });
  return docs.map((f) => {
    const obj = typeof f.toObject === 'function' ? f.toObject() : f;
    const load = loads.get(String(f._id)) || EMPTY_LOAD;
    obj.currentTeachingHours = load.hours;
    obj.currentLoad = load.hours; // older clients read currentLoad as hours
    obj.assignedUnits = load.units;
    obj.assignedClasses = load.classes;
    return obj;
  });
};

// Fields a faculty member may change on their own profile. Everything else -
// active status, load limits, position, programs, employee ID - is set by the
// scheduling office. A faculty account could previously PUT any of them,
// including reactivating itself or raising its own load limit.
const SELF_EDITABLE = new Set([
  'contactNumber', 'qualifications', 'specializations',
  'preferredTimeSlots', 'unavailableTimeSlots',
  'experiencedSubjects', 'bachelorsDegree', 'mastersDegree', 'doctoralDegree',
  'specialTraining', 'researchInvolvement', 'extensionInvolvement', 'productionInvolvement',
]);

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Time slots must name a teaching day and run forwards; returns an error or null. */
const invalidSlots = (slots, label) => {
  if (!Array.isArray(slots)) return `${label} must be a list`;
  for (const s of slots) {
    if (!DAYS.includes(s?.day)) return `${label}: "${s?.day}" isn't a teaching day`;
    if (!TIME.test(s.startTime || '') || !TIME.test(s.endTime || '')) return `${label}: times must look like 07:30`;
    if (s.startTime >= s.endTime) return `${label}: ${s.day} ends before it starts`;
  }
  return null;
};

/**
 * A teacher editing their own subject list. They can add subjects, remove
 * the ones they added, and rate themselves - but the semesters taught and
 * evaluation rating on record stay as the office imported them, and a
 * subject with a record can't be dropped from their history.
 */
const mergeOwnSubjects = (current, incoming) => {
  const byCode = new Map((current || []).map((s) => [String(s.subjectCode).trim().toUpperCase(), s]));
  const seen = new Set();
  const merged = [];
  for (const row of incoming || []) {
    const code = String(row?.subjectCode || '').trim();
    const key = code.toUpperCase();
    if (!code || seen.has(key)) continue;
    seen.add(key);
    const existing = byCode.get(key);
    const selfRating = Math.max(0, Math.min(5, Math.round(Number(row.selfRating) || 0)));
    const plain = existing?.toObject ? existing.toObject() : existing;
    merged.push({
      ...(plain || {}),
      subjectCode: plain?.subjectCode || code,
      frequency: row.frequency ?? plain?.frequency,
      period: row.period ?? plain?.period,
      semestersTaught: plain?.semestersTaught || 0,
      rating: plain?.rating || 0,
      selfRating,
      selfRatedAt: selfRating !== (plain?.selfRating || 0) ? new Date() : plain?.selfRatedAt,
    });
  }
  // Recorded experience the request left out is kept
  for (const [key, s] of byCode) {
    if (!seen.has(key) && (s.semestersTaught > 0 || s.rating > 0)) merged.push(s);
  }
  return merged;
};

// @desc    Get all faculty members
// @route   GET /api/faculty
// @access  Private
exports.getAllFaculty = async (req, res) => {
  try {
    const { 
      department, 
      isActive, 
      search, 
      specialization,
      program,
      minLoad,
      maxLoad 
    } = req.query;

    // Build query
    let query = {};

    if (department) {
      query.department = department;
    }

    if (isActive !== undefined) {
      query.isActive = isActive === 'true';
    }

    if (specialization) {
      query.specializations = { $in: [specialization] };
    }

    // Filter by program: only faculty who can teach in this program, meaning
    // they are either qualified for it or have taught it before.
    // Same rule as the schedule generator, which also counts faculty with no
    // program set as able to teach anywhere. Leaving them out here meant the
    // generator could assign someone this list said wasn't in the program.
    if (program) {
      query.$or = [
        { programs: program },
        { 'teachingHistory.program': program },
        { programs: { $size: 0 } },
      ];
    }

    let faculty = await Faculty.find(query)
      .populate('user', 'firstName lastName middleName email profilePicture isPending')
      .sort({ createdAt: -1 });

    // A profile whose login account was deleted has no name, email or
    // anything to show - it listed as a blank "Unnamed Faculty" card
    faculty = faculty.filter((f) => f.user);

    // Applicants awaiting approval are inactive too, but they belong on the
    // Pending Approvals page - listing them as "inactive" would let someone
    // reactivate them and skip approval.
    if (isActive === 'false') {
      faculty = faculty.filter((f) => !f.user?.isPending);
    }

    // Search by name (after population)
    if (search) {
      // A faculty profile whose user was removed has no populated user; that
      // used to throw here and fail the whole list.
      const searchLower = search.toLowerCase();
      faculty = faculty.filter(f => {
        const fullName = `${f.user?.firstName || ''} ${f.user?.middleName || ''} ${f.user?.lastName || ''}`.toLowerCase();
        return fullName.includes(searchLower) ||
               String(f.employeeId || '').toLowerCase().includes(searchLower);
      });
    }

    let facultyWithWorkload = await withLoads(faculty);

    // Load filtering, on the computed hours. It used to query a stored
    // currentLoad field that isn't in the schema, so it never matched.
    if (minLoad !== undefined) facultyWithWorkload = facultyWithWorkload.filter((f) => f.currentTeachingHours >= Number(minLoad));
    if (maxLoad !== undefined) facultyWithWorkload = facultyWithWorkload.filter((f) => f.currentTeachingHours <= Number(maxLoad));

    // Cross-referenced faculty: borrowed from another program and actually
    // teaching a PUBLISHED class in this one. They are not native to this
    // program, so they surface here flagged "crossReferenced" once their
    // borrowed assignment is published (not before).
    if (program && isActive !== 'false') {
      const Schedule = require('../models/Schedule.model');
      const borrowedIds = (await Schedule.distinct('faculty', { program, status: 'published', isActive: true })).map(String);
      const borrowedSet = new Set(borrowedIds);
      const listed = new Set(facultyWithWorkload.map((f) => String(f._id)));

      // Already listed, but only here by borrowing (not a home program) → flag it.
      for (const f of facultyWithWorkload) {
        if (borrowedSet.has(String(f._id)) && !(f.programs || []).includes(program)) f.crossReferenced = true;
      }

      // Borrowed teachers not otherwise in the list → add them, flagged.
      const missingIds = borrowedIds.filter((id) => !listed.has(id));
      if (missingIds.length) {
        let extra = await Faculty.find({ _id: { $in: missingIds }, isActive: true })
          .populate('user', 'firstName lastName middleName email profilePicture isPending');
        extra = extra.filter((f) => f.user && !(f.programs || []).includes(program));
        if (search) {
          const sl = search.toLowerCase();
          extra = extra.filter((f) => `${f.user?.firstName || ''} ${f.user?.lastName || ''}`.toLowerCase().includes(sl)
            || String(f.employeeId || '').toLowerCase().includes(sl));
        }
        const extraWithLoads = await withLoads(extra);
        extraWithLoads.forEach((f) => { f.crossReferenced = true; });
        facultyWithWorkload = [...facultyWithWorkload, ...extraWithLoads];
      }
    }

    res.status(200).json({
      success: true,
      count: facultyWithWorkload.length,
      data: facultyWithWorkload
    });

  } catch (error) {
    sendError(res, error, 'Error fetching faculty members');
  }
};

// @desc    Get single faculty by ID
// @route   GET /api/faculty/:id
// @access  Private
exports.getFacultyById = async (req, res) => {
  try {
    const faculty = await Faculty.findById(req.params.id)
      .populate('user', 'firstName lastName middleName email profilePicture phoneNumber lastLogin createdAt isActive');

    if (!faculty) {
      return res.status(404).json({
        success: false,
        message: 'Faculty member not found'
      });
    }

    const [facultyObj] = await withLoads([faculty]);

    // For the profile: the classes they teach now, and names for the subject
    // codes in their history (experiencedSubjects only stores the code)
    const Subject = require('../models/Subject.model');
    const codes = [...new Set([
      ...(faculty.experiencedSubjects || []).map((s) => s.subjectCode),
      ...(faculty.teachingHistory || []).map((h) => h.subjectCode),
    ].filter(Boolean))];
    const [classes, subjects] = await Promise.all([
      Schedule.find({ faculty: faculty._id, isActive: true })
        .populate('subject', 'subjectCode subjectName units lectureHours labHours')
        .populate('room', 'roomCode roomName building')
        .select('academicYear semester program yearLevel sectionCode shift subject room timeSlots status')
        .sort({ sectionCode: 1 })
        .lean(),
      codes.length
        ? Subject.find({ subjectCode: { $in: codes } }).select('subjectCode subjectName program').lean()
        : [],
    ]);
    facultyObj.classes = classes;
    facultyObj.subjectNames = Object.fromEntries(subjects.map((s) => [s.subjectCode, s.subjectName]));

    res.status(200).json({
      success: true,
      data: facultyObj
    });

  } catch (error) {
    sendError(res, error, 'Error fetching faculty member');
  }
};

// @desc    Create new faculty member
// @route   POST /api/faculty
// @access  Private/Admin
exports.createFaculty = async (req, res) => {
  try {
    // Validate request
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return sendValidationErrors(res, errors);
    }

    const {
      email,
      password,
      firstName,
      lastName,
      middleName,
      employeeId,
      department,
      position,
      qualifications,
      specializations,
      maxTeachingLoad,
      preferredTimeSlots,
      unavailableTimeSlots,
      contactNumber
    } = req.body;

    // Check if employee ID already exists
    const existingFaculty = await Faculty.findOne({ employeeId });
    if (existingFaculty) {
      return res.status(400).json({
        success: false,
        message: 'Faculty with this employee ID already exists'
      });
    }

    // Check if user with email exists
    const existingUser = await User.findOne({ email: email.toLowerCase() });
    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: 'User with this email already exists'
      });
    }

    // Create user account
    const user = await User.create({
      email: email.toLowerCase(),
      password,
      role: 'faculty',
      firstName,
      lastName,
      middleName
    });

    // Create faculty profile
    const faculty = await Faculty.create({
      user: user._id,
      employeeId,
      department: department || 'CoTE',
      position,
      qualifications: qualifications || [],
      specializations: specializations || [],
      maxTeachingLoad: maxTeachingLoad || 24,
      currentLoad: 0,
      preferredTimeSlots: preferredTimeSlots || [],
      unavailableTimeSlots: unavailableTimeSlots || [],
      contactNumber
    });

    // Link faculty profile to user
    user.facultyProfile = faculty._id;
    await user.save();

    // Populate user data in response
    await faculty.populate('user', 'firstName lastName middleName email');

    res.status(201).json({
      success: true,
      message: 'Faculty member created successfully',
      data: faculty
    });

  } catch (error) {
    sendError(res, error, 'Error creating faculty member');
  }
};

// @desc    Update faculty member
// @route   PUT /api/faculty/:id
// @access  Private/Admin
exports.updateFaculty = async (req, res) => {
  try {
    const {
      employeeId,
      department,
      position,
      qualifications,
      specializations,
      programs,
      experiencedSubjects,
      maxTeachingHours,
      maxTeachingLoad,
      preferredTimeSlots,
      unavailableTimeSlots,
      contactNumber,
      isActive
    } = req.body;

    const faculty = await Faculty.findById(req.params.id);

    if (!faculty) {
      return res.status(404).json({
        success: false,
        message: 'Faculty member not found'
      });
    }

    // If user is faculty role, they can only update their own profile, and
    // only the fields in SELF_EDITABLE
    if (req.user.role === 'faculty') {
      const userFacultyId = req.user.facultyProfile?._id || req.user.facultyProfile;
      // No linked profile used to crash here (.toString() of undefined)
      if (!userFacultyId || userFacultyId.toString() !== req.params.id) {
        return res.status(403).json({
          success: false,
          message: 'You can only update your own profile'
        });
      }
      const blocked = Object.keys(req.body).filter((k) => req.body[k] !== undefined && !SELF_EDITABLE.has(k));
      if (blocked.length > 0) {
        return res.status(403).json({
          success: false,
          message: `Only the scheduling office can change: ${blocked.join(', ')}`
        });
      }
    }

    // Check if new employee ID conflicts
    if (employeeId && employeeId !== faculty.employeeId) {
      const existingFaculty = await Faculty.findOne({ employeeId });
      if (existingFaculty) {
        return res.status(400).json({
          success: false,
          message: 'Employee ID already exists'
        });
      }
      faculty.employeeId = employeeId;
    }

    const slotError = (preferredTimeSlots && invalidSlots(preferredTimeSlots, 'Preferred times'))
      || (unavailableTimeSlots && invalidSlots(unavailableTimeSlots, 'Unavailable times'));
    if (slotError) {
      return res.status(400).json({ success: false, message: slotError });
    }

    // Update fields
    if (department) faculty.department = department;
    if (position) faculty.position = position;
    if (qualifications) faculty.qualifications = qualifications;
    if (specializations) faculty.specializations = specializations;
    if (programs) faculty.programs = programs;
    if (experiencedSubjects) {
      faculty.experiencedSubjects = req.user.role === 'faculty'
        ? mergeOwnSubjects(faculty.experiencedSubjects, experiencedSubjects)
        : experiencedSubjects;
    }
    ['bachelorsDegree', 'mastersDegree', 'doctoralDegree'].forEach((key) => {
      const d = req.body[key];
      if (d && typeof d === 'object') {
        faculty[key] = { degree: String(d.degree || '').trim(), major: String(d.major || '').trim(), minor: String(d.minor || '').trim() };
      }
    });
    ['specialTraining', 'researchInvolvement', 'extensionInvolvement', 'productionInvolvement'].forEach((key) => {
      if (typeof req.body[key] === 'string') faculty[key] = req.body[key].trim().slice(0, 2000);
    });
    if (maxTeachingHours !== undefined) faculty.maxTeachingHours = maxTeachingHours;
    if (maxTeachingLoad !== undefined) faculty.maxTeachingLoad = maxTeachingLoad;
    if (preferredTimeSlots) faculty.preferredTimeSlots = preferredTimeSlots;
    if (unavailableTimeSlots) faculty.unavailableTimeSlots = unavailableTimeSlots;
    if (contactNumber !== undefined) faculty.contactNumber = contactNumber;
    clearStoredLoad(faculty);
    const reactivating = isActive === true && faculty.isActive === false;
    if (reactivating) {
      const account = await User.findById(faculty.user).select('isPending');
      if (account?.isPending) {
        return res.status(400).json({
          success: false,
          message: 'This account is still awaiting approval. Approve it from Pending Approvals instead.'
        });
      }
    }
    if (isActive !== undefined) faculty.isActive = isActive;

    await faculty.save();

    // Deactivating also deactivates the login (see deleteFaculty), so
    // reactivating has to restore it - otherwise the profile comes back but
    // the person still can't sign in.
    if (reactivating) {
      await User.findByIdAndUpdate(faculty.user, { isActive: true });
    }
    await faculty.populate('user', 'firstName lastName middleName email');

    res.status(200).json({
      success: true,
      message: 'Faculty member updated successfully',
      data: faculty
    });

  } catch (error) {
    sendError(res, error, 'Error updating faculty member');
  }
};

// @desc    Delete faculty member (soft delete)
// @route   DELETE /api/faculty/:id
// @access  Private/Admin
exports.deleteFaculty = async (req, res) => {
  try {
    const faculty = await Faculty.findById(req.params.id);

    if (!faculty) {
      return res.status(404).json({
        success: false,
        message: 'Faculty member not found'
      });
    }

    // Permanently delete the faculty member and everything that pointed at them,
    // so their employee ID and email are freed and nothing is left dangling.
    // Their classes are removed with them (a class can't exist without a
    // teacher); the response says how many were taken down.
    const schedules = await Schedule.find({ faculty: faculty._id }).select('_id');
    for (const schedule of schedules) {
      await hardDeleteClassSpaceForSchedule(schedule);
    }
    await Schedule.deleteMany({ faculty: faculty._id });

    // Clear the soft links other records keep to this teacher.
    await ClassSpace.updateMany({ faculty: faculty._id }, { $set: { faculty: null } });
    await Section.updateMany({ adviser: faculty._id }, { $set: { adviser: null } });
    await Subject.updateMany(
      { 'guestFaculty.faculty': faculty._id },
      { $pull: { guestFaculty: { faculty: faculty._id } } }
    );

    // Remove their login account (and its facultyProfile link goes with it).
    if (faculty.user) {
      await User.deleteOne({ _id: faculty.user });
    }

    await Faculty.deleteOne({ _id: faculty._id });

    res.status(200).json({
      success: true,
      message: schedules.length > 0
        ? `Faculty member deleted. ${schedules.length} class${schedules.length === 1 ? '' : 'es'} assigned to them ${schedules.length === 1 ? 'was' : 'were'} also removed.`
        : 'Faculty member deleted',
      data: { classesRemoved: schedules.length }
    });

  } catch (error) {
    sendError(res, error, 'Error deleting faculty member');
  }
};

// @desc    Add qualification to faculty
// @route   POST /api/faculty/:id/qualifications
// @access  Private/Admin
exports.addQualification = async (req, res) => {
  try {
    const { degree, field, institution, yearObtained } = req.body;

    if (!degree || !field) {
      return res.status(400).json({
        success: false,
        message: 'Degree and field are required'
      });
    }

    const faculty = await Faculty.findById(req.params.id);

    if (!faculty) {
      return res.status(404).json({
        success: false,
        message: 'Faculty member not found'
      });
    }

    faculty.qualifications.push({
      degree,
      field,
      institution,
      yearObtained
    });

    await faculty.save();
    await faculty.populate('user', 'firstName lastName middleName email');

    res.status(200).json({
      success: true,
      message: 'Qualification added successfully',
      data: faculty
    });

  } catch (error) {
    sendError(res, error, 'Error adding qualification');
  }
};

// @desc    Add teaching history entry
// @route   POST /api/faculty/:id/teaching-history
// @access  Private/Admin
exports.addTeachingHistory = async (req, res) => {
  try {
    const { 
      subjectCode, 
      subjectName, 
      semester, 
      academicYear, 
      program,
      rating 
    } = req.body;

    if (!subjectCode || !subjectName || !semester || !academicYear) {
      return res.status(400).json({
        success: false,
        message: 'Subject code, name, semester, and academic year are required'
      });
    }

    const faculty = await Faculty.findById(req.params.id);

    if (!faculty) {
      return res.status(404).json({
        success: false,
        message: 'Faculty member not found'
      });
    }

    faculty.teachingHistory.push({
      subjectCode,
      subjectName,
      semester,
      academicYear,
      program,
      rating
    });

    await faculty.save();
    await faculty.populate('user', 'firstName lastName middleName email');

    res.status(200).json({
      success: true,
      message: 'Teaching history added successfully',
      data: faculty
    });

  } catch (error) {
    sendError(res, error, 'Error adding teaching history');
  }
};

// @desc    Get faculty workload statistics
// @route   GET /api/faculty/:id/workload
// @access  Private
exports.getFacultyWorkload = async (req, res) => {
  try {
    const faculty = await Faculty.findById(req.params.id)
      .populate('user', 'firstName lastName middleName');

    if (!faculty) {
      return res.status(404).json({
        success: false,
        message: 'Faculty member not found'
      });
    }

    // Read fields that aren't in the schema, so it always answered NaN
    const [withLoad] = await withLoads([faculty]);
    const maxHours = faculty.maxTeachingHours || 36;
    const totalHours = withLoad.currentTeachingHours + (faculty.positionHours || 0);
    const workloadPercentage = (totalHours / maxHours) * 100;
    const remainingLoad = Math.max(0, maxHours - totalHours);

    res.status(200).json({
      success: true,
      data: {
        facultyName: `${faculty.user?.firstName || ''} ${faculty.user?.lastName || ''}`.trim(),
        employeeId: faculty.employeeId,
        currentLoad: withLoad.currentTeachingHours,
        positionHours: faculty.positionHours || 0,
        totalHours,
        assignedClasses: withLoad.assignedClasses,
        maxTeachingLoad: maxHours,
        remainingLoad,
        workloadPercentage: workloadPercentage.toFixed(2),
        status: workloadPercentage >= 100 ? 'overloaded' : 
                workloadPercentage >= 80 ? 'near_capacity' : 'available'
      }
    });

  } catch (error) {
    sendError(res, error, 'Error fetching faculty workload');
  }
};

// @desc    Get faculty by specialization
// @route   GET /api/faculty/specialization/:specialization
// @access  Private
exports.getFacultyBySpecialization = async (req, res) => {
  try {
    const { specialization } = req.params;

    const faculty = await Faculty.find({
      specializations: { $in: [specialization] },
      isActive: true
    })
    .populate('user', 'firstName lastName middleName email')
    .sort({ currentLoad: 1 }); // Sort by load (lowest first)

    res.status(200).json({
      success: true,
      count: faculty.length,
      data: faculty
    });

  } catch (error) {
    sendError(res, error, 'Error fetching faculty by specialization');
  }
};

// @desc    Get available faculty (not at max load)
// @route   GET /api/faculty/available
// @access  Private
exports.getAvailableFaculty = async (req, res) => {
  try {
    const { program } = req.query;

    // Compared two fields that aren't in the schema, so nobody ever matched
    const query = { isActive: true };

    // Restrict to faculty qualified for (or previously teaching) this program.
    // For program managers this is injected by checkProgramAccess.
    if (program) {
      query.$or = [
        { programs: program },
        { 'teachingHistory.program': program },
      ];
    }

    const docs = await Faculty.find(query)
      .populate('user', 'firstName lastName middleName email');
    const faculty = (await withLoads(docs))
      .filter((f) => f.currentTeachingHours + (f.positionHours || 0) < (f.maxTeachingHours || 36))
      .sort((a, b) => a.currentTeachingHours - b.currentTeachingHours);

    res.status(200).json({
      success: true,
      count: faculty.length,
      data: faculty
    });

  } catch (error) {
    sendError(res, error, 'Error fetching available faculty');
  }
};

// @desc    Update faculty current load
// @route   PUT /api/faculty/:id/load
// @access  Private/Admin
exports.updateFacultyLoad = async (req, res) => {
  try {
    const { loadChange } = req.body;

    if (loadChange === undefined) {
      return res.status(400).json({
        success: false,
        message: 'Load change value is required'
      });
    }

    const faculty = await Faculty.findById(req.params.id);

    if (!faculty) {
      return res.status(404).json({
        success: false,
        message: 'Faculty member not found'
      });
    }

    faculty.currentLoad += loadChange;

    // Prevent negative load
    if (faculty.currentLoad < 0) {
      faculty.currentLoad = 0;
    }

    await faculty.save();
    await faculty.populate('user', 'firstName lastName middleName email');

    res.status(200).json({
      success: true,
      message: 'Faculty load updated successfully',
      data: faculty
    });

  } catch (error) {
    sendError(res, error, 'Error updating faculty load');
  }
};


// @desc    Analyze faculty background compatibility with subject using AI
// @route   POST /api/faculty/:id/analyze-subject-compatibility
// @access  Private (Admin, Scheduling Officer, Program Manager, Faculty)
exports.analyzeFacultySubjectCompatibility = async (req, res) => {
  try {
    const { subjectCode, subjectName, subjectDescription } = req.body;

    if (!subjectCode || !subjectName) {
      return res.status(400).json({
        success: false,
        message: 'Subject code and name are required'
      });
    }

    const faculty = await Faculty.findById(req.params.id)
      .populate('user', 'firstName lastName email');

    if (!faculty) {
      return res.status(404).json({
        success: false,
        message: 'Faculty member not found'
      });
    }

    // Use Gemini AI to analyze compatibility
    const geminiService = require('../services/gemini.service');

    // Build comprehensive faculty background for AI analysis
    const facultyBackground = {
      name: `${faculty.user.firstName} ${faculty.user.lastName}`,
      position: faculty.position,
      employmentType: faculty.employmentType,
      education: {
        bachelors: faculty.bachelorsDegree,
        masters: faculty.mastersDegree,
        doctoral: faculty.doctoralDegree
      },
      specializations: faculty.specializations,
      qualifiedPrograms: faculty.programs,
      specialTraining: faculty.specialTraining,
      administrativeDesignation: faculty.administrativeDesignation,
      researchInvolvement: faculty.researchInvolvement,
      extensionInvolvement: faculty.extensionInvolvement,
      productionInvolvement: faculty.productionInvolvement,
      experiencedSubjects: faculty.experiencedSubjects,
      teachingHistory: faculty.teachingHistory
    };

    const subjectInfo = {
      code: subjectCode,
      name: subjectName,
      description: subjectDescription || 'No description provided'
    };

    // Fetch all subjects from database for RAG context
    const Subject = require('../models/Subject.model');
    const allSubjects = await Subject.find({ isActive: true })
      .select('code name description program yearLevel semester units type')
      .lean();

    // Call AI analysis with RAG context
    const analysis = await geminiService.analyzeFacultySubjectCompatibility(
      facultyBackground,
      subjectInfo,
      allSubjects
    );

    res.status(200).json({
      success: true,
      data: {
        faculty: {
          id: faculty._id,
          name: `${faculty.user.firstName} ${faculty.user.lastName}`,
          employeeId: faculty.employeeId
        },
        subject: subjectInfo,
        analysis
      }
    });

  } catch (error) {
    sendError(res, error, 'Error analyzing faculty-subject compatibility');
  }
};

// @desc    Get AI-powered background summary for faculty
// @route   GET /api/faculty/:id/background-summary
// @access  Private (Admin, Scheduling Officer, Program Manager, Faculty)
exports.getFacultyBackgroundSummary = async (req, res) => {
  try {
    const faculty = await Faculty.findById(req.params.id)
      .populate('user', 'firstName lastName email');

    if (!faculty) {
      return res.status(404).json({
        success: false,
        message: 'Faculty member not found'
      });
    }

    // Use Gemini AI to generate comprehensive background summary
    const geminiService = require('../services/gemini.service');

    const facultyBackground = {
      name: `${faculty.user.firstName} ${faculty.user.lastName}`,
      position: faculty.position,
      employmentType: faculty.employmentType,
      education: {
        bachelors: faculty.bachelorsDegree,
        masters: faculty.mastersDegree,
        doctoral: faculty.doctoralDegree
      },
      specializations: faculty.specializations,
      qualifiedPrograms: faculty.programs,
      specialTraining: faculty.specialTraining,
      administrativeDesignation: faculty.administrativeDesignation,
      researchInvolvement: faculty.researchInvolvement,
      extensionInvolvement: faculty.extensionInvolvement,
      productionInvolvement: faculty.productionInvolvement,
      experiencedSubjects: faculty.experiencedSubjects,
      teachingHistory: faculty.teachingHistory
    };

    const summary = await geminiService.generateFacultyBackgroundSummary(facultyBackground);

    res.status(200).json({
      success: true,
      data: {
        faculty: {
          id: faculty._id,
          name: `${faculty.user.firstName} ${faculty.user.lastName}`,
          employeeId: faculty.employeeId
        },
        summary
      }
    });

  } catch (error) {
    sendError(res, error, 'Error generating faculty background summary');
  }
};

// @desc    Get all pending faculty accounts
// @route   GET /api/faculty/pending
// @access  Private (Admin/Program Manager)
exports.getPendingFaculty = async (req, res) => {
  try {
    let pendingUsers = await User.find({
      role: 'faculty',
      isPending: true,
      isActive: false
    })
      .populate('facultyProfile')
      .select('-password -passwordResetToken -passwordResetExpires -emailVerificationToken -emailVerificationExpires')
      .sort({ pendingApprovalDate: -1 });

    // A program manager approves the teachers who signed up with their
    // program's link (and older sign-ups that have no program)
    if (req.user.role === 'program_manager') {
      pendingUsers = pendingUsers.filter((u) => {
        const programs = u.facultyProfile?.programs || [];
        return programs.length === 0 || programs.includes(req.user.program);
      });
    }

    res.status(200).json({
      success: true,
      count: pendingUsers.length,
      data: pendingUsers
    });

  } catch (error) {
    sendError(res, error, 'Error fetching pending faculty accounts');
  }
};

// @desc    Approve faculty account
// @route   PUT /api/faculty/:id/approve
// @access  Private (Admin/Program Manager)
exports.approveFaculty = async (req, res) => {
  try {
    const { id } = req.params;
    const approverId = req.user._id;

    const user = await User.findById(id).populate('facultyProfile');

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Faculty account not found'
      });
    }

    if (!user.isPending) {
      return res.status(400).json({
        success: false,
        message: 'This account is not pending approval'
      });
    }

    // Approve user account
    user.isPending = false;
    user.isActive = true;
    user.approvedBy = approverId;
    user.approvedAt = new Date();
    await user.save();

    // Activate faculty profile
    if (user.facultyProfile) {
      const faculty = await Faculty.findById(user.facultyProfile);
      if (faculty) {
        faculty.isActive = true;
        await faculty.save();
      }
    }

    // Log activity
    try {
      const ActivityLog = require('../models/ActivityLog.model');
      await ActivityLog.create({
        userId: approverId,
        action: 'approve',
        resource: 'faculty',
        resourceId: user._id,
        details: `Approved faculty account for ${user.fullName} (${user.email})`
      });
    } catch (logError) {
      console.error('Activity log error:', logError);
      // Don't fail the approval if logging fails
    }

    notifyAccountApproved(user._id);

    res.status(200).json({
      success: true,
      message: `Faculty account for ${user.fullName} has been approved`,
      data: user
    });

  } catch (error) {
    sendError(res, error, 'Error approving faculty account');
  }
};

// @desc    Reject faculty account
// @route   PUT /api/faculty/:id/reject
// @access  Private (Admin/Program Manager)
exports.rejectFaculty = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;
    const rejecterId = req.user._id;

    const user = await User.findById(id).populate('facultyProfile');

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Faculty account not found'
      });
    }

    if (!user.isPending) {
      return res.status(400).json({
        success: false,
        message: 'This account is not pending approval'
      });
    }

    // Mark as rejected
    user.isPending = false;
    user.isActive = false;
    user.rejectedBy = rejecterId;
    user.rejectedAt = new Date();
    user.rejectionReason = reason || 'No reason provided';
    await user.save();

    // Optionally delete the faculty profile or keep it inactive
    // For now, we'll keep it but mark as inactive
    if (user.facultyProfile) {
      const faculty = await Faculty.findById(user.facultyProfile);
      if (faculty) {
        faculty.isActive = false;
        await faculty.save();
      }
    }

    // Log activity
    try {
      const ActivityLog = require('../models/ActivityLog.model');
      await ActivityLog.create({
        userId: rejecterId,
        action: 'reject',
        resource: 'faculty',
        resourceId: user._id,
        details: `Rejected faculty account for ${user.fullName} (${user.email}). Reason: ${reason || 'None'}`
      });
    } catch (logError) {
      console.error('Activity log error:', logError);
      // Don't fail the rejection if logging fails
    }

    res.status(200).json({
      success: true,
      message: `Faculty account for ${user.fullName} has been rejected`,
      data: user
    });

  } catch (error) {
    sendError(res, error, 'Error rejecting faculty account');
  }
};

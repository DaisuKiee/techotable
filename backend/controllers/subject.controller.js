const Subject = require('../models/Subject.model');
const Schedule = require('../models/Schedule.model');
const { validationResult } = require('express-validator');
const { sendError, sendValidationErrors } = require('../middleware/error.middleware');
const { searchClause, escapeRegex } = require('../utils/safeQuery');
const { hardDeleteClassSpaceForSchedule } = require('../services/classSpace.service');
const { deriveCategory } = require('../utils/courseCategory');

// @desc    Get all subjects
// @route   GET /api/subjects
// @access  Private
exports.getAllSubjects = async (req, res) => {
  try {
    const { 
      program, 
      yearLevel, 
      semester, 
      isActive, 
      search 
    } = req.query;

    // Build query
    let query = {};

    if (program) {
      query.program = program;
    }

    if (yearLevel) {
      query.yearLevel = parseInt(yearLevel);
    }

    if (semester) {
      query.semester = parseInt(semester);
    }

    if (isActive !== undefined) {
      query.isActive = isActive === 'true';
    }

    const searchFor = searchClause(search, ['subjectCode', 'subjectName']);
    if (searchFor) Object.assign(query, searchFor);

    const subjects = await Subject.find(query)
      .populate('prerequisites', 'subjectCode subjectName')
      .sort({ program: 1, yearLevel: 1, semester: 1, subjectCode: 1 });

    res.status(200).json({
      success: true,
      count: subjects.length,
      data: subjects
    });

  } catch (error) {
    sendError(res, error, 'Error fetching subjects');
  }
};

// @desc    Get subject by ID
// @route   GET /api/subjects/:id
// @access  Private
exports.getSubjectById = async (req, res) => {
  try {
    const subject = await Subject.findById(req.params.id)
      .populate('prerequisites', 'subjectCode subjectName units');

    if (!subject) {
      return res.status(404).json({
        success: false,
        message: 'Subject not found'
      });
    }

    res.status(200).json({
      success: true,
      data: subject
    });

  } catch (error) {
    sendError(res, error, 'Error fetching subject');
  }
};

// @desc    Create new subject
// @route   POST /api/subjects
// @access  Private/Admin
exports.createSubject = async (req, res) => {
  try {
    // Validate request
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return sendValidationErrors(res, errors);
    }

    let {
      subjectCode,
      subjectName,
      description,
      units,
      lectureHours,
      labHours,
      program,
      yearLevel,
      semester,
      prerequisites,
      requiredQualifications,
      type,
      category
    } = req.body;

    // If no subject code provided, generate a random one
    if (!subjectCode || subjectCode.trim() === '') {
      subjectCode = await Subject.generateUniqueSubjectCode();
      console.log(`Generated subject code: ${subjectCode}`);
    }

    // Check if subject code already exists IN THE SAME PROGRAM
    // Different programs can have the same subject code (e.g., GEC-US in BSIT and BSHM)
    const existingSubject = await Subject.findOne({ 
      subjectCode: subjectCode.toUpperCase(),
      program: program,
      yearLevel: yearLevel,
      semester: semester
    });
    
    if (existingSubject) {
      return res.status(400).json({
        success: false,
        message: `Subject with code ${subjectCode} already exists for ${program} Year ${yearLevel} Semester ${semester}`
      });
    }

    // Verify prerequisites exist
    if (prerequisites && prerequisites.length > 0) {
      const prereqCount = await Subject.countDocuments({
        _id: { $in: prerequisites }
      });
      
      if (prereqCount !== prerequisites.length) {
        return res.status(400).json({
          success: false,
          message: 'One or more prerequisite subjects not found'
        });
      }
    }

    // Generate a unique subject enrollment code for irregular students
    const subjectEnrollmentCode = Subject.generateSubjectEnrollmentCode();
    
    // Verify uniqueness
    let attempts = 0;
    let finalEnrollmentCode = subjectEnrollmentCode;
    while (attempts < 20) {
      const existing = await Subject.findOne({ subjectEnrollmentCode: finalEnrollmentCode });
      if (!existing) break;
      finalEnrollmentCode = Subject.generateSubjectEnrollmentCode();
      attempts++;
    }

    // Create subject
    const subject = await Subject.create({
      subjectCode: subjectCode.toUpperCase(),
      subjectName,
      description,
      units,
      lectureHours,
      labHours: labHours || 0,
      program,
      yearLevel,
      semester,
      prerequisites: prerequisites || [],
      requiredQualifications: requiredQualifications || [],
      type: type || 'Lecture',
      // Fall back to a best-effort category from the code/name when none given.
      category: (category !== undefined && category !== null)
        ? String(category).trim()
        : deriveCategory(subjectCode, subjectName),
      subjectEnrollmentCode: finalEnrollmentCode
    });

    await subject.populate('prerequisites', 'subjectCode subjectName');

    res.status(201).json({
      success: true,
      message: 'Subject created successfully',
      data: subject
    });

  } catch (error) {
    sendError(res, error, 'Error creating subject');
  }
};

// @desc    Update subject
// @route   PUT /api/subjects/:id
// @access  Private/Admin
exports.updateSubject = async (req, res) => {
  try {
    const {
      subjectCode,
      subjectName,
      description,
      units,
      lectureHours,
      labHours,
      program,
      yearLevel,
      semester,
      prerequisites,
      requiredQualifications,
      isActive,
      type,
      category
    } = req.body;

    const subject = await Subject.findById(req.params.id);

    if (!subject) {
      return res.status(404).json({
        success: false,
        message: 'Subject not found'
      });
    }

    // Check if new subject code conflicts WITHIN THE SAME PROGRAM
    // Different programs can have the same subject code
    if (subjectCode && subjectCode.toUpperCase() !== subject.subjectCode) {
      const newProgram = program || subject.program;
      const newYearLevel = yearLevel !== undefined ? yearLevel : subject.yearLevel;
      const newSemester = semester !== undefined ? semester : subject.semester;
      
      const existingSubject = await Subject.findOne({ 
        subjectCode: subjectCode.toUpperCase(),
        program: newProgram,
        yearLevel: newYearLevel,
        semester: newSemester
      });
      
      if (existingSubject) {
        return res.status(400).json({
          success: false,
          message: `Subject code ${subjectCode} already exists for ${newProgram} Year ${newYearLevel} Semester ${newSemester}`
        });
      }
      subject.subjectCode = subjectCode.toUpperCase();
    }

    // Verify prerequisites if provided
    if (prerequisites && prerequisites.length > 0) {
      const prereqCount = await Subject.countDocuments({
        _id: { $in: prerequisites }
      });
      
      if (prereqCount !== prerequisites.length) {
        return res.status(400).json({
          success: false,
          message: 'One or more prerequisite subjects not found'
        });
      }
    }

    // Update fields
    if (subjectName) subject.subjectName = subjectName;
    if (description !== undefined) subject.description = description;
    if (units !== undefined) subject.units = units;
    if (lectureHours !== undefined) subject.lectureHours = lectureHours;
    if (labHours !== undefined) subject.labHours = labHours;
    if (program) subject.program = program;
    if (yearLevel !== undefined) subject.yearLevel = yearLevel;
    if (semester !== undefined) subject.semester = semester;
    if (prerequisites !== undefined) subject.prerequisites = prerequisites;
    if (requiredQualifications !== undefined) subject.requiredQualifications = requiredQualifications;
    if (isActive !== undefined) subject.isActive = isActive;
    if (type !== undefined) subject.type = type;
    if (category !== undefined) subject.category = String(category).trim();

    await subject.save();
    await subject.populate('prerequisites', 'subjectCode subjectName');

    res.status(200).json({
      success: true,
      message: 'Subject updated successfully',
      data: subject
    });

  } catch (error) {
    sendError(res, error, 'Error updating subject');
  }
};

// @desc    Delete subject (soft delete)
// @route   DELETE /api/subjects/:id
// @access  Private/Admin
exports.deleteSubject = async (req, res) => {
  try {
    const subject = await Subject.findById(req.params.id);

    if (!subject) {
      return res.status(404).json({
        success: false,
        message: 'Subject not found'
      });
    }

    // Permanently delete the subject and everything attached to it, so its
    // (unique) subject code is freed and the same course can be added again.
    // Soft-deleting used to keep the row — and its code — in the database, which
    // then blocked re-adding the course.
    const schedules = await Schedule.find({ subject: subject._id }).select('_id');
    let classSpaces = 0;
    for (const schedule of schedules) {
      const removed = await hardDeleteClassSpaceForSchedule(schedule);
      classSpaces += removed.spaces;
    }
    await Schedule.deleteMany({ subject: subject._id });

    // Drop it from any other subject's prerequisite list.
    await Subject.updateMany(
      { prerequisites: subject._id },
      { $pull: { prerequisites: subject._id } }
    );

    await Subject.deleteOne({ _id: subject._id });

    res.status(200).json({
      success: true,
      message: 'Subject deleted',
      data: { schedulesRemoved: schedules.length, classSpacesRemoved: classSpaces }
    });

  } catch (error) {
    sendError(res, error, 'Error deleting subject');
  }
};

// @desc    Get subjects by program and year level
// @route   GET /api/subjects/curriculum/:program/:yearLevel
// @access  Private
exports.getSubjectsByProgramAndYear = async (req, res) => {
  try {
    const { program, yearLevel } = req.params;

    const subjects = await Subject.find({
      program,
      yearLevel: parseInt(yearLevel),
      isActive: true
    })
    .populate('prerequisites', 'subjectCode subjectName')
    .sort({ semester: 1, subjectCode: 1 });

    // Group by semester
    const bySemester = {
      semester1: subjects.filter(s => s.semester === 1),
      semester2: subjects.filter(s => s.semester === 2)
    };

    res.status(200).json({
      success: true,
      program,
      yearLevel: parseInt(yearLevel),
      totalSubjects: subjects.length,
      data: bySemester
    });

  } catch (error) {
    sendError(res, error, 'Error fetching subjects');
  }
};

// @desc    Get subject statistics
// @route   GET /api/subjects/stats
// @access  Private
exports.getSubjectStats = async (req, res) => {
  try {
    // Build filter based on user role (program filter injected by middleware)
    const filter = { isActive: true };
    if (req.query.program) {
      filter.program = req.query.program;
    }

    const stats = await Subject.aggregate([
      {
        $match: filter
      },
      {
        $group: {
          _id: '$program',
          totalSubjects: { $sum: 1 },
          totalUnits: { $sum: '$units' },
          totalLectureHours: { $sum: '$lectureHours' },
          totalLabHours: { $sum: '$labHours' }
        }
      },
      {
        $sort: { _id: 1 }
      }
    ]);

    const totalStats = await Subject.aggregate([
      {
        $match: filter
      },
      {
        $group: {
          _id: null,
          totalSubjects: { $sum: 1 },
          totalUnits: { $sum: '$units' }
        }
      }
    ]);

    res.status(200).json({
      success: true,
      data: {
        byProgram: stats,
        overall: totalStats[0] || { totalSubjects: 0, totalUnits: 0 }
      }
    });

  } catch (error) {
    sendError(res, error, 'Error fetching subject statistics');
  }
};

// @desc    Bulk import subjects
// @route   POST /api/subjects/bulk-import
// @access  Private/Admin
exports.bulkImportSubjects = async (req, res) => {
  try {
    const { subjects } = req.body;

    if (!subjects || !Array.isArray(subjects) || subjects.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Please provide an array of subjects'
      });
    }

    const results = {
      success: [],
      failed: [],
      skipped: []
    };

    for (const subjectData of subjects) {
      try {
        // Check if subject already exists
        const existing = await Subject.findOne({ 
          subjectCode: subjectData.subjectCode.toUpperCase() 
        });
        
        if (existing) {
          results.skipped.push({
            subjectCode: subjectData.subjectCode,
            reason: 'Already exists'
          });
          continue;
        }

        // Create subject
        const subject = await Subject.create({
          ...subjectData,
          subjectCode: subjectData.subjectCode.toUpperCase()
        });

        results.success.push({
          subjectCode: subject.subjectCode,
          subjectName: subject.subjectName
        });

      } catch (error) {
        results.failed.push({
          subjectCode: subjectData.subjectCode,
          reason: error.message
        });
      }
    }

    res.status(200).json({
      success: true,
      message: 'Bulk import completed',
      data: {
        total: subjects.length,
        imported: results.success.length,
        failed: results.failed.length,
        skipped: results.skipped.length,
        details: results
      }
    });

  } catch (error) {
    sendError(res, error, 'Error performing bulk import');
  }
};

// @desc    Get subjects by qualification requirement
// @route   GET /api/subjects/qualification/:qualification
// @access  Private
exports.getSubjectsByQualification = async (req, res) => {
  try {
    const { qualification } = req.params;

    const subjects = await Subject.find({
      requiredQualifications: { $in: [qualification] },
      isActive: true
    })
    .populate('prerequisites', 'subjectCode subjectName')
    .sort({ program: 1, yearLevel: 1 });

    res.status(200).json({
      success: true,
      count: subjects.length,
      data: subjects
    });

  } catch (error) {
    sendError(res, error, 'Error fetching subjects');
  }
};

// @desc    Generate a unique subject code
// @route   POST /api/subjects/generate-code
// @access  Private (staff only)
exports.generateSubjectCode = async (req, res) => {
  try {
    const code = await Subject.generateUniqueSubjectCode();
    res.status(200).json({
      success: true,
      data: { subjectCode: code }
    });
  } catch (error) {
    sendError(res, error, 'Error generating subject code');
  }
};

// @desc    Regenerate subject enrollment code
// @route   PUT /api/subjects/:id/regenerate-code
// @access  Private (staff only)
exports.regenerateSubjectCode = async (req, res) => {
  try {
    const subject = await Subject.findById(req.params.id);
    
    if (!subject) {
      return res.status(404).json({
        success: false,
        message: 'Subject not found'
      });
    }

    // Generate new subject enrollment code
    const newCode = Subject.generateSubjectEnrollmentCode();
    subject.subjectEnrollmentCode = newCode;
    await subject.save();

    res.status(200).json({
      success: true,
      message: 'Subject enrollment code generated successfully',
      data: {
        subjectCode: subject.subjectCode,
        subjectName: subject.subjectName,
        subjectEnrollmentCode: newCode
      }
    });
  } catch (error) {
    sendError(res, error, 'Error regenerating subject enrollment code');
  }
};

// @desc    Approve a teacher from another department for this subject only
// @route   POST /api/subjects/:id/guest-faculty   { facultyId }
// @access  Private (admin, scheduling_officer, program_manager of the subject's program)
exports.addGuestFaculty = async (req, res) => {
  try {
    const Faculty = require('../models/Faculty.model');
    const { facultyId } = req.body;
    const [subject, faculty] = await Promise.all([
      Subject.findById(req.params.id),
      facultyId ? Faculty.findById(facultyId).populate('user', 'firstName lastName').lean() : null,
    ]);
    if (!subject) return res.status(404).json({ success: false, message: 'Subject not found' });
    if (req.user.role === 'program_manager' && subject.program && subject.program !== req.user.program) {
      return res.status(403).json({ success: false, message: `You can only change ${req.user.program} subjects` });
    }
    if (!faculty || faculty.isActive === false) return res.status(404).json({ success: false, message: 'That teacher was not found or is inactive' });

    if (!subject.guestFaculty.some(g => String(g.faculty) === String(faculty._id))) {
      subject.guestFaculty.push({ faculty: faculty._id, addedBy: req.user._id });
      await subject.save();
    }
    const name = `${faculty.user?.firstName || ''} ${faculty.user?.lastName || ''}`.trim() || 'The teacher';
    res.json({
      success: true,
      message: `${name} can now be scheduled for ${subject.subjectCode}`,
      data: { guestFaculty: subject.guestFaculty.map(g => String(g.faculty)) },
    });
  } catch (error) {
    sendError(res, error, 'Could not approve that teacher');
  }
};

// @desc    Withdraw that approval
// @route   DELETE /api/subjects/:id/guest-faculty/:facultyId
exports.removeGuestFaculty = async (req, res) => {
  try {
    if (req.user.role === 'program_manager') {
      const own = await Subject.findById(req.params.id).select('program').lean();
      if (own?.program && own.program !== req.user.program) {
        return res.status(403).json({ success: false, message: `You can only change ${req.user.program} subjects` });
      }
    }
    const subject = await Subject.findByIdAndUpdate(
      req.params.id,
      { $pull: { guestFaculty: { faculty: req.params.facultyId } } },
      { new: true }
    );
    if (!subject) return res.status(404).json({ success: false, message: 'Subject not found' });
    res.json({
      success: true,
      message: `Approval for ${subject.subjectCode} removed`,
      data: { guestFaculty: subject.guestFaculty.map(g => String(g.faculty)) },
    });
  } catch (error) {
    sendError(res, error, 'Could not remove the approval');
  }
};

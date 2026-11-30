const { randomInt } = require('crypto'); // join codes act as access keys: use a CSPRNG
const ClassSpace = require('../models/ClassSpace.model');
const Schedule = require('../models/Schedule.model');
const Section = require('../models/Section.model');
const Student = require('../models/Student.model');
const Subject = require('../models/Subject.model');
const { validationResult } = require('express-validator');
const path = require('path');
const { notifyAnnouncement, notifyMaterial } = require('../services/emailNotification.service');
const { 
  notifyAnnouncementCreated, 
  notifyMaterialUploaded 
} = require('../services/inAppNotification.service');

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/** Populate spec used wherever a class space is returned to the client. */
const CLASS_POPULATE = [
  { path: 'subject', select: 'subjectCode subjectName units description' },
  { path: 'faculty', select: 'employeeId', populate: { path: 'user', select: 'firstName lastName email phoneNumber profilePicture settings.privacy' } },
  { path: 'schedule', select: 'timeSlots room shift academicYear semester status' },
];

const STAFF_ROLES = ['admin', 'scheduling_officer', 'program_manager'];

/**
 * The teacher's email and phone reach students only when the teacher shares
 * them (Settings > Privacy). Staff and the teacher themselves always see
 * them. The privacy settings themselves never leave the server.
 */
const applyContactPrivacy = (classSpaces, viewer) => {
  const isStaff = STAFF_ROLES.includes(viewer?.role);
  (Array.isArray(classSpaces) ? classSpaces : [classSpaces]).forEach((cs) => {
    const u = cs?.faculty?.user;
    if (!u || typeof u !== 'object') return;
    const privacy = u.settings?.privacy || {};
    if (!isStaff && String(u._id) !== String(viewer?._id)) {
      if (!privacy.showEmail) delete u.email;
      if (!privacy.showPhone) delete u.phoneNumber;
    }
    delete u.settings;
  });
  return classSpaces;
};

const DETAIL_POPULATE = [
  ...CLASS_POPULATE,
  { path: 'announcements.postedBy', select: 'firstName lastName role' },
  { path: 'materials.uploadedBy', select: 'firstName lastName role' },
  {
    path: 'enrolledStudents.student',
    select: 'studentId studentType sectionCode',
    populate: { path: 'user', select: 'firstName lastName email profilePicture' },
  },
];

/** The Student document for the logged-in user, or null. */
const getStudentFor = (user) => Student.findOne({ user: user._id });

/** The timetable slots of a class space's schedule (handles a missing or
 *  array-shaped ref). Used to check an irregular student isn't double-booked. */
const scheduleSlotsForSpace = async (cs) => {
  const ref = Array.isArray(cs?.schedule) ? cs.schedule[0] : cs?.schedule;
  if (!ref) return [];
  const sched = await Schedule.findById(ref).select('timeSlots').lean();
  return sched?.timeSlots || [];
};

// Shared with the schedule controller: `Schedule.room` is a String holding a
// Room id, so it can't be populated and needs resolving to a label.
const { attachNestedScheduleRoomLabels: attachRoomLabels } = require('../utils/roomLabel');
const { sendError, sendValidationErrors } = require('../middleware/error.middleware');


const {
  ensureClassSpaceForSchedule,
  addStudentToSpace,
  syncSectionEnrollment,
  hardDeleteClassSpaces,
} = require('../services/classSpace.service');

/**
 * Can this user read, administer, or post in this class space?
 * Returns { canRead, canManage, canPost, reason }.
 *
 *  - canRead   : open the class and see its board, files and people.
 *  - canManage : administer the class (regenerate the enrollment code,
 *                toggle active state). Staff and the class's own teacher.
 *  - canPost   : author the board — announcements and materials. This is the
 *                teacher's space, so ONLY the faculty who teach the class may
 *                post. Scheduling officers and program managers administer
 *                schedules; they can view every class but do not post to it.
 */
const resolveAccess = async (user, classSpace) => {
  // Admins and scheduling officers can view and administer every class, but
  // the board belongs to the teacher — they don't author announcements/files.
  if (user.role === 'admin' || user.role === 'scheduling_officer') {
    return { canRead: true, canManage: true, canPost: false };
  }

  // Program managers: same, limited to their own program.
  if (user.role === 'program_manager') {
    const sameProgram = !classSpace.program || classSpace.program === user.program;
    return {
      canRead: sameProgram,
      canManage: sameProgram,
      canPost: false,
      reason: sameProgram ? undefined : `This class belongs to ${classSpace.program}, not ${user.program}`,
    };
  }

  // Teachers and students don't see a class until its schedule is published
  if ((user.role === 'faculty' || user.role === 'student') && classSpace.isPublished === false) {
    return { canRead: false, canManage: false, canPost: false, reason: 'This class hasn’t been published yet' };
  }

  // Faculty may manage and post only in the classes they teach
  if (user.role === 'faculty') {
    // user.facultyProfile might be populated (object with _id) or just an ObjectId
    const userFacultyId = user.facultyProfile?._id || user.facultyProfile;
    // classSpace.faculty might also be populated or just an ObjectId
    const classFacultyId = classSpace.faculty?._id || classSpace.faculty;

    const owns =
      userFacultyId &&
      classFacultyId &&
      userFacultyId.toString() === classFacultyId.toString();

    return {
      canRead: true,
      canManage: !!owns,
      canPost: !!owns,
      reason: owns ? undefined : 'You can only post in classes you teach',
    };
  }

  // Students may read only classes they are enrolled in
  if (user.role === 'student') {
    const student = await getStudentFor(user);
    const enrolled = student && classSpace.hasStudent(student._id);
    return {
      canRead: !!enrolled,
      canManage: false,
      canPost: false,
      reason: enrolled ? undefined : 'You are not enrolled in this class',
    };
  }

  return { canRead: false, canManage: false, canPost: false, reason: 'Not authorized' };
};

/* ------------------------------------------------------------------ *
 * Listing
 * ------------------------------------------------------------------ */

// @desc    Get all class spaces (staff view)
// @route   GET /api/classSpaces
// @access  Private (admin, scheduling_officer, program_manager, faculty)
exports.getAllClassSpaces = async (req, res) => {
  try {
    const { academicYear, semester, program, sectionCode, isActive } = req.query;

    const query = {};
    if (academicYear) query.academicYear = academicYear;
    if (semester) query.semester = parseInt(semester, 10);
    if (sectionCode) query.sectionCode = sectionCode.toUpperCase();
    if (isActive !== undefined) query.isActive = isActive === 'true';

    // Program managers only ever see their own program.
    // checkProgramAccess also injects req.query.program for them.
    if (req.user.role === 'program_manager') {
      query.program = req.user.program;
    } else if (program) {
      query.program = program;
    }

    // Faculty see the published classes they teach
    if (req.user.role === 'faculty') {
      query.faculty = req.user.facultyProfile;
      query.isPublished = true;
    }

    const classSpaces = await ClassSpace.find(query)
      .populate(CLASS_POPULATE)
      .sort({ sectionCode: 1, createdAt: -1 })
      .lean();

    await attachRoomLabels(classSpaces);
    applyContactPrivacy(classSpaces, req.user);

    res.status(200).json({
      success: true,
      count: classSpaces.length,
      data: classSpaces,
    });
  } catch (error) {
    sendError(res, error, 'Error fetching class spaces');
  }
};

// @desc    Get the current user's class spaces
// @route   GET /api/classSpaces/my-classes
// @access  Private
exports.getMyClassSpaces = async (req, res) => {
  try {
    /* ---------------- Faculty ---------------- */
    if (req.user.role === 'faculty') {
      if (!req.user.facultyProfile) {
        return res.status(200).json({
          success: true,
          count: 0,
          data: [],
          message: 'No faculty profile is linked to your account',
        });
      }

      // Make sure every schedule this teacher owns has a space
      const schedules = await Schedule.find({
        faculty: req.user.facultyProfile,
        isActive: true,
      });
      // Parallel: each schedule is independent and the helper handles the
      // duplicate-key race itself, so these need not run one at a time.
      await Promise.all(schedules.map((s) => ensureClassSpaceForSchedule(s)));

      // Draft classes stay with the scheduling office until published
      const classSpaces = await ClassSpace.find({
        faculty: req.user.facultyProfile,
        isActive: true,
        isPublished: true,
      })
        .populate(CLASS_POPULATE)
        .sort({ sectionCode: 1 })
        .lean();

      await attachRoomLabels(classSpaces);
      applyContactPrivacy(classSpaces, req.user);

      return res.status(200).json({
        success: true,
        count: classSpaces.length,
        role: 'faculty',
        data: classSpaces,
      });
    }

    /* ---------------- Student ---------------- */
    if (req.user.role === 'student') {
      const student = await getStudentFor(req.user);

      if (!student) {
        return res.status(200).json({
          success: true,
          count: 0,
          data: [],
          enrolled: false,
          message: 'No student profile is linked to your account',
        });
      }

      const isIrregular = student.studentType === 'irregular';

      // Nothing joined yet - tell the client which code to ask for
      const hasJoinedSomething = isIrregular
        ? (student.subjectCodes || []).length > 0
        : !!student.sectionCode;

      if (!hasJoinedSomething) {
        return res.status(200).json({
          success: true,
          count: 0,
          data: [],
          enrolled: false,
          studentType: student.studentType,
          codeType: isIrregular ? 'subject' : 'section',
          profile: {
            studentId: student.studentId,
            program: student.program,
            studentType: student.studentType,
            sectionCode: student.sectionCode || null,
            subjectCodes: student.subjectCodes || [],
            academicYear: student.academicYear,
            semester: student.semester,
            enrollmentStatus: student.enrollmentStatus,
          },
          message: isIrregular
            ? 'Enter a course class code to join a class'
            : 'Enter your section enrollment code to join your section',
        });
      }

      // Regular students: keep membership in step with their section, so
      // subjects added to the section after they joined still show up.
      if (!isIrregular) {
        await syncSectionEnrollment(student);
      }

      const classSpaces = await ClassSpace.find({
        'enrolledStudents.student': student._id,
        isActive: true,
        isPublished: true,
      })
        .populate(CLASS_POPULATE)
        .sort({ sectionCode: 1 })
        .lean();

      await attachRoomLabels(classSpaces);
      applyContactPrivacy(classSpaces, req.user);

      return res.status(200).json({
        success: true,
        count: classSpaces.length,
        enrolled: true,
        studentType: student.studentType,
        codeType: isIrregular ? 'subject' : 'section',
        sectionCode: student.sectionCode || null,
        subjectCodes: student.subjectCodes || [],
        // Enough profile detail for the student dashboard, so it doesn't have to
        // fetch every student record and pick itself out client-side.
        profile: {
          studentId: student.studentId,
          program: student.program,
          studentType: student.studentType,
          sectionCode: student.sectionCode || null,
          subjectCodes: student.subjectCodes || [],
          academicYear: student.academicYear,
          semester: student.semester,
          enrollmentStatus: student.enrollmentStatus,
        },
        data: classSpaces,
      });
    }

    /* ---------------- Staff ---------------- */
    const query = { isActive: true };
    if (req.user.role === 'program_manager') query.program = req.user.program;

    const classSpaces = await ClassSpace.find(query)
      .populate(CLASS_POPULATE)
      .sort({ sectionCode: 1 })
      .lean();

    await attachRoomLabels(classSpaces);
    applyContactPrivacy(classSpaces, req.user);

    return res.status(200).json({
      success: true,
      count: classSpaces.length,
      role: req.user.role,
      data: classSpaces,
    });
  } catch (error) {
    sendError(res, error, 'Error fetching class spaces');
  }
};

// @desc    Get one class space
// @route   GET /api/classSpaces/:id
// @access  Private (must be a member, the teacher, or staff)
// @desc    Get a single class space with full details (announcements, materials, students)
// @route   GET /api/classSpaces/:id
// @access  Private (must be a member, the teacher, or staff)
exports.getClassSpaceById = async (req, res) => {
  try {
    // OPTIMIZATION: Support a 'quick' query parameter for faster initial load
    const quick = req.query.quick === 'true';

    const populate = quick ? CLASS_POPULATE : DETAIL_POPULATE;
    const classSpace = await ClassSpace.findById(req.params.id).populate(populate);

    if (!classSpace) {
      return res.status(404).json({ success: false, message: 'Class space not found' });
    }

    const access = await resolveAccess(req.user, classSpace);
    if (!access.canRead) {
      return res.status(403).json({
        success: false,
        message: access.reason || 'Not authorized to view this class',
      });
    }

    const data = classSpace.toObject();
    await attachRoomLabels([data]);
    applyContactPrivacy(data, req.user);

    // OPTIMIZATION: For quick loads, return limited data
    if (quick) {
      // Count items without loading full data
      data.announcementCount = classSpace.announcements?.length || 0;
      data.materialCount = classSpace.materials?.length || 0;
      data.enrolledCount = classSpace.enrolledStudents?.length || 0;

      // Don't send full arrays for quick load
      delete data.announcements;
      delete data.materials;
      delete data.enrolledStudents;
      delete data.classCode; // Never send in quick mode
    } else {
      // Full load - apply existing student restrictions
      if (req.user.role === 'student') {
        delete data.classCode;
        data.enrolledCount = classSpace.enrolledStudents.length;
        delete data.enrolledStudents;
      }
    }

    res.status(200).json({ success: true, canPost: access.canPost, canManage: access.canManage, data });
  } catch (error) {
    sendError(res, error, 'Error fetching class space');
  }
};

/* ------------------------------------------------------------------ *
 * Enrollment
 * ------------------------------------------------------------------ */

// @desc    Join by code. Section code for regular students, course class code for irregular.
// @route   POST /api/classSpaces/join
// @access  Private (students)
exports.joinByCode = async (req, res) => {
  try {
    const raw = (req.body.code || req.body.enrollmentCode || '').toString().toUpperCase().trim();

    if (!raw) {
      return res.status(400).json({ success: false, message: 'An enrollment code is required' });
    }

    const student = await getStudentFor(req.user);
    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'No student profile is linked to your account. Contact your program manager.',
      });
    }

    // An explicitly-set student type wins. When it is unset — many students were
    // never marked regular or irregular — infer it from the code itself, which is
    // the real signal: a published course class code means they are enrolling
    // course-by-course (irregular); otherwise it's a section code (regular). The
    // type is recorded on a successful join, so it is set from then on.
    let mode = student.studentType;
    if (mode !== 'regular' && mode !== 'irregular') {
      const asCourse = await ClassSpace.findOne({ classCode: raw, isActive: true, isPublished: true })
        .select('_id').lean();
      mode = asCourse ? 'irregular' : 'regular';
    }

    /* ---- irregular: the code identifies ONE course ---- */
    if (mode === 'irregular') {
      // First, try to find ClassSpace by classCode
      let classSpace = await ClassSpace.findOne({ classCode: raw, isActive: true, isPublished: true })
        .populate('subject', 'subjectCode subjectName units program');

      // If not found, try to find by Subject.subjectEnrollmentCode
      if (!classSpace) {
        const Subject = require('../models/Subject.model');
        const subject = await Subject.findOne({ subjectEnrollmentCode: raw, isActive: true });

        if (subject) {
          // Found a subject with this code
          // Try to find an existing ClassSpace for it
          classSpace = await ClassSpace.findOne({
            subject: subject._id,
            isActive: true,
            isPublished: true
          })
            .populate('subject', 'subjectCode subjectName units program')
            .populate('section', 'sectionCode program yearLevel');

          // If no ClassSpace exists, create one on-demand for irregular students
          if (!classSpace) {
            // Create a new ClassSpace without schedule (for irregular students)
            const ClassSpace = require('../models/ClassSpace.model');
            const generateClassCode = () => {
              const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
              let code = '';
              for (let i = 0; i < 8; i++) {
                code += chars.charAt(randomInt(chars.length));
              }
              return code;
            };

            classSpace = await ClassSpace.create({
              subject: subject._id,
              classCode: generateClassCode(),
              sectionCode: 'IRREGULAR', // Special marker for irregular student classes
              ...(await require('../services/academicTerm.service').getDefaultTerm(subject.program)),
              schedule: [], // No schedule yet
              isActive: true,
              createdForIrregular: true // Flag to identify irregular-only classes
            });

            // Populate the subject data
            await classSpace.populate('subject', 'subjectCode subjectName units program');

            console.log(`Created on-demand ClassSpace for irregular student: ${classSpace.classCode} for subject ${subject.subjectCode}`);
          }
        }
      }

      if (!classSpace) {
        return res.status(404).json({
          success: false,
          message: 'Invalid course enrollment code. Enter the 8-character course class code from your instructor (not a catalog code like "CC 112" or a section name).',
        });
      }

      if (classSpace.hasStudent(student._id)) {
        return res.status(400).json({
          success: false,
          message: `You have already joined ${classSpace.subject?.subjectCode}`,
        });
      }

      // Don't let an irregular student double-book their own time: the course
      // they're joining must not overlap a class they're already enrolled in,
      // even one from another program. A clash is refused, with the conflict named.
      const newSlots = await scheduleSlotsForSpace(classSpace);
      if (newSlots.length) {
        const mine = await ClassSpace.find({ 'enrolledStudents.student': student._id, isActive: true })
          .select('subject schedule').populate('subject', 'subjectCode').lean();
        for (const other of mine) {
          if (String(other._id) === String(classSpace._id)) continue;
          const otherSlots = await scheduleSlotsForSpace(other);
          const clash = newSlots.find((ns) =>
            otherSlots.some((os) => ns.day === os.day && timeSlotsOverlap(ns, os)));
          if (clash) {
            return res.status(400).json({
              success: false,
              message: `This course clashes with ${other.subject?.subjectCode || 'a class you already have'} on ${clash.day}, ${clash.startTime}–${clash.endTime}. Choose a course that fits a free time slot.`,
            });
          }
        }
      }

      await addStudentToSpace(classSpace, student, 'subject');

      const subjectCode = classSpace.subject?.subjectCode;
      await Student.updateOne(
        { _id: student._id },
        {
          $addToSet: { subjectCodes: subjectCode },
          $set: {
            enrollmentStatus: 'enrolled',
            // Mark them irregular if they weren't set yet, so future joins are
            // routed correctly without an admin having to set the type by hand.
            ...(student.studentType === 'irregular' ? {} : { studentType: 'irregular' }),
          },
        }
      );

      return res.status(200).json({
        success: true,
        joined: 'subject',
        message: `Joined ${subjectCode} - ${classSpace.subject?.subjectName}`,
        data: {
          classSpaceId: classSpace._id,
          subjectCode,
          subjectName: classSpace.subject?.subjectName,
          sectionCode: classSpace.section?.sectionCode || classSpace.sectionCode,
        },
      });
    }

    /* ---- regular: the code identifies a SECTION ---- */
    const section = await Section.findOne({ enrollmentCode: raw, isActive: true }).populate({
      path: 'adviser',
      populate: { path: 'user', select: 'firstName lastName' },
    });

    if (!section) {
      // Check if it might be a course class code (used by irregular students)
      const asClass = await ClassSpace.findOne({ classCode: raw, isActive: true });
      if (asClass) {
        return res.status(400).json({
          success: false,
          message:
            'That is a course class code, which irregular students use to join one course. As a regular student, join your whole section with the section enrollment code from your program manager.',
        });
      }
      return res.status(404).json({
        success: false,
        message: 'Invalid section enrollment code. Please check and try again.',
      });
    }

    if (student.sectionCode === section.sectionCode) {
      return res.status(400).json({
        success: false,
        message: `You are already enrolled in ${section.sectionCode}`,
      });
    }

    // A full section's code has expired. Claim the seat atomically, so two
    // students joining at the same moment can't both take the last one.
    const seat = await Section.updateOne(
      { _id: section._id, $expr: { $lt: ['$currentStudents', '$maxStudents'] } },
      { $inc: { currentStudents: 1 } }
    );
    if (!seat.modifiedCount) {
      return res.status(400).json({
        success: false,
        code: 'CODE_EXPIRED',
        message: `This enrollment code has expired because ${section.sectionCode} is full (${section.currentStudents}/${section.maxStudents}). Ask your program manager for a renewed code.`,
      });
    }

    const previousSectionCode = student.sectionCode;

    // Move the student to the new section
    student.sectionCode = section.sectionCode;
    student.enrollmentStatus = 'enrolled';
    student.academicYear = section.academicYear;
    student.semester = section.semester;
    await student.save();

    // Leaving a section must release the old seat, otherwise the counter drifts
    if (previousSectionCode && previousSectionCode !== section.sectionCode) {
      await Section.updateOne(
        { sectionCode: previousSectionCode, currentStudents: { $gt: 0 } },
        { $inc: { currentStudents: -1 } }
      );

      const oldSpaces = await ClassSpace.find({ sectionCode: previousSectionCode });
      for (const cs of oldSpaces) {
        if (cs.removeStudent(student._id)) await cs.save();
      }
      await Student.updateOne(
        { _id: student._id },
        { $pull: { enrolledClasses: { $in: oldSpaces.map(s => s._id) } } }
      );
    }

    // (The seat was already claimed above.)

    // Enroll into every subject the section takes
    const joined = await syncSectionEnrollment(student);

    return res.status(200).json({
      success: true,
      joined: 'section',
      message: `Enrolled in ${section.sectionCode} with ${joined.length} ${
        joined.length === 1 ? 'subject' : 'subjects'
      }`,
      data: {
        sectionCode: section.sectionCode,
        program: section.program,
        yearLevel: section.yearLevel,
        shift: section.shift,
        academicYear: section.academicYear,
        semester: section.semester,
        classCount: joined.length,
        adviser: section.adviser?.user
          ? `${section.adviser.user.firstName} ${section.adviser.user.lastName}`
          : null,
      },
    });
  } catch (error) {
    sendError(res, error, 'Error joining class');
  }
};

// @desc    Leave a class space (irregular students drop a single subject)
// @route   POST /api/classSpaces/:id/leave
// @access  Private (students)
exports.leaveClassSpace = async (req, res) => {
  try {
    const classSpace = await ClassSpace.findById(req.params.id).populate('subject', 'subjectCode');
    if (!classSpace) {
      return res.status(404).json({ success: false, message: 'Class space not found' });
    }

    const student = await getStudentFor(req.user);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student profile not found' });
    }

    const entry = classSpace.findEnrollment(student._id);
    if (!entry) {
      return res.status(400).json({ success: false, message: 'You are not enrolled in this class' });
    }

    // Section-based membership is driven by the section, not per class
    if (entry.enrollmentType === 'section') {
      return res.status(400).json({
        success: false,
        message:
          'This class comes from your section. Ask your program manager to change your section.',
      });
    }

    classSpace.removeStudent(student._id);
    await classSpace.save();

    await Student.updateOne(
      { _id: student._id },
      {
        $pull: {
          enrolledClasses: classSpace._id,
          subjectCodes: classSpace.subject?.subjectCode,
        },
      }
    );

    res.status(200).json({
      success: true,
      message: `Left ${classSpace.subject?.subjectCode || 'class'}`,
    });
  } catch (error) {
    sendError(res, error, 'Error leaving class');
  }
};

// @desc    Regenerate a class space's join code
// @route   PUT /api/classSpaces/:id/regenerate-code
// @access  Private (teacher of the class, or staff)
exports.regenerateClassCode = async (req, res) => {
  try {
    const classSpace = await ClassSpace.findById(req.params.id);
    if (!classSpace) {
      return res.status(404).json({ success: false, message: 'Class space not found' });
    }

    const access = await resolveAccess(req.user, classSpace);
    if (!access.canManage) {
      return res.status(403).json({ success: false, message: access.reason || 'Not authorized' });
    }

    classSpace.classCode = await ClassSpace.generateUniqueClassCode();
    await classSpace.save();

    res.status(200).json({
      success: true,
      message: 'Class code regenerated',
      data: { classCode: classSpace.classCode },
    });
  } catch (error) {
    sendError(res, error, 'Error regenerating class code');
  }
};

/* ------------------------------------------------------------------ *
 * Announcements
 * ------------------------------------------------------------------ */

// @desc    Post an announcement
// @route   POST /api/classSpaces/:id/announcements
// @access  Private (teacher of the class, or staff)
exports.postAnnouncement = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return sendValidationErrors(res, errors);
    }

    const classSpace = await ClassSpace.findById(req.params.id);
    if (!classSpace) {
      return res.status(404).json({ success: false, message: 'Class space not found' });
    }

    const access = await resolveAccess(req.user, classSpace);
    if (!access.canPost) {
      return res.status(403).json({ success: false, message: access.reason || 'Only the class’s teacher can post announcements and materials.' });
    }

    const { title, content, isPinned } = req.body;

    classSpace.announcements.push({
      title,
      content,
      isPinned: isPinned === true || isPinned === 'true',
      postedBy: req.user._id,
    });

    await classSpace.save();
    await classSpace.populate('announcements.postedBy', 'firstName lastName role');

    const newAnnouncement = classSpace.announcements[classSpace.announcements.length - 1];

    // Send email notifications to enrolled students (async, don't wait)
    notifyAnnouncement(classSpace._id, newAnnouncement._id)
      .then(result => {
        console.log(`📧 Announcement email notifications sent: ${result.sent}/${result.total}`);
      })
      .catch(err => {
        console.error('❌ Failed to send announcement email notifications:', err.message);
      });

    // Create in-app notifications (async, don't wait)
    notifyAnnouncementCreated(classSpace._id, newAnnouncement._id)
      .then(result => {
        console.log(`🔔 Announcement in-app notifications created: ${result.recipients} users`);
      })
      .catch(err => {
        console.error('❌ Failed to create announcement in-app notifications:', err.message);
      });

    res.status(201).json({
      success: true,
      message: 'Announcement posted',
      data: newAnnouncement,
    });
  } catch (error) {
    sendError(res, error, 'Error posting announcement');
  }
};

// @desc    Update an announcement
// @route   PUT /api/classSpaces/:id/announcements/:announcementId
// @access  Private (author or admin)
exports.updateAnnouncement = async (req, res) => {
  try {
    const classSpace = await ClassSpace.findById(req.params.id);
    if (!classSpace) {
      return res.status(404).json({ success: false, message: 'Class space not found' });
    }

    const announcement = classSpace.announcements.id(req.params.announcementId);
    if (!announcement) {
      return res.status(404).json({ success: false, message: 'Announcement not found' });
    }

    const isAuthor = announcement.postedBy.toString() === req.user._id.toString();
    if (!isAuthor && req.user.role !== 'admin') {
      return res.status(403).json({
        success: false,
        message: 'Only the author can edit this announcement',
      });
    }

    const { title, content, isPinned } = req.body;
    if (title !== undefined) announcement.title = title;
    if (content !== undefined) announcement.content = content;
    if (isPinned !== undefined) announcement.isPinned = isPinned === true || isPinned === 'true';
    announcement.editedAt = new Date();

    await classSpace.save();
    await classSpace.populate('announcements.postedBy', 'firstName lastName role');

    res.status(200).json({ success: true, message: 'Announcement updated', data: announcement });
  } catch (error) {
    sendError(res, error, 'Error updating announcement');
  }
};

// @desc    Delete an announcement
// @route   DELETE /api/classSpaces/:id/announcements/:announcementId
// @access  Private (author or admin)
exports.deleteAnnouncement = async (req, res) => {
  try {
    const classSpace = await ClassSpace.findById(req.params.id);
    if (!classSpace) {
      return res.status(404).json({ success: false, message: 'Class space not found' });
    }

    const announcement = classSpace.announcements.id(req.params.announcementId);
    if (!announcement) {
      return res.status(404).json({ success: false, message: 'Announcement not found' });
    }

    const isAuthor = announcement.postedBy.toString() === req.user._id.toString();
    if (!isAuthor && req.user.role !== 'admin') {
      return res.status(403).json({
        success: false,
        message: 'Only the author can delete this announcement',
      });
    }

    // Mongoose 7 removed subdoc.remove(); pull by id instead
    classSpace.announcements.pull({ _id: req.params.announcementId });
    await classSpace.save();

    res.status(200).json({ success: true, message: 'Announcement deleted' });
  } catch (error) {
    sendError(res, error, 'Error deleting announcement');
  }
};

/* ------------------------------------------------------------------ *
 * Materials
 * ------------------------------------------------------------------ */

// @desc    Upload a material
// @route   POST /api/classSpaces/:id/materials
// @access  Private (teacher of the class, or staff)
exports.uploadMaterial = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'Please attach a file' });
    }

    const classSpace = await ClassSpace.findById(req.params.id);
    if (!classSpace) {
      // Nothing was written yet (the file is in memory), so there is no orphan
      // to clean up - the upload simply ends here.
      return res.status(404).json({ success: false, message: 'Class space not found' });
    }

    const access = await resolveAccess(req.user, classSpace);
    if (!access.canPost) {
      return res.status(403).json({ success: false, message: access.reason || 'Only the class’s teacher can post announcements and materials.' });
    }

    // Store the file, to Cloudflare R2 when configured and to local disk
    // otherwise. Only `fileUrl` is persisted, so this works either way.
    const fileStorage = require('../services/fileStorage.service');
    const ext = path.extname(req.file.originalname || '').replace(/^\./, '');
    let stored;
    try {
      stored = await fileStorage.save({
        buffer: req.file.buffer,
        folder: 'materials',
        contentType: req.file.mimetype,
        extension: ext,
      });
    } catch (err) {
      return res.status(400).json({ success: false, message: err.message });
    }

    const { title, description } = req.body;

    classSpace.materials.push({
      title: title || req.file.originalname,
      description: description || '',
      fileUrl: stored.url,
      fileName: req.file.originalname,
      fileSize: req.file.size,
      fileType: req.file.mimetype,
      uploadedBy: req.user._id,
    });

    await classSpace.save();
    await classSpace.populate('materials.uploadedBy', 'firstName lastName role');

    const newMaterial = classSpace.materials[classSpace.materials.length - 1];

    // Send email notifications to enrolled students (async, don't wait)
    notifyMaterial(classSpace._id, newMaterial._id)
      .then(result => {
        console.log(`📧 Material email notifications sent: ${result.sent}/${result.total}`);
      })
      .catch(err => {
        console.error('❌ Failed to send material email notifications:', err.message);
      });

    // Create in-app notifications (async, don't wait)
    notifyMaterialUploaded(classSpace._id, newMaterial._id)
      .then(result => {
        console.log(`🔔 Material in-app notifications created: ${result.recipients} users`);
      })
      .catch(err => {
        console.error('❌ Failed to create material in-app notifications:', err.message);
      });

    res.status(201).json({
      success: true,
      message: 'Material uploaded',
      data: newMaterial,
    });
  } catch (error) {
    // The file is held in memory, not on disk, so there is nothing to unlink
    // on failure - it is simply discarded when the request ends.
    sendError(res, error, 'Error uploading material');
  }
};

// @desc    Delete a material
// @route   DELETE /api/classSpaces/:id/materials/:materialId
// @access  Private (uploader or admin)
exports.deleteMaterial = async (req, res) => {
  try {
    const classSpace = await ClassSpace.findById(req.params.id);
    if (!classSpace) {
      return res.status(404).json({ success: false, message: 'Class space not found' });
    }

    const material = classSpace.materials.id(req.params.materialId);
    if (!material) {
      return res.status(404).json({ success: false, message: 'Material not found' });
    }

    const isUploader = material.uploadedBy.toString() === req.user._id.toString();
    if (!isUploader && req.user.role !== 'admin') {
      return res.status(403).json({
        success: false,
        message: 'Only the uploader can delete this material',
      });
    }

    // Remove the stored file wherever it lives (R2 or local disk), but never
    // let a missing file block the DB update.
    await require('../services/fileStorage.service').remove(material.fileUrl);

    // Mongoose 7 removed subdoc.remove(); pull by id instead
    classSpace.materials.pull({ _id: req.params.materialId });
    await classSpace.save();

    res.status(200).json({ success: true, message: 'Material deleted' });
  } catch (error) {
    sendError(res, error, 'Error deleting material');
  }
};

/* ------------------------------------------------------------------ *
 * Admin
 * ------------------------------------------------------------------ */

// @desc    Create a class space for a schedule
// @route   POST /api/classSpaces
// @access  Private (admin, scheduling_officer, program_manager)
exports.createClassSpace = async (req, res) => {
  try {
    const { scheduleId } = req.body;
    if (!scheduleId) {
      return res.status(400).json({ success: false, message: 'scheduleId is required' });
    }

    const schedule = await Schedule.findById(scheduleId);
    if (!schedule) {
      return res.status(404).json({ success: false, message: 'Schedule not found' });
    }

    if (req.user.role === 'program_manager' && schedule.program !== req.user.program) {
      return res.status(403).json({
        success: false,
        message: `You can only create class spaces for ${req.user.program}`,
      });
    }

    const existing = await ClassSpace.findOne({ schedule: scheduleId });
    if (existing) {
      return res.status(400).json({
        success: false,
        message: 'A class space already exists for this schedule',
        data: existing,
      });
    }

    const classSpace = await ensureClassSpaceForSchedule(schedule);
    await Schedule.updateOne({ _id: schedule._id }, { classSpace: classSpace._id });
    await classSpace.populate(CLASS_POPULATE);

    res.status(201).json({ success: true, message: 'Class space created', data: applyContactPrivacy(classSpace.toObject(), req.user) });
  } catch (error) {
    sendError(res, error, 'Error creating class space');
  }
};

// @desc    Update a class space
// @route   PUT /api/classSpaces/:id
// @access  Private (teacher of the class, or staff)
exports.updateClassSpace = async (req, res) => {
  try {
    const classSpace = await ClassSpace.findById(req.params.id);
    if (!classSpace) {
      return res.status(404).json({ success: false, message: 'Class space not found' });
    }

    const access = await resolveAccess(req.user, classSpace);
    if (!access.canManage) {
      return res.status(403).json({ success: false, message: access.reason || 'Not authorized' });
    }

    if (req.body.isActive !== undefined) {
      classSpace.isActive = req.body.isActive === true || req.body.isActive === 'true';
    }

    // Allow updating the class code
    if (req.body.classCode !== undefined) {
      classSpace.classCode = req.body.classCode;
    }

    await classSpace.save();
    await classSpace.populate(CLASS_POPULATE);

    res.status(200).json({ success: true, message: 'Class space updated', data: applyContactPrivacy(classSpace.toObject(), req.user) });
  } catch (error) {
    sendError(res, error, 'Error updating class space');
  }
};

// @desc    Deactivate a class space
// @route   DELETE /api/classSpaces/:id
// @access  Private (admin)
exports.deleteClassSpace = async (req, res) => {
  try {
    const classSpace = await ClassSpace.findById(req.params.id);
    if (!classSpace) {
      return res.status(404).json({ success: false, message: 'Class space not found' });
    }

    // Permanently remove the space along with its uploaded material files,
    // enrollments and the students' links to it. The owning schedule's
    // back-reference is cleared too.
    const removed = await hardDeleteClassSpaces({ _id: classSpace._id });

    res.status(200).json({
      success: true,
      message: 'Class space deleted',
      data: { filesRemoved: removed.files }
    });
  } catch (error) {
    sendError(res, error, 'Error deleting class space');
  }
};


// @desc    Enroll student using class code (self-enrollment)
// @route   POST /api/classSpaces/enroll-by-code
// @access  Private (student only)
exports.enrollByCode = async (req, res) => {
  try {
    const { classCode } = req.body;

    if (!classCode) {
      return res.status(400).json({
        success: false,
        message: 'Class code is required'
      });
    }

    // Find the class space
    const classSpace = await ClassSpace.findOne({ classCode: classCode.toUpperCase(), isPublished: true })
      .populate('subject', 'subjectCode subjectName')
      .populate('schedule', 'timeSlots');

    if (!classSpace) {
      return res.status(404).json({
        success: false,
        message: 'Invalid class code. Please check and try again.'
      });
    }

    if (!classSpace.isActive) {
      return res.status(400).json({
        success: false,
        message: 'This class is no longer active.'
      });
    }

    // Get the student record
    const student = await Student.findOne({ user: req.user._id });

    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student record not found. Please contact administration.'
      });
    }

    // Check if already enrolled
    if (classSpace.hasStudent(student._id)) {
      return res.status(400).json({
        success: false,
        message: 'You are already enrolled in this class.'
      });
    }

    // Check for time conflicts with existing enrollments
    const studentClasses = await ClassSpace.find({
      'enrolledStudents.student': student._id,
      isActive: true
    }).populate('schedule', 'timeSlots');

    // Simple conflict check
    if (classSpace.schedule && classSpace.schedule.timeSlots) {
      for (const existingClass of studentClasses) {
        if (existingClass.schedule && existingClass.schedule.timeSlots) {
          // Check for time slot overlaps
          const hasConflict = classSpace.schedule.timeSlots.some(newSlot =>
            existingClass.schedule.timeSlots.some(existingSlot =>
              newSlot.day === existingSlot.day &&
              timeSlotsOverlap(newSlot, existingSlot)
            )
          );

          if (hasConflict) {
            return res.status(400).json({
              success: false,
              message: `Schedule conflict detected with ${existingClass.subject?.subjectName || 'another class'}.`,
              conflict: {
                subjectName: existingClass.subject?.subjectName,
                subjectCode: existingClass.subject?.subjectCode
              }
            });
          }
        }
      }
    }

    // Enroll the student as 'subject' type (irregular student)
    classSpace.enrolledStudents.push({
      student: student._id,
      enrollmentType: 'subject',
      enrolledAt: new Date()
    });

    await classSpace.save();

    // Add subject code to student's subjectCodes array
    if (!student.subjectCodes.includes(classSpace.subject.toString())) {
      student.subjectCodes.push(classSpace.subject.toString());
    }

    // Update student type to irregular if not already
    if (student.studentType !== 'irregular') {
      student.studentType = 'irregular';
    }

    // Update enrollment status
    if (student.enrollmentStatus === 'not_enrolled') {
      student.enrollmentStatus = 'enrolled';
    }

    await student.save();

    // Fetch updated class space with full details
    const updatedClassSpace = await ClassSpace.findById(classSpace._id)
      .populate(CLASS_POPULATE);

    res.status(200).json({
      success: true,
      message: `Successfully enrolled in ${classSpace.subject?.subjectName}!`,
      data: applyContactPrivacy(updatedClassSpace.toObject(), req.user)
    });

  } catch (error) {
    sendError(res, error, 'Error enrolling in class');
  }
};

// Helper function to check if time slots overlap
function timeSlotsOverlap(slot1, slot2) {
  const start1 = timeToMinutes(slot1.startTime);
  const end1 = timeToMinutes(slot1.endTime);
  const start2 = timeToMinutes(slot2.startTime);
  const end2 = timeToMinutes(slot2.endTime);

  return start1 < end2 && start2 < end1;
}

function timeToMinutes(timeStr) {
  const [hours, minutes] = timeStr.split(':').map(Number);
  return hours * 60 + minutes;
}

// @desc    Drop/unenroll from a class (student self-drop)
// @route   DELETE /api/classSpaces/:id/unenroll
// @access  Private (student only)
exports.unenrollFromClass = async (req, res) => {
  try {
    const { id } = req.params;

    const classSpace = await ClassSpace.findById(id)
      .populate('subject', 'subjectCode subjectName');

    if (!classSpace) {
      return res.status(404).json({
        success: false,
        message: 'Class not found'
      });
    }

    // Get student record
    const student = await Student.findOne({ user: req.user._id });

    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Student record not found'
      });
    }

    // Check if enrolled
    if (!classSpace.hasStudent(student._id)) {
      return res.status(400).json({
        success: false,
        message: 'You are not enrolled in this class'
      });
    }

    // Check enrollment type - students can only drop subject-type enrollments (irregular)
    const enrollment = classSpace.findEnrollment(student._id);
    if (enrollment && enrollment.enrollmentType === 'section') {
      return res.status(400).json({
        success: false,
        message: 'Cannot drop this class. Please contact your program manager to change section enrollment.'
      });
    }

    // Remove from class space
    classSpace.removeStudent(student._id);
    await classSpace.save();

    // Remove subject code from student
    student.subjectCodes = student.subjectCodes.filter(
      code => code.toString() !== classSpace.subject.toString()
    );

    // If no more subject codes and no section code, set to not_enrolled
    if (student.subjectCodes.length === 0 && !student.sectionCode) {
      student.enrollmentStatus = 'not_enrolled';
      student.studentType = 'regular'; // Reset to regular
    }

    await student.save();

    res.status(200).json({
      success: true,
      message: `Successfully dropped ${classSpace.subject?.subjectName}`,
      data: { classId: id }
    });

  } catch (error) {
    sendError(res, error, 'Error dropping class');
  }
};

// @desc    Leave your section: frees the seat (an expired code works again
//          once there's room) and drops the section's classes. Classes joined
//          individually with a class code are kept.
// @route   POST /api/classSpaces/leave-section
// @access  Private (students)
exports.leaveSection = async (req, res) => {
  try {
    const student = await getStudentFor(req.user);
    if (!student) {
      return res.status(404).json({ success: false, message: 'No student profile is linked to your account.' });
    }
    const previous = student.sectionCode;
    if (!previous) {
      return res.status(400).json({ success: false, message: 'You are not in a section.' });
    }

    const spaces = await ClassSpace.find({ sectionCode: previous });
    for (const cs of spaces) {
      if (cs.removeStudent(student._id)) await cs.save();
    }
    await Student.updateOne(
      { _id: student._id },
      {
        $pull: { enrolledClasses: { $in: spaces.map(s => s._id) } },
        $set: { sectionCode: null, enrollmentStatus: 'not_enrolled' },
      }
    );
    await Section.updateOne(
      { sectionCode: previous, currentStudents: { $gt: 0 } },
      { $inc: { currentStudents: -1 } }
    );

    res.json({ success: true, message: `You left ${previous}` });
  } catch (error) {
    sendError(res, error, 'Could not leave your section');
  }
};

// @desc    What a section join link points to, before joining: lets the page
//          show the section, warn a student who'd be moved from another one,
//          and explain an expired (full) code. Doesn't enroll anyone.
// @route   GET /api/classSpaces/join-preview/:code
// @access  Private (students)
exports.joinPreview = async (req, res) => {
  try {
    const code = String(req.params.code || '').toUpperCase().trim();
    const [section, student] = await Promise.all([
      Section.findOne({ enrollmentCode: code, isActive: true })
        .select('sectionCode program yearLevel semester shift academicYear maxStudents currentStudents')
        .lean(),
      getStudentFor(req.user),
    ]);
    if (!section) {
      return res.status(404).json({ success: false, message: 'This join link is not valid. Ask your program manager for a new one.' });
    }
    res.json({
      success: true,
      data: {
        sectionCode: section.sectionCode,
        program: section.program,
        yearLevel: section.yearLevel,
        semester: section.semester,
        shift: section.shift,
        academicYear: section.academicYear,
        full: (section.currentStudents || 0) >= (section.maxStudents || 0),
        currentSection: student?.sectionCode || null,
      },
    });
  } catch (error) {
    sendError(res, error, 'Could not read this join link');
  }
};

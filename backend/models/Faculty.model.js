const mongoose = require('mongoose');

const FacultySchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  employeeId: {
    type: String,
    required: [true, 'Employee ID is required'],
    unique: true,
    trim: true
  },
  department: {
    type: String,
    required: [true, 'Department is required'],
    enum: ['CoTE', 'Other'],
    default: 'CoTE'
  },
  position: {
    type: String,
    required: true,
    enum: ['Instructor', 'Assistant Professor', 'Associate Professor', 'Professor', 'Chairman', 'Dean', 'CD'],
    trim: true
  },
  positionHours: {
    type: Number,
    default: 0,
    min: 0,
    get: function() {
      // Auto-calculate based on position
      switch(this.position) {
        case 'Chairman': return 12; // 12-15 hours, using 12 as default
        case 'Dean': return 9;
        case 'CD': return 6;
        default: return 0;
      }
    }
  },
  employmentType: {
    type: String,
    required: true,
    enum: ['Regular', 'Part-time'],
    default: 'Regular'
  },
  qualifications: [{
    degree: {
      type: String,
      required: true
    },
    field: {
      type: String,
      required: true
    },
    institution: String,
    yearObtained: Number
  }],
  // Academic qualifications from Excel import
  bachelorsDegree: {
    degree: String,
    major: String,
    minor: String
  },
  mastersDegree: {
    degree: String,
    major: String,
    minor: String
  },
  doctoralDegree: {
    degree: String,
    major: String,
    minor: String
  },
  specialTraining: {
    type: String,
    trim: true
  },
  administrativeDesignation: {
    type: String,
    trim: true
  },
  researchInvolvement: {
    type: String,
    trim: true
  },
  extensionInvolvement: {
    type: String,
    trim: true
  },
  productionInvolvement: {
    type: String,
    trim: true
  },
  specializations: [{
    type: String,
    trim: true
  }],
  programs: [{
    type: String,
    trim: true
  }],
  teachingHistory: [{
    subjectCode: String,
    subjectName: String,
    semester: String,
    academicYear: String,
    program: String,
    rating: {
      type: Number,
      min: 0,
      max: 5
    }
  }],
  experiencedSubjects: [{
    subjectCode: {
      type: String,
      required: true
    },
    frequency: String, // e.g., "3x", "5x"
    period: String, // e.g., "this year", "3 years ago"
    semestersTaught: {
      type: Number,
      default: 0
    },
    rating: {
      type: Number,
      min: 0,
      max: 5,
      default: 0
    },
    // The teacher's own rating of how well they can teach it (1-5). Separate
    // from `rating`, which is the recorded evaluation.
    selfRating: {
      type: Number,
      min: 0,
      max: 5,
      default: 0
    },
    selfRatedAt: Date
  }],
  /**
   * The cap the timetable generator enforces, in SUBJECT UNITS.
   *
   * The generator's load constraint is expressed in units (see
   * `utils/facultyLoad.js`), not hours, so it needs its own field. The bridge
   * used to read `fac.maxTeachingLoad`, which has never been part of this
   * schema - so the configured cap was ignored and every teacher was held to
   * the hard-coded fallback of 24 units, whatever the chairperson had set.
   * The default below keeps that same 24 for every existing record.
   */
  maxTeachingUnits: {
    type: Number,
    default: 24,
    min: 0,
    max: 60
  },
  maxTeachingHours: {
    type: Number,
    default: 36, // Standard: 36 hours for regular/part-time
    min: 0,
    max: 40  // Can go up to 40 with warning
  },
  currentTeachingHours: {
    type: Number,
    default: 0,
    min: 0
  },
  preferredTimeSlots: [{
    day: {
      type: String,
      enum: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
    },
    startTime: String,
    endTime: String
  }],
  unavailableTimeSlots: [{
    day: String,
    startTime: String,
    endTime: String,
    reason: String
  }],
  contactNumber: {
    type: String,
    trim: true
  },
  isActive: {
    type: Boolean,
    default: true
  }
}, {
  timestamps: true
});

// Index for faster queries on specializations
FacultySchema.index({ 'specializations': 1 });
// The hot shape everywhere (RAG, recommendations, generation, dashboard) is
// Faculty.find({ isActive: true, programs: <code> }); without this it scanned.
FacultySchema.index({ isActive: 1, programs: 1 });

// Virtual field for total hours (teaching + administrative)
FacultySchema.virtual('totalHours').get(function() {
  return (this.currentTeachingHours || 0) + (this.positionHours || 0);
});

// Virtual field for load status
FacultySchema.virtual('loadStatus').get(function() {
  const total = this.totalHours;
  const standard = 36;

  if (total <= standard) {
    return { status: 'normal', color: 'green', message: 'Normal load' };
  } else if (total <= 40) {
    return { status: 'warning', color: 'yellow', message: 'Above standard (allowed)' };
  } else {
    return { status: 'overload', color: 'red', message: 'Overloaded' };
  }
});

// Ensure virtuals are included in JSON
FacultySchema.set('toJSON', { virtuals: true });
FacultySchema.set('toObject', { virtuals: true });

module.exports = mongoose.model('Faculty', FacultySchema);

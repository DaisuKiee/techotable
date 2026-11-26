const mongoose = require('mongoose');

// One line of the official "TOTAL UNITS OF THE CURRICULUM" sheet. A leaf line
// carries `units`; a section line instead groups `items` (its indented rows).
const CurriculumItemSchema = new mongoose.Schema({
  label: { type: String, trim: true },
  code: { type: String, trim: true },  // the parenthesised code, e.g. GEC, PC
  units: { type: Number, default: 0 },
}, { _id: false });

const CurriculumSectionSchema = new mongoose.Schema({
  num: { type: String, trim: true },   // roman numeral: I, II, III…
  label: { type: String, trim: true },
  code: { type: String, trim: true },
  units: { type: Number },             // set only when the section is a leaf row
  items: { type: [CurriculumItemSchema], default: undefined }, // set for group rows
}, { _id: false });

const ProgramSchema = new mongoose.Schema({
  code: {
    type: String,
    required: [true, 'Program code is required'],
    unique: true,
    trim: true,
    uppercase: true
  },
  name: {
    type: String,
    required: [true, 'Program name is required'],
    trim: true
  },
  description: {
    type: String,
    trim: true
  },
  department: {
    type: String,
    required: [true, 'Department is required'],
    default: 'CoTE'
  },
  duration: {
    type: Number, // in years
    default: 4
  },
  // Official "TOTAL UNITS OF THE CURRICULUM" for this program, per the approved
  // curriculum (differs by program, e.g. BSIT 173, BSIE 205). Used as the target
  // the entered courses are measured against; 0 means "not set yet".
  totalUnits: {
    type: Number,
    default: 0,
    min: 0
  },
  // The official curriculum breakdown, as it appears on the approved sheet
  // (sections, their rows and unit counts). Empty = not entered yet.
  curriculum: {
    type: [CurriculumSectionSchema],
    default: []
  },
  isActive: {
    type: Boolean,
    default: true
  }
}, {
  timestamps: true
});

// Index for faster queries
ProgramSchema.index({ isActive: 1 });

module.exports = mongoose.model('Program', ProgramSchema);

const mongoose = require('mongoose');

/**
 * Institution-level signatory names (Dean, Campus Director).
 *
 * A single document for the whole campus. These names appear on every official
 * timetable export. They used to be resolved only from Faculty.position records;
 * this lets the scheduling office set them explicitly when no such account
 * exists, while the position lookup remains the fallback. The per-program
 * Chairperson stays fully dynamic and is NOT stored here.
 */
const institutionSignatorySchema = new mongoose.Schema(
  {
    // Singleton key — there is only ever one document.
    key: { type: String, default: 'default', unique: true, index: true },
    deanName: { type: String, default: '', trim: true },
    campusDirectorName: { type: String, default: '', trim: true },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

module.exports = mongoose.model('InstitutionSignatory', institutionSignatorySchema);

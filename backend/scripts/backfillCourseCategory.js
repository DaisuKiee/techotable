/**
 * Backfill the `category` on existing courses from their code/name. The ones
 * coded "CC …" (Common vs Professional vs OJT can't be told apart) are left
 * blank for a human to set in Course Management.
 *
 * Run: node scripts/backfillCourseCategory.js        (dry run)
 *      node scripts/backfillCourseCategory.js --apply (write)
 */
require('dotenv').config();
const mongoose = require('mongoose');
const Subject = require('../models/Subject.model');
const { deriveCategory } = require('../utils/courseCategory');

const APPLY = process.argv.includes('--apply');

(async () => {
  await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);
  const subjects = await Subject.find({}).select('subjectCode subjectName program category').lean();

  let set = 0, blank = 0, kept = 0;
  const byCat = {};
  for (const s of subjects) {
    if (s.category) { kept++; continue; }            // already tagged — leave it
    const cat = deriveCategory(s.subjectCode, s.subjectName);
    if (cat) {
      byCat[cat] = (byCat[cat] || 0) + 1;
      set++;
      if (APPLY) await Subject.updateOne({ _id: s._id }, { $set: { category: cat } });
    } else {
      blank++;
    }
  }

  console.log(`Courses: ${subjects.length} · already tagged ${kept} · auto-set ${set} · left blank ${blank}`);
  console.log('Auto-set by category:', JSON.stringify(byCat));
  console.log(APPLY ? 'APPLIED.' : 'DRY RUN (pass --apply to write).');
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });

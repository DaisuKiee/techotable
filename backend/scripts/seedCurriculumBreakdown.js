/**
 * Seed the official "TOTAL UNITS OF THE CURRICULUM" breakdown onto each program,
 * transcribed from the approved curriculum sheets. Each breakdown's unit sum is
 * asserted against the program's totalUnits so a typo is caught here.
 *
 * Run: node scripts/seedCurriculumBreakdown.js
 */
require('dotenv').config();
const mongoose = require('mongoose');
const Program = require('../models/Program.model');

// Shared General Education block for the three BIT tracks (Elective = 12).
const bitGE = {
  num: 'I', label: 'General Education Courses', items: [
    { label: 'Core Courses', code: 'GEC', units: 24 },
    { label: 'Mandated Course, Rizal', code: 'GEC', units: 3 },
    { label: 'Elective Courses', code: 'GEE', units: 12 },
  ],
};
const bitMandated = {
  num: 'II', label: 'Mandated Courses', items: [
    { label: 'Physical Activities Towards Health and Fitness', code: 'PATHFit', units: 8 },
    { label: 'National Service Training Program', code: 'NSTP', units: 6 },
  ],
};
const bitTail = (majorLabel, majorCode, cognateCode) => ([
  bitGE,
  bitMandated,
  { num: 'III', label: majorLabel, code: majorCode, units: 42 },
  { num: 'IV', label: 'Cognate Courses', code: cognateCode, units: 4 },
  { num: 'V', label: 'Specialized Courses', code: 'IM, Comp, Draw', units: 31 },
  { num: 'VI', label: 'Technical Electives', code: 'AST', units: 14 },
  { num: 'VII', label: 'Foreign Language', code: 'FoLa', units: 6 },
  { num: 'VIII', label: 'On-the-Job Training', code: 'OJT', units: 30 },
]);

const CURRICULA = {
  'BSIT': [
    { num: 'I', label: 'General Education Courses', items: [
      { label: 'Core Courses', code: 'GEC', units: 24 },
      { label: 'Mandated Course, Rizal', code: 'GEC', units: 3 },
      { label: 'Elective Courses', code: 'GEE', units: 15 },
    ]},
    { num: 'II', label: 'Common Courses', code: 'CC', units: 26 },
    { num: 'III', label: 'Professional Courses', code: 'PC', units: 52 },
    { num: 'IV', label: 'On-the-Job Training', code: 'OJT', units: 9 },
    { num: 'V', label: 'Professional Electives', code: 'P Elec', units: 12 },
    { num: 'VI', label: 'Professional/Domain Courses', code: 'AP', units: 18 },
    { num: 'VII', label: 'Physical Activities Towards Health and Fitness', code: 'PATHFit', units: 8 },
    { num: 'VIII', label: 'National Service Training Program', code: 'NSTP', units: 6 },
  ],
  'BIT-AT': bitTail('Core /Major Courses (Auto Tech)', 'Auto Tech', 'ATC'),
  'BIT-CT': bitTail('Core /Major Courses (Comp Tech)', 'CTech', 'CTC'),
  'BIT-ET': bitTail('Core /Major Courses (Electronics Tech)', 'ElxTech', 'ElxC'),
  'BSIE': [
    { num: 'I', label: 'Technical Courses', items: [
      { label: 'Mathematics', code: 'EMATH', units: 13 },
      { label: 'Natural/Physical Sciences', code: 'ECHEM, EPHYS', units: 8 },
      { label: 'Basic Engineering Sciences', code: 'BES', units: 15 },
      { label: 'Allied Courses', code: 'IE-AC', units: 18 },
      { label: 'Professional Core Courses', code: 'IE-PC', units: 64 },
      { label: 'Technical Electives', code: 'IE-PE', units: 15 },
      { label: 'On-the-Job Training', code: 'IE-PC', units: 3 },
    ]},
    { num: 'II', label: 'Non-Technical Courses', items: [
      { label: 'General Education Courses', code: 'GEC, GEE', units: 33 },
      { label: 'Mandated Course, Rizal', code: 'GEC-LWR', units: 3 },
      { label: 'Physical Activities Towards Health and Fitness', code: 'PATHFit', units: 8 },
      { label: 'National Service Training Program', code: 'NSTP', units: 6 },
    ]},
    { num: 'III', label: 'Institutional Courses', code: 'IE-IPC, IE-AC, IE-TECH', units: 19 },
  ],
  'BSHM': [
    { num: 'I', label: 'General Education Courses', items: [
      { label: 'Core Courses', code: 'GEC', units: 24 },
      { label: 'Mandated Course, Rizal', code: 'GEC', units: 3 },
      { label: 'Elective Courses', code: 'GEE', units: 21 },
    ]},
    { num: 'II', label: 'Business and Management Education Courses', code: 'BME', units: 6 },
    { num: 'III', label: 'Tourism and Hospitality Core Courses', code: 'THC', units: 30 },
    { num: 'IV', label: 'Hospitality Professional Core Courses', code: 'HPC', units: 30 },
    { num: 'V', label: 'Hospitality Management Professional Electives', code: 'HMPE', units: 24 },
    { num: 'VI', label: 'Practicum Training Program', code: 'PTP', units: 14 },
    { num: 'VII', label: 'National Service Training Program', code: 'NSTP', units: 6 },
    { num: 'VIII', label: 'Physical Activities Towards Health and Fitness', code: 'PATHFit', units: 8 },
  ],
  // BSFI: breakdown on the sheet was not legible enough to transcribe safely.
  // Left out so the page falls back to the plain total (192) until provided.
};

const sumCurriculum = (secs) => secs.reduce((n, s) =>
  n + (s.items ? s.items.reduce((m, it) => m + (it.units || 0), 0) : (s.units || 0)), 0);

(async () => {
  await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);
  for (const [code, curriculum] of Object.entries(CURRICULA)) {
    const prog = await Program.findOne({ code });
    if (!prog) { console.log(`  ${code}: NOT FOUND, skipped`); continue; }
    const sum = sumCurriculum(curriculum);
    const flag = sum === prog.totalUnits ? 'ok' : `!! sum ${sum} != totalUnits ${prog.totalUnits}`;
    prog.curriculum = curriculum;
    await prog.save();
    console.log(`  ${code}: ${curriculum.length} sections, sum ${sum} (${flag})`);
  }
  await mongoose.disconnect();
  console.log('done');
})().catch((e) => { console.error(e); process.exit(1); });

/**
 * Curriculum category helpers.
 *
 * Courses carry a `category` (GEC, GEE, CC, PC, OJT, P Elec, AP, PATHFit, NSTP…)
 * so Course Management can filter by it. Most categories are obvious from the
 * subject code or name; the ones coded "CC …" are a mix of Common Courses,
 * Professional Courses and OJT, so those are left blank for a human to set.
 */

/**
 * Best-effort category from a subject's code and name. Returns '' when it can't
 * be told apart (the caller leaves it for manual tagging).
 */
const deriveCategory = (subjectCode = '', subjectName = '') => {
  const code = String(subjectCode).trim().toUpperCase();
  const name = String(subjectName).toLowerCase();

  if (/^GEC(\b|[-\s])/.test(code)) return 'GEC';
  if (/^GEE(\b|[-\s])/.test(code)) return 'GEE';
  if (/^NSTP(\b|[-\s])/.test(code)) return 'NSTP';
  if (/^PATHF/.test(code)) return 'PATHFit';           // PATHFR 1, PATHFit…
  if (/^P\s*ELEC/.test(code)) return 'P Elec';
  if (/^AP(\b|[-\s])/.test(code)) return 'AP';
  // Named OJT even when coded "CC …" (e.g. "CC 4215 — On-the-Job Training")
  if (/on-the-job|\bojt\b/.test(name)) return 'OJT';
  return '';
};

/**
 * The distinct category codes a program's official curriculum defines, in order.
 * Used to build the filter chips and the course-form dropdown for that program.
 */
const categoriesOfCurriculum = (curriculum = []) => {
  const out = [];
  const add = (c) => {
    const v = String(c || '').trim();
    if (v && !out.includes(v)) out.push(v);
  };
  for (const sec of curriculum) {
    if (Array.isArray(sec.items) && sec.items.length) sec.items.forEach((it) => add(it.code));
    else add(sec.code);
  }
  return out;
};

module.exports = { deriveCategory, categoriesOfCurriculum };

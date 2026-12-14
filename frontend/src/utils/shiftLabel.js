// Display label for a section/schedule shift.
//
// The stored value is still 'Day' or 'Night' everywhere (DB, API, solver) —
// only the user-facing wording changed: the evening shift now reads "Evening"
// instead of "Night". Keep all comparisons and stored values as 'Night';
// use this helper only when showing the shift to a person.
export const shiftLabel = (shift) => (String(shift) === 'Night' ? 'Evening' : 'Day');

export default shiftLabel;

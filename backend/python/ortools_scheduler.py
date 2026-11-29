"""
Google OR-Tools timetable optimizer (CP-SAT).

Modelling notes
---------------
Each 
class (one subject for one section) is broken into MEETING BLOCKS - a
3-hour lab is one 3-hour block, a 3-unit lecture becomes 2h + 1h - and every
block is an interval on a single timeline where

    position = day_index * slots_per_day + slot_index

Resource clashes are then expressed with AddNoOverlap over those intervals:
a section, a teacher and a room can each only be in one place at a time. This
replaces the previous formulation, which reified "class occupies this cell AND
this room is assigned" with

    model.AddBoolAnd([occupies, assigned]).OnlyEnforceIf(aux)

That only says aux => (occupies AND assigned). It never forces aux to 1, so the
solver could leave every aux at 0 and the `sum(...) <= 1` clash constraints were
vacuous - it happily returned OPTIMAL for timetables that put six classes in one
room with the same teacher at the same hour. NoOverlap cannot be satisfied
vacuously, and it is what CP-SAT is actually good at.

Input JSON
----------
{
  "subjects":  [{_id, subject_code, subject_name, units, lecture_hours,
                 lab_hours, required_qualifications[], needs_lab, year_level}],
  "faculty":   [{_id, name, specializations[], max_teaching_load, current_load,
                 qualifications[], unavailable[{day,start,end}],
                 experience{subject_id: 0-100}}],
  "rooms":     [{_id, room_code, room_type, capacity}],
  "sections":  2  |  [{code, letter, max_students}],
  "days":      ["Monday", ...],
  "time_slots":[{start, end, is_break?}],
  "existing":  [{faculty_id, room_id, section_code, day, start_time, end_time}],
  "options":   {max_block_hours, weights{...}},
  "time_limit": 60
}
"""

import json
import sys
from collections import defaultdict

from ortools.sat.python import cp_model

# A teacher's cap and carried load, in subject units.
#
# `int(x or 24)` turned an explicit cap of 0 into 24, so a teacher given no
# teaching load for the term was still handed a full 24 units. Only a missing
# or unreadable value falls back to the default. Mirrored in
# services/builtinSolver.service.js.
DEFAULT_MAX_UNITS = 24


def _cap_units(faculty):
    raw = faculty.get('max_teaching_load')
    if raw is None or raw == '':
        return DEFAULT_MAX_UNITS
    try:
        return max(0, int(raw))
    except (TypeError, ValueError):
        return DEFAULT_MAX_UNITS


def _load_units(faculty):
    try:
        return max(0, int(faculty.get('current_load') or 0))
    except (TypeError, ValueError):
        return 0


def _remaining_units(faculty):
    return max(0, _cap_units(faculty) - _load_units(faculty))


# Room types that can host a laboratory session
LAB_ROOM_TYPES = {'Laboratory', 'Computer Lab', 'Workshop'}
# Dedicated NSTP venues (the OVAL, the gym): NSTP is held here, never a
# classroom, and normal classes are never assigned here.
VENUE_ROOM_TYPES = {'Venue'}

# Objective weights. Experience dominates, then qualification; load balance and
# compactness are tie-breakers so they can never outvote a good teacher match.
DEFAULT_WEIGHTS = {
    'experience': 10,   # per point of 0-100 recency-weighted subject experience
    'qualified': 300,   # specialization matches the subject's requirements
    'balance': 40,      # penalty per unit of the busiest teacher's load
    'compact': 1,       # penalty per timeline position, nudges classes earlier
    'prefer_8am': 50,   # penalty for starting at 7:00 AM unless schedule is loaded
    # A teacher borrowed from another program is a last resort: bigger than any
    # experience/qualification bonus, so an in-program teacher is always
    # preferred when one can be placed.
    'borrow': 5000,
    # Among borrowed teachers, prefer idle ones (no load yet) over
    # experienced-but-busy ones; bigger than the largest experience bonus.
    'idle': 1500,
}


def _hhmm_to_minutes(value):
    hours, _, minutes = str(value).partition(':')
    return int(hours) * 60 + int(minutes or 0)


class TimetableOptimizer:
    def __init__(self, data):
        self.model = cp_model.CpModel()
        self.data = data

        self.subjects = data['subjects']
        self.faculty = data['faculty']
        self.rooms = data['rooms']
        self.days = data.get('days') or [
            'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'
        ]
        self.slots = data.get('time_slots') or self._default_slots()
        self.sections = self._normalise_sections(data.get('sections', 1))
        self.existing = data.get('existing') or []
        # {section_code: [subject_id]} - offerings that already exist and must
        # not be generated a second time.
        self.already_scheduled = {
            str(k): {str(v) for v in (vals or [])}
            for k, vals in (data.get('already_scheduled') or {}).items()
        }
        self.skipped = []
        
        # Get generation parameters including year_level
        self.parameters = data.get('parameters') or {}
        self.year_level = int(self.parameters.get('year_level') or 0)

        options = data.get('options') or {}
        self.max_block = max(1, int(options.get('max_block_hours', 3)))
        self.max_room_candidates = max(1, int(options.get('max_room_candidates', 6)))
        # Hours a teacher gets between one class and the next on the same day.
        # 0 turns the rule off. Mirrored in builtinSolver.service.js.
        self.min_prep_gap = max(0, min(4, int(options.get('min_prep_gap', 1) or 0)))
        self.weights = {**DEFAULT_WEIGHTS, **(options.get('weights') or {})}

        self.slots_per_day = len(self.slots)
        self.horizon = len(self.days) * self.slots_per_day

        # Break slots are marked in the input; the old code string-matched
        # '12:00', so any other lunch window was silently schedulable.
        self.break_slots = {
            i for i, s in enumerate(self.slots)
            if s.get('is_break') or s.get('isLunch')
        }
        # Absolute positions (day * slots_per_day + slot) no class may use on
        # this shift — the night grid blocks weekday mornings and Saturday nights.
        self.forbidden_positions = set(data.get('forbidden_positions') or [])

        # First-year NSTP is one combined Saturday-morning class: force-pinned to
        # Saturday 08:00 (bypassing the day-shift Saturday ban) and taught by one
        # instructor, Felix Lucabon. Mirrors builtinSolver.service.js.
        self.nstp_target = None
        if self.year_level == 1 and 'Saturday' in self.days:
            sat_idx = self.days.index('Saturday')
            slot8 = next((i for i, s in enumerate(self.slots) if s.get('start') == '08:00'), None)
            if slot8 is not None:
                self.nstp_target = sat_idx * self.slots_per_day + slot8
        self.felix_index = next(
            (i for i, f in enumerate(self.faculty) if 'LUCABON' in str(f.get('name') or '').upper()),
            None,
        )
        # Felix is the dedicated NSTP instructor: NSTP-only (see _candidate_faculty)
        # and effectively uncapped — NSTP is excluded from the load constraint
        # (see the load-cap loop), and he is a candidate for nothing else, so his
        # teaching-load limit can never bind. Mirrors builtinSolver.

        self.classes = []        # [{subject, section, blocks:[hours], needs_lab}]
        self.blocks = {}         # (c, b) -> {start, end, interval, day, length}
        self.fac_vars = {}       # (c, f) -> BoolVar
        self.room_vars = {}      # (c, r) -> BoolVar
        self.diagnostics = []

    # ---------------------------------------------------------------- setup

    @staticmethod
    def _default_slots():
        return [
            {'start': '07:00', 'end': '08:00'},
            {'start': '08:00', 'end': '09:00'},
            {'start': '09:00', 'end': '10:00'},
            {'start': '10:00', 'end': '11:00'},
            {'start': '11:00', 'end': '12:00'},
            {'start': '12:00', 'end': '13:00', 'is_break': True},
            {'start': '13:00', 'end': '14:00'},
            {'start': '14:00', 'end': '15:00'},
            {'start': '15:00', 'end': '16:00'},
            {'start': '16:00', 'end': '17:00'},
        ]

    @staticmethod
    def _normalise_sections(value):
        """Accept a count (legacy) or real section descriptors."""
        if isinstance(value, int):
            return [{'letter': chr(65 + i), 'code': None, 'max_students': 40}
                    for i in range(max(1, value))]
        sections = []
        for i, s in enumerate(value or []):
            sections.append({
                'letter': s.get('letter') or chr(65 + i),
                'code': s.get('code'),
                'max_students': s.get('max_students') or 40,
                'home_room': s.get('home_room'),
            })
        return sections or [{'letter': 'A', 'code': None, 'max_students': 40}]

    def _split_hours(self, hours, prefer_max=False):
        """
        Break required hours into meeting blocks of at most `max_block` hours.

        Lab hours pass prefer_max=True because a laboratory is run as full-length
        sessions - 9 lab hours is three 3-hour sessions, not one 9-hour block
        (which no day can hold) and not 2+2+2+2+1.

        Lecture hours avoid leaving a lone 1-hour straggler, so 4 hours becomes
        2h + 2h rather than 3h + 1h.
        """
        hours = int(hours or 0)
        if hours <= 0:
            return []

        blocks = []
        remaining = hours
        while remaining > 0:
            take = min(self.max_block, remaining)
            if not prefer_max and remaining - take == 1 and take > 1:
                take -= 1
            blocks.append(take)
            remaining -= take
        return blocks

    def build_classes(self):
        for subject in self.subjects:
            lecture = int(subject.get('lecture_hours') or 0)
            lab = int(subject.get('lab_hours') or 0)
            if lecture + lab <= 0:
                # Fall back to units so a subject is never silently dropped
                lecture = int(subject.get('units') or 3)

            code_str = str(subject.get('subject_code') or '').upper()
            name_str = str(subject.get('subject_name') or '').upper()
            is_nstp = 'NSTP' in code_str or 'NSTP' in name_str
            
            # NSTP gets special treatment only for first-year generation
            is_first_year_nstp = is_nstp and self.year_level == 1

            if is_first_year_nstp:
                total_hours = (lecture + lab) or int(subject.get('units') or 3)
                blocks = [total_hours]
                lab_from = None
            else:
                lecture_blocks = self._split_hours(lecture)
                lab_blocks = self._split_hours(lab, prefer_max=True)
                blocks = lecture_blocks + lab_blocks
                lab_from = len(lecture_blocks) if lab_blocks else None

            for section in self.sections:
                key = str(section['code'] or section['letter'])
                # Regenerating a section that is already scheduled would create
                # a second offering of the same subject, which is what produced
                # duplicate class spaces. Only fill in what is missing.
                if str(subject.get('_id')) in self.already_scheduled.get(key, set()):
                    self.skipped.append({
                        'subject_code': subject.get('subject_code'),
                        'section': key,
                        'reason': 'already scheduled',
                    })
                    continue

                self.classes.append({
                    'subject': subject,
                    'section': section,
                    'blocks': blocks,
                    'lab_from': lab_from,
                    'needs_lab': (lab > 0 or bool(subject.get('needs_lab'))) and not is_first_year_nstp,
                    'is_nstp': is_first_year_nstp,  # Only first-year NSTP gets special scheduling
                })

    # ------------------------------------------------------- candidate sets

    def _allowed_starts(self, length):
        """Positions where a block of `length` hours fits inside one day."""
        allowed = []
        for day_idx in range(len(self.days)):
            base = day_idx * self.slots_per_day
            for slot_idx in range(self.slots_per_day - length + 1):
                window = range(slot_idx, slot_idx + length)
                if any(i in self.break_slots for i in window):
                    continue
                # Night grid: weekday mornings and Saturday evenings are blocked.
                if any((base + i) in self.forbidden_positions for i in window):
                    continue
                allowed.append(base + slot_idx)
        return allowed

    def _candidate_faculty(self, subject):
        """
        Teachers who may take this subject.

        Anyone whose load can absorb it; specialization only influences the
        objective, so a subject is never left unscheduled purely because nobody
        lists the exact specialization.
        """
        units = int(subject.get('units') or 3)
        sid = str(subject.get('_id'))
        # A teacher borrowed from another department ("only_subjects") may only
        # take the subjects they were approved for. Felix is the DEDICATED NSTP
        # instructor: he takes NSTP only (forced elsewhere) and is never a
        # candidate for any other subject, so exclude him here.
        allowed = [
            f_idx for f_idx, f in enumerate(self.faculty)
            if f_idx != self.felix_index
            and (not f.get('only_subjects') or sid in {str(x) for x in f['only_subjects']})
        ]
        candidates = [
            f_idx for f_idx in allowed
            if _load_units(self.faculty[f_idx]) + units
            <= _cap_units(self.faculty[f_idx])
        ]
        fallback = [i for i in range(len(self.faculty)) if i != self.felix_index]
        return candidates or allowed or fallback

    def _candidate_rooms(self, klass):
        """
        Rooms of the right type and capacity, tightest fit first.

        The list is capped: rooms of the same type and capacity are
        interchangeable, so offering the solver all 30 rooms only multiplies
        symmetric branches it has to rule out. Keeping the best few cuts the
        model size substantially with no practical loss of quality.
        """
        needed = klass['section']['max_students']
        wants_lab = klass['needs_lab']
        code = klass['subject']['subject_code']
        is_nstp = bool(klass.get('is_nstp'))

        def is_venue(room):
            return room.get('room_type') in VENUE_ROOM_TYPES

        # NSTP is held at a dedicated venue (the OVAL or the gym), never a
        # classroom and not the section's home room. Use venue rooms when any
        # exist; otherwise fall back to a regular room with a note.
        if is_nstp:
            venues = [i for i, r in enumerate(self.rooms) if is_venue(r)]
            if venues:
                return venues
            self.diagnostics.append(
                f'{code}: no NSTP venue (OVAL/gym) is set up as a room, so a regular room was used.'
            )

        # A section with a home room takes EVERY class there, labs included
        # (the school holds a section's whole timetable in its own room). NSTP
        # ignores the home room — it goes to its venue, handled above.
        home = klass['section'].get('home_room')
        if home and not is_nstp:
            idx = next((i for i, r in enumerate(self.rooms) if str(r.get('_id')) == str(home)), None)
            if idx is not None:
                return [idx]
            self.diagnostics.append(
                f"{code}: section {klass['section'].get('code') or klass['section']['letter']}'s "
                f'home room is inactive or missing, so another room was chosen.'
            )

        def shortlist(rooms):
            # Smallest room that still fits, so big halls stay free for big sections
            rooms.sort(key=lambda r: (self.rooms[r].get('capacity') or 0, r))
            return rooms[:self.max_room_candidates]

        # A normal class never uses a venue; a lab still needs a lab room.
        eligible = [
            r_idx for r_idx, room in enumerate(self.rooms)
            if (room.get('capacity') or 0) >= needed
            and (not wants_lab or room.get('room_type') in LAB_ROOM_TYPES)
            and not is_venue(room)
        ]
        if eligible:
            return shortlist(eligible)

        # Relax capacity before relaxing type: a slightly crowded lab beats
        # running a laboratory session in a lecture room.
        by_type = [r_idx for r_idx, room in enumerate(self.rooms)
                   if (not wants_lab or room.get('room_type') in LAB_ROOM_TYPES) and not is_venue(room)]
        if by_type:
            largest = max((self.rooms[r].get('capacity') or 0) for r in by_type)
            self.diagnostics.append(
                f'{code}: no {"laboratory" if wants_lab else ""} room seats {needed} '
                f'students (largest is {largest}), so capacity was relaxed.'.replace('  ', ' ')
            )
            by_type.sort(key=lambda r: -(self.rooms[r].get('capacity') or 0))
            return by_type[:self.max_room_candidates]

        self.diagnostics.append(
            f'{code}: no suitable room exists, so a lecture room was used.'
        )
        return shortlist([i for i, r in enumerate(self.rooms) if not is_venue(r)])

    # ------------------------------------------------------------ variables

    def create_variables(self):
        for c_idx, klass in enumerate(self.classes):
            # NSTP is pinned to Saturday 08:00, bypassing the forbidden_positions
            # (the day-shift Saturday ban) that _allowed_starts honours.
            is_combined_nstp = bool(klass.get('is_nstp')) and self.nstp_target is not None
            for b_idx, length in enumerate(klass['blocks']):
                allowed = [self.nstp_target] if is_combined_nstp else self._allowed_starts(length)
                if not allowed:
                    raise ValueError(
                        f"{klass['subject']['subject_code']} needs a "
                        f"{length}-hour block, but no day has {length} "
                        f"consecutive free hours in this shift."
                    )

                start = self.model.NewIntVarFromDomain(
                    cp_model.Domain.FromValues(allowed), f'start_c{c_idx}_b{b_idx}')
                end = self.model.NewIntVar(0, self.horizon, f'end_c{c_idx}_b{b_idx}')
                self.model.Add(end == start + length)

                interval = self.model.NewIntervalVar(
                    start, length, end, f'iv_c{c_idx}_b{b_idx}')

                day = self.model.NewIntVar(0, len(self.days) - 1, f'day_c{c_idx}_b{b_idx}')
                self.model.AddDivisionEquality(day, start, self.slots_per_day)

                self.blocks[(c_idx, b_idx)] = {
                    'start': start, 'end': end, 'interval': interval,
                    'day': day, 'length': length,
                }

            # First-year NSTP: force Felix Lucabon (combined Saturday class). His
            # load is not counted (see the load-cap constraint), so his cap is
            # not a reason to exclude him.
            if klass.get('is_nstp') and self.felix_index is not None:
                klass['faculty_candidates'] = [self.felix_index]
            else:
                if klass.get('is_nstp'):
                    self.diagnostics.append(
                        f"{klass['subject'].get('subject_code')}: the NSTP instructor "
                        f"(Lucabon) was not found among the loaded faculty, so another "
                        f"teacher was assigned."
                    )
                klass['faculty_candidates'] = self._candidate_faculty(klass['subject'])
            klass['room_candidates'] = self._candidate_rooms(klass)

            for f_idx in klass['faculty_candidates']:
                self.fac_vars[(c_idx, f_idx)] = self.model.NewBoolVar(f'fac_c{c_idx}_f{f_idx}')
            for r_idx in klass['room_candidates']:
                self.room_vars[(c_idx, r_idx)] = self.model.NewBoolVar(f'room_c{c_idx}_r{r_idx}')

    # ---------------------------------------------------------- constraints

    def _fixed_intervals_from_existing(self):
        """
        Already-saved classes, as immovable intervals.

        These were ignored entirely before, so a generated timetable could drop
        a class on top of one that was already published.
        """
        by_faculty = defaultdict(list)
        by_faculty_prep = defaultdict(list)
        by_room = defaultdict(list)
        by_section = defaultdict(list)
        # Saved-NSTP teacher/room slots already added, so several combined NSTP
        # sections sharing one slot contribute ONE interval - adding each would
        # make the no-overlap infeasible (overlapping fixed intervals).
        nstp_seen = set()

        day_index = {d: i for i, d in enumerate(self.days)}
        slot_index = {s['start']: i for i, s in enumerate(self.slots)}

        for n, row in enumerate(self.existing):
            d = day_index.get(row.get('day'))
            if d is None:
                continue
            start_slot = slot_index.get(row.get('start_time'))
            if start_slot is None:
                continue

            start_min = _hhmm_to_minutes(row['start_time'])
            end_min = _hhmm_to_minutes(row.get('end_time') or row['start_time'])
            length = max(1, round((end_min - start_min) / 60))
            length = min(length, self.slots_per_day - start_slot)

            pos = d * self.slots_per_day + start_slot
            iv = self.model.NewFixedSizeIntervalVar(pos, length, f'busy{n}')

            # A saved NSTP's teacher/room may be SHARED by another NSTP but must
            # still block a non-NSTP class. So add it to the no-overlap lists
            # (which exclude generated NSTP - see add_constraints), deduplicated
            # per (resource, slot) so combined sections don't self-overlap. The
            # section time is always reserved. Mirrors buildFixed in the JS solver.
            is_nstp = bool(row.get('is_nstp'))
            if row.get('faculty_id'):
                fkey = ('f', str(row['faculty_id']), pos, length)
                if not is_nstp:
                    by_faculty[str(row['faculty_id'])].append(iv)
                    # The same saved class, padded by the prep gap and clamped to
                    # its own day, so a generated class cannot butt up against one
                    # that is already on the timetable.
                    if self.min_prep_gap > 0:
                        day_end = (d + 1) * self.slots_per_day
                        padded = min(pos + length + self.min_prep_gap, day_end)
                        by_faculty_prep[str(row['faculty_id'])].append(
                            self.model.NewFixedSizeIntervalVar(pos, padded - pos, f'busyprep{n}'))
                elif fkey not in nstp_seen:
                    nstp_seen.add(fkey)
                    by_faculty[str(row['faculty_id'])].append(iv)
            if row.get('room_id'):
                rkey = ('r', str(row['room_id']), pos, length)
                if not is_nstp:
                    by_room[str(row['room_id'])].append(iv)
                elif rkey not in nstp_seen:
                    nstp_seen.add(rkey)
                    by_room[str(row['room_id'])].append(iv)
            if row.get('section_code'):
                by_section[str(row['section_code'])].append(iv)

        return by_faculty, by_faculty_prep, by_room, by_section

    def add_constraints(self):
        busy_fac, busy_fac_prep, busy_room, busy_section = self._fixed_intervals_from_existing()

        # Prefer FIRST-YEAR NSTP subjects to be scheduled on Saturday from 08:00 to 11:00
        # Make this a SOFT constraint (preference) instead of HARD constraint (requirement)
        # to avoid making the schedule infeasible
        # NOTE: Only applies when generating first-year schedules; ignore for 2nd-4th year
        if self.year_level == 1 and 'Saturday' in self.days:
            import sys
            sat_idx = self.days.index('Saturday')
            slot_0800_idx = next((i for i, s in enumerate(self.slots) if s.get('start') == '08:00'), None)
            if slot_0800_idx is not None:
                nstp_target_start = sat_idx * self.slots_per_day + slot_0800_idx
                
                print(f"[DEBUG] NSTP Saturday constraint setup (Year {self.year_level}):", file=sys.stderr)
                print(f"  - Saturday index: {sat_idx}", file=sys.stderr)
                print(f"  - 08:00 slot index: {slot_0800_idx}", file=sys.stderr)
                print(f"  - Target start slot: {nstp_target_start}", file=sys.stderr)
                
                # Soft constraint: prefer first-year NSTP on Saturday 8:00 (add to objective rather than forcing)
                nstp_count = 0
                for c_idx, klass in enumerate(self.classes):
                    if klass.get('is_nstp'):  # Only first-year NSTP has is_nstp=True
                        nstp_count += 1
                        print(f"  - Applying soft Saturday constraint to: {klass['subject'].get('subject_code')}", file=sys.stderr)
                        for b_idx in range(len(klass['blocks'])):
                            # Create a boolean variable: true if scheduled at target time
                            is_at_target = self.model.NewBoolVar(f'nstp_sat_c{c_idx}_b{b_idx}')
                            self.model.Add(self.blocks[(c_idx, b_idx)]['start'] == nstp_target_start).OnlyEnforceIf(is_at_target)
                            self.model.Add(self.blocks[(c_idx, b_idx)]['start'] != nstp_target_start).OnlyEnforceIf(is_at_target.Not())
                            # Store for objective: we'll add penalty if NOT at target
                            if not hasattr(self, 'nstp_penalties'):
                                self.nstp_penalties = []
                            self.nstp_penalties.append(is_at_target.Not())
                
                if nstp_count == 0:
                    import sys
                    print(f"  - No NSTP subjects found in first-year classes", file=sys.stderr)
        elif self.year_level != 1:
            import sys
            print(f"[DEBUG] NSTP Saturday constraint SKIPPED (Year {self.year_level} - not first year)", file=sys.stderr)

        # Exactly one teacher and one room per class
        for c_idx, klass in enumerate(self.classes):
            self.model.AddExactlyOne(
                [self.fac_vars[(c_idx, f)] for f in klass['faculty_candidates']])
            self.model.AddExactlyOne(
                [self.room_vars[(c_idx, r)] for r in klass['room_candidates']])

            # Symmetry breaking: a class's equal-length meetings of the same kind
            # (two 1-hour lectures, three 3-hour labs) are interchangeable, so
            # fix their order. Same set of timetables, far less duplicate search.
            lab_from = klass.get('lab_from')
            for b in range(len(klass['blocks']) - 1):
                same_kind = (lab_from is None) or ((b >= lab_from) == (b + 1 >= lab_from))
                if same_kind and klass['blocks'][b] == klass['blocks'][b + 1]:
                    self.model.Add(self.blocks[(c_idx, b)]['start'] < self.blocks[(c_idx, b + 1)]['start'])

            # A subject should not meet twice in one day. Skipped when a subject
            # has more sessions than there are days, otherwise the model would
            # be trivially infeasible for something like a 9-hour lab on a
            # 2-day grid.
            day_vars = [self.blocks[(c_idx, b)]['day'] for b in range(len(klass['blocks']))]
            if 1 < len(day_vars) <= len(self.days):
                self.model.AddAllDifferent(day_vars)
            elif len(day_vars) > len(self.days):
                self.diagnostics.append(
                    f"{klass['subject']['subject_code']}: {len(day_vars)} sessions "
                    f"across {len(self.days)} days, so some days carry two sessions."
                )

        # A section cannot be in two places at once. This constraint did not
        # exist before, which is why generated timetables double-booked students.
        by_section = defaultdict(list)
        for c_idx, klass in enumerate(self.classes):
            key = klass['section']['code'] or klass['section']['letter']
            for b_idx in range(len(klass['blocks'])):
                by_section[key].append(self.blocks[(c_idx, b_idx)]['interval'])
        for key, intervals in by_section.items():
            self.model.AddNoOverlap(intervals + busy_section.get(str(key), []))

        # Preparation gap: every block, padded by min_prep_gap hours.
        #
        # Expressed by lengthening the interval the TEACHER occupies rather
        # than by comparing pairs of blocks: AddNoOverlap on padded intervals
        # says exactly "no two of this teacher's classes within the gap", and
        # costs one constraint per teacher instead of one per pair.
        #
        # The padding is clamped to the end of the block's own day. Without
        # that clamp a class finishing at 17:00 would reach into the next
        # day's first slots and wrongly block that teacher's 07:00 class -
        # positions run continuously across days (day * slots_per_day + slot).
        prep_sizes = {}
        if self.min_prep_gap > 0:
            for c_idx, klass in enumerate(self.classes):
                for b_idx in range(len(klass['blocks'])):
                    blk = self.blocks[(c_idx, b_idx)]
                    limit = self.horizon + self.min_prep_gap

                    day_end = self.model.NewIntVar(0, self.horizon, f'dayend_c{c_idx}_b{b_idx}')
                    self.model.Add(day_end == (blk['day'] + 1) * self.slots_per_day)

                    padded = self.model.NewIntVar(0, limit, f'padded_c{c_idx}_b{b_idx}')
                    self.model.Add(padded == blk['end'] + self.min_prep_gap)

                    prep_end = self.model.NewIntVar(0, limit, f'prepend_c{c_idx}_b{b_idx}')
                    self.model.AddMinEquality(prep_end, [padded, day_end])

                    prep_size = self.model.NewIntVar(
                        1, self.slots_per_day + self.min_prep_gap, f'prepsize_c{c_idx}_b{b_idx}')
                    self.model.Add(prep_size == prep_end - blk['start'])
                    prep_sizes[(c_idx, b_idx)] = (prep_size, prep_end)

        # A teacher cannot be in two places at once
        for f_idx, f in enumerate(self.faculty):
            intervals = list(busy_fac.get(str(f.get('_id')), []))
            # Teaching only, padded: unavailability is deliberately left out,
            # because being busy elsewhere is not another class to prepare for.
            teaching = list(busy_fac_prep.get(str(f.get('_id')), []))

            for c_idx, klass in enumerate(self.classes):
                if f_idx not in klass['faculty_candidates']:
                    continue
                # NSTP is combined: one teacher takes every section at once, so
                # it does not hold the teacher exclusively (would make the
                # sections clash). Mirrors builtinSolver.service.js keysFor().
                if klass.get('is_nstp'):
                    continue
                presence = self.fac_vars[(c_idx, f_idx)]
                for b_idx in range(len(klass['blocks'])):
                    blk = self.blocks[(c_idx, b_idx)]
                    intervals.append(self.model.NewOptionalIntervalVar(
                        blk['start'], blk['length'], blk['end'], presence,
                        f'fiv_c{c_idx}_b{b_idx}_f{f_idx}'))
                    if self.min_prep_gap > 0:
                        prep_size, prep_end = prep_sizes[(c_idx, b_idx)]
                        teaching.append(self.model.NewOptionalIntervalVar(
                            blk['start'], prep_size, prep_end, presence,
                            f'prep_c{c_idx}_b{b_idx}_f{f_idx}'))

            # Declared unavailability becomes an immovable busy interval
            for n, window in enumerate(f.get('unavailable') or []):
                iv = self._window_interval(window, f'unavail_f{f_idx}_{n}')
                if iv is not None:
                    intervals.append(iv)

            if len(intervals) > 1:
                self.model.AddNoOverlap(intervals)
            if self.min_prep_gap > 0 and len(teaching) > 1:
                self.model.AddNoOverlap(teaching)

        # A room cannot host two classes at once
        for r_idx, room in enumerate(self.rooms):
            intervals = list(busy_room.get(str(room.get('_id')), []))

            for c_idx, klass in enumerate(self.classes):
                if r_idx not in klass['room_candidates']:
                    continue
                # Combined NSTP shares its venue across sections; see the faculty
                # no-overlap above.
                if klass.get('is_nstp'):
                    continue
                presence = self.room_vars[(c_idx, r_idx)]
                for b_idx in range(len(klass['blocks'])):
                    blk = self.blocks[(c_idx, b_idx)]
                    intervals.append(self.model.NewOptionalIntervalVar(
                        blk['start'], blk['length'], blk['end'], presence,
                        f'riv_c{c_idx}_b{b_idx}_r{r_idx}'))

            # The room's blocked times are immovable busy intervals too
            for n, window in enumerate(room.get('unavailable') or []):
                iv = self._window_interval(window, f'unavail_r{r_idx}_{n}')
                if iv is not None:
                    intervals.append(iv)

            if len(intervals) > 1:
                self.model.AddNoOverlap(intervals)

        # Teaching load, counting what the teacher already carries
        for f_idx, f in enumerate(self.faculty):
            terms = []
            for c_idx, klass in enumerate(self.classes):
                if f_idx not in klass['faculty_candidates']:
                    continue
                # NSTP is a shared combined duty and does not consume load cap,
                # so forcing Felix across many sections cannot overflow it.
                if klass.get('is_nstp'):
                    continue
                units = int(klass['subject'].get('units') or 3)
                terms.append(self.fac_vars[(c_idx, f_idx)] * units)
            if terms:
                cap = _remaining_units(f)
                self.model.Add(sum(terms) <= cap)

    def _window_interval(self, window, name):
        """Turn a {day, start, end} window into a fixed interval, if it lands in the grid."""
        try:
            day_idx = self.days.index(window.get('day'))
        except ValueError:
            return None

        start_min = _hhmm_to_minutes(window.get('start') or window.get('startTime') or '')
        end_min = _hhmm_to_minutes(window.get('end') or window.get('endTime') or '')
        if end_min <= start_min:
            return None

        first, last = None, None
        for i, slot in enumerate(self.slots):
            s, e = _hhmm_to_minutes(slot['start']), _hhmm_to_minutes(slot['end'])
            if e > start_min and s < end_min:
                first = i if first is None else first
                last = i
        if first is None:
            return None

        pos = day_idx * self.slots_per_day + first
        return self.model.NewFixedSizeIntervalVar(pos, last - first + 1, name)

    # ------------------------------------------------------------ objective

    def set_objective(self):
        terms = []

        for c_idx, klass in enumerate(self.classes):
            subject = klass['subject']
            subject_id = str(subject.get('_id'))
            required = {str(q).lower() for q in (subject.get('required_qualifications') or [])}

            for f_idx in klass['faculty_candidates']:
                var = self.fac_vars[(c_idx, f_idx)]
                f = self.faculty[f_idx]

                # Recency-weighted experience with THIS subject, 0-100, computed
                # in Node from teachingHistory. This is the "most experienced
                # teacher is most recommended" rule the recommender already uses.
                experience = int((f.get('experience') or {}).get(subject_id, 0) or 0)
                if experience:
                    terms.append(var * (experience * self.weights['experience']))

                specs = {str(s).lower() for s in (f.get('specializations') or [])}
                if required and any(
                    r in s or s in r for r in required for s in specs
                ):
                    terms.append(var * self.weights['qualified'])

                # Last-resort cross-program teacher: heavily penalise using one,
                # but prefer the idle ones. Mirrors builtinSolver.service.js.
                if f.get('is_borrowed'):
                    terms.append(var * -self.weights['borrow'])
                    if _load_units(f) == 0:
                        terms.append(var * self.weights['idle'])

        # Real load balancing. The previous "objective 1" was an empty loop, so
        # nothing stopped one teacher absorbing every subject.
        if self.faculty:
            loads = []
            for f_idx, f in enumerate(self.faculty):
                per_faculty = []
                for c_idx, klass in enumerate(self.classes):
                    if f_idx not in klass['faculty_candidates']:
                        continue
                    units = int(klass['subject'].get('units') or 3)
                    per_faculty.append(self.fac_vars[(c_idx, f_idx)] * units)
                load = self.model.NewIntVar(0, 1000, f'load_f{f_idx}')
                self.model.Add(load == sum(per_faculty) if per_faculty else load == 0)
                loads.append(load)

            busiest = self.model.NewIntVar(0, 1000, 'busiest_load')
            self.model.AddMaxEquality(busiest, loads)
            terms.append(busiest * -self.weights['balance'])

        # Nudge classes towards earlier slots so a section's day stays compact
        # instead of leaving long idle gaps.
        slot_0700_idx = next((i for i, s in enumerate(self.slots) if s.get('start') == '07:00'), None)

        for (c_idx, b_idx), blk in self.blocks.items():
            terms.append(blk['start'] * -self.weights['compact'])

            # 7 AM is optional: apply penalty to starting at 07:00 AM so 08:00 AM is preferred,
            # but 07:00 AM is automatically used if the schedule is loaded or tight.
            if slot_0700_idx is not None and self.weights.get('prefer_8am', 0) > 0:
                slot_in_day = self.model.NewIntVar(0, self.slots_per_day - 1, f'slot_in_day_c{c_idx}_b{b_idx}')
                self.model.AddModuloEquality(slot_in_day, blk['start'], self.slots_per_day)
                is_7am = self.model.NewBoolVar(f'is_7am_c{c_idx}_b{b_idx}')
                self.model.Add(slot_in_day == slot_0700_idx).OnlyEnforceIf(is_7am)
                self.model.Add(slot_in_day != slot_0700_idx).OnlyEnforceIf(is_7am.Not())
                terms.append(is_7am * -self.weights['prefer_8am'])

        # Add NSTP soft constraint penalties (prefer Saturday 8-11 AM but don't require it)
        if hasattr(self, 'nstp_penalties') and self.nstp_penalties:
            for penalty_var in self.nstp_penalties:
                terms.append(penalty_var * -1000)  # Strong preference but not hard constraint

        if terms:
            self.model.Maximize(sum(terms))

    # ---------------------------------------------------------------- solve

    def preflight(self):
        """
        Catch the impossible cases before the solver reports a bare INFEASIBLE,
        which told the user nothing about what to change.
        """
        problems = []
        # Teaching hours actually open this shift: break slots AND shift-forbidden
        # positions removed, so a Year 2-4 day section correctly has no Saturday.
        capacity_hours = sum(
            1
            for d in range(len(self.days))
            for i in range(self.slots_per_day)
            if i not in self.break_slots and (d * self.slots_per_day + i) not in self.forbidden_positions
        )
        teaching_slots = sum(1 for i in range(self.slots_per_day) if i not in self.break_slots)
        sat_idx = self.days.index('Saturday') if 'Saturday' in self.days else -1
        saturday_off = sat_idx >= 0 and any(
            (p // self.slots_per_day) == sat_idx for p in self.forbidden_positions
        )
        
        # Debug: Log what we're working with
        import sys
        print(f"[DEBUG] Preflight Check:", file=sys.stderr)
        print(f"  - Year Level: {self.year_level}", file=sys.stderr)
        print(f"  - Days: {len(self.days)} ({', '.join(self.days)})", file=sys.stderr)
        print(f"  - Slots per day: {self.slots_per_day}", file=sys.stderr)
        print(f"  - Teaching slots (excluding breaks): {teaching_slots}", file=sys.stderr)
        print(f"  - Total capacity hours: {capacity_hours}", file=sys.stderr)
        print(f"  - Total classes to schedule: {len(self.classes)}", file=sys.stderr)
        print(f"  - Total faculty: {len(self.faculty)}", file=sys.stderr)
        print(f"  - Total rooms: {len(self.rooms)}", file=sys.stderr)
        
        # Debug: Show NSTP classes
        nstp_classes = [k for k in self.classes if k.get('is_nstp')]
        if nstp_classes:
            print(f"  - First-year NSTP classes: {len(nstp_classes)}", file=sys.stderr)
            for k in nstp_classes:
                print(f"    * {k['subject'].get('subject_code')} - Section {k['section'].get('letter')} - {sum(k['blocks'])} hours", file=sys.stderr)
        elif self.year_level == 1:
            print(f"  - No NSTP classes found (expected for first year)", file=sys.stderr)

        required_by_section = defaultdict(int)
        for klass in self.classes:
            key = str(klass['section']['code'] or klass['section']['letter'])
            required_by_section[key] += sum(klass['blocks'])

        # Hours the section has already committed. Ignoring these produced a
        # bare INFEASIBLE when a section was simply already full.
        booked_by_section = defaultdict(int)
        for row in self.existing:
            key = str(row.get('section_code') or '')
            if not key:
                continue
            start = _hhmm_to_minutes(row.get('start_time') or '0:00')
            end = _hhmm_to_minutes(row.get('end_time') or '0:00')
            booked_by_section[key] += max(0, round((end - start) / 60))

        for key, hours in required_by_section.items():
            booked = booked_by_section.get(key, 0)
            if hours + booked > capacity_hours:
                detail = (f' It already has {booked} hours scheduled.' if booked else '')
                sat_note = ' (Year 2-4 day classes skip Saturday, so Mon-Fri only)' if saturday_off else ''
                problems.append(
                    f'Section {key} needs {hours} more class-hours but only {capacity_hours} teaching '
                    f'hours are open this shift{sat_note}.{detail} '
                    f'Move this section to the night shift (which uses Saturday), split it into two '
                    f'sections, or reduce its load.'
                )

        total_units = sum(
            int(k['subject'].get('units') or 3) for k in self.classes
        )
        available = sum(_remaining_units(f) for f in self.faculty)
        if total_units > available:
            problems.append(
                f'The schedule needs {total_units} teaching units but the available '
                f'faculty can only take {available}. Add faculty or raise load limits.'
            )

        room_hours_needed = sum(sum(k['blocks']) for k in self.classes)
        room_hours_available = len(self.rooms) * capacity_hours
        if room_hours_needed > room_hours_available:
            problems.append(
                f'{room_hours_needed} room-hours are needed but only '
                f'{room_hours_available} are available across {len(self.rooms)} rooms.'
            )

        return problems

    def add_hints(self, hint):
        """
        Warm start: a complete timetable (normally the built-in solver's quick
        plan) as a starting point. CP-SAT treats hints as suggestions - a bad or
        partial hint costs nothing - and a good one lets a short time limit be
        spent improving a timetable instead of finding a first one.
        """
        if not hint:
            return 0
        fac_index = {str(f['_id']): i for i, f in enumerate(self.faculty)}
        room_index = {str(r['_id']): i for i, r in enumerate(self.rooms)}
        slot_index = {s['start']: i for i, s in enumerate(self.slots)}
        by_key = {(str(h.get('subject_id')), str(h.get('section_code'))): h for h in hint}
        used = 0
        for c_idx, klass in enumerate(self.classes):
            sec = klass['section']
            h = by_key.get((str(klass['subject']['_id']), str(sec.get('code') or sec.get('letter'))))
            if not h:
                continue
            used += 1
            f_hint = fac_index.get(str(h.get('faculty_id')))
            for f_idx in klass['faculty_candidates']:
                self.model.AddHint(self.fac_vars[(c_idx, f_idx)], 1 if f_idx == f_hint else 0)
            r_hint = room_index.get(str(h.get('room_id')))
            for r_idx in klass['room_candidates']:
                self.model.AddHint(self.room_vars[(c_idx, r_idx)], 1 if r_idx == r_hint else 0)
            # Match meetings to blocks by length, earliest first (same order the
            # symmetry-breaking rule imposes)
            positions = defaultdict(list)
            for slot in h.get('slots') or []:
                if slot.get('day') in self.days and slot.get('start') in slot_index:
                    pos = self.days.index(slot['day']) * self.slots_per_day + slot_index[slot['start']]
                    positions[int(slot.get('hours') or 0)].append(pos)
            for lst in positions.values():
                lst.sort()
            for b_idx, length in enumerate(klass['blocks']):
                if positions.get(length):
                    self.model.AddHint(self.blocks[(c_idx, b_idx)]['start'], positions[length].pop(0))
        return used

    def solve(self, time_limit_seconds=60, workers=8):
        solver = cp_model.CpSolver()
        self._time_limit = max(1, float(time_limit_seconds))
        solver.parameters.max_time_in_seconds = self._time_limit
        # The solver ran single-threaded before, leaving most of the time budget
        # on the table for anything non-trivial.
        solver.parameters.num_workers = max(1, int(workers))
        solver.parameters.log_search_progress = False
        return solver.Solve(self.model), solver

    # ------------------------------------------------------------- solution

    def extract_solution(self, solver):
        schedules = []

        for c_idx, klass in enumerate(self.classes):
            assigned_faculty = next(
                (self.faculty[f] for f in klass['faculty_candidates']
                 if solver.Value(self.fac_vars[(c_idx, f)])), None)
            assigned_room = next(
                (self.rooms[r] for r in klass['room_candidates']
                 if solver.Value(self.room_vars[(c_idx, r)])), None)

            time_slots = []
            for b_idx, length in enumerate(klass['blocks']):
                pos = solver.Value(self.blocks[(c_idx, b_idx)]['start'])
                day_idx, slot_idx = divmod(pos, self.slots_per_day)
                # One entry per contiguous block, so a 3-hour class is one
                # 13:00-16:00 meeting rather than three 1-hour rows.
                time_slots.append({
                    'day': self.days[day_idx],
                    'start_time': self.slots[slot_idx]['start'],
                    'end_time': self.slots[slot_idx + length - 1]['end'],
                    'hours': length,
                    'is_lab': klass['lab_from'] is not None and b_idx >= klass['lab_from'],
                })

            time_slots.sort(key=lambda t: (self.days.index(t['day']), t['start_time']))

            schedules.append({
                'subject': klass['subject'],
                'section': klass['section']['letter'],
                'section_code': klass['section']['code'],
                'faculty': assigned_faculty,
                'room': assigned_room,
                'time_slots': time_slots,
            })

        return schedules

    def summarise(self, solver, schedules):
        """Per-teacher load and experience match, for the UI to show its work."""
        load = defaultdict(int)
        matched = 0
        for s in schedules:
            if not s['faculty']:
                continue
            load[s['faculty']['name']] += int(s['subject'].get('units') or 3)
            exp = (s['faculty'].get('experience') or {}).get(str(s['subject'].get('_id')), 0)
            if exp:
                matched += 1

        elapsed = solver.WallTime()
        limit = getattr(self, '_time_limit', None)

        return {
            'subjects_scheduled': len(schedules),
            'solver_time': round(elapsed, 3),
            'objective': solver.ObjectiveValue() if schedules else 0,
            'faculty_load': dict(load),
            'busiest_faculty_units': max(load.values()) if load else 0,
            'assignments_with_experience': matched,
            # Lets the caller offer "try again with more time" instead of the
            # user wondering why the result says FEASIBLE rather than OPTIMAL.
            'hit_time_limit': bool(limit and elapsed >= limit - 0.5),
        }


def optimize_schedule(input_json):
    try:
        data = json.loads(input_json) if isinstance(input_json, str) else input_json

        optimizer = TimetableOptimizer(data)
        optimizer.build_classes()

        if not optimizer.classes:
            # Everything requested is already on the timetable. That is a
            # success with nothing to do, not a failure.
            if optimizer.skipped:
                return {
                    'success': True,
                    'status': 'NOTHING_TO_SCHEDULE',
                    'schedules': [],
                    'skipped': optimizer.skipped,
                    'statistics': {'subjects_scheduled': 0, 'solver_time': 0},
                    'diagnostics': [
                        f'All {len(optimizer.skipped)} subject(s) already have a '
                        f'schedule for this section. Nothing left to generate.'
                    ],
                }
            return {'success': False, 'status': 'NO_INPUT', 'schedules': None,
                    'error': 'No subjects to schedule.'}

        blockers = optimizer.preflight()
        if blockers:
            return {
                'success': False,
                'status': 'INFEASIBLE',
                'schedules': None,
                'error': blockers[0],
                'blockers': blockers,
            }

        optimizer.create_variables()
        optimizer.add_constraints()
        optimizer.set_objective()
        hinted = optimizer.add_hints((data.get('options') or {}).get('hint'))

        status, solver = optimizer.solve(
            time_limit_seconds=data.get('time_limit', 60),
            workers=(data.get('options') or {}).get('workers', 8),
        )

        status_text = solver.StatusName(status)
        solved = status in (cp_model.OPTIMAL, cp_model.FEASIBLE)
        schedules = optimizer.extract_solution(solver) if solved else None

        result = {
            'success': solved,
            'status': status_text,
            'schedules': schedules,
            'statistics': optimizer.summarise(solver, schedules) if solved else {},
            'diagnostics': optimizer.diagnostics,
            'skipped': optimizer.skipped,
        }
        if solved:
            result['statistics']['warm_start_classes'] = hinted

        if not solved:
            result['error'] = (
                'No timetable satisfies every constraint. Common causes: too few '
                'rooms of the required type, faculty load limits too tight, or a '
                'shift too short for the required hours.'
                if status == cp_model.INFEASIBLE else
                f'Solver stopped with status {status_text}. Try a longer time limit.'
            )

        return result

    except ValueError as exc:
        # Raised by create_variables for structurally impossible requests
        return {'success': False, 'status': 'INFEASIBLE', 'schedules': None,
                'error': str(exc)}
    except Exception as exc:  # noqa: BLE001 - surface the reason to the caller
        return {'success': False, 'status': 'ERROR', 'schedules': None,
                'error': f'{type(exc).__name__}: {exc}'}


if __name__ == '__main__':
    print(json.dumps(optimize_schedule(sys.stdin.read())))

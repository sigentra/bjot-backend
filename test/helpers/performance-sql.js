const { withAttendanceCounts } = require('../../utils/attendance');
const { activityDays } = require('../../utils/streak');
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const id = n => `'${uuid(n)}'::uuid`;
const literal = value => value instanceof Date ? `'${value.toISOString()}'::timestamp`
  : Array.isArray(value) ? `ARRAY[${value.map(literal).join(',')}]`
    : `'${String(value).replace(/'/g, "''")}'`;
const render = ({ parts, values }) => parts.map((part, index) => part + (index < values.length ? literal(values[index]) : '')).join('');

// All relations are CTE fixtures. These statements neither read real student
// records nor create or modify tables, even when run against a hosted database.
async function performanceQueries() {
  const captured = [];
  const db = { $queryRaw: async (parts, ...values) => { captured.push({ parts, values }); return []; } };
  await withAttendanceCounts(db, [{ id: uuid(1), createdAt: new Date('2026-12-08T10:00:00Z'), status: 'ongoing' },
    { id: uuid(2), createdAt: new Date('2026-12-08T10:00:00Z'), status: 'ongoing' }], new Date('2026-12-08T12:00:00Z'));
  await activityDays(db, uuid(1));
  const attendance = `WITH
    attendance_sessions(id, department, question_set_id) AS (VALUES (${id(1)}, 'Sciences', ${id(10)}), (${id(2)}, 'Arts', ${id(10)})),
    quiz_takers(id, department, is_active, account_type, subscription_expires_at) AS (VALUES
      (${id(101)}, 'Sciences', true, 'premium', NULL::timestamp),
      (${id(102)}, 'Sciences', true, 'premium', NULL::timestamp),
      (${id(103)}, 'Sciences', true, 'premium', NULL::timestamp),
      (${id(104)}, 'Sciences', true, 'regular', NULL::timestamp),
      (${id(105)}, 'Arts', true, 'premium', NULL::timestamp),
      (${id(106)}, 'Sciences', false, 'premium', NULL::timestamp),
      (${id(107)}, 'Sciences', true, 'premium', '2026-12-08T12:00:00Z'::timestamp),
      (${id(108)}, 'Sciences', true, 'premium', NULL::timestamp)),
    quiz_taker_question_sets(quiz_taker_id, question_set_id) AS (VALUES
      ${[101, 102, 103, 104, 105, 106, 107].map(n => `(${id(n)}, ${id(10)})`).join(',')}, (${id(108)}, ${id(11)})),
    attendance_records(id, session_id, student_id, status) AS (VALUES
      ${[101, 102, 104, 105, 106, 107, 108].map(n => `(${id(n + 1000)}, ${id(1)}, ${id(n)}, '${n === 102 ? 'excused' : 'present'}')`).join(',')})
    SELECT * FROM (${render(captured[0])}) result ORDER BY "sessionId";`;
  const streak = `WITH
    attendance_records(student_id, marked_at, status) AS (VALUES
      (${id(1)}, '2026-12-07T23:30:00Z'::timestamp, 'present'),
      (${id(1)}, '2026-12-08T09:00:00Z'::timestamp, 'present'),
      (${id(1)}, '2026-12-09T09:00:00Z'::timestamp, 'absent')),
    quiz_taken_history(quiz_taker_id, completed_at) AS (VALUES (${id(1)}, '2026-12-06T12:00:00Z'::timestamp), (${id(2)}, '2026-12-05T12:00:00Z'::timestamp)),
    cbt_submissions(quiz_taker_id, submitted_at) AS (VALUES (${id(1)}, '2026-12-06T13:00:00Z'::timestamp), (${id(1)}, NULL::timestamp)),
    study_attempts(student_id, submitted_at) AS (VALUES (${id(1)}, '2026-12-07T12:00:00Z'::timestamp), (${id(1)}, NULL::timestamp)),
    game_sessions(user_id, completed_at, status, questions_answered) AS (VALUES
      (${id(1)}, '2026-12-09T12:00:00Z'::timestamp, 'quit', 2),
      (${id(1)}, '2026-12-10T12:00:00Z'::timestamp, 'active', 2),
      (${id(1)}, '2026-12-11T12:00:00Z'::timestamp, 'completed', 0),
      (${id(1)}, '2026-12-07T12:00:00Z'::timestamp, 'lost', 1))
    SELECT * FROM (${render(captured[1])}) result ORDER BY day;`;
  return { attendance, streak };
}

module.exports = { performanceQueries };

const DAY_MS = 24 * 60 * 60 * 1000;
const LAGOS_OFFSET_MS = 60 * 60 * 1000;

function lagosDay(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Date(date.getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}

function previousDay(day) {
  return new Date(Date.parse(`${day}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
}

function calculateStreak(timestamps, now = new Date()) {
  const today = lagosDay(now);
  if (!today) throw new Error('Invalid current date');
  const days = [...new Set(timestamps.map(lagosDay).filter((day) => day && day <= today))].sort();
  const activeDays = new Set(days);
  let longest = 0;
  let run = 0;
  let prior = null;
  for (const day of days) {
    run = prior && previousDay(day) === prior ? run + 1 : 1;
    longest = Math.max(longest, run);
    prior = day;
  }
  const completedToday = activeDays.has(today);
  let cursor = completedToday ? today : previousDay(today);
  let current = 0;
  while (activeDays.has(cursor)) {
    current++;
    cursor = previousDay(cursor);
  }
  return { current, longest, completedToday, lastActiveDate: days.at(-1) || null, timezone: 'Africa/Lagos' };
}

async function activityDays(db, studentId) {
  // A dashboard load used to reserve up to five connections concurrently and
  // transfer full activity histories just to deduplicate calendar days.
  const rows = await db.$queryRaw`
    SELECT DISTINCT to_char(activity_at AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Lagos', 'YYYY-MM-DD') AS day
    FROM (
      SELECT marked_at AS activity_at FROM attendance_records WHERE student_id = ${studentId}::uuid AND status = 'present'
      UNION ALL
      SELECT completed_at FROM quiz_taken_history WHERE quiz_taker_id = ${studentId}::uuid
      UNION ALL
      SELECT submitted_at FROM cbt_submissions WHERE quiz_taker_id = ${studentId}::uuid AND submitted_at IS NOT NULL
      UNION ALL
      SELECT submitted_at FROM study_attempts WHERE student_id = ${studentId}::uuid AND submitted_at IS NOT NULL
      UNION ALL
      SELECT completed_at FROM game_sessions WHERE user_id = ${studentId}::uuid
        AND status IN ('won', 'lost', 'completed') AND questions_answered > 0 AND completed_at IS NOT NULL
    ) activity WHERE activity_at IS NOT NULL`;
  return rows.map(row => row.day);
}

module.exports = { calculateStreak, lagosDay, activityDays };

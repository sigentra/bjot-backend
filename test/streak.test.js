const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateStreak, lagosDay, activityDays } = require('../utils/streak');

test('uses Lagos calendar days and counts multiple activities once', () => {
  assert.equal(lagosDay('2026-09-30T23:30:00Z'), '2026-10-01');
  assert.deepEqual(calculateStreak([
    '2026-09-29T23:30:00Z',
    '2026-09-30T08:00:00Z',
    '2026-09-30T23:30:00Z',
    '2026-10-01T12:00:00Z',
  ], '2026-10-01T13:00:00Z'), {
    current: 2, longest: 2, completedToday: true,
    lastActiveDate: '2026-10-01', timezone: 'Africa/Lagos',
  });
});

test('keeps yesterday active until today ends and resets after a missed day', () => {
  const days = ['2026-09-27T12:00:00Z', '2026-09-28T12:00:00Z', '2026-09-30T12:00:00Z'];
  assert.equal(calculateStreak(days, '2026-10-01T12:00:00Z').current, 1);
  assert.equal(calculateStreak(days, '2026-10-02T12:00:00Z').current, 0);
  assert.equal(calculateStreak(days, '2026-10-02T12:00:00Z').longest, 2);
});

test('empty and future activity never creates a streak', () => {
  assert.equal(calculateStreak([], '2026-10-01T12:00:00Z').current, 0);
  assert.equal(calculateStreak(['2026-10-03T12:00:00Z'], '2026-10-01T12:00:00Z').longest, 0);
});

test('activity days use one parameterized query instead of five parallel history reads', async () => {
  const studentId = '00000000-0000-4000-8000-000000000001';
  let calls = 0;
  const days = await activityDays({ $queryRaw: async (parts, ...values) => {
    calls++;
    assert.deepEqual(values, Array(5).fill(studentId));
    assert.match(parts.join('?'), /SELECT DISTINCT/);
    return [{ day: '2026-12-06' }, { day: '2026-12-07' }, { day: '2026-12-08' }];
  } }, studentId);
  assert.equal(calls, 1);
  assert.equal(calculateStreak(days, '2026-12-08T12:00:00Z').current, 3);
});

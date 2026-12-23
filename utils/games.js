const { Prisma } = require('@prisma/client');

const GAME_IDS = ['time-attack', 'sudden-death', 'scholars-wager'];
const TIME_ATTACK_SECONDS = 60;
const SCHOLARS_WAGER_GOAL = 500;
const MAX_WAGER = 15;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const LAGOS_OFFSET_MS = 60 * 60 * 1000;

function weeklyWindow(now = new Date()) {
  const local = new Date(now.getTime() + LAGOS_OFFSET_MS);
  local.setUTCHours(0, 0, 0, 0);
  local.setUTCDate(local.getUTCDate() - (local.getUTCDay() + 6) % 7);
  const start = new Date(local.getTime() - LAGOS_OFFSET_MS);
  return { start, end: new Date(start.getTime() + WEEK_MS), timeZone: 'Africa/Lagos' };
}

function scoreAnswer(session, correct, wager) {
  if (session.gameType === 'scholars-wager' && (!Number.isInteger(wager) || wager < 1 || wager > MAX_WAGER || wager > session.currentScore)) {
    throw Object.assign(new Error(`Wager must be a whole number between 1 and ${MAX_WAGER} and cannot exceed your current score`), { status: 400 });
  }
  const change = session.gameType === 'scholars-wager' ? (correct ? wager : -wager) : (correct ? 10 : 0);
  const currentScore = session.currentScore + change;
  let status = 'active';
  if (session.gameType === 'sudden-death' && !correct) status = 'lost';
  if (session.gameType === 'scholars-wager') {
    if (currentScore <= 0) status = 'lost';
    else if (currentScore >= SCHOLARS_WAGER_GOAL) status = 'won';
  }
  return { currentScore, status, change };
}

function readWeeklyGameTotals(db, now = new Date()) {
  const { start, end } = weeklyWindow(now);
  // One row per student/game crosses the database boundary, regardless of how
  // many attempts they played. Every eligible attempt still contributes.
  return db.$queryRaw(Prisma.sql`
    SELECT s.user_id AS "userId", s.game_type AS "gameType",
      sum(s.current_score)::int AS "currentScore", count(*)::int AS attempts,
      sum(s.questions_answered)::int AS "questionsAnswered",
      CASE WHEN bool_and(s.correct_answers IS NOT NULL) THEN sum(s.correct_answers)::int END AS "correctAnswers",
      CASE WHEN bool_and(s.duration IS NOT NULL) THEN sum(s.duration)::int END AS duration,
      max(s.completed_at) AS "completedAt", 'completed'::text AS status,
      json_build_object('name', u.name, 'department', u.department) AS "user"
    FROM game_sessions s JOIN quiz_takers u ON u.id = s.user_id
    WHERE s.game_type IN (${Prisma.join(GAME_IDS)}) AND s.status IN ('won', 'lost', 'completed')
      AND s.completed_at >= ${start} AND s.completed_at < ${end}
      AND s.questions_answered > 0 AND u.is_active
    GROUP BY s.user_id, s.game_type, u.name, u.department`);
}

function buildLeaderboard(sessions, limit = 25, now = new Date(), viewerId = null) {
  const week = weeklyWindow(now);
  const totals = new Map();
  for (const session of sessions) {
    if (!GAME_IDS.includes(session.gameType) || !['won', 'lost', 'completed'].includes(session.status) ||
        !session.completedAt || session.completedAt < week.start || session.completedAt >= week.end || !session.questionsAnswered) continue;
    const key = `${session.userId}:${session.gameType}`;
    let total = totals.get(key);
    if (!total) {
      total = { userId: session.userId, gameType: session.gameType,
        displayName: session.user.name?.trim() || 'BJOT Scholar', department: session.user.department || null,
        score: 0, attempts: 0, correctAnswers: 0, questionsAnswered: 0, duration: 0, achievedAt: '' };
      totals.set(key, total);
    }
    total.score += session.currentScore;
    total.attempts += session.attempts ?? 1;
    total.questionsAnswered += session.questionsAnswered;
    total.correctAnswers = total.correctAnswers !== null && Number.isInteger(session.correctAnswers)
      ? total.correctAnswers + session.correctAnswers : null;
    total.duration = total.duration !== null && session.duration != null ? total.duration + session.duration : null;
    const completedAt = session.completedAt.toISOString();
    if (completedAt > total.achievedAt) total.achievedAt = completedAt;
  }
  const games = Object.fromEntries(GAME_IDS.map(id => [id, []]));
  const overallByUser = new Map();
  for (const total of totals.values()) {
    const { gameType, duration, ...player } = total;
    games[gameType].push({ ...player,
      accuracy: total.correctAnswers !== null ? Math.round(total.correctAnswers / total.questionsAnswered * 1000) / 10 : null,
      averageSeconds: duration !== null ? Math.round(duration / total.questionsAnswered * 10) / 10 : null });
    let entry = overallByUser.get(total.userId);
    if (!entry) {
      entry = { userId: total.userId, displayName: total.displayName, department: total.department,
        totalScore: 0, attempts: 0, gamesPlayed: 0, breakdown: Object.fromEntries(GAME_IDS.map(id => [id, 0])), achievedAt: '' };
      overallByUser.set(total.userId, entry);
    }
    entry.breakdown[gameType] = total.score;
    entry.totalScore += total.score;
    entry.attempts += total.attempts;
    entry.gamesPlayed++;
    if (total.achievedAt > entry.achievedAt) entry.achievedAt = total.achievedAt;
  }
  const rank = (entries, score) => entries.sort((a, b) => b[score] - a[score] || a.achievedAt.localeCompare(b.achievedAt) || a.userId.localeCompare(b.userId))
    .map((entry, index) => ({ ...entry, rank: index + 1 }));
  for (const id of GAME_IDS) games[id] = rank(games[id], 'score');
  const overall = rank([...overallByUser.values()], 'totalScore');
  const totalPlayers = { overall: overall.length, ...Object.fromEntries(GAME_IDS.map(id => [id, games[id].length])) };
  const viewer = { userId: viewerId, overall: overall.find(entry => entry.userId === viewerId) || null,
    games: Object.fromEntries(GAME_IDS.map(id => [id, games[id].find(entry => entry.userId === viewerId) || null])) };
  for (const id of GAME_IDS) games[id] = games[id].slice(0, limit);
  return { games, overall: overall.slice(0, limit), totalPlayers, viewer, week: { startsAt: week.start.toISOString(), endsAt: week.end.toISOString(), timeZone: week.timeZone }, generatedAt: now.toISOString() };
}

module.exports = { GAME_IDS, TIME_ATTACK_SECONDS, SCHOLARS_WAGER_GOAL, MAX_WAGER, weeklyWindow, scoreAnswer, readWeeklyGameTotals, buildLeaderboard };

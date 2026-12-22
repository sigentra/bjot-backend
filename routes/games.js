const express = require('express');
const prisma = require('../utils/database');
const { verifyQuizTaker } = require('../middleware/auth');
const { publicQuestion, gradeQuestions } = require('../utils/public-exam');
const { GAME_IDS, TIME_ATTACK_SECONDS, SCHOLARS_WAGER_GOAL, weeklyWindow, scoreAnswer, buildLeaderboard } = require('../utils/games');
const { orderedQuestions } = require('../utils/question-order');
const { isDatabaseUnavailable } = require('../utils/service-errors');
const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const eligible = { type: 'multiple-choice', isArchived: false };
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const handle = fn => async (req, res) => {
  try { await fn(req, res); } catch (error) {
    if (!error.status) console.error('Game request failed:', error);
    res.status(error.status || (isDatabaseUnavailable(error) ? 503 : 500)).json({ message: error.status ? error.message : 'Unable to complete game request. Please try again.' });
  }
};
function lagosDayStart(now = new Date()) {
  const local = new Date(now.getTime() + 60 * 60 * 1000);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - 60 * 60 * 1000);
}

router.use(verifyQuizTaker);

async function questionQueue(db, session) {
  if (!session.questionOrder?.length) {
    const available = await db.question.findMany({
      where: { ...eligible, questionSetId: session.questionSetId, gameUsedQuestions: { none: { gameSessionId: session.id } } },
      select: { id: true },
    });
    session.questionOrder = orderedQuestions(available, session.id).map(question => question.id);
    await db.gameSession.update({ where: { id: session.id }, data: { questionOrder: session.questionOrder } });
  }
  // Read a small batch by primary key rather than rescan the subject after each
  // answer. Persist the shuffled order so every server and refresh agrees.
  const questions = [];
  for (let offset = 0; offset < session.questionOrder.length && questions.length < 6; offset += 6) {
    const ids = session.questionOrder.slice(offset, offset + 6);
    const available = await db.question.findMany({ where: { ...eligible, id: { in: ids }, questionSetId: session.questionSetId } });
    const byId = new Map(available.map(question => [question.id, question]));
    questions.push(...ids.map(id => byId.get(id)).filter(Boolean));
  }
  return questions.slice(0, 6);
}

function expiresAt(session) {
  return session.gameType === 'time-attack' && session.timerStartedAt
    ? new Date(session.timerStartedAt.getTime() + TIME_ATTACK_SECONDS * 1000) : null;
}

// Used by history/leaderboard as well, so abandoned timed rounds still finish at
// their actual deadline, even when the browser is closed or crosses a week boundary.
async function finishExpired() {
  await prisma.$executeRaw`UPDATE game_sessions SET status = 'completed',
    completed_at = timer_started_at + (${TIME_ATTACK_SECONDS} * interval '1 second'), duration = ${TIME_ATTACK_SECONDS}, updated_at = NOW()
    WHERE game_type = 'time-attack' AND status = 'active'
      AND timer_started_at + (${TIME_ATTACK_SECONDS} * interval '1 second') <= NOW()`;
}

async function finish(db, session, status, at = new Date()) {
  return db.gameSession.update({ where: { id: session.id }, data: {
    status, completedAt: at, duration: Math.max(0, Math.floor((at - (session.timerStartedAt || session.startedAt)) / 1000)),
  } });
}

async function payload(db, original, preparedQuestions) {
  let session = original;
  const deadline = expiresAt(session);
  if (session.status === 'active' && deadline && deadline <= new Date()) session = await finish(db, session, 'completed', deadline);
  const questions = session.status === 'active' ? preparedQuestions || await questionQueue(db, session) : [];
  if (session.status === 'active' && !questions.length) session = await finish(db, session, 'completed');
  return { session: {
    id: session.id, gameType: session.gameType, subject: session.subject,
    currentScore: session.currentScore, goalScore: session.goalScore, status: session.status,
    questionsAnswered: session.questionsAnswered, correctAnswers: session.correctAnswers,
    startedAt: session.startedAt, completedAt: session.completedAt, expiresAt: deadline,
    question: questions[0] ? publicQuestion(questions[0]) : null,
    upcomingQuestions: questions.slice(1).map(publicQuestion),
  }, serverTime: new Date().toISOString() };
}

// Lock before reading state: simultaneous answers, quits, and deadline checks
// cannot score the same question twice or overwrite an already completed round.
async function withSession(req, action) {
  if (!UUID.test(req.params.id)) fail(400, 'Invalid session ID');
  return prisma.$transaction(async db => {
    const rows = await db.$queryRaw`SELECT id FROM game_sessions WHERE id = ${req.params.id}::uuid AND user_id = ${req.quizTaker.id}::uuid FOR UPDATE`;
    if (!rows.length) fail(404, 'Game session not found');
    let session = await db.gameSession.findUnique({ where: { id: req.params.id } });
    if (!GAME_IDS.includes(session.gameType)) fail(404, 'Game session not found');
    if (session.gameType === 'scholars-wager' && session.status === 'active' && session.goalScore !== SCHOLARS_WAGER_GOAL) {
      session = await db.gameSession.update({ where: { id: session.id }, data: { goalScore: SCHOLARS_WAGER_GOAL } });
      if (session.currentScore >= SCHOLARS_WAGER_GOAL) session = await finish(db, session, 'won');
    }
    return action(db, session);
  }, { maxWait: 10_000, timeout: 20_000 });
}

router.get('/subjects', handle(async (_req, res) => {
  const subjects = await prisma.questionSet.findMany({
    where: { isActive: true, questions: { some: eligible } },
    select: { id: true, title: true, _count: { select: { questions: { where: eligible } } } }, orderBy: { title: 'asc' },
  });
  res.json({ subjects: subjects.map(s => ({ id: s.id, name: s.title, questionCount: s._count.questions })) });
}));

router.post('/start', handle(async (req, res) => {
  const { gameType, questionSetId } = req.body || {};
  if (!GAME_IDS.includes(gameType) || !UUID.test(questionSetId || '')) fail(400, 'Choose a valid game and subject');
  if (req.quizTaker.accountType !== 'premium' && gameType !== 'scholars-wager') fail(403, 'Subscribe to the premium class to play this game');
  const subject = await prisma.questionSet.findFirst({ where: { id: questionSetId, isActive: true, questions: { some: eligible } } });
  if (!subject) fail(404, 'This subject has no available multiple-choice questions');
  await finishExpired();
  const result = await prisma.$transaction(async db => {
    // Serialize starts for a player, including requests from multiple browser tabs.
    await db.$queryRaw`SELECT id FROM quiz_takers WHERE id = ${req.quizTaker.id}::uuid FOR UPDATE`;
    let session = await db.gameSession.findFirst({ where: { userId: req.quizTaker.id, gameType, status: 'active' }, orderBy: { startedAt: 'desc' } });
    const resumed = !!session;
    if (!session && req.quizTaker.accountType !== 'premium' && gameType === 'scholars-wager') {
      const playedToday = await db.gameSession.findFirst({ where: {
        userId: req.quizTaker.id, gameType, startedAt: { gte: lagosDayStart() },
      } });
      if (playedToday) fail(403, 'Regular students can play Scholar’s Wager once per day. Subscribe to the premium class for more rounds.');
    }
    if (!session) session = await db.gameSession.create({ data: {
      userId: req.quizTaker.id, gameType, questionSetId, subject: subject.title,
      currentScore: gameType === 'scholars-wager' ? 100 : 0,
      ...(gameType === 'scholars-wager' ? { goalScore: SCHOLARS_WAGER_GOAL } : {}),
    } });
    return { session: { id: session.id }, resumed };
  }, { maxWait: 10_000, timeout: 20_000 });
  res.status(result.resumed ? 200 : 201).json(result);
}));

router.get('/sessions/:id', handle(async (req, res) => {
  res.json(await withSession(req, async (db, session) => {
    if (req.quizTaker.accountType !== 'premium' && session.gameType !== 'scholars-wager') fail(403, 'Subscribe to the premium class to play this game');
    // Older portal versions have no ready acknowledgement. Keep them playable
    // during rollout, starting their clock only after their questions are read.
    if (session.status === 'active' && session.gameType === 'time-attack' && !session.timerStartedAt && req.query.prepare !== 'true') {
      const questions = await questionQueue(db, session);
      if (!questions.length) return payload(db, session, []);
      session = await db.gameSession.update({ where: { id: session.id }, data: { timerStartedAt: new Date() } });
      return payload(db, session, questions);
    }
    return payload(db, session);
  }));
}));

// Called only after the first question is loaded. Row locking makes refreshes
// and multiple tabs idempotent: the original clock can never be restarted.
router.post('/sessions/:id/ready', handle(async (req, res) => {
  res.json(await withSession(req, async (db, session) => {
    if (session.gameType !== 'time-attack') fail(400, 'This round has no timer');
    if (req.quizTaker.accountType !== 'premium') fail(403, 'Subscribe to the premium class to play this game');
    if (session.status === 'active' && !session.timerStartedAt) {
      const questions = await questionQueue(db, session);
      if (!questions.length) return payload(db, session, []);
      session = await db.gameSession.update({ where: { id: session.id }, data: { timerStartedAt: new Date() } });
      return payload(db, session, questions);
    }
    return payload(db, session);
  }));
}));

router.post('/sessions/:id/answer', handle(async (req, res) => {
  const result = await withSession(req, async (db, session) => {
    if (req.quizTaker.accountType !== 'premium' && session.gameType !== 'scholars-wager') fail(403, 'Subscribe to the premium class to play this game');
    const deadline = expiresAt(session);
    if (session.status !== 'active' || (deadline && deadline <= new Date())) return payload(db, session);
    if (session.gameType === 'time-attack' && !session.timerStartedAt) fail(409, 'Load the round before answering');
    const questions = await questionQueue(db, session);
    const question = questions[0];
    if (!question) return payload(db, session, []);
    const { questionId, answer, wager } = req.body || {};
    if (questionId !== question.id) fail(409, 'This question has already been answered. Reload the round to continue.');
    if (typeof answer !== 'string' || answer.length > 500 || !publicQuestion(question).options.includes(answer)) fail(400, 'Choose one of the available answers');
    const correct = gradeQuestions([{ ...question, points: 1 }], [{ questionId, answer }]).score === 1;
    const scored = scoreAnswer(session, correct, wager);
    await db.gameUsedQuestion.create({ data: { gameSessionId: session.id, questionId } });
    await db.gameHistory.create({ data: { gameSessionId: session.id, questionId, question: question.question,
      selectedAnswer: answer, correctAnswer: question.correctAnswer, wager: session.gameType === 'scholars-wager' ? wager : 0,
      isCorrect: correct, pointsChange: scored.change } });
    const updated = await db.gameSession.update({ where: { id: session.id }, data: {
      currentScore: scored.currentScore, status: scored.status,
      questionOrder: session.questionOrder.slice(session.questionOrder.indexOf(questionId) + 1),
      questionsAnswered: { increment: 1 }, correctAnswers: { increment: correct ? 1 : 0 },
      ...(scored.status !== 'active' ? { completedAt: new Date(), duration: Math.floor((Date.now() - (session.timerStartedAt || session.startedAt).getTime()) / 1000) } : {}),
    } });
    const next = questions.length > 1 || !updated.questionOrder.length ? questions.slice(1) : undefined;
    return { ...await payload(db, updated, next), feedback: { correct, pointsChange: scored.change } };
  });
  res.json(result);
}));

router.post('/sessions/:id/quit', handle(async (req, res) => {
  res.json(await withSession(req, async (db, session) => {
    const deadline = expiresAt(session);
    if (session.status === 'active') session = deadline && deadline <= new Date()
      ? await finish(db, session, 'completed', deadline) : await finish(db, session, 'quit');
    return payload(db, session);
  }));
}));

router.get('/history', handle(async (req, res) => {
  await finishExpired();
  const sessions = await prisma.gameSession.findMany({ where: { userId: req.quizTaker.id, gameType: { in: GAME_IDS } },
    orderBy: { startedAt: 'desc' }, take: 50,
    select: { id: true, gameType: true, subject: true, currentScore: true, status: true, startedAt: true, completedAt: true } });
  res.json({ sessions });
}));

router.get('/leaderboard', handle(async (req, res) => {
  const limit = req.query.limit === undefined ? 25 : Number(req.query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail(400, 'Limit must be between 1 and 100');
  await finishExpired();
  const now = new Date();
  const { start, end } = weeklyWindow(now);
  const sessions = await prisma.gameSession.findMany({
    where: { gameType: { in: GAME_IDS }, status: { in: ['won', 'lost', 'completed'] },
      completedAt: { gte: start, lt: end }, questionsAnswered: { gt: 0 }, user: { isActive: true } },
    select: { userId: true, gameType: true, currentScore: true, status: true, questionsAnswered: true, correctAnswers: true, duration: true, completedAt: true, user: { select: { name: true, department: true } } },
  });
  res.set('Cache-Control', 'no-store').json(buildLeaderboard(sessions, limit, now, req.quizTaker.id));
}));

module.exports = router;

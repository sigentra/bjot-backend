const test = require('node:test');
const assert = require('node:assert/strict');
const { weeklyWindow, scoreAnswer, buildLeaderboard } = require('../utils/games');
const { orderedQuestions } = require('../utils/question-order');
const monday = new Date('2026-09-27T23:00:00.000Z');

test('weekly reset occurs Monday at midnight in Lagos, with an exclusive end', () => {
  assert.equal(weeklyWindow(new Date(monday - 1)).end.toISOString(), monday.toISOString());
  assert.equal(weeklyWindow(monday).start.toISOString(), monday.toISOString());
  assert.equal(weeklyWindow(monday).end.toISOString(), '2026-10-04T23:00:00.000Z');
  assert.equal(weeklyWindow(new Date('2027-01-01T00:00:00Z')).start.toISOString(), '2026-12-27T23:00:00.000Z');
});

test('each game applies its scoring and terminal conditions', () => {
  assert.deepEqual(scoreAnswer({ gameType: 'time-attack', currentScore: 20 }, false), { currentScore: 20, status: 'active', change: 0 });
  assert.deepEqual(scoreAnswer({ gameType: 'time-attack', currentScore: 20 }, true), { currentScore: 30, status: 'active', change: 10 });
  assert.equal(scoreAnswer({ gameType: 'sudden-death', currentScore: 20 }, false).status, 'lost');
  assert.equal(scoreAnswer({ gameType: 'sudden-death', currentScore: 20 }, true).currentScore, 30);
  assert.deepEqual(scoreAnswer({ gameType: 'scholars-wager', currentScore: 15 }, false, 15), { currentScore: 0, status: 'lost', change: -15 });
  assert.equal(scoreAnswer({ gameType: 'scholars-wager', currentScore: 485, goalScore: 1000 }, true, 15).status, 'won');
  assert.equal(scoreAnswer({ gameType: 'scholars-wager', currentScore: 484 }, true, 15).status, 'active');
  assert.equal(scoreAnswer({ gameType: 'scholars-wager', currentScore: 490 }, true, 15).status, 'won');
  for (const wager of [-1, 0, 16, 100, 101, 1.5, NaN, '10', undefined]) assert.throws(() => scoreAnswer({ gameType: 'scholars-wager', currentScore: 100 }, true, wager), /whole number/);
  assert.throws(() => scoreAnswer({ gameType: 'scholars-wager', currentScore: 5 }, true, 6), /current score/);
  assert.equal(scoreAnswer({ gameType: 'scholars-wager', currentScore: 5 }, true, 5).currentScore, 10);
});

test('leaderboard sums every completed attempt before limiting and excludes other weeks/quit/empty rounds', () => {
  const at = new Date('2026-09-29T10:00:00Z');
  const round = (userId, gameType, currentScore, extra = {}) => ({ userId, gameType, currentScore, user: { name: userId }, status: 'completed', completedAt: at, questionsAnswered: 2, ...extra });
  const rows = [round('A', 'time-attack', 20), round('A', 'time-attack', 30), round('B', 'time-attack', 30, { completedAt: new Date(at - 1) }),
    round('A', 'sudden-death', 50), round('C', 'scholars-wager', 70),
    round('A', 'scholars-wager', 1000, { status: 'quit' }), round('D', 'time-attack', 1000, { completedAt: new Date(monday - 1) }),
    round('E', 'time-attack', 1000, { completedAt: weeklyWindow(at).end }), round('F', 'scholars-wager', 100, { questionsAnswered: 0 }),
    round('G', 'sudden-death', 1000, { status: 'active' })];
  const board = buildLeaderboard(rows, 1, at);
  assert.equal(board.games['time-attack'][0].userId, 'A');
  assert.equal(board.games['time-attack'][0].score, 50);
  assert.equal(board.games['time-attack'][0].attempts, 2);
  assert.equal(board.overall[0].userId, 'A');
  assert.equal(board.overall[0].totalScore, 100);
  assert.equal(board.overall[0].attempts, 3);
  assert.equal(board.overall[0].gamesPlayed, 2);
  assert.deepEqual(board.overall[0].breakdown, { 'time-attack': 50, 'sudden-death': 50, 'scholars-wager': 0 });
  assert.equal(buildLeaderboard(rows, 25, weeklyWindow(at).end).overall.length, 1);
});

const userId = '11111111-1111-4111-8111-111111111111';
const sessionId = '22222222-2222-4222-8222-222222222222';
const subjectId = '33333333-3333-4333-8333-333333333333';
const questionId = '44444444-4444-4444-8444-444444444444';
let session, used, histories, lockArgs, nextCalls, reads;
const pool = [0, 1].map(index => ({ id: index ? '55555555-5555-4555-8555-555555555555' : questionId,
  question: 'What is 2 + 2?', type: 'multiple-choice', options: ['3', '4'], correctAnswer: 'B', points: 1, orderNum: index }));
function reset(gameType = 'time-attack') {
  session = { id: sessionId, userId, questionSetId: subjectId, gameType, currentScore: gameType === 'scholars-wager' ? 100 : 0,
    goalScore: 500, status: 'active', startedAt: new Date(), questionsAnswered: 0, correctAnswers: 0, completedAt: null };
  session.timerStartedAt = session.startedAt;
  session.questionOrder = pool.map(question => question.id);
  used = []; histories = []; nextCalls = 0; reads = [];
}
const selected = (row, select) => Object.fromEntries(Object.entries(row).filter(([key]) => !select || select[key]));
const db = {
  $queryRaw: async (strings, ...args) => {
    const sql = strings.sql || strings.join('');
    reads.push(sql);
    if (sql.includes('WITH ORDINALITY')) {
      nextCalls++;
      return session.questionOrder.map((id, index) => {
        const question = pool.find(q => q.id === id && !q.isArchived);
        return question && { ...question, queuePosition: index + 1 };
      }).filter(Boolean).slice(0, 6);
    }
    lockArgs = args;
    return args[1] && args[1] !== userId ? [] : [{ id: sessionId }];
  },
  $executeRaw: async (strings, ...args) => {
    const sql = strings.join('');
    if (sql.includes('question_order = ARRAY') && !session.questionOrder.length) {
      session.questionOrder = pool.filter(q => !used.includes(q.id)).map(q => q.id).reverse();
    }
    if (sql.includes('question_order[(')) session.questionOrder = session.questionOrder.slice(args[0]);
    return 0;
  },
  gameSession: {
    findUnique: async ({ select }) => { assert.equal(select.questionOrder, undefined); return selected(session, select); },
    findFirst: async () => ({ ...session }),
    findMany: async () => [],
    create: async ({ data }) => { session = { ...session, ...data }; return session; },
    update: async ({ data, select }) => { assert.equal(select.questionOrder, undefined); for (const [key, value] of Object.entries(data)) session[key] = value?.increment !== undefined ? session[key] + value.increment : value; return selected(session, select); },
  },
  question: { findMany: async ({ where, select }) => {
    nextCalls++;
    assert.equal(where.questionSetId, subjectId);
    assert.equal(where.isArchived, false);
    const available = pool.filter(q => where.id ? where.id.in.includes(q.id) : !used.includes(q.id));
    return select ? available.map(q => ({ id: q.id })) : available;
  } },
  questionSet: { findFirst: async () => ({ id: subjectId, title: 'Maths' }) },
  gameUsedQuestion: { create: async ({ data }) => { used.push(data.questionId); } },
  gameHistory: { create: async ({ data }) => { histories.push(data); } },
};
// Serial transaction stub models the row lock to exercise racing client requests.
let queue = Promise.resolve();
db.$transaction = callback => { const pending = queue.then(() => callback(db)); queue = pending.catch(() => {}); return pending; };
const databasePath = require.resolve('../utils/database');
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: db };
const router = require('../routes/games');
async function call(method, path, body, id = userId, query = {}) {
  const route = router.stack.find(layer => layer.route?.path === path && layer.route.methods[method]);
  const res = { statusCode: 200, status(value) { this.statusCode = value; return this; }, set() { return this; }, json(value) { this.body = value; return this; } };
  await route.route.stack.at(-1).handle({ params: { id: sessionId }, body, quizTaker: { id, accountType: 'premium' }, query }, res);
  return res;
}

test('all game routes are behind the authenticated quiz-taker guard', () => {
  assert.equal(router.stack[0].handle, require('../middleware/auth').verifyQuizTaker);
});

test('session reads hide correct answers and lock using authenticated ownership', async () => {
  reset();
  const response = await call('get', '/sessions/:id');
  assert.equal(response.body.session.question._id, questionId);
  assert.equal('correctAnswer' in response.body.session.question, false);
  assert.equal(response.body.session.upcomingQuestions[0]._id, pool[1].id);
  assert.equal('correctAnswer' in response.body.session.upcomingQuestions[0], false);
  assert.deepEqual(lockArgs, [sessionId, userId]);
  const other = await call('get', '/sessions/:id', undefined, subjectId);
  assert.equal(other.statusCode, 404);
});

test('answers are graded on the server, reject duplicates, and complete when questions run out', async () => {
  reset();
  const body = { questionId, answer: '4', score: 99999 };
  const results = await Promise.all([call('post', '/sessions/:id/answer', body), call('post', '/sessions/:id/answer', body)]);
  assert.deepEqual(results.map(r => r.statusCode), [200, 409]);
  assert.equal(session.currentScore, 10);
  assert.equal(histories.length, 1);
  const result = await call('post', '/sessions/:id/answer', { questionId: pool[1].id, answer: '4' });
  assert.equal(result.body.session.status, 'completed');
  assert.equal(session.currentScore, 20);
  assert.ok(session.completedAt);
  await call('post', '/sessions/:id/answer', { questionId, answer: '4' });
  assert.equal(histories.length, 2);
});

test('late answers finalize at the deadline without awarding points', async () => {
  reset(); session.timerStartedAt = new Date(Date.now() - 61000);
  const response = await call('post', '/sessions/:id/answer', { questionId, answer: '4' });
  assert.equal(response.body.session.status, 'completed');
  assert.equal(session.currentScore, 0);
  assert.equal(session.completedAt.getTime(), session.timerStartedAt.getTime() + 60000);
  assert.equal(nextCalls, 0);
  assert.equal(histories.length, 0);
});

test('question order stays in Postgres, persists across refreshes, and never exposes answer keys', async () => {
  reset(); session.questionOrder = [];
  const response = await call('get', '/sessions/:id');
  const expected = [...session.questionOrder];
  assert.deepEqual(new Set(expected), new Set(pool.map(q => q.id)));
  assert.deepEqual(session.questionOrder, expected);
  assert.equal(response.body.session.question._id, expected[0]);
  const again = await call('get', '/sessions/:id');
  assert.deepEqual(again.body.session, response.body.session);
  const many = Array.from({ length: 30 }, (_, i) => ({ id: String(i) }));
  assert.notDeepEqual(orderedQuestions(many, sessionId), orderedQuestions(many, userId));
  assert.equal(JSON.stringify(response.body).includes('correctAnswer"'), false);
});

test('initial loading costs no time and ready starts a single 60-second clock across retries', async () => {
  reset(); session.timerStartedAt = null; session.startedAt = new Date(Date.now() - 600000);
  const loaded = await call('get', '/sessions/:id', undefined, userId, { prepare: 'true' });
  assert.equal(loaded.body.session.expiresAt, null);
  assert.equal(loaded.body.session.status, 'active');
  assert.equal((await call('post', '/sessions/:id/answer', { questionId, answer: '4' })).statusCode, 409);
  const ready = await call('post', '/sessions/:id/ready', {});
  const started = session.timerStartedAt.getTime();
  assert.equal(new Date(ready.body.session.expiresAt).getTime() - started, 60000);
  assert.equal((await call('post', '/sessions/:id/ready', {})).body.session.expiresAt.getTime(), started + 60000);
  assert.equal(session.timerStartedAt.getTime(), started);
  const answer = await call('post', '/sessions/:id/answer', { questionId, answer: '4' });
  assert.equal(answer.body.session.currentScore, 10);
});

test('older portals without a ready acknowledgement can still load and answer during rollout', async () => {
  reset(); session.timerStartedAt = null;
  const loaded = await call('get', '/sessions/:id');
  assert.equal(new Date(loaded.body.session.expiresAt).getTime() - session.timerStartedAt.getTime(), 60000);
  assert.equal((await call('post', '/sessions/:id/answer', { questionId, answer: '4' })).statusCode, 200);
});

test('answer response reuses the loaded batch instead of fetching the next question again', async () => {
  reset();
  const answer = await call('post', '/sessions/:id/answer', { questionId, answer: '4' });
  assert.equal(nextCalls, 1);
  assert.equal(answer.body.session.question._id, pool[1].id);
});

test('sudden death stops on an incorrect answer and wager rejects invalid bets without writes', async () => {
  reset('sudden-death');
  const lost = await call('post', '/sessions/:id/answer', { questionId, answer: '3' });
  assert.equal(lost.body.session.status, 'lost');
  assert.equal(lost.body.session.question, null);
  reset('scholars-wager');
  const bad = await call('post', '/sessions/:id/answer', { questionId, answer: '4', wager: 16 });
  assert.equal(bad.statusCode, 400); assert.equal(used.length, 0);
  const good = await call('post', '/sessions/:id/answer', { questionId, answer: '4', wager: 15 });
  assert.equal(good.body.session.currentScore, 115);
});

test('invalid options are rejected, quit is terminal, and starting resumes active rounds', async () => {
  reset();
  assert.equal((await call('post', '/sessions/:id/answer', { questionId, answer: 'fake' })).statusCode, 400);
  const resumed = await call('post', '/start', { gameType: 'time-attack', questionSetId: subjectId });
  assert.equal(resumed.body.resumed, true);
  assert.equal(resumed.body.session.id, sessionId);
  const quit = await call('post', '/sessions/:id/quit', {});
  assert.equal(quit.body.session.status, 'quit');
  await call('post', '/sessions/:id/answer', { questionId, answer: '4' });
  assert.equal(histories.length, 0);
});

test('leaderboard includes the viewer outside the display limit and their weekly metrics', () => {
  const now = new Date('2026-09-29T12:00:00Z');
  const rows = Array.from({ length: 14 }, (_, i) => ({
    userId: `player-${i}`, gameType: 'sudden-death', currentScore: 140 - i * 10,
    status: 'completed', completedAt: now, questionsAnswered: 20, correctAnswers: 14 - i,
    duration: i === 13 ? null : 100, user: { name: `Scholar ${i}`, department: 'Sciences' },
  }));
  const board = buildLeaderboard(rows, 3, now, 'player-13');
  assert.equal(board.games['sudden-death'].length, 3);
  assert.equal(board.totalPlayers['sudden-death'], 14);
  assert.equal(board.totalPlayers.overall, 14);
  assert.equal(board.viewer.games['sudden-death'].rank, 14);
  assert.equal(board.viewer.overall.rank, 14);
  assert.equal(board.viewer.games['sudden-death'].averageSeconds, null);
  assert.equal(board.games['sudden-death'][0].accuracy, 70);
  assert.equal(board.games['sudden-death'][0].averageSeconds, 5);
  assert.equal(board.games['sudden-death'][0].department, 'Sciences');
  const unranked = buildLeaderboard([], 25, now, 'new-student');
  assert.equal(unranked.viewer.overall, null);
  assert.equal(unranked.viewer.games['time-attack'], null);
  assert.equal(unranked.totalPlayers.overall, 0);
});

test('Time Attack accepts answers after 30 seconds and stops at exactly 60 seconds', async () => {
  reset(); session.timerStartedAt = new Date(Date.now() - 59000);
  const accepted = await call('post', '/sessions/:id/answer', { questionId, answer: '4' });
  assert.equal(accepted.body.session.status, 'active');
  assert.equal(accepted.body.session.currentScore, 10);
  reset(); session.timerStartedAt = new Date(Date.now() - 60000);
  const ended = await call('post', '/sessions/:id/answer', { questionId, answer: '4' });
  assert.equal(ended.body.session.status, 'completed');
  assert.equal(histories.length, 0);
  assert.equal(session.duration, 60);
});

test('new and resumed wager rounds use a 500-point goal', async (t) => {
  reset('scholars-wager');
  t.mock.method(db.gameSession, 'findFirst', async () => null);
  const create = t.mock.method(db.gameSession, 'create', async ({ data }) => { session = { ...session, ...data }; return session; });
  assert.equal((await call('post', '/start', { gameType: 'scholars-wager', questionSetId: subjectId })).statusCode, 201);
  assert.equal(create.mock.calls[0].arguments[0].data.goalScore, 500);
  session.goalScore = 1000;
  const resumed = await call('get', '/sessions/:id');
  assert.equal(resumed.body.session.goalScore, 500);
  session.goalScore = 1000; session.currentScore = 500;
  const won = await call('get', '/sessions/:id');
  assert.equal(won.body.session.status, 'won');
  assert.equal(won.body.session.question, null);
});

test('a wager round ends as soon as its score reaches 500', async () => {
  reset('scholars-wager'); session.currentScore = 485;
  const won = await call('post', '/sessions/:id/answer', { questionId, answer: '4', wager: 15 });
  assert.equal(won.body.session.currentScore, 500);
  assert.equal(won.body.session.status, 'won');
  assert.equal(histories[0].wager, 15);
  assert.equal(won.body.session.question, null);
});

test('leaderboard combines accuracy and timing across attempts and breaks ties by the total achievement time', () => {
  const now = new Date('2026-09-29T12:00:00Z');
  const round = (extra) => ({ userId: 'A', user: { name: 'A' }, gameType: 'time-attack', status: 'completed',
    completedAt: now, currentScore: 20, questionsAnswered: 2, correctAnswers: 2, duration: 4, ...extra });
  const rows = [round({}), round({ currentScore: 10, questionsAnswered: 3, correctAnswers: 1, duration: 12 }),
    round({ userId: 'B', user: { name: 'B' }, currentScore: 30, completedAt: new Date(now - 1) }),
    round({ userId: 'C', user: { name: 'C' }, currentScore: 0, status: 'lost' })];
  const board = buildLeaderboard(rows, 1, now, 'A');
  assert.equal(board.games['time-attack'][0].userId, 'B');
  assert.equal(board.viewer.games['time-attack'].rank, 2);
  assert.equal(board.viewer.games['time-attack'].attempts, 2);
  assert.equal(board.viewer.games['time-attack'].correctAnswers, 3);
  assert.equal(board.viewer.games['time-attack'].questionsAnswered, 5);
  assert.equal(board.viewer.games['time-attack'].accuracy, 60);
  assert.equal(board.viewer.games['time-attack'].averageSeconds, 3.2);
  assert.equal(board.totalPlayers.overall, 3);
  assert.deepEqual(buildLeaderboard([...rows].reverse(), 1, now, 'A'), board);
});

test('leaderboard reads every eligible attempt and expires abandoned rounds after 60 seconds', async (t) => {
  const expires = t.mock.method(db, '$executeRaw', async () => 0);
  const completedAt = new Date();
  const totals = [{ userId, user: { name: 'Scholar' }, gameType: 'time-attack', attempts: 2,
    currentScore: 30, completedAt, status: 'completed', questionsAnswered: 4, correctAnswers: 2, duration: 120 }];
  const read = t.mock.method(db, '$queryRaw', async () => totals);
  const response = await call('get', '/leaderboard', undefined, userId, { limit: '1' });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.viewer.overall.totalScore, 30);
  assert.equal(response.body.viewer.overall.attempts, 2);
  assert.match(read.mock.calls[0].arguments[0].sql, /sum\(s.current_score\)/);
  assert.match(read.mock.calls[0].arguments[0].sql, /GROUP BY s.user_id, s.game_type/);
  assert.match(read.mock.calls[0].arguments[0].sql, /s.status IN \('won', 'lost', 'completed'\)/);
  assert.deepEqual(expires.mock.calls[0].arguments.slice(1), [60, 60, 60]);
});

test('game reads return at most six playable questions even with a large queue and skip archived entries', async () => {
  reset();
  session.questionOrder = [...Array.from({ length: 1000 }, (_, i) => `deleted-${i}`), ...pool.map(q => q.id)];
  const response = await call('get', '/sessions/:id');
  assert.equal(response.body.session.question._id, questionId);
  assert.match(reads.find(sql => sql.includes('WITH ORDINALITY')), /LIMIT 6/);
  assert.equal(JSON.stringify(response.body).includes('deleted-'), false);
  await call('post', '/sessions/:id/answer', { questionId, answer: '4' });
  assert.deepEqual(session.questionOrder, [pool[1].id]);
});

test('database weekly totals preserve rankings, attempt counts, timing and accuracy from individual attempts', () => {
  const now = new Date('2026-09-29T12:00:00Z');
  const earlier = new Date(now - 1000);
  const round = extra => ({ userId: 'A', user: { name: 'A' }, gameType: 'time-attack', status: 'completed',
    completedAt: now, currentScore: 10, questionsAnswered: 2, correctAnswers: 1, duration: 60, ...extra });
  const raw = [round({ completedAt: earlier }), round({ currentScore: 20, questionsAnswered: 3, duration: 30 }),
    round({ gameType: 'sudden-death', currentScore: 50, duration: null }),
    round({ userId: 'B', user: { name: 'B' }, currentScore: 40 }),
    round({ userId: 'C', user: { name: 'C' }, gameType: 'scholars-wager', currentScore: 0, status: 'lost' })];
  const grouped = [round({ currentScore: 30, questionsAnswered: 5, correctAnswers: 2, duration: 90, attempts: 2 }),
    ...raw.slice(2).map(row => ({ ...row, attempts: 1 }))];
  assert.deepEqual(buildLeaderboard(grouped, 1, now, 'A'), buildLeaderboard(raw, 1, now, 'A'));
});

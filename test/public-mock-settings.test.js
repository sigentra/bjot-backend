const test = require('node:test');
const assert = require('node:assert/strict');
const { orderedQuestions } = require('../utils/question-order');
const { deviceHeaders, headersForDevice } = require('./helpers/public-device');
const { requirePublicMockDevice } = require('../utils/public-mock-device');
const { transactionLocks } = require('./helpers/transaction-locks');

const uuid = (n) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
let quiz;
let sessions;
let attempts;
let grades;
let sequence;
let locks;
const hydrated = (session) => session && ({ ...session, quiz, attempt: attempts.find((attempt) => attempt.sessionId === session.id) || null });
function matchesSession(session, where) {
  const hasAttempt = attempts.some((attempt) => attempt.sessionId === session.id);
  return (!where.quizId || session.quizId === where.quizId) && (!where.email || session.email === where.email) &&
    (!where.deviceHash || session.deviceHash === where.deviceHash) && (!where.OR || where.OR.some((filter) => matchesSession(session, filter))) &&
    (!where.attempt || ('isNot' in where.attempt ? hasAttempt : !hasAttempt));
}
const db = {
  quiz: { findMany: async () => [quiz], findUnique: async ({ include }) => {
    assert.equal(include.questionSets.include.questions.include.originalQuestion.select.topic.select.name, true);
    return quiz;
  } },
  questionSet: { count: async () => 4, findMany: async () => quiz.questionSets.map((set) => ({ id: set.questionSetId, title: set.title })) },
  publicMockSession: {
    findFirst: async ({ where }) => hydrated(sessions.findLast((session) => matchesSession(session, where))),
    findUnique: async ({ where }) => hydrated(sessions.find((session) => session.id === where.id)),
    create: async ({ data }) => {
      const session = { id: uuid(sequence++), createdAt: new Date(), ...data };
      sessions.push(session);
      return session;
    },
    update: async ({ where, data }) => Object.assign(sessions.find((session) => session.id === where.id), data),
  },
  publicMockAttempt: { findUnique: async ({ where }) => {
    const attempt = attempts.find((item) => item.id === where.id);
    return attempt && { ...attempt, session: sessions.find((item) => item.id === attempt.sessionId) };
  }, create: async ({ data }) => {
    assert(!attempts.some((attempt) => attempt.sessionId === data.sessionId), 'one attempt per session');
    const attempt = { id: uuid(sequence++), ...data };
    attempts.push(attempt);
    return attempt;
  } },
  publicMockGrade: { upsert: async ({ create }) => {
    let grade = grades.find((grade) => grade.quizId === create.quizId && grade.email === create.email);
    if (!grade) { grade = create; grades.push(grade); }
    return grade;
  } },
  $queryRaw: async (parts, id) => {
    if (parts.join('').includes('pg_advisory_xact_lock')) { assert.equal(typeof id, 'bigint'); return []; }
    assert.match(parts.join(''), /FROM quizzes[\s\S]*FOR SHARE/); assert.equal(id, quiz.id); locks++;
  },
};
db.$transaction = transactionLocks(db, (options) => {
  assert.equal(options.maxWait, 10_000);
  assert.equal(options.timeout, 20_000);
}).transaction;
const databasePath = require.resolve('../utils/database');
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: db };
const router = require('../routes/public-exams');
const legacyRouter = require('../routes/public');

test.beforeEach(() => {
  quiz = { id: uuid(1), title: 'Public mock', isActive: true, isOpenQuiz: true, examType: 'multi-subject',
    multipleAttempts: false, looseFocus: false, viewResults: true, viewAnswer: true,
    durationHours: 2, durationMinutes: 0, durationSeconds: 0,
    questionSets: Array.from({ length: 4 }, (_, s) => ({ questionSetId: uuid(10 + s), title: `Subject ${s}`, orderNum: s + 1, totalPoints: 24,
      questions: Array.from({ length: 12 }, (_, q) => ({ id: uuid(100 + s * 12 + q), type: 'multiple-choice',
        question: `Question ${q}`, orderNum: q + 1, points: 2, options: ['Wrong', 'Right'], correctAnswer: 'B',
        passage: 'Passage', diagram: '/diagram.png', diagramAlt: 'Diagram description' })),
    })),
  };
  sessions = []; attempts = []; grades = []; sequence = 1000; locks = 0;
});

async function call(target, method, path, body, params = {}, headers = deviceHeaders()) {
  const route = target.stack.find((layer) => layer.route?.path === path && layer.route.methods[method]).route;
  const res = { statusCode: 200, cookies: [], cookie(...cookie) { this.cookies.push(cookie); return this; },
    status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await route.stack.at(-1).handle({ body, params, headers }, res);
  return res;
}
const start = (email = 'Student@Example.com', ids = quiz.questionSets.map((set) => set.questionSetId), headers = deviceHeaders(email.trim().toLowerCase())) => call(router, 'post', '/mock/sessions', {
  name: 'Student', email, quizId: quiz.id, questionSetIds: ids,
}, {}, headers);
const submit = (id, answers = [], headers = headersForDevice(sessions.find((session) => session.id === id)?.deviceHash)) => call(router, 'post', '/mock/sessions/:id/submit', { answers }, { id }, headers);
const legacySubmit = (email = 'student@example.com', headers = deviceHeaders(email.trim().toLowerCase())) => call(legacyRouter, 'post', '/:quizId/submit', {
  name: 'Student', email, questionSetCombination: quiz.questionSets.map((set) => set.questionSetId), answers: [],
}, { quizId: quiz.id }, headers);

test('legacy public availability lists metadata without downloading paper contents', async (t) => {
  const read = t.mock.method(db.quiz, 'findMany', async () => [{ ...quiz,
    questionSets: quiz.questionSets.map(({ questions, ...set }) => ({ ...set, _count: { questions: questions.length } })),
  }]);
  const listed = await call(legacyRouter, 'post', '/available', { questionSetCombination: quiz.questionSets.map(set => set.questionSetId) });
  assert.equal(listed.body.count, 1);
  assert.equal(listed.body.quizzes[0].totalPoints, 96);
  assert.equal(read.mock.calls[0].arguments[0].select.questionSets.select.questions, undefined);
});

test('listing and session responses preserve admin settings and session calculator availability in either state', async () => {
  for (const enabled of [false, true]) {
    quiz.multipleAttempts = enabled;
    quiz.looseFocus = enabled;
    quiz.displayCalculator = enabled;
    quiz.instructions = 'Read every passage before answering.';
    const listed = await call(router, 'get', '/question-sets');
    assert.equal(listed.body.mocks[0].multipleAttempts, enabled);
    assert.equal(listed.body.mocks[0].looseFocus, enabled);
    assert.equal(listed.body.mocks[0].displayCalculator, enabled);
    assert.equal(listed.body.mocks[0].instructions, quiz.instructions);
    const started = await start();
    assert.equal(started.body.session.multipleAttempts, enabled);
    assert.equal(started.body.session.looseFocus, enabled);
    assert.equal(started.body.session.displayCalculator, enabled);
  }
});

test('mock results include weighted subject scores, unanswered subjects, and stable server elapsed time on retries', async () => {
  const ids = quiz.questionSets.map((set) => set.questionSetId).reverse();
  const first = (await start('student@example.com', ids)).body.session;
  sessions[0].createdAt = new Date(Date.now() - 125_000);
  const answers = quiz.questionSets[0].questions.slice(0, 3).map((question) => ({ questionId: question.id, answer: 'Right' }));
  const response = await submit(first.id, answers);
  assert.equal(response.statusCode, 200);
  const result = response.body.attempt;
  assert.equal(result.score, 6);
  assert.equal(result.totalPoints, 96);
  assert.equal(result.timeTaken, 125);
  assert.equal(result.scoreOutOf400, 25);
  assert.deepEqual(result.subjectScores.map((set) => set.scoreOutOf100), [0, 0, 0, 25]);
  assert.deepEqual(result.subjectScores.map((set) => set.subjectId), ids);
  assert.deepEqual(result.subjectScores.map((set) => [set.score, set.totalPoints, set.percentage]),
    [[0, 24, 0], [0, 24, 0], [0, 24, 0], [6, 24, 25]]);
  assert.deepEqual((await submit(first.id, [])).body.attempt, result);
});

test('public mock scores weight subjects equally despite different question counts', async () => {
  for (const set of quiz.questionSets.slice(1)) set.questions = set.questions.slice(0, 6);
  const first = (await start()).body.session;
  const answers = quiz.questionSets[0].questions.map((question) => ({ questionId: question.id, answer: 'Right' }));
  const response = await submit(first.id, answers);
  assert.equal(response.body.attempt.scoreOutOf400, 100);
  assert.equal(response.body.gradedResult.scoreOutOf400, 100);
  assert.deepEqual(response.body.attempt.subjectScores.map((set) => set.scoreOutOf100), [100, 0, 0, 0]);
});

test('mock elapsed time is capped at the exam time limit', async () => {
  const first = (await start()).body.session;
  sessions[0].createdAt = new Date(Date.now() - 8000_000);
  assert.equal((await submit(first.id)).body.attempt.timeTaken, 7200);
});

test('single-attempt public mocks reject normalized-email retakes through both APIs until admin enables them', async () => {
  const first = (await start()).body.session;
  assert.equal((await submit(first.id)).statusCode, 200);
  for (const response of [await start('  STUDENT@example.com '), await legacySubmit(' STUDENT@example.com ')]) {
    assert.equal(response.statusCode, 403);
    assert.match(response.body.message, /Retakes are disabled/);
  }
  assert.equal(sessions.length, 1);
  assert.equal(attempts.length, 1);
  assert.equal((await start('another@example.com')).statusCode, 201);
  quiz.multipleAttempts = true;
  const second = (await start()).body.session;
  assert.notEqual(second.id, first.id);
  assert.equal((await submit(second.id)).body.countsForGrade, false);
  assert.equal((await legacySubmit()).statusCode, 200);
  assert.equal(grades.filter((grade) => grade.email === 'student@example.com').length, 1);
});

test('a legacy completed result also blocks a new session and another legacy submission', async () => {
  assert.equal((await legacySubmit()).statusCode, 200);
  assert.equal((await start()).statusCode, 403);
  assert.equal((await legacySubmit()).statusCode, 403);
  assert.equal(attempts.length, 1);
});

test('concurrent starts resume one session with the original subjects, timer, and shuffled question order', async () => {
  const ids = quiz.questionSets.map((set) => set.questionSetId).reverse();
  const [a, b] = await Promise.all([start('student@example.com', ids), start()]);
  assert.equal(sessions.length, 1);
  assert.equal(a.body.session.id, b.body.session.id);
  assert.deepEqual(a.body.session.questionSetIds, ids);
  assert.deepEqual(a.body.session.questionsBySet, b.body.session.questionsBySet);
  sessions[0].createdAt = new Date(Date.now() - 126_000);
  const resumed = (await start()).body.session;
  assert.ok(resumed.remainingSeconds >= 7073 && resumed.remainingSeconds <= 7074);
  assert.deepEqual(resumed.questionsBySet, a.body.session.questionsBySet);
  assert.deepEqual(resumed.questionSetIds, ids);
  sessions[0].createdAt = new Date(Date.now() - 8_000_000);
  assert.equal((await start()).body.session.remainingSeconds, 0);
});

test('duplicate submissions stay idempotent and pre-existing sessions cannot bypass a disabled retake setting', async () => {
  const first = (await start()).body.session;
  // Such sessions could exist from the old flow or an administrator changing settings.
  const spare = { ...sessions[0], id: uuid(sequence++) };
  sessions.push(spare);
  const [a, b] = await Promise.all([submit(first.id), submit(first.id)]);
  assert.equal(a.statusCode, 200);
  assert.deepEqual(a.body, b.body);
  assert.equal(attempts.length, 1);
  assert.equal((await submit(spare.id)).statusCode, 403);
  assert.equal(attempts.length, 1);
  assert.ok(locks >= 4, 'all starts and submissions use the quiz lock');
});

test('students receive different stable permutations with sequential numbering and grading follows question IDs', async () => {
  const original = structuredClone(quiz.questionSets);
  const first = (await start()).body.session;
  const second = (await start('other@example.com')).body.session;
  const answers = [];
  for (const source of quiz.questionSets) {
    const a = first.questionsBySet[source.questionSetId];
    const b = second.questionsBySet[source.questionSetId];
    const ids = (questions) => questions.map((q) => q._id);
    assert.notDeepEqual(ids(a), ids(b));
    assert.notDeepEqual(ids(a), source.questions.map((q) => q.id));
    assert.deepEqual([...ids(a)].sort(), source.questions.map((q) => q.id).sort());
    assert.deepEqual(a.map((q) => q.order), a.map((_, i) => i + 1));
    assert(a.every((q) => !('correctAnswer' in q) && q.passage === 'Passage' && q.diagram === '/diagram.png'));
    answers.push(...a.map((q) => ({ questionId: q._id, answer: 'Right' })));
  }
  const result = await submit(first.id, answers);
  assert.equal(result.body.attempt.percentage, 100);
  assert.deepEqual(result.body.review.map((q) => q.questionId), Object.values(first.questionsBySet).flat().map((q) => q._id));
  assert.deepEqual(quiz.questionSets, original);
  quiz.multipleAttempts = true;
  const retake = (await start()).body.session;
  assert.notDeepEqual(retake.questionsBySet, first.questionsBySet);
});

test('public English mocks start with comprehension, resume the same shuffle, and grade by question ID', async () => {
  const english = quiz.questionSets[0];
  english.title = 'Use of English';
  for (const question of english.questions) question.originalQuestion = { topic: { name: 'Grammar' } };
  for (const index of [4, 9]) english.questions[index].originalQuestion.topic.name = 'Comprehension';
  english.questions[9].passage = '';
  const original = structuredClone(english);
  const prefix = [english.questions[4].id, english.questions[9].id];
  const first = (await start()).body.session;
  const delivered = first.questionsBySet[english.questionSetId];
  assert.deepEqual(delivered.slice(0, 2).map((q) => q._id), prefix);
  assert.notDeepEqual(delivered.slice(2).map((q) => q._id), english.questions.filter((q) => !prefix.includes(q.id)).map((q) => q.id));
  assert.deepEqual((await start()).body.session.questionsBySet, first.questionsBySet);
  assert.deepEqual(delivered.map((q) => q.order), english.questions.map((_, i) => i + 1));
  assert(delivered.every((q) => !('correctAnswer' in q) && !('originalQuestion' in q)));
  const other = (await start('other@example.com')).body.session.questionsBySet[english.questionSetId];
  assert.deepEqual(other.slice(0, 2), delivered.slice(0, 2));
  assert.notDeepEqual(other.slice(2), delivered.slice(2));
  const answers = Object.values(first.questionsBySet).flat().map((q) => ({ questionId: q._id, answer: 'Right' }));
  const result = await submit(first.id, answers);
  assert.equal(result.body.attempt.percentage, 100);
  assert.deepEqual(result.body.review.map((q) => q.questionId), answers.map((answer) => answer.questionId));
  assert.deepEqual(english, original);

  const legacy = await call(legacyRouter, 'get', '/:quizId/question-set/:order', undefined, { quizId: quiz.id, order: '1' });
  const legacyQuestions = legacy.body.questionSet.questions;
  assert.deepEqual(legacyQuestions.slice(0, 2).map((q) => q._id), prefix);
  assert.deepEqual(legacyQuestions.map((q) => q.order), english.questions.map((_, i) => i + 1));
  assert.deepEqual((await call(legacyRouter, 'get', '/:quizId/question-set/:order', undefined, { quizId: quiz.id, order: '1' })).body, legacy.body);
});

test('question permutations depend on the attempt and do not mutate or drop any questions', () => {
  const questions = quiz.questionSets[0].questions;
  const first = orderedQuestions(questions, 'student-one-attempt-one');
  assert.deepEqual(first, orderedQuestions([...questions].reverse(), 'student-one-attempt-one'));
  assert.notDeepEqual(first, orderedQuestions(questions, 'student-two-attempt-one'));
  assert.notDeepEqual(first, orderedQuestions(questions, 'student-one-attempt-two'));
  assert.equal(new Set(first.map((q) => q.id)).size, questions.length);
  assert.deepEqual(orderedQuestions([], 'empty'), []);
  assert.deepEqual(orderedQuestions([questions[0]], 'single'), [questions[0]]);
});

test('changing email on a completed device is blocked through both public APIs, but another device and email may take it', async () => {
  const browser = deviceHeaders('shared-device');
  const first = (await start('first@example.com', undefined, browser)).body.session;
  assert.equal((await submit(first.id, [], browser)).statusCode, 200);
  for (const blocked of [await start('second@example.com', undefined, browser), await legacySubmit('third@example.com', browser)]) {
    assert.equal(blocked.statusCode, 403);
    assert.match(blocked.body.message, /This device has already completed/);
  }
  assert.equal(sessions.length, 1);
  assert.equal(attempts.length, 1);
  assert.equal((await start('first@example.com', undefined, deviceHeaders('other-device'))).statusCode, 403, 'email limit still applies across devices');
  assert.equal((await start('new@example.com', undefined, deviceHeaders('other-device'))).statusCode, 201);
  quiz.multipleAttempts = true;
  const permitted = await start('second@example.com', undefined, browser);
  assert.equal(permitted.statusCode, 201, 'admin can still enable public retakes');
  assert.equal((await submit(permitted.body.session.id, [], browser)).statusCode, 200);
});

test('a legacy attempt reserves its device against later submissions and modern starts with different emails', async () => {
  const browser = deviceHeaders('legacy-device');
  assert.equal((await legacySubmit('legacy@example.com', browser)).statusCode, 200);
  assert.equal((await legacySubmit('changed@example.com', browser)).statusCode, 403);
  assert.equal((await start('changed@example.com', undefined, browser)).statusCode, 403);
  assert.equal(attempts.length, 1);
});

test('another browser cannot resume, submit or replay an attempt bound to the starting browser', async () => {
  const owner = deviceHeaders('owner-device');
  const other = deviceHeaders('intruder-device');
  const first = (await start('owner@example.com', undefined, owner)).body.session;
  assert.equal((await start('owner@example.com', undefined, other)).statusCode, 403);
  assert.equal((await submit(first.id, [], other)).statusCode, 403);
  assert.equal(attempts.length, 0);
  assert.equal((await submit(first.id, [], owner)).statusCode, 200);
  assert.equal((await submit(first.id, [], owner)).statusCode, 200, 'owner retry remains idempotent');
  assert.equal((await submit(first.id, [], other)).statusCode, 403);
});

test('concurrent starts with different emails cannot reserve two attempts on the same device', async () => {
  const browser = deviceHeaders('concurrent-device');
  const emails = ['first@example.com', 'second@example.com'];
  const responses = await Promise.all(emails.map((email) => start(email, undefined, browser)));
  assert.deepEqual(responses.map((response) => response.statusCode).sort(), [201, 403]);
  const winner = responses.findIndex((response) => response.statusCode === 201);
  assert.equal(sessions.length, 1);
  assert.match(responses[1 - winner].body.message, /unfinished attempt/);
  assert.equal((await start(emails[winner], undefined, browser)).body.session.id, responses[winner].body.session.id);
  const spare = { ...sessions[0], id: uuid(sequence++), email: 'preexisting@example.com' };
  sessions.push(spare);
  const submitted = await Promise.all([submit(sessions[0].id, [], browser), submit(spare.id, [], browser)]);
  assert.deepEqual(submitted.map((response) => response.statusCode).sort(), [200, 403]);
  assert.equal(attempts.length, 1);
});

test('device limits apply to each mock separately', async () => {
  const browser = deviceHeaders('multiple-mocks');
  const first = (await start('student@example.com', undefined, browser)).body.session;
  await submit(first.id, [], browser);
  quiz = { ...quiz, id: uuid(2) };
  assert.equal((await start('student@example.com', undefined, browser)).statusCode, 201);
});

test('old sessions bind when resumed or submitted without changing their paper or result', async () => {
  const browser = deviceHeaders('migration-browser');
  const old = { id: uuid(sequence++), quizId: quiz.id, email: 'old@example.com', name: 'Student', deviceHash: null,
    selectedQuestionSetIds: quiz.questionSets.map((set) => set.questionSetId), createdAt: new Date() };
  sessions.push(old);
  const resumed = await start('old@example.com', undefined, browser);
  assert.equal(resumed.body.session.id, old.id);
  assert.equal(old.deviceHash, requirePublicMockDevice({ headers: browser }));
  await submit(old.id, [], browser);
  old.deviceHash = null; // A historical completed result from before this rollout.
  const replay = await submit(old.id, [], browser);
  assert.equal(replay.statusCode, 200);
  assert.equal(attempts.length, 1);
  assert.equal(old.deviceHash, requirePublicMockDevice({ headers: browser }));
  assert.equal((await start('another@example.com', undefined, browser)).statusCode, 403);
});

test('missing device cookies cannot bypass enforcement, and the listing bootstraps a signed cookie', async () => {
  const browser = deviceHeaders('cookie-check');
  assert.equal((await start('student@example.com', undefined, {})).statusCode, 428);
  assert.equal((await legacySubmit('student@example.com', {})).statusCode, 428);
  const first = (await start('student@example.com', undefined, browser)).body.session;
  assert.equal((await submit(first.id, [], {})).statusCode, 428);
  assert.equal(attempts.length, 0);
  const registered = await call(router, 'get', '/question-sets', undefined, {}, {});
  assert.equal(registered.statusCode, 200);
  assert.equal(registered.cookies[0][0], 'bjot_public_mock_device');
});

test('transaction expiry and pool contention return a retryable error on every public write route', async () => {
  const first = (await start()).body.session;
  const originalTransaction = db.$transaction;
  try {
    for (const code of ['P2028', 'P2024', 'P2034']) {
      db.$transaction = async () => { throw Object.assign(new Error('Internal database details'), { code }); };
      for (const response of [await start(), await submit(first.id), await legacySubmit()]) {
        assert.equal(response.statusCode, 503);
        assert.equal(response.body.message, 'The exam service is busy. Please try again.');
      }
    }
  } finally { db.$transaction = originalTransaction; }
  assert.equal(attempts.length, 0);
  assert.equal((await submit(first.id)).statusCode, 200, 'the same attempt can be retried safely');
});

test('known exam IDs avoid listing every paper, and question formatting/review runs after commit', async () => {
  const originalTransaction = db.$transaction;
  const originalFindMany = db.quiz.findMany;
  let transactionActive = false;
  db.quiz.findMany = () => assert.fail('starting a chosen exam must not load every public paper');
  db.$transaction = async (run, options) => {
    transactionActive = true;
    try { return await originalTransaction(run, options); }
    finally { transactionActive = false; }
  };
  const question = quiz.questionSets[0].questions[0];
  Object.defineProperty(question, 'options', { configurable: true, get() { assert.equal(transactionActive, false, 'question delivery happens outside the transaction'); return ['Wrong', 'Right']; } });
  let first;
  try { first = (await start()).body.session; }
  finally { db.quiz.findMany = originalFindMany; delete question.options; question.options = ['Wrong', 'Right']; }
  Object.defineProperty(question, 'metadata', { get() { assert.equal(transactionActive, false, 'review formatting happens outside the transaction'); return { explanation: 'Explanation' }; } });
  try { assert.equal((await submit(first.id)).statusCode, 200); }
  finally { db.$transaction = originalTransaction; }
});

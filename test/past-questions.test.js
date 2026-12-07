const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { parseQuestionCsv, grade, publicQuestion, withoutReferences } = require('../utils/past-questions');

const uuid = (n) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const studentId = uuid(9000);
const subjectIds = [1, 2, 3, 4].map(uuid);
const subjects = ['Use of English', 'Physics', 'Mathematics', 'Literature in English'].map((title, index) => ({ id: subjectIds[index], title }));
const makePaper = (year, index) => ({ id: uuid(year * 10 + index), sourceExam: 'JAMB', year,
  subjectId: subjectIds[index], subjectTitle: subjects[index].title, version: 1, isPublished: true,
  questionCount: 2, durationSeconds: 7200,
  questions: [0, 1].map((number) => ({ id: uuid(year * 100 + index * 2 + number), orderNum: number + 1,
    question: `Fictional ${year} ${index} ${number}`, passage: '', options: ['Wrong', 'Right'],
    correctAnswer: 'Right', explanation: 'Example explanation', mediaUrl: null, mediaAlt: '' })) });
const papers = subjects.map((_, index) => makePaper(2024, index));
papers.push(makePaper(2025, 0));
let attempt;
let writes;
let authenticatedStudent;
process.env.JWT_SECRET = 'jamb-practice-tests-only';
const database = {
  quizTaker: { findUnique: async ({ where }) => authenticatedStudent?.id === where.id ? authenticatedStudent : null },
  questionSet: { findMany: async ({ where }) => subjects.filter((subject) => !where?.id || where.id.in.includes(subject.id)) },
  pastPaper: { findMany: async ({ where }) => papers.filter((paper) => (!where.year || paper.year === where.year) &&
    (!where.subjectId || where.subjectId.in.includes(paper.subjectId)) && paper.isPublished) },
  pastAttempt: {
    findMany: async () => attempt && !attempt.submittedAt ? [attempt] : [],
    create: async ({ data }) => { attempt = { id: uuid(9999), ...data, answers: {}, score: null,
      startedAt: new Date(), submittedAt: null }; return attempt; },
    findFirst: async ({ where }) => attempt?.id === where.id && attempt?.quizTakerId === where.quizTakerId ? attempt : null,
    findUnique: async ({ where }) => attempt?.id === where.id ? attempt : null,
    update: async ({ data }) => { writes++; attempt = { ...attempt, ...data }; return attempt; },
  },
  $queryRaw: async (_parts, id, owner) => attempt?.id === id && attempt?.quizTakerId === owner ? [{ id }] : [],
  $transaction: async (callback) => callback(database),
};
const databasePath = require.resolve('../utils/database');
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: database };
const router = require('../routes/past-questions');
const { requirePro } = require('../utils/subscriptions');
const { verifyAdmin, verifyQuizTaker } = require('../middleware/auth');

test.beforeEach(() => { attempt = null; writes = 0; authenticatedStudent = { id: studentId, accountType: 'premium', isActive: true,
  subscriptionLevel: 'pro', subscriptionExpiresAt: new Date(Date.now() + 86400_000) }; });
async function call(method, path, body = {}, params = {}, owner = studentId, accountType = 'premium') {
  const layer = router.stack.find((item) => item.route?.path === path && item.route.methods[method]);
  const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await layer.route.stack.at(-1).handle({ body, params, quizTaker: { id: owner, accountType } }, response);
  return response;
}
const start = (year = 2024) => call('post', '/attempts', { year, subjectIds });

async function authenticatedCall(method, path, body = {}, params = {}, signedIn = true) {
  const layer = router.stack.find((item) => item.route?.path === path && item.route.methods[method]);
  const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  const token = signedIn ? jwt.sign({ id: studentId, role: 'quiztaker' }, process.env.JWT_SECRET) : null;
  const request = { body, params, header: (name) => name === 'Authorization' && token ? `Bearer ${token}` : undefined };
  for (const handler of layer.route.stack) {
    let next = false;
    await handler.handle(request, response, () => { next = true; });
    if (!next) break;
  }
  return response;
}

test('CSV import validates every row, answer text, and duplicate questions', () => {
  const header = 'Passage,Question,Option A,Option B,Option C,Option D,Option E,Correct Answer,Explanation';
  const row = ',Fictional question,Wrong,Right,,,,"B — Right",Invented explanation';
  const parsed = parseQuestionCsv(Buffer.from(`${header}\n${row}\n${row}\n,Other question,Wrong,Right,,,,"B — Mismatch",`));
  assert.equal(parsed.questions.length, 3);
  assert(parsed.errors.some((item) => item.row === 3 && item.message.includes('Duplicate')));
  assert(parsed.errors.some((item) => item.row === 4 && item.message.includes('does not match')));
  assert.equal(parseQuestionCsv(Buffer.from(`${header}\n${row}`)).errors.length, 0);
});

test('student questions and corrections omit pasted references while retaining diagrams, content and stored sources', () => {
  const question = { ...papers[0].questions[0],
    question: 'From the diagram above, find the area of triangle PQR | [Source diagram](https://myschool.ng/storage/classroom/triangle.png)',
    passage: 'Use the diagram.\nSource: https://example.com/geometry',
    explanation: 'Area = ½ × base × height.\n\nREF:https://en.wikipedia.org/wiki/Triangle',
    mediaUrl: 'https://myschool.ng/storage/classroom/triangle.png', mediaAlt: 'Triangle PQR',
  };
  const original = structuredClone(question);
  const shown = publicQuestion(question);
  assert.equal(shown.question, 'From the diagram above, find the area of triangle PQR');
  assert.equal(shown.passage, 'Use the diagram.');
  assert.equal(shown.diagram, question.mediaUrl);
  assert.equal(shown.diagramAlt, 'Triangle PQR');
  const marked = grade([question], { [question.id]: 'Right' });
  assert.equal(marked.score, 1);
  assert.equal(marked.review[0].question, shown.question);
  assert.equal(marked.review[0].explanation, 'Area = ½ × base × height.');
  assert.deepEqual(question, original);
  assert.equal(withoutReferences('Read [the passage](https://example.com/passage) then answer.'), 'Read the passage then answer.');
  assert.equal(withoutReferences('x = (a + b) / 2\nReference: www.example.com/source'), 'x = (a + b) / 2');
  assert.equal(withoutReferences('Reference:https://example.com/source'), '');
  assert.equal(withoutReferences('|x| + |y| = 4'), '|x| + |y| = 4');
  assert.equal(withoutReferences('Read this (https://example.com/source)'), 'Read this');
});

test('student and admin routes keep their separate authorization guards', () => {
  const student = router.stack.find((item) => item.route?.path === '/availability');
  assert.equal(student.route.stack[0].handle, verifyQuizTaker);
  for (const layer of router.stack.filter((item) => item.route && !item.route.path.startsWith('/admin'))) {
    assert.equal(layer.route.stack[1].handle, requirePro);
    assert.equal(layer.route.stack.length, 3, 'authorized students reach practice without a maintenance blocker');
  }
  assert(router.stack.some((item) => item.handle === verifyAdmin));
});

test('start uses only the selected year and saves exact IDs without exposing answers', async () => {
  const response = await start();
  assert.equal(response.statusCode, 201);
  assert.equal(attempt.year, 2024);
  assert.equal(attempt.questionSnapshot.length, 8);
  assert(attempt.questionSnapshot.every((question) => question.question.includes('2024')));
  assert.deepEqual(attempt.paperSnapshot.map((paper) => paper.subjectId), subjectIds);
  assert.equal('correctAnswer' in response.body.attempt.questionsBySet[subjectIds[0]][0], false);
  assert.equal((await start(2025)).statusCode, 409);
});

test('regular, Lite, expired Pro and legacy premium accounts cannot access past papers', () => {
  for (const student of [
    { accountType: 'regular' }, { accountType: 'premium' },
    { accountType: 'premium', subscriptionLevel: 'lite' },
    { accountType: 'premium', subscriptionLevel: 'pro', subscriptionExpiresAt: new Date(0) },
  ]) {
    const res = { status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; } };
    let called = false;
    requirePro({ quizTaker: student }, res, () => { called = true; });
    assert.equal(called, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'PRO_REQUIRED');
  }
});

test('attempt ownership is enforced on resume and submission', async () => {
  await start();
  const other = uuid(1234);
  assert.equal((await call('get', '/attempts/:id', {}, { id: attempt.id }, other)).statusCode, 404);
  assert.equal((await call('post', '/attempts/:id/submit', {}, { id: attempt.id }, other)).statusCode, 404);
  assert.equal(writes, 0);
});

test('saved answers survive resume, grade on the server, and duplicate submit is idempotent', async () => {
  await start();
  const questionId = attempt.questionSnapshot[0].id;
  const saved = await call('patch', '/attempts/:id/answers', { answers: { [questionId]: 'Right' } }, { id: attempt.id });
  assert.equal(saved.statusCode, 200);
  const resumed = await call('get', '/attempts/:id', {}, { id: attempt.id });
  assert.equal(resumed.body.attempt.answers[questionId], 'Right');
  const first = await call('post', '/attempts/:id/submit', {}, { id: attempt.id });
  assert.equal(first.body.result.score, 1);
  assert.equal(first.body.result.totalPoints, 8);
  assert.equal(first.body.result.review[0].correctAnswer, 'Right');
  assert.equal(first.body.result.scoreOutOf400, 50);
  assert.deepEqual(first.body.result.subjectScores.map((set) => set.scoreOutOf100), [50, 0, 0, 0]);
  assert.deepEqual(first.body.result.subjectScores.map(({ subjectId, subjectTitle, score, totalPoints, percentage }) =>
    ({ subjectId, subjectTitle, score, totalPoints, percentage })), subjects.map((subject, index) =>
    ({ subjectId: subject.id, subjectTitle: subject.title, score: index === 0 ? 1 : 0, totalPoints: 2, percentage: index === 0 ? 50 : 0 })));
  const count = writes;
  const second = await call('post', '/attempts/:id/submit', { answers: { [questionId]: 'Wrong' } }, { id: attempt.id });
  assert.equal(writes, count);
  assert.deepEqual(second.body.result, first.body.result);
  assert.equal(grade(attempt.questionSnapshot, attempt.answers).score, 1);
});

test('expired attempts grade saved answers and reject late answers on resume, save and submit', async () => {
  for (const [method, route] of [['get', '/attempts/:id'], ['patch', '/attempts/:id/answers'], ['post', '/attempts/:id/submit']]) {
    await start();
    const questionId = attempt.questionSnapshot[0].id;
    attempt.answers = { [questionId]: 'Right' };
    attempt.startedAt = new Date(Date.now() - 7201 * 1000);
    const response = await call(method, route, { answers: { [questionId]: 'Wrong' } }, { id: attempt.id });
    assert.equal(response.body.result.score, 1);
    assert.equal(response.body.result.timeTaken, 7200);
    assert.equal(attempt.answers[questionId], 'Right');
    const count = writes;
    await call('post', '/attempts/:id/submit', {}, { id: attempt.id });
    assert.equal(writes, count);
  }
});

test('timer validates both mode limits and preserves the configured deadline on resume', async () => {
  for (const mode of ['single-subject', 'multi-subject']) {
    const max = mode === 'single-subject' ? 1800 : 7200;
    const ids = mode === 'single-subject' ? [subjectIds[1]] : subjectIds;
    for (const durationSeconds of [0, -60, 30, 61, 1.5, '600', max + 60]) {
      assert.equal((await call('post', '/attempts', { mode, year: 2024, subjectIds: ids, durationSeconds })).statusCode, 400);
    }
    for (const durationSeconds of [60, 600, max]) {
      const started = await call('post', '/attempts', { mode, year: 2024, subjectIds: ids, durationSeconds });
      assert.equal(started.statusCode, 201);
      assert.equal(attempt.durationSeconds, durationSeconds);
      const resumed = await call('get', '/attempts/:id', {}, { id: attempt.id });
      assert.deepEqual(resumed.body.attempt.expiresAt, started.body.attempt.expiresAt);
      assert.equal(resumed.body.attempt.expiresAt - attempt.startedAt, durationSeconds * 1000);
    }
  }
});

test('legacy attempts started without a timer remain resumable', async () => {
  await start();
  attempt.durationSeconds = 0;
  attempt.startedAt = new Date(0);
  const resumed = await call('get', '/attempts/:id', {}, { id: attempt.id });
  assert.equal(resumed.body.attempt.expiresAt, null);
  const questionId = attempt.questionSnapshot[0].id;
  assert.equal((await call('patch', '/attempts/:id/answers', { answers: { [questionId]: 'Right' } }, { id: attempt.id })).statusCode, 200);
  assert.equal(attempt.submittedAt, null);
});

test('single-subject practice supports any published subject without compulsory English', async () => {
  for (const subjectId of subjectIds) {
    const started = await authenticatedCall('post', '/attempts', { mode: 'single-subject', year: 2024, subjectIds: [subjectId] });
    assert.equal(started.statusCode, 201);
    assert.equal(started.body.attempt.mode, 'single-subject');
    assert.equal(started.body.attempt.expiresAt - attempt.startedAt, 1800_000);
    assert.equal(attempt.durationSeconds, 1800);
    assert.equal(attempt.paperSnapshot.length, 1);
    assert.equal(attempt.questionSnapshot.length, 2);
    assert(attempt.questionSnapshot.every((question) => question.subjectId === subjectId));
    const id = attempt.id;
    const questionId = attempt.questionSnapshot[0].id;
    assert.equal('correctAnswer' in started.body.attempt.questionsBySet[subjectId][0], false);
    assert.deepEqual((await authenticatedCall('get', '/attempts/active')).body.attempts[0].expiresAt, started.body.attempt.expiresAt);
    assert.equal((await authenticatedCall('patch', '/attempts/:id/answers', { answers: { [questionId]: 'Right' } }, { id })).statusCode, 200);
    const resumed = await authenticatedCall('get', '/attempts/:id', {}, { id });
    assert.equal(resumed.body.attempt.answers[questionId], 'Right');
    const submitted = await authenticatedCall('post', '/attempts/:id/submit', {}, { id });
    assert.equal(submitted.body.result.score, 1);
    assert.equal(submitted.body.result.percentage, 50);
    assert.equal(submitted.body.result.totalPoints, 2);
    assert.equal(submitted.body.result.subjectScores.length, 1);
    assert.equal(submitted.body.result.scoreOutOf400, undefined);
    assert.equal((await authenticatedCall('get', '/attempts/:id/result', {}, { id })).statusCode, 200);
    const count = writes;
    await authenticatedCall('post', '/attempts/:id/submit', {}, { id });
    assert.equal(writes, count);
  }
});

test('practice modes reject malformed selections and unpublished single-year papers', async () => {
  for (const body of [
    { mode: 'other', year: 2024, subjectIds },
    { mode: 'single-subject', year: 2024, subjectIds: [] },
    { mode: 'single-subject', year: 2024, subjectIds },
    { mode: 'single-subject', year: 2024, subjectIds: ['bad-id'] },
    { mode: 'multi-subject', year: 2024, subjectIds: [subjectIds[1]] },
    { mode: 'multi-subject', year: 2024, subjectIds: [subjectIds[1], subjectIds[1], subjectIds[2], subjectIds[3]] },
  ]) assert.equal((await authenticatedCall('post', '/attempts', body)).statusCode, 400);
  assert.equal((await authenticatedCall('post', '/attempts', { mode: 'single-subject', year: 2025, subjectIds: [subjectIds[1]] })).statusCode, 409);
  assert.equal(attempt, null);
});

test('past-paper subject marks add to 400 with equal weight for different paper lengths', async () => {
  await start();
  const english = attempt.questionSnapshot.filter((question) => question.subjectId === subjectIds[0]);
  attempt.questionSnapshot.push({ ...english[0], id: uuid(8001) });
  attempt.totalPoints++;
  const answers = Object.fromEntries(attempt.questionSnapshot.filter((question) => question.subjectId === subjectIds[0])
    .map((question) => [question.id, 'Right']));
  const response = await call('post', '/attempts/:id/submit', { answers }, { id: attempt.id });
  assert.equal(response.body.result.scoreOutOf400, 100);
  assert.deepEqual(response.body.result.subjectScores.map((subject) => subject.scoreOutOf100), [100, 0, 0, 0]);
});

test('active Pro and Pro Max students can load, start, resume, save, submit and review through the full guarded route stack', async () => {
  for (const level of ['pro', 'pro-max']) {
    attempt = null;
    authenticatedStudent.subscriptionLevel = level;
    const available = await authenticatedCall('get', '/availability');
    assert.equal(available.statusCode, 200);
    assert.deepEqual(available.body.years, [2024, 2025]);
    assert.equal((await authenticatedCall('get', '/attempts/active')).statusCode, 200);
    const started = await authenticatedCall('post', '/attempts', { year: 2024, subjectIds });
    assert.equal(started.statusCode, 201);
    const id = started.body.attempt.id;
    assert.equal((await authenticatedCall('get', '/attempts/:id', {}, { id })).statusCode, 200);
    const questionId = attempt.questionSnapshot[0].id;
    assert.equal((await authenticatedCall('patch', '/attempts/:id/answers', { answers: { [questionId]: 'Right' } }, { id })).statusCode, 200);
    assert.equal((await authenticatedCall('post', '/attempts/:id/submit', {}, { id })).statusCode, 200);
    const reviewed = await authenticatedCall('get', '/attempts/:id/result', {}, { id });
    assert.equal(reviewed.statusCode, 200);
    assert.equal(reviewed.body.result.score, 1);
  }
});

test('every practice endpoint rejects regular, Lite, legacy premium and expired Pro students before practice data is read', async () => {
  const routes = router.stack.filter((layer) => layer.route && !layer.route.path.startsWith('/admin')).map((layer) => layer.route);
  for (const account of [
    { accountType: 'regular' }, { accountType: 'premium' },
    { accountType: 'premium', subscriptionLevel: 'lite' },
    { accountType: 'premium', subscriptionLevel: 'pro', subscriptionExpiresAt: new Date(0) },
  ]) {
    authenticatedStudent = { id: studentId, isActive: true, ...account };
    for (const route of routes) {
      const response = await authenticatedCall(Object.keys(route.methods)[0], route.path, {}, { id: uuid(9999) });
      assert.equal(response.statusCode, 403);
      assert.equal(response.body.code, 'PRO_REQUIRED');
    }
  }
  assert.equal(attempt, null);
  assert.equal(writes, 0);
  assert.equal((await authenticatedCall('get', '/availability', {}, {}, false)).statusCode, 401);
});

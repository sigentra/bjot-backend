const test = require('node:test');
const assert = require('node:assert/strict');
const uuid = (n) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const studentId = uuid(9000);
const sessionId = uuid(9001);
const sets = ['English', 'Physics', 'Chemistry', 'Biology'].map((title, index) => ({
  id: uuid(index + 1), title, questions: Array.from({ length: 75 }, (_, questionIndex) => ({
    id: uuid(100 + index * 100 + questionIndex), questionSetId: uuid(index + 1),
    topicId: uuid(1000 + index * 10 + questionIndex % 3),
    question: `Question ${questionIndex}`, type: 'multiple-choice', options: ['Wrong', 'Right'],
    correctAnswer: 'B', passage: 'A passage', diagram: 'https://example.com/diagram.png', diagramAlt: 'Diagram',
    points: 2, orderNum: questionIndex + 1,
  })),
}));
let session;
let available;
let queries;
let history;
const database = {
  questionSet: {
    findMany: async (query) => {
      queries.push(query);
      return available.filter((set) => !query.where.id || query.where.id.in.includes(set.id));
    },
    findFirst: async (query) => { queries.push(query); return available.find((set) => set.id === query.where.id) || null; },
  },
  cbtSubmission: {
    create: async ({ data }) => {
      session = { ...data, id: sessionId, submittedAt: null,
        questionSets: data.questionSets.create,
        answers: data.answers.createMany.data.map((row, index) => ({ ...row, id: uuid(2000 + index),
          question: sets.flatMap((set) => set.questions).find((question) => question.id === row.questionId) })),
      };
      return session;
    },
    findUnique: async () => session,
    update: async ({ data }) => {
      const { answers, ...result } = data;
      history.push(data);
      session = { ...session, ...result, answers: answers.createMany.data.map((row) => ({ ...row,
        question: sets.flatMap((set) => set.questions).find((question) => question.id === row.questionId) })) };
      return session;
    },
  },
  cbtAnswer: { findMany: async () => session.answers },
  $queryRaw: async (parts, id, owner) => {
    if (Array.isArray(parts)) return session?.id === id && session?.quizTakerId === owner ? [{ id }] : [];
    queries.push(parts);
    const eligible = (set) => set.questions.filter(q => !q.isArchived && q.topicActive !== false &&
      ['multiple-choice', 'true-false', 'fill-in-the-blank', 'fill-in-the-blanks'].includes(q.type));
    if (parts.sql.includes('CROSS JOIN LATERAL')) {
      const regular = parts.values.at(-1);
      return available.map(set => {
        const questions = regular ? eligible(set).slice(0, 10) : eligible(set);
        return { _id: set.id, title: set.title, questionCount: questions.length, totalPoints: questions.reduce((sum, q) => sum + q.points, 0) };
      }).filter(set => set.questionCount);
    }
    const set = available.find(set => set.id === parts.values[0]);
    const questions = eligible(set);
    if (parts.sql.includes('random()')) questions.reverse();
    return questions.slice(0, parts.values.at(-1));
  },
  $transaction: async (fn) => fn(database),
};
const databasePath = require.resolve('../utils/database');
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: database };
const router = require('../routes/cbt');
const { verifyQuizTaker } = require('../middleware/auth');

test.beforeEach(() => { session = null; available = sets; queries = []; history = []; });
async function call(method, path, body = {}, params = {}, owner = studentId, accountType = 'premium') {
  const route = router.stack.find((layer) => layer.route?.path === path && layer.route.methods[method]);
  const response = { statusCode: 200, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; return this; } };
  await route.route.stack.at(-1).handle({ body, params, quizTaker: { id: owner, accountType } }, response);
  return response;
}
const startSingle = () => call('post', '/start-single-subject', { questionSetId: sets[1].id });

test('CBT routes require the authenticated student', () => {
  assert.equal(router.stack[0].handle, verifyQuizTaker);
});

test('subject listing uses eligible topic questions instead of stale subject totals', async () => {
  available = [...sets, { id: uuid(88), title: 'Empty', questions: [] }];
  const response = await call('get', '/question-sets');
  assert.equal(response.body.questionSets.length, 4);
  assert.equal(response.body.questionSets[0].questionCount, 75);
  assert.equal(response.body.questionSets[0].totalPoints, 150);
  assert.match(queries[0].sql, /count\(\*\)::int/);
  assert.match(queries[0].sql, /NOT q.is_archived/);
  assert.match(queries[0].sql, /q.topic_id IS NULL OR t.is_active/);
  assert.equal(queries[0].values.includes('essay'), false);
});

test('multi-subject CBT loads a fixed 180-question paper across topics without answer keys', async () => {
  const ids = [sets[2].id, sets[0].id, sets[3].id, sets[1].id];
  const response = await call('post', '/start-session', { questionSetIds: ids, quizTakerId: uuid(9999) });
  assert.equal(response.statusCode, 200);
  const paper = response.body.session;
  assert.deepEqual(paper.questionSets.map((set) => set._id), ids);
  assert.equal(paper.questionsBySet[sets[0].id].length, 60);
  assert.equal(paper.questionsBySet[sets[1].id].length, 40);
  assert.equal(session.answers.length, 180);
  assert.equal(new Set(session.answers.map((row) => row.questionId)).size, 180);
  assert.equal(session.quizTakerId, studentId);
  assert.equal(paper.durationSeconds, 7200);
  for (const question of Object.values(paper.questionsBySet).flat()) {
    assert.equal('correctAnswer' in question, false);
    assert.equal(question.passage, 'A passage');
    assert.equal(question.diagramAlt, 'Diagram');
  }
});

test('subject CBT selects up to 40 questions and rejects empty or duplicate subjects', async () => {
  const response = await startSingle();
  assert.equal(response.body.session.questionsBySet[sets[1].id].length, 40);
  assert.equal(response.body.session.durationSeconds, 3600);
  available = [{ ...sets[1], questions: sets[1].questions.slice(0, 3) }];
  assert.equal((await startSingle()).body.session.questionsBySet[sets[1].id].length, 3);
  available = [{ ...sets[1], questions: [] }];
  assert.equal((await startSingle()).statusCode, 400);
  assert.equal((await call('post', '/start-session', { questionSetIds: Array(4).fill(sets[0].id) })).statusCode, 400);
});

test('regular CBT uses the same first ten questions per subject and blocks subject tests', async () => {
  const ids = sets.map((set) => set.id);
  const first = await call('post', '/start-session', { questionSetIds: ids }, {}, studentId, 'regular');
  const firstIds = first.body.session.questionsBySet[ids[0]].map((question) => question._id);
  assert.equal(firstIds.length, 10);
  assert.deepEqual(firstIds, sets[0].questions.slice(0, 10).map((question) => question.id));
  const second = await call('post', '/start-session', { questionSetIds: ids }, {}, studentId, 'regular');
  assert.deepEqual(second.body.session.questionsBySet[ids[0]].map((question) => question._id), firstIds);
  const blocked = await call('post', '/start-single-subject', { questionSetId: ids[0] }, {}, studentId, 'regular');
  assert.equal(blocked.statusCode, 403);
});

test('grading counts only the saved paper, includes unanswered questions, and retries once', async () => {
  await startSingle();
  const answers = session.answers.slice(0, 20).map((row) => ({ questionId: row.questionId, answer: 'Right' }));
  const response = await call('post', '/submit-single-subject', { sessionId, answers, startedAt: '2099-01-01' });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.submission.score, 40);
  assert.equal(response.body.submission.totalPoints, 80);
  assert.equal(response.body.submission.percentage, 50);
  assert.deepEqual(response.body.submission.subjectScores, [{ subjectId: sets[1].id, subjectTitle: 'Physics', score: 40, totalPoints: 80, percentage: 50 }]);
  assert.equal(history.length, 1);
  assert.equal(history[0].answers.createMany.data.length, 40);
  const retry = await call('post', '/submit-single-subject', { sessionId, answers: [] });
  assert.deepEqual(retry.body.submission, response.body.submission);
  assert.equal(history.length, 1);
});

test('multi-subject results include raw points per saved subject and exact elapsed seconds', async () => {
  await call('post', '/start-session', { questionSetIds: sets.map((set) => set.id) });
  session.startedAt = new Date(Date.now() - 125_000);
  const answers = session.answers.filter((row) => row.questionSetId === sets[1].id).slice(0, 10)
    .map((row) => ({ questionId: row.questionId, answer: 'Right' }));
  const response = await call('post', '/submit', { sessionId, answers });
  const result = response.body.submission;
  assert.equal(response.statusCode, 200);
  assert.equal(result.timeTaken, 125);
  assert.equal(result.score, 20);
  assert.equal(result.totalPoints, 360);
  assert.equal(result.scoreOutOf400, 25);
  assert.deepEqual(result.subjectScores.map((set) => set.scoreOutOf100), [0, 25, 0, 0]);
  assert.deepEqual(result.subjectScores.map((set) => [set.subjectTitle, set.score, set.totalPoints]),
    [['English', 0, 120], ['Physics', 20, 80], ['Chemistry', 0, 80], ['Biology', 0, 80]]);
  assert.equal(result.subjectScores.reduce((sum, set) => sum + set.score, 0), result.score);
  assert.equal(result.subjectScores.reduce((sum, set) => sum + set.totalPoints, 0), result.totalPoints);
});

test('full English marks contribute 100 out of 400 despite its larger paper', async () => {
  await call('post', '/start-session', { questionSetIds: sets.map((set) => set.id) });
  const answers = session.answers.filter((row) => row.questionSetId === sets[0].id)
    .map((row) => ({ questionId: row.questionId, answer: 'Right' }));
  const response = await call('post', '/submit', { sessionId, answers });
  assert.equal(response.body.submission.scoreOutOf400, 100);
  assert.deepEqual(response.body.submission.subjectScores.map((set) => set.scoreOutOf100), [100, 0, 0, 0]);
});

test('multi-subject submission can score 100 percent against its sampled questions', async () => {
  await call('post', '/start-session', { questionSetIds: sets.map((set) => set.id) });
  const answers = session.answers.map((row) => ({ questionId: row.questionId, answer: 'Right' }));
  const response = await call('post', '/submit', { sessionId, answers });
  assert.equal(response.body.submission.totalPoints, 360);
  assert.equal(response.body.submission.percentage, 100);
  assert.equal(response.body.submission.scoreOutOf400, 400);
  assert.equal(history[0].answers.createMany.data.length, 180);
});

test('rejects foreign questions, duplicate answers, other students, and wrong exam modes', async () => {
  await startSingle();
  assert.equal((await call('post', '/submit-single-subject', { sessionId, answers: [{ questionId: sets[0].questions[0].id, answer: 'Right' }] })).statusCode, 400);
  const answer = { questionId: session.answers[0].questionId, answer: 'Right' };
  assert.equal((await call('post', '/submit-single-subject', { sessionId, answers: [answer, answer] })).statusCode, 400);
  assert.equal((await call('post', '/submit-single-subject', { sessionId, answers: [] }, {}, uuid(9999))).statusCode, 404);
  assert.equal((await call('post', '/submit', { sessionId, answers: [] })).statusCode, 400);
  assert.equal(history.length, 0);
});

test('CBT transfers only selected paper questions and subject metadata', async () => {
  await call('post', '/start-session', { questionSetIds: sets.map(set => set.id) });
  assert.deepEqual(queries[0].select, { id: true, title: true });
  const samples = queries.filter(query => query.sql);
  assert.equal(samples.length, 4);
  assert.deepEqual(samples.map(query => query.values.at(-1)), [60, 40, 40, 40]);
  for (const query of samples) {
    assert.match(query.sql, /ORDER BY random\(\)[\s\S]*LIMIT \?/);
    assert.doesNotMatch(query.sql, /correct_answer|metadata|q\.\*/);
  }
});

test('regular subject summaries count the first ten eligible questions only', async () => {
  available = [{ ...sets[0], questions: [
    { ...sets[0].questions[0], isArchived: true, points: 99 },
    { ...sets[0].questions[1], topicActive: false, points: 99 },
    { ...sets[0].questions[2], type: 'essay', points: 99 },
    ...sets[0].questions.slice(3),
  ] }];
  const response = await call('get', '/question-sets', {}, {}, studentId, 'regular');
  assert.equal(response.body.questionSets[0].questionCount, 10);
  assert.equal(response.body.questionSets[0].totalPoints, 20);
  assert.match(queries[0].sql, /LIMIT CASE WHEN \? THEN 10 ELSE NULL END/);
});

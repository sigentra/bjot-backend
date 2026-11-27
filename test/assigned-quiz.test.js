const test = require('node:test');
const assert = require('node:assert/strict');

const studentId = '11111111-1111-4111-8111-111111111111';
const quizId = '22222222-2222-4222-8222-222222222222';
let quiz;
let assignment;
let order;
let progress;
let submissions;
let answers;
let setSubmissions;
let history;
let locks;
let dashboardQuery;
let sequence;
let bulkFailure;
let answerBatches;
const matches = (row, where) => Object.entries(where).every(([key, value]) => value?.in ? value.in.includes(row[key]) : row[key] === value);
const database = {
  quiz: { findUnique: async (query) => {
    const requestedOrder = query?.include?.questionSets?.where?.orderNum;
    return requestedOrder === undefined ? quiz : { ...quiz, questionSets: quiz.questionSets.filter((set) => set.orderNum === requestedOrder) };
  } },
  quizTaker: { findUnique: async (query) => {
    dashboardQuery = query;
    return { id: studentId, assignedQuizzes: [{ ...assignment, quiz, submissions }] };
  } },
  assignedQuiz: {
    findFirst: async ({ where }) => assignment && matches(assignment, where)
      ? { ...assignment, questionSetOrder: [...order], questionSetProgress: [...progress] } : null,
    update: async ({ data }) => { Object.assign(assignment, data); return assignment; },
  },
  questionSetOrder: { findMany: async () => order,
    deleteMany: async () => { order = []; },
    createMany: async ({ data }) => { order = data; },
  },
  questionSetProgress: {
    createMany: async ({ data }) => {
      for (const row of data) {
        if (!progress.some((item) => item.questionSetOrder === row.questionSetOrder)) {
          progress.push({ id: `progress-${sequence++}`, ...row });
        }
      }
    },
    deleteMany: async () => { progress = []; },
    findMany: async () => progress,
    findFirst: async ({ where }) => progress.find((row) => matches(row, where)),
    count: async ({ where }) => progress.filter((row) => matches(row, where)).length,
    create: async ({ data }) => { const row = { id: `progress-${sequence++}`, ...data }; progress.push(row); return row; },
    update: async ({ where, data }) => Object.assign(progress.find((row) => row.id === where.id), data),
    upsert: async ({ where, create, update }) => {
      const row = progress.find((row) => matches(row, where.unique_assignment_qs_order));
      if (row) return Object.assign(row, update);
      const created = { id: `progress-${sequence++}`, ...create }; progress.push(created); return created;
    },
  },
  quizSubmission: {
    findUnique: async ({ where }) => {
      const submission = submissions.find((row) => row.id === where.id);
      return submission && { ...submission, quiz,
        answers: answers.filter((row) => row.submissionId === submission.id),
        questionSetOrder: submission.questionSetOrder?.create || [] };
    },
    findFirst: async ({ where, include, orderBy }) => {
      const rows = submissions.filter((row) => matches(row, where));
      if (orderBy) rows.sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt));
      const row = rows[0];
      return row ? { ...row, ...(include?.answers ? { answers: answers.filter((answer) => answer.submissionId === row.id) } : {}) } : null;
    },
    create: async ({ data }) => {
      const row = { id: `submission-${sequence++}`, ...data, answers: [] };
      submissions.push(row);
      return row;
    },
    update: async ({ where, data }) => Object.assign(submissions.find((row) => row.id === where.id), data),
  },
  submissionAnswer: {
    findFirst: async ({ where }) => answers.find((row) => matches(row, where)),
    findMany: async ({ where }) => answers.filter((row) => matches(row, where)),
    create: async ({ data }) => { const row = { id: `answer-${sequence++}`, ...data }; answers.push(row); return row; },
    update: async ({ where, data }) => Object.assign(answers.find((row) => row.id === where.id), data),
    deleteMany: async ({ where }) => { answers = answers.filter((row) => !matches(row, where)); },
    createMany: async ({ data }) => {
      answerBatches++;
      if (bulkFailure) throw bulkFailure;
      for (const row of data) answers.push({ id: `answer-${sequence++}`, ...row });
      return { count: data.length };
    },
  },
  questionSetSubmission: { upsert: async ({ where, create, update }) => {
    const row = setSubmissions.find((row) => matches(row, where.unique_submission_qs_order));
    if (row) return Object.assign(row, update);
    setSubmissions.push(create); return create;
  } },
  quizTakenHistory: { create: async ({ data }) => { history.push(data); } },
  $queryRaw: async (parts, owner, id) => {
    if (parts.join('').includes('FROM quizzes')) { assert.equal(owner, quizId); return [{ id: quizId }]; }
    assert.match(parts.join(''), /assigned_quizzes[\s\S]*FOR UPDATE/);
    assert.equal(owner, studentId);
    assert.equal(id, quizId);
    locks++;
    return assignment ? [{ id: assignment.id }] : [];
  },
  $transaction: async (fn) => {
    const before = structuredClone({ assignment, order, progress, submissions, answers, setSubmissions, history, sequence });
    try { return await fn(database); }
    catch (error) {
      ({ assignment, order, progress, submissions, answers, setSubmissions, history, sequence } = before);
      throw error;
    }
  },
};
const databasePath = require.resolve('../utils/database');
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: database };
const router = require('../routes/quiztaker');

test.beforeEach(() => {
  quiz = { id: quizId, title: 'Assigned mock', examType: 'single-subject', isActive: true, durationHours: 2, durationMinutes: 0, durationSeconds: 0,
    multipleAttempts: true, looseFocus: false, totalPoints: 2, questionSets: [{ id: 'set-1', title: 'English',
      orderNum: 1, totalPoints: 2, questions: [{ id: 'question-1', type: 'multiple-choice', correctAnswer: 'Right', points: 2 }] }] };
  assignment = { id: 'assignment', quizTakerId: studentId, quizId, status: 'pending', startedAt: null, completedAt: null };
  order = []; progress = []; submissions = []; answers = []; setSubmissions = []; history = [];
  locks = 0; dashboardQuery = null; sequence = 1;
  bulkFailure = null; answerBatches = 0;
});

async function call(method, path, body = {}, params = {}) {
  const layer = router.stack.find((item) => item.route?.path === path && item.route.methods[method]);
  const response = { statusCode: 200, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; return this; } };
  await layer.route.stack.at(-1).handle({ params: { quizId, ...params }, quizTaker: { id: studentId, accountType: 'premium' }, body }, response);
  return response;
}
const start = () => call('post', '/quiz/:quizId/start');
const submit = (questionSetOrder = 1, isFinalSubmission = true, answer = 'Right') => call('post', '/quiz/:quizId/submit', {
  questionSetOrder, isFinalSubmission, answers: [{ questionId: `question-${questionSetOrder}`, answer }],
});

test('retakes allow a third attempt, reset progress and timing, and keep all previous results', async () => {
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await start();
    assert.equal(response.statusCode, 200);
    assert.equal(assignment.status, 'in-progress');
    assert.equal(assignment.completedAt, null);
    assert.equal(progress.length, 1);
    assert.equal(progress[0].status, 'not-started');
    assert.equal(progress[0].score, 0);
    assert.equal(progress[0].completedAt, undefined);
    assert.equal(history.length, attempt);
    const startedAt = new Date(Date.now() - 60_000);
    assignment.startedAt = startedAt;
    assert.equal((await submit(1, true, attempt === 1 ? 'Wrong' : 'Right')).statusCode, 200);
    assert.equal(submissions[attempt].startedAt, startedAt);
    assert.equal(submissions[attempt].timeTaken >= 60, true);
    assert.equal(assignment.status, 'completed');
    const details = await call('get', '/quiz/:quizId');
    assert.equal(details.statusCode, 200);
    assert.equal(details.body.quiz.multipleAttempts, true);
    assert.equal(assignment.status, 'completed', 'viewing details must not start/reset an attempt');
  }
  assert.deepEqual(submissions.map((row) => row.score), [2, 0, 2]);
  assert.deepEqual(history.map((row) => row.score), [2, 0, 2]);
  assert.equal(new Set(submissions.map((row) => row.id)).size, 3);
  assert.equal(answers.length, 3);
  assert.equal(locks, 6);
});

test('single-attempt mocks stay blocked until an admin enables retakes', async () => {
  quiz.multipleAttempts = false;
  await start();
  await submit();
  assert.equal((await call('get', '/quiz/:quizId')).statusCode, 400);
  assert.equal((await start()).statusCode, 400);
  assert.equal(submissions.length, 1);
  quiz.multipleAttempts = true;
  assert.equal((await call('get', '/quiz/:quizId')).statusCode, 200);
  assert.equal((await start()).statusCode, 200);
  assert.equal(progress[0].status, 'not-started');
  assert.equal(history.length, 1);
});

test('multi-subject retakes preserve the selected order and reset every subject', async () => {
  quiz.examType = 'multi-subject';
  quiz.questionSets = Array.from({ length: 4 }, (_, i) => ({ id: `set-${i + 1}`, title: `Subject ${i + 1}`,
    orderNum: i + 1, totalPoints: 2, questions: [{ id: `question-${i + 1}`, type: 'multiple-choice', correctAnswer: 'Right', points: 2 }] }));
  quiz.totalPoints = 8;
  order = [3, 1, 4, 2].map((orderValue, position) => ({ assignedQuizId: assignment.id, position, orderValue }));
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await start()).statusCode, 200);
    assert.deepEqual(progress.map((row) => row.questionSetOrder), [3, 1, 4, 2]);
    assert.equal(progress.every((row) => row.status === 'not-started'), true);
    assert.equal(assignment.currentQuestionSetOrder, 3);
    for (const [index, setOrder] of [3, 1, 4, 2].entries()) {
      assert.equal((await submit(setOrder, index === 3)).statusCode, 200);
    }
  }
  assert.deepEqual(history.map((row) => row.score), [8, 8]);
  assert.equal(setSubmissions.length, 8);
  assert.deepEqual(order.map((row) => row.orderValue), [3, 1, 4, 2]);
});

test('resuming an active mock preserves its start time and completed subject progress', async () => {
  assert.equal((await start()).body.remainingSeconds, 7200, 'a two-hour mock starts with exactly 120 minutes');
  const startedAt = new Date(Date.now() - 126_000);
  assignment.startedAt = startedAt;
  progress[0].status = 'completed';
  progress[0].score = 2;
  const response = await start();
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.startedAt, startedAt);
  assert.ok(response.body.remainingSeconds >= 7073 && response.body.remainingSeconds <= 7074, 'server time is used for the resumed countdown');
  assert.equal(progress[0].status, 'completed');
  assert.equal(progress[0].score, 2);
  assignment.startedAt = new Date(Date.now() - 8_000_000);
  assert.equal((await start()).body.remainingSeconds, 0, 'expired attempts cannot gain more time by resuming');
});

test('completed legacy mocks without a saved order can start a fresh attempt', async () => {
  assignment.status = 'completed';
  const details = await call('get', '/quiz/:quizId');
  assert.deepEqual(details.body.selectedQuestionSetOrder, [1]);
  assert.equal((await start()).statusCode, 200);
  assert.equal(assignment.status, 'in-progress');
});

test('quiz details preserve the admin focus permission in both states', async () => {
  for (const allowed of [true, false]) {
    quiz.looseFocus = allowed;
    assert.equal((await call('get', '/quiz/:quizId')).body.quiz.looseFocus, allowed);
  }
});

test('a repeated final submission cannot create a new attempt, even with retakes enabled', async () => {
  await start();
  await submit();
  const repeated = await submit(1, true, 'Wrong');
  assert.equal(repeated.statusCode, 200);
  assert.equal(repeated.body.submission.alreadySubmitted, true);
  assert.equal(repeated.body.submission.submissionId, submissions[0].id);
  assert.equal(submissions[0].score, 2, 'a retried completed request cannot overwrite the saved result');
  assert.equal(submissions.length, 1);
  assert.equal(history.length, 1);
  assert.equal(assignment.status, 'completed');
});

test('a full 180-question paper saves one answer batch per subject and grades every persisted answer', async () => {
  quiz.examType = 'multi-subject';
  quiz.questionSets = [60, 40, 40, 40].map((count, index) => ({ id: `set-${index + 1}`, title: `Subject ${index + 1}`,
    orderNum: index + 1, totalPoints: count, questions: Array.from({ length: count }, (_, number) => ({
      id: `q-${index}-${number}`, type: 'multiple-choice', correctAnswer: 'Right', points: 1,
    })) }));
  quiz.totalPoints = 180;
  await start();
  for (const subject of quiz.questionSets) {
    const response = await call('post', '/quiz/:quizId/submit', { questionSetOrder: subject.orderNum,
      isFinalSubmission: subject.orderNum === 4, answers: subject.questions.map((q) => ({ questionId: q.id, answer: 'Right' })) });
    assert.equal(response.statusCode, 200);
  }
  assert.equal(answerBatches, 4);
  assert.equal(answers.length, 180);
  assert.equal(submissions[0].score, 180);
  assert.equal(submissions[0].percentage, 100);
  assert.equal(history.length, 1);
});

test('partial retries replace only the supplied answers and never double count duplicate IDs', async () => {
  quiz.questionSets[0].questions.push({ id: 'second-question', type: 'multiple-choice', correctAnswer: 'Right', points: 2 });
  quiz.totalPoints = quiz.questionSets[0].totalPoints = 4;
  await start();
  assert.equal((await submit(1, false)).statusCode, 200);
  const firstId = answers[0].id;
  const response = await call('post', '/quiz/:quizId/submit', { questionSetOrder: 1, isFinalSubmission: false,
    answers: [{ questionId: 'second-question', answer: 'Wrong' }, { questionId: 'second-question', answer: 'Right' }] });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.submission.overallScore, 4);
  assert.equal(answers.length, 2);
  assert.equal(answers[0].id, firstId);
  assert.equal(setSubmissions.length, 1);
  assert.equal((await call('post', '/quiz/:quizId/submit', { questionSetOrder: 1, isFinalSubmission: true, answers: [] })).statusCode, 200);
  assert.equal(history[0].score, 4);
});

test('a failed batch rolls back without losing earlier subjects and can be retried safely', async () => {
  quiz.questionSets.push({ id: 'set-2', orderNum: 2, totalPoints: 2,
    questions: [{ id: 'question-2', type: 'multiple-choice', correctAnswer: 'Right', points: 2 }] });
  quiz.totalPoints = 4;
  await start();
  await submit(1, false);
  bulkFailure = Object.assign(new Error('Invalid prisma.submissionAnswer.createMany() invocation: Transaction not found'), { code: 'P2028' });
  const failed = await submit(2, true);
  assert.equal(failed.statusCode, 503);
  assert.equal(failed.body.code, 'SUBMISSION_BUSY');
  assert.doesNotMatch(JSON.stringify(failed.body), /prisma|Transaction not found/);
  assert.equal(answers.length, 1);
  assert.equal(submissions[0].score, 2);
  assert.equal(assignment.status, 'in-progress');
  assert.equal(history.length, 0);
  bulkFailure = null;
  assert.equal((await submit(2, true)).statusCode, 200);
  assert.equal(submissions[0].score, 4);
  assert.equal(answers.length, 2);
  assert.equal(history.length, 1);
});

test('a failed replacement preserves the previous answer and score until a retry commits', async () => {
  await start(); await submit(1, false);
  const previous = structuredClone(answers);
  bulkFailure = Object.assign(new Error('Transaction expired'), { code: 'P2028' });
  assert.equal((await submit(1, false, 'Wrong')).statusCode, 503);
  assert.deepEqual(answers, previous);
  assert.equal(submissions[0].score, 2);
  bulkFailure = null;
  assert.equal((await submit(1, true, 'Wrong')).statusCode, 200);
  assert.equal(answers.length, 1); assert.equal(answers[0].id, previous[0].id);
  assert.equal(submissions[0].score, 0); assert.equal(history.length, 1);
});

test('foreign question IDs and malformed submissions are rejected without recording a result', async () => {
  await start();
  for (const body of [
    { questionSetOrder: '1', answers: [] }, { questionSetOrder: 1, answers: [], isFinalSubmission: 'false' },
    { questionSetOrder: 1, answers: [null] },
    { questionSetOrder: 1, answers: [{ questionId: 'foreign', answer: 'Right' }] },
  ]) assert.equal((await call('post', '/quiz/:quizId/submit', body)).statusCode, 400);
  assert.equal(submissions.length, 0); assert.equal(answers.length, 0); assert.equal(history.length, 0);
});

test('inactive and unassigned mocks cannot be started or retaken', async () => {
  quiz.isActive = false;
  for (const status of ['pending', 'in-progress', 'completed']) {
    assignment.status = status;
    assert.equal((await start()).statusCode, 400);
    assert.equal((await call('get', '/quiz/:quizId')).statusCode, 400);
    assert.equal(progress.length, 0);
  }
  assignment = null;
  assert.equal((await start()).statusCode, 403);
  assert.equal((await call('get', '/quiz/:quizId')).statusCode, 403);
});

test('dashboard includes the current retake setting for the student action', async () => {
  assert.equal((await call('get', '/dashboard')).statusCode, 200);
  assert.equal(dashboardQuery.include.assignedQuizzes.include.quiz.select.multipleAttempts, true);
  assert.equal(dashboardQuery.include.assignedQuizzes.include.quiz.select.isActive, true);
});

function useSubjectPool() {
  quiz.examType = 'multi-subject';
  quiz.studentSelectsSubjects = true;
  quiz.questionSets = ['English', 'Physics', 'Chemistry', 'Biology', 'Mathematics', 'Economics'].map((title, index) => ({
    id: `set-${index + 1}`, questionSetId: `source-${index + 1}`, title, orderNum: index + 1, totalPoints: 2,
    questions: [{ id: `question-${index + 1}`, type: 'multiple-choice', correctAnswer: 'Right', points: 2 }],
  }));
  quiz.totalPoints = 12;
}
const select = (questionSetOrder) => call('post', '/quiz/:quizId/set-question-order', { questionSetOrder });

test('each selected subject delivers its own snapshot question IDs for submission', async () => {
  useSubjectPool(); await select([1, 2, 3, 5]); await start();
  for (const order of [1, 2, 3, 5]) {
    const response = await call('get', '/quiz/:quizId/question-set/:questionSetOrder', {}, { questionSetOrder: String(order) });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body.questionSet.questions.map((question) => question.id), [`question-${order}`]);
  }
});

test('a pool mock requires English and three distinct available subjects before it can start', async () => {
  useSubjectPool();
  assert.equal((await start()).statusCode, 400);
  for (const invalid of [[2, 3, 4, 5], [1, 2, 2, 3], [1, 2, 3], [1, 2, 3, 7], [1, 2, 3, 4, 5], ['1', 2, 3, 4]]) {
    assert.equal((await select(invalid)).statusCode, 400);
    assert.equal(order.length, 0);
  }
  assert.equal((await select([4, 1, 5, 3])).statusCode, 200);
  assert.equal((await start()).statusCode, 200);
  assert.deepEqual(progress.map((row) => row.questionSetOrder), [4, 1, 5, 3]);
  assert.equal((await select([1, 2, 3, 4])).statusCode, 400, 'cannot swap subjects during an active attempt');
  assert.equal((await call('get', '/quiz/:quizId/progress')).body.progress.overallProgress.total, 4);
});

test('pool grading uses only the chosen four subjects and rejects delivery or submission of other subjects', async () => {
  useSubjectPool();
  await select([1, 2, 3, 5]);
  await start();
  assert.equal((await submit(6, false)).statusCode, 400);
  assert.equal((await call('get', '/quiz/:quizId/question-set/:questionSetOrder', {}, { questionSetOrder: '6' })).statusCode, 403);
  for (const [index, value] of [1, 2, 3, 5].entries()) {
    const response = await submit(value, index === 3);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.submission.overallTotalPoints, 8);
  }
  assert.equal(submissions[0].percentage, 100);
  assert.equal(submissions[0].totalPoints, 8);
  assert.equal(history[0].totalPoints, 8);
  assert.deepEqual(submissions[0].questionSetOrder.create.map((row) => row.orderValue), [1, 2, 3, 5]);
  const details = await call('get', '/quiz/:quizId');
  assert.equal(details.body.quiz.totalPoints, 8);
  quiz.viewResults = true;
  quiz.viewAnswer = false;
  const result = await call('get', '/submission/:submissionId', {}, { submissionId: submissions[0].id });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.submission.scoreOutOf400, 400);
  assert.deepEqual(result.body.submission.subjectScores.map((subject) => subject.scoreOutOf100), [100, 100, 100, 100]);
  assert.equal('answersByQuestionSet' in result.body.submission, false, 'scores are available even with answer review disabled');
});

test('assigned multi-subject results scale each subject to 100 rather than scaling combined raw points', async () => {
  quiz.examType = 'multi-subject';
  quiz.viewResults = true;
  quiz.viewAnswer = false;
  quiz.questionSets = ['English', 'Physics', 'Chemistry', 'Biology'].map((title, index) => ({
    questionSetId: `subject-${index}`, title, orderNum: index + 1,
    questions: [{ id: `question-${index}`, points: index === 0 ? 60 : 40 }],
  }));
  submissions.push({ id: 'completed-mock', quizTakerId: studentId, score: 60, totalPoints: 180, percentage: 33.33, status: 'auto-graded' });
  answers.push({ submissionId: 'completed-mock', quizQuestionId: 'question-0', pointsAwarded: 60, pointsPossible: 60 });
  const response = await call('get', '/submission/:submissionId', {}, { submissionId: 'completed-mock' });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.submission.scoreOutOf400, 100);
  assert.deepEqual(response.body.submission.subjectScores.map((subject) => subject.scoreOutOf100), [100, 0, 0, 0]);
});

test('a resumed pool attempt keeps its choices; a permitted retake can choose a new combination without changing previous results', async () => {
  useSubjectPool();
  await select([1, 2, 3, 4]);
  await start();
  const firstStart = assignment.startedAt;
  assert.deepEqual((await call('get', '/quiz/:quizId')).body.selectedQuestionSetOrder, [1, 2, 3, 4]);
  await start();
  assert.equal(assignment.startedAt, firstStart);
  for (const value of [1, 2, 3, 4]) await submit(value, value === 4);
  const originalSelection = submissions[0].questionSetOrder.create;
  quiz.multipleAttempts = false;
  assert.equal((await select([1, 3, 5, 6])).statusCode, 400);
  quiz.multipleAttempts = true;
  assert.equal((await select([1, 3, 5, 6])).statusCode, 200);
  await start();
  assert.deepEqual(order.map((row) => row.orderValue), [1, 3, 5, 6]);
  assert.deepEqual(originalSelection.map((row) => row.orderValue), [1, 2, 3, 4]);
  assert.equal(history.length, 1);
});

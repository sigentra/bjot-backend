const test = require('node:test');
const assert = require('node:assert/strict');

const studentId = 'student-one';
let submissions, history;
const matches = (row, where) => Object.entries(where).every(([key, value]) => row[key] === value);
const database = {
  quizSubmission: { findUnique: async ({ where }) => submissions.find((row) => row.id === where.id) || null },
  quizTakenHistory: {
    findMany: async ({ where, select }) => history.filter((row) => matches(row, where)).map((row) => select
      ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key]])) : row),
    findFirst: async ({ where }) => history.find((row) => matches(row, where)) || null,
  },
  cbtSubmission: { findMany: async () => [] },
  studyAttempt: { findMany: async () => [] },
};
const databasePath = require.resolve('../utils/database');
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: database };
const router = require('../routes/quiztaker');

test.beforeEach(() => {
  const quiz = { id: 'quiz', title: 'Mock exam', examType: 'multi-subject', viewResults: true, viewAnswer: true,
    questionSets: ['English', 'Physics', 'Chemistry', 'Biology'].map((title, index) => ({
      questionSetId: `subject-${index}`, title, orderNum: index + 1,
      questions: [{ id: `question-${index}`, question: `Question ${index}`, type: 'multiple-choice', correctAnswer: 'Right', points: 1 }],
    })) };
  submissions = [{ id: 'saved-submission', quizTakerId: studentId, quiz, score: 1, totalPoints: 4, percentage: 25,
    status: 'auto-graded', timeTaken: 120, submittedAt: new Date('2026-12-13T12:00:00Z'), questionSetOrder: [],
    answers: [{ quizQuestionId: 'question-0', questionType: 'multiple-choice', answer: 'Right', isCorrect: true, pointsAwarded: 1, pointsPossible: 1 }] }];
  history = [{ id: 'history-record', quizTakerId: studentId, submissionId: submissions[0].id, quiz,
    examType: quiz.examType, score: 1, totalPoints: 4, percentage: 25, completedAt: submissions[0].submittedAt }];
});

async function get(path, id) {
  const route = router.stack.find((layer) => layer.route?.path === path && layer.route.methods.get).route;
  const res = { statusCode: 200, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; return this; } };
  await route.stack.at(-1).handle({ quizTaker: { id: studentId }, params: { submissionId: id } }, res);
  return res;
}
const result = (id) => get('/submission/:submissionId', id);

test('dashboard analytics and legacy history link to the saved submission and its result breakdown', async () => {
  for (const path of ['/analytics', '/my-submissions']) {
    const response = await get(path);
    assert.equal(response.statusCode, 200);
    const entries = response.body.results || response.body.submissions;
    assert.equal(entries[0].id, 'saved-submission');
    const details = await result(entries[0].id);
    assert.equal(details.statusCode, 200);
    assert.equal(details.body.submission.scoreOutOf400, 100);
    assert.equal(details.body.submission.answersByQuestionSet.length, 4);
  }
});

test('already-open history result links resolve to the same saved submission without changing grades', async () => {
  const original = structuredClone(submissions);
  const direct = await result('saved-submission');
  const oldLink = await result('history-record');
  assert.equal(oldLink.statusCode, 200);
  assert.deepEqual(oldLink.body, direct.body);
  assert.deepEqual(submissions, original);
});

test('history aliases preserve student ownership for both the history row and the submission', async () => {
  history[0].quizTakerId = 'another-student';
  assert.equal((await result('history-record')).statusCode, 404);
  history[0].quizTakerId = studentId;
  submissions[0].quizTakerId = 'another-student';
  assert.equal((await result('history-record')).statusCode, 403);
  assert.equal((await result('saved-submission')).statusCode, 403);
});

test('history aliases enforce admin result visibility and answer-review settings', async () => {
  submissions[0].quiz.viewResults = false;
  assert.equal((await result('history-record')).statusCode, 403);
  submissions[0].quiz.viewResults = true;
  submissions[0].quiz.viewAnswer = false;
  const response = await result('history-record');
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.submission.scoreOutOf400, 100);
  assert.equal('answersByQuestionSet' in response.body.submission, false);
});

test('unknown and orphaned history links return a missing-result response', async () => {
  assert.equal((await result('missing')).statusCode, 404);
  history[0].submissionId = null;
  assert.equal((await result('history-record')).statusCode, 404);
});

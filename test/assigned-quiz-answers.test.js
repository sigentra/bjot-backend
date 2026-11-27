const test = require('node:test');
const assert = require('node:assert/strict');
const { saveAssignedAnswers } = require('../utils/assigned-quiz-answers');

test('sixty answers require two bulk database operations instead of 120 individual round trips', async () => {
  let queries = 0, elapsed = 0, saved;
  const roundTrip = () => { queries++; elapsed += 150; assert.ok(elapsed < 10000, 'per-answer queries would exhaust the original transaction budget'); };
  const tx = { submissionAnswer: {
    findFirst: () => assert.fail('Per-answer lookup would reproduce the timeout'),
    create: () => assert.fail('Per-answer writes would reproduce the timeout'),
    update: () => assert.fail('Per-answer writes would reproduce the timeout'),
    deleteMany: async ({ where }) => { roundTrip(); assert.equal(where.quizQuestionId.in.length, 60); },
    createMany: async ({ data }) => { roundTrip(); saved = data; },
  } };
  const questionSet = { questions: Array.from({ length: 60 }, (_, index) => ({ id: `question-${index}`, type: 'multiple-choice', correctAnswer: 'Right', points: 1 })) };
  const result = await saveAssignedAnswers(tx, { submission: { id: 'submission', answers: [] }, questionSet,
    questionSetOrder: 1, answers: questionSet.questions.map((q) => ({ questionId: q.id, answer: 'Right' })),
    gradeAnswer: (_type, answer, correct) => ({ isCorrect: answer === correct }) });
  assert.equal(queries, 2); assert.equal(elapsed, 300); assert.equal(saved.length, 60);
  assert.deepEqual(result, { questionSetScore: 60, totalScore: 60, hasEssay: false });
});

test('essay answers retain pending manual grading and a retry preserves the existing answer identity', async () => {
  let rows;
  const tx = { submissionAnswer: { deleteMany: async () => {}, createMany: async ({ data }) => { rows = data; } } };
  const createdAt = new Date();
  const result = await saveAssignedAnswers(tx, {
    submission: { id: 'submission', answers: [
      { id: 'answer-id', quizQuestionId: 'essay', createdAt, questionType: 'essay', pointsAwarded: 0, questionSetOrder: 1 },
      { id: 'other-subject', quizQuestionId: 'other', pointsAwarded: 5, questionType: 'multiple-choice', questionSetOrder: 2 },
    ] }, questionSet: { questions: [{ id: 'essay', type: 'essay', points: 10 }] }, questionSetOrder: 1,
    answers: [{ questionId: 'essay', answer: 'An essay response' }], gradeAnswer: () => ({ isCorrect: null }),
  });
  assert.equal(rows[0].id, 'answer-id'); assert.equal(rows[0].createdAt, createdAt);
  assert.equal(rows[0].isCorrect, null); assert.equal(result.hasEssay, true);
  assert.equal(result.totalScore, 5);
});

const test = require('node:test');
const assert = require('node:assert/strict');
let student = { id: 'assignment-one', startedAt: new Date('2026-11-08T10:00:00Z') };
const questions = Array.from({ length: 20 }, (_, i) => ({ id: `question-${i}`, question: `Question ${i}`, orderNum: i + 1,
  type: 'multiple-choice', options: ['Wrong', 'Right'], correctAnswer: 'Right', points: 1, passage: 'Passage',
  originalQuestion: { topic: { name: 'Grammar' } } }));
let questionSet;
const db = {
  assignedQuiz: { findFirst: async () => student },
  quiz: { findUnique: async ({ include }) => {
    assert.equal(include.questionSets.include.questions.include.originalQuestion.select.topic.select.name, true);
    return { questionSets: [questionSet] };
  } },
};
const databasePath = require.resolve('../utils/database');
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: db };
const router = require('../routes/quiztaker');

test.beforeEach(() => {
  student = { id: 'assignment-one', startedAt: new Date('2026-11-08T10:00:00Z') };
  questionSet = { id: 'set', orderNum: 1, title: 'English', totalPoints: questions.length, questions: structuredClone(questions) };
});

async function delivered() {
  const route = router.stack.find((layer) => layer.route?.path === '/quiz/:quizId/question-set/:questionSetOrder' && layer.route.methods.get).route;
  const res = { status() { return this; }, json(body) { this.body = body; return this; } };
  await route.stack.at(-1).handle({ params: { quizId: 'quiz', questionSetOrder: '1' }, quizTaker: { id: student.id } }, res);
  return res.body.questionSet.questions;
}

test('assigned exams shuffle per student and attempt, preserve refresh order, and hide answers', async () => {
  const first = await delivered();
  assert.deepEqual(await delivered(), first);
  assert.notDeepEqual(first.map((q) => q.id), questions.map((q) => q.id));
  assert.deepEqual(first.map((q) => q.order), questions.map((_, i) => i + 1));
  assert(first.every((q) => !('correctAnswer' in q) && q.passage === 'Passage'));
  student = { ...student, id: 'assignment-two' };
  assert.notDeepEqual(await delivered(), first);
  student = { id: 'assignment-one', startedAt: new Date('2026-11-08T11:00:00Z') };
  assert.notDeepEqual(await delivered(), first);
  assert.deepEqual(questions.map((q) => q.orderNum), questions.map((_, i) => i + 1));
});

test('assigned English mocks deliver comprehension first and keep only the remaining questions shuffled', async () => {
  for (const index of [5, 11]) questionSet.questions[index].originalQuestion.topic.name = 'Reading comprehension';
  questionSet.questions[11].passage = '';
  const first = await delivered();
  const prefix = ['question-5', 'question-11'];
  const remaining = questionSet.questions.filter((q) => !prefix.includes(q.id)).map((q) => q.id);
  assert.deepEqual(first.slice(0, 2).map((q) => q.id), prefix);
  assert.notDeepEqual(first.slice(2).map((q) => q.id), remaining);
  assert.deepEqual(await delivered(), first);
  assert.deepEqual(first.map((q) => q.order), questions.map((_, i) => i + 1));
  assert(first.every((q) => !('correctAnswer' in q) && !('originalQuestion' in q)));
  student = { ...student, startedAt: new Date('2026-11-08T11:00:00Z') };
  const retake = await delivered();
  assert.deepEqual(retake.slice(0, 2), first.slice(0, 2));
  assert.notDeepEqual(retake.slice(2), first.slice(2));
});

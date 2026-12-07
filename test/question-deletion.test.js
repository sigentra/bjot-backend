const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const uuid = (n) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const subjectId = uuid(1), paperId = uuid(2), batchId = uuid(3);
let questions, paper, totals, batchTotals, snapshots, locks;
const db = {
  question: {
    findFirst: async ({ where }) => questions.find((q) => q.id === where.id && q.questionSetId === where.questionSetId),
    findMany: async () => questions.filter((q) => !q.isArchived),
    delete: async ({ where }) => { questions = questions.filter((q) => q.id !== where.id); },
  },
  questionSet: {
    update: async ({ data }) => { totals = data; },
    findUnique: async () => ({ id: subjectId, questions, ...totals }),
  },
  batch: { findMany: async () => [{ id: batchId }], update: async ({ data }) => { batchTotals = data; } },
  pastPaper: {
    findUnique: async ({ where }) => where.id === paperId ? paper : null,
    update: async ({ data }) => { Object.assign(paper, data); return paper; },
  },
  pastQuestion: {
    findFirst: async ({ where }) => questions.find((q) => q.id === where.id && q.paperId === where.paperId),
    delete: async ({ where }) => { questions = questions.filter((q) => q.id !== where.id); },
    count: async () => questions.length,
  },
  $queryRaw: async () => { locks++; return [{ id: subjectId }]; },
  $transaction: async (fn) => fn(db),
};
const databasePath = require.resolve('../utils/database');
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: db };
const { verifyAdmin } = require('../middleware/auth');
const bank = require('../routes/questionset');
const past = require('../routes/past-questions');
beforeEach(() => {
  questions = [4, 5, 6].map((n) => ({ id: uuid(n), questionSetId: subjectId, paperId, points: n, batchId, isArchived: n === 6 }));
  paper = { id: paperId, isPublished: false, questionCount: 3 };
  totals = null; batchTotals = null; locks = 0;
  snapshots = structuredClone(questions);
});
async function remove(router, route, id, questionId) {
  const layer = router.stack.find((layer) => layer.route?.path === route && layer.route.methods.delete);
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; } };
  await layer.route.stack.at(-1).handle({ params: { id, questionId } }, res);
  return res;
}
const bankRemove = (id = subjectId, questionId = uuid(4)) => remove(bank, '/:id/questions/:questionId', id, questionId);
const pastRemove = (id = paperId, questionId = uuid(4)) => remove(past, '/admin/papers/:id/questions/:questionId', id, questionId);

test('question bank deletion is authenticated, scoped to its subject, and refreshes active totals', async () => {
  const route = bank.stack.find((layer) => layer.route?.methods.delete && layer.route.path === '/:id/questions/:questionId').route;
  assert.equal(route.stack[0].handle, verifyAdmin);
  assert.equal((await bankRemove('invalid')).statusCode, 400);
  assert.equal((await bankRemove(uuid(99))).statusCode, 404);
  assert.equal(questions.length, 3);
  const response = await bankRemove();
  assert.equal(response.statusCode, 200);
  assert.deepEqual(totals, { questionCount: 1, totalPoints: 5 });
  assert.deepEqual(batchTotals, totals);
  assert.equal(response.body.questionSet.questions.length, 2);
  assert.equal(snapshots.length, 3);
  assert.equal((await bankRemove()).statusCode, 404);
  assert(locks > 0);
});

test('past-paper deletion requires a draft, scopes the question, and reduces usable counts', async () => {
  assert(past.stack.some((layer) => layer.handle === verifyAdmin));
  assert.equal((await pastRemove('invalid')).statusCode, 400);
  assert.equal((await pastRemove(uuid(99))).statusCode, 404);
  assert.equal((await pastRemove(paperId, uuid(99))).statusCode, 404);
  paper.isPublished = true;
  assert.equal((await pastRemove()).statusCode, 409);
  assert.equal(questions.length, 3);
  paper.isPublished = false;
  assert.equal((await pastRemove()).statusCode, 200);
  assert.equal(paper.questionCount, 2);
  assert.equal(snapshots.length, 3);
  await pastRemove(paperId, uuid(5));
  await pastRemove(paperId, uuid(6));
  assert.equal(paper.questionCount, 0);
  assert.equal((await pastRemove()).statusCode, 404);
});

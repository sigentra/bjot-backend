const test = require('node:test');
const assert = require('node:assert/strict');

const students = Array.from({ length: 1205 }, (_, index) => ({
  id: String(index).padStart(6, '0'), email: `student${index}@example.com`, accountType: 'regular',
  createdAt: new Date('2026-12-01T10:00:00Z'), questionSets: [], assignedQuizzes: [],
}));
const databasePath = require.resolve('../utils/database');
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: {
  quizTaker: {
    findMany: async ({ skip, take, orderBy }) => {
      assert.deepEqual(orderBy, [{ createdAt: 'desc' }, { id: 'desc' }]);
      return [...students].sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)).slice(skip, skip + take);
    },
    count: async () => students.length,
  },
} };
const router = require('../routes/admin');
const { verifyAdmin } = require('../middleware/auth');
const route = router.stack.find((layer) => layer.route?.path === '/quiztakers').route;

test('student pages include records beyond 1,000 and stay ordered across identical import timestamps', async () => {
  assert.equal(route.stack[0].handle, verifyAdmin);
  const ids = [];
  for (let page = 1; page <= 3; page++) {
    const res = { status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; } };
    await route.stack.at(-1).handle({ query: { page: String(page), limit: '500' } }, res);
    assert.equal(res.body.success, true);
    assert.equal(res.body.total, 1205);
    assert.equal(res.body.pages, 3);
    assert.equal(res.body.page, page);
    assert.equal(res.body.count, page === 3 ? 205 : 500);
    ids.push(...res.body.quizTakers.map((student) => student.id));
  }
  assert.equal(new Set(ids).size, 1205);
  assert.deepEqual(ids, students.map((student) => student.id).reverse());
});

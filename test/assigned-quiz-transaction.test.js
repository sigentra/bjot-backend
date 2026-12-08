const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate } = require('node:timers/promises');
const { assignedQuizTransaction } = require('../utils/assigned-quiz-transaction');
const { lockQuiz } = require('../utils/quiz-editing');
const { transactionLocks } = require('./helpers/transaction-locks');

const identity = { quizId: 'quiz', quizTakerId: 'student-one' };
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
function within(promise) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Independent student was blocked')), 1000); })])
    .finally(() => clearTimeout(timer));
}
function setup() {
  const assignments = new Map();
  const db = { assignedQuiz: { findFirst: async ({ where }) => {
    const key = `${where.quizId}:${where.quizTakerId}`;
    if (!assignments.has(key)) assignments.set(key, { status: 'in-progress', ...where });
    return assignments.get(key);
  } } };
  const locks = transactionLocks(db);
  db.$transaction = locks.transaction;
  return { db, events: locks.events };
}

test('different premium students can submit the same mock concurrently', async () => {
  const { db, events } = setup();
  const entered = deferred(), release = deferred(), secondEntered = deferred();
  const first = assignedQuizTransaction(db, identity, async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const second = assignedQuizTransaction(db, { ...identity, quizTakerId: 'student-two' }, async () => secondEntered.resolve());
  try { await within(secondEntered.promise); }
  finally { release.resolve(); await Promise.all([first, second]); }
  assert.equal(events.filter((event) => event.key === 'quiz:quiz' && event.mode === 'shared').length, 2);
  for (const owner of [1, 2]) {
    assert.match(events.filter((event) => event.owner === owner)[0].key, /^quiz:/);
  }
});

test('500 assigned mock candidates never serialize behind a class-wide paper lock', async () => {
  const { db } = setup();
  const entered = deferred(), release = deferred();
  let active = 0;
  const candidates = Array.from({ length: 500 }, (_, i) => assignedQuizTransaction(db, {
    ...identity, quizTakerId: `student-${i}`,
  }, async () => { if (++active === 500) entered.resolve(); await release.promise; }));
  try { await within(entered.promise); assert.equal(active, 500); }
  finally { release.resolve(); await Promise.all(candidates); }
});

test('duplicate requests for one student stay serialized and see the first completed result', async () => {
  const { db } = setup();
  const entered = deferred(), release = deferred();
  let writes = 0, secondEntered = false;
  const first = assignedQuizTransaction(db, identity, async (_tx, assignment) => {
    entered.resolve(); await release.promise; writes++; assignment.status = 'completed'; return 'saved-result';
  });
  await entered.promise;
  const second = assignedQuizTransaction(db, identity, async (_tx, assignment) => {
    secondEntered = true; assert.equal(assignment.status, 'completed'); return 'saved-result';
  });
  try { await setImmediate(); assert.equal(secondEntered, false); }
  finally { release.resolve(); assert.deepEqual(await Promise.all([first, second]), ['saved-result', 'saved-result']); }
  assert.equal(writes, 1);
});

test('admin question replacement waits until student submissions release their shared paper lock', async () => {
  const { db } = setup();
  const entered = deferred(), release = deferred();
  let editing = false;
  const student = assignedQuizTransaction(db, identity, async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const edit = db.$transaction(async (tx) => { await lockQuiz(tx, identity.quizId); editing = true; });
  try { await setImmediate(); assert.equal(editing, false); }
  finally { release.resolve(); await Promise.all([student, edit]); }
  assert.equal(editing, true);
});

test('students wait for an in-progress paper replacement before reading the assignment', async () => {
  const { db } = setup();
  const entered = deferred(), release = deferred();
  let paper = 'old', submitted = false;
  const edit = db.$transaction(async (tx) => { await lockQuiz(tx, identity.quizId); entered.resolve(); await release.promise; paper = 'new'; });
  await entered.promise;
  const student = assignedQuizTransaction(db, identity, async () => { submitted = true; assert.equal(paper, 'new'); });
  try { await setImmediate(); assert.equal(submitted, false); }
  finally { release.resolve(); await Promise.all([edit, student]); }
});

test('slow database round trips have an explicit transaction budget and failed locks can be retried', async () => {
  let options;
  const db = { $transaction: async (run, supplied) => {
    options = supplied;
    let elapsed = 0;
    return run({ $queryRaw: async () => {
      elapsed += 3000;
      assert.ok(elapsed <= supplied.timeout, 'cold database reads should not exhaust Prisma default timeout');
    }, assignedQuiz: { findFirst: async () => ({ status: 'in-progress' }) } });
  } };
  await assignedQuizTransaction(db, identity, async () => {});
  assert.deepEqual(options, { maxWait: 10000, timeout: 20000 });
  const { db: locked } = setup();
  await assert.rejects(assignedQuizTransaction(locked, identity, async () => { throw new Error('Rolled back'); }));
  assert.equal(await within(assignedQuizTransaction(locked, identity, async () => 'retried')), 'retried');
});

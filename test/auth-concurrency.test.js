const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { singleFlight } = require('../utils/single-flight');

const pending = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('overlapping reads share a query, different identities proceed independently, and results are not cached', async () => {
  const first = pending();
  let calls = 0;
  const read = singleFlight(id => { calls++; return id === 'first' && calls === 1 ? first.promise : id; });
  const requests = Array.from({ length: 100 }, () => read('first'));
  await tick();
  assert.equal(calls, 1);
  assert.equal(await read('second'), 'second');
  first.resolve('saved');
  assert.deepEqual(await Promise.all(requests), Array(100).fill('saved'));
  assert.equal(await read('first'), 'first');
  assert.equal(calls, 3);
});

test('failed reads release their entry so an outage cannot poison later requests', async () => {
  let calls = 0;
  const read = singleFlight(() => { if (++calls === 1) throw new Error('pool timeout'); return 'recovered'; });
  await assert.rejects(read('student'), /pool timeout/);
  assert.equal(await read('student'), 'recovered');
});

let load, queries = 0;
const databasePath = require.resolve('../utils/database');
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true,
  exports: { quizTaker: { findUnique: async () => { queries++; return load(); } } } };
const { verifyQuizTaker } = require('../middleware/auth');
const secret = 'local-auth-concurrency-test';
const previous = process.env.JWT_SECRET;
process.env.JWT_SECRET = secret;
test.after(() => { if (previous === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previous; });
async function authenticate(token) {
  const res = { statusCode: 200, body: null, allowed: false,
    status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; return this; } };
  await verifyQuizTaker({ header: () => `Bearer ${token}` }, res, () => { res.allowed = true; });
  return res;
}

test('100 concurrent requests from one student use one database lookup and later deactivation takes effect immediately', async () => {
  const lookup = pending();
  load = () => lookup.promise;
  queries = 0;
  const token = jwt.sign({ id: 'student', role: 'quiztaker' }, secret);
  const requests = Array.from({ length: 100 }, () => authenticate(token));
  await tick();
  assert.equal(queries, 1);
  const student = { id: 'student', email: 'student@example.com', accountType: 'premium', isActive: true };
  lookup.resolve(student);
  assert((await Promise.all(requests)).every(result => result.allowed));
  load = () => ({ ...student, isActive: false });
  const deactivated = await authenticate(token);
  assert.equal(deactivated.statusCode, 403);
  assert.equal(deactivated.allowed, false);
  assert.equal(queries, 2);
});

test('JWT signature and expiry are checked before any account lookup', async () => {
  const before = queries;
  const invalid = jwt.sign({ id: 'student', role: 'quiztaker' }, 'wrong-secret');
  const expired = jwt.sign({ id: 'student', role: 'quiztaker' }, secret, { expiresIn: -1 });
  for (const token of [invalid, expired]) {
    assert.equal((await authenticate(token)).statusCode, 401);
  }
  assert.equal(queries, before);
});

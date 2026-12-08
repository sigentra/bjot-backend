const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { transporter } = require('../utils/emailService');

let students, sent, mailError, reads;
const copy = value => structuredClone(value);
const originalSend = transporter.sendMail;
const originalPortalUrl = process.env.STUDENT_APP_URL;
process.env.STUDENT_APP_URL = 'https://students.example';
transporter.sendMail = async mail => {
  if (mailError) throw mailError;
  sent.push(mail);
  return { messageId: 'test-resend' };
};
after(() => {
  transporter.sendMail = originalSend;
  if (originalPortalUrl === undefined) delete process.env.STUDENT_APP_URL;
  else process.env.STUDENT_APP_URL = originalPortalUrl;
});
const db = { quizTaker: {
  findFirst: async ({ where, orderBy, select }) => {
    reads++;
    assert.equal(where.email.mode, 'insensitive');
    assert.equal(where.isActive, true);
    assert.deepEqual(where.accessCode, { not: null });
    assert.equal(select.accessCodeResentAt, true);
    assert.deepEqual(orderBy, [{ accountType: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }]);
    return copy(students.filter(student => student.email.toLowerCase() === where.email.equals && student.isActive && student.accessCode)
      .sort((a, b) => a.accountType.localeCompare(b.accountType) || a.createdAt - b.createdAt || a.id.localeCompare(b.id))[0] || null);
  },
  updateMany: async ({ where, data }) => {
    const matches = students.filter(student => student.id === where.id
      && (where.isActive === undefined || student.isActive === where.isActive)
      && (where.accessCode === undefined || student.accessCode === where.accessCode)
      && (where.accessCodeResentAt === undefined || student.accessCodeResentAt?.getTime() === where.accessCodeResentAt.getTime())
      && (!where.OR || student.accessCodeResentAt === null || student.accessCodeResentAt <= where.OR[1].accessCodeResentAt.lte));
    for (const student of matches) Object.assign(student, data);
    return { count: matches.length };
  },
} };
const databasePath = require.resolve('../utils/database');
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: db };
const router = require('../routes/auth');
const handler = router.stack.find(layer => layer.route?.path === '/quiztaker/resend-access-code').route.stack[0].handle;
async function resend(body) {
  const res = { statusCode: 200, headers: {}, set(key, value) { this.headers[key] = value; return this; },
    status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ body }, res);
  return res;
}
beforeEach(() => {
  students = [{ id: 'student', name: '<Scholar & student>', email: 'Student@Example.com', accessCode: 'ABC234XYZ',
    accountType: 'regular', isActive: true, accessCodeResentAt: null, createdAt: new Date(0), subscriptionLevel: null }];
  sent = []; mailError = null; reads = 0;
});

test('registration email matching is trimmed and case insensitive; only email receives the unchanged code', async () => {
  const before = copy(students[0]);
  const res = await resend({ email: '  STUDENT@example.COM  ' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, before.email);
  assert.match(sent[0].text, /ABC234XYZ/);
  assert.match(sent[0].text, /https:\/\/students.example\/login/);
  assert.match(sent[0].html, /&lt;Scholar &amp; student&gt;/);
  assert.doesNotMatch(sent[0].html, /premium account has been successfully created/);
  assert.doesNotMatch(JSON.stringify(res.body), /ABC234XYZ|accessCode|token|Student@Example/);
  assert.equal(students[0].accessCode, before.accessCode);
  assert.equal(students[0].accountType, before.accountType);
  assert.equal(students[0].subscriptionLevel, before.subscriptionLevel);
});

test('unknown, inactive, and code-less accounts get the same confirmation without email', async () => {
  const success = await resend({ email: 'student@example.com' });
  sent = [];
  const unknown = await resend({ email: 'unknown@example.com' });
  assert.deepEqual(unknown.body, success.body);
  students[0].isActive = false;
  assert.deepEqual((await resend({ email: 'student@example.com' })).body, success.body);
  students[0].isActive = true;
  students[0].accessCode = null;
  assert.deepEqual((await resend({ email: 'student@example.com' })).body, success.body);
  assert.equal(sent.length, 0);
});

test('invalid email inputs never reach the database or SMTP', async () => {
  for (const email of [undefined, null, {}, [], 123, '', 'student', 'student@', 'a b@example.com', `${'a'.repeat(250)}@example.com`]) {
    assert.equal((await resend({ email })).statusCode, 400);
  }
  assert.equal((await resend(undefined)).statusCode, 400);
  assert.equal(reads, 0);
  assert.equal(sent.length, 0);
});

test('concurrent and repeated resend requests produce one email within the one-minute cooldown', async () => {
  const responses = await Promise.all(Array.from({ length: 20 }, () => resend({ email: 'student@example.com' })));
  assert(responses.every(res => res.statusCode === 200));
  assert.equal(sent.length, 1);
  assert(students[0].accessCodeResentAt instanceof Date);
  students[0].accessCodeResentAt = new Date(Date.now() - 61000);
  await resend({ email: 'student@example.com' });
  assert.equal(sent.length, 2);
});

test('SMTP failure releases the claim and allows the original code to be retried', async () => {
  mailError = Object.assign(new Error('SMTP rejected; private details'), { code: 'ECONNECTION' });
  const failed = await resend({ email: 'student@example.com' });
  assert.equal(failed.statusCode, 503);
  assert.doesNotMatch(JSON.stringify(failed.body), /private details|ABC234XYZ/);
  assert.equal(students[0].accessCodeResentAt, null);
  mailError = null;
  assert.equal((await resend({ email: 'student@example.com' })).statusCode, 200);
  assert.equal(sent.length, 1);
});

test('legacy duplicates prefer the premium account and send only to its stored address', async () => {
  students.push({ ...copy(students[0]), id: 'premium', accountType: 'premium', accessCode: 'PRM234XYZ' });
  await resend({ email: 'student@example.com', accessCode: 'UNTRUSTED', recipient: 'someone@example.com' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'Student@Example.com');
  assert.match(sent[0].text, /PRM234XYZ/);
  assert.doesNotMatch(sent[0].text, /UNTRUSTED/);
  assert.equal(students[0].accessCodeResentAt, null);
});

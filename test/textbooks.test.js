const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');

const id = (n) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const studentId = id(1), adminId = id(2), subjectId = id(3), otherSubjectId = id(4);
let student, subjects, books, signedDownloads, uploadError;
const project = (book, select) => select ? Object.fromEntries(Object.keys(select).map((key) =>
  [key, key === 'subject' ? subjects.find((subject) => subject.id === book.subjectId) : book[key]])) : book;
const matching = (book, where = {}) => {
  const subject = subjects.find((item) => item.id === book.subjectId);
  return (!where.id || book.id === where.id) && (where.isPublished === undefined || book.isPublished === where.isPublished) &&
    (!where.uploadCompletedAt || book.uploadCompletedAt !== null) && (!where.subject || (subject.isActive &&
      subject.students.includes(where.subject.quizTakerQuestionSets.some.quizTakerId)));
};
const database = {
  admin: { findUnique: async ({ where }) => where.id === adminId ? { id: adminId, role: 'admin' } : null },
  quizTaker: { findUnique: async ({ where }) => where.id === studentId ? student : null },
  questionSet: {
    findFirst: async ({ where }) => subjects.find((subject) => subject.id === where.id && subject.isActive),
    findMany: async () => subjects.filter((subject) => subject.isActive).map(({ id, title }) => ({ id, title })),
  },
  textbook: {
    findMany: async ({ where, select }) => books.filter((book) => matching(book, where)).map((book) => project(book, select)),
    findFirst: async ({ where }) => books.find((book) => matching(book, where)),
    findUnique: async ({ where }) => books.find((book) => book.id === where.id),
    create: async ({ data, select }) => { const book = { ...data, isPublished: false, uploadCompletedAt: null, createdAt: new Date() }; books.push(book); return project(book, select); },
    update: async ({ where, data, select }) => { const book = books.find((book) => book.id === where.id); Object.assign(book, data); return project(book, select); },
    delete: async ({ where }) => { books = books.filter((book) => book.id !== where.id); },
  },
};
const databasePath = require.resolve('../utils/database');
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: database };
const storagePath = require.resolve('../utils/textbook-storage');
require.cache[storagePath] = { id: storagePath, filename: storagePath, loaded: true, exports: {
  MAX_TEXTBOOK_BYTES: 50 * 1024 * 1024, DOWNLOAD_SECONDS: 60,
  createUploadUrl: async () => 'https://private.example/upload',
  verifyUpload: async () => { if (uploadError) throw Object.assign(new Error('Invalid PDF'), { status: 400 }); },
  createDownloadUrl: async () => { signedDownloads++; return 'https://private.example/signed-download'; },
  deleteFile: async () => {},
} };
process.env.JWT_SECRET = 'textbooks-test-secret';
const app = express();
app.use(express.json());
app.use('/api/textbooks', require('../routes/textbooks'));
let server, base;
test.before(async () => {
  server = await new Promise((resolve, reject) => {
    const value = app.listen(0, '127.0.0.1', (error) => error ? reject(error) : resolve(value));
  });
  base = `http://127.0.0.1:${server.address().port}/api/textbooks`;
});
test.after(() => server ? new Promise((resolve) => server.close(resolve)) : undefined);
test.beforeEach(() => {
  student = { id: studentId, email: 'student@example.com', accountType: 'premium', subscriptionLevel: 'pro', isActive: true,
    subscriptionExpiresAt: new Date(Date.now() + 86400000) };
  subjects = [{ id: subjectId, title: 'Physics', isActive: true, students: [studentId] },
    { id: otherSubjectId, title: 'Chemistry', isActive: true, students: [] }];
  books = [subjectId, otherSubjectId].map((subjectId, index) => ({ id: id(10 + index), subjectId, title: 'Textbook', description: '',
    fileName: 'book.pdf', fileSize: 500, objectKey: `textbooks/${index}.pdf`, isPublished: true, uploadCompletedAt: new Date() }));
  signedDownloads = 0; uploadError = false;
});
async function request(path, { role = 'quiztaker', method = 'GET', body } = {}) {
  const token = role ? jwt.sign({ id: role === 'admin' ? adminId : studentId, role }, process.env.JWT_SECRET) : null;
  const response = await fetch(`${base}${path}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}),
    'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
}

test('textbook endpoints require authentication and admin writes reject student tokens', async () => {
  assert.equal((await request('/books', { role: null })).status, 401);
  for (const [path, method] of [['/admin/books', 'GET'], ['/admin/subjects', 'GET'], ['/admin/uploads', 'POST'],
    [`/admin/books/${id(10)}`, 'DELETE'], [`/admin/books/${id(10)}`, 'PATCH'], [`/admin/books/${id(10)}/complete`, 'POST'],
    [`/admin/books/${id(10)}/download`, 'GET']]) {
    assert.equal((await request(path, { method, body: method === 'POST' || method === 'PATCH' ? {} : undefined })).status, 403);
  }
});

test('active Pro and Pro Max students see only published textbooks for their assigned subjects', async () => {
  for (const level of ['pro', 'pro-max']) {
    student.subscriptionLevel = level;
    const response = await request('/books');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.textbooks.map((book) => book.id), [id(10)]);
    assert.equal('objectKey' in response.body.textbooks[0], false);
    assert.equal(response.cache, 'private, no-store');
    assert.equal((await request(`/books/${id(10)}/download`)).status, 200);
  }
});

test('regular, Lite, legacy premium, and expired subscriptions cannot list or download textbooks', async () => {
  for (const change of [{ accountType: 'regular' }, { subscriptionLevel: 'lite' }, { subscriptionLevel: null },
    { subscriptionLevel: 'pro', subscriptionExpiresAt: new Date(Date.now() - 1000) }]) {
    Object.assign(student, { accountType: 'premium', subscriptionLevel: 'pro', subscriptionExpiresAt: null }, change);
    for (const path of ['/books', `/books/${id(10)}/download`]) {
      const response = await request(path);
      assert.equal(response.status, 403);
      assert.equal(response.body.code, 'PRO_REQUIRED');
    }
  }
  assert.equal(signedDownloads, 0);
});

test('inactive students and admin tokens cannot access the student library', async () => {
  assert.equal((await request('/books', { role: 'admin' })).status, 403);
  student.isActive = false;
  assert.equal((await request(`/books/${id(10)}/download`)).status, 403);
});

test('direct IDs cannot bypass enrollment, subject status, publication, or upload completion', async () => {
  assert.equal((await request(`/books/${id(11)}/download`)).status, 404);
  for (const change of [{ isPublished: false }, { uploadCompletedAt: null }]) {
    Object.assign(books[0], { isPublished: true, uploadCompletedAt: new Date() }, change);
    assert.equal((await request(`/books/${id(10)}/download`)).status, 404);
    assert.equal((await request('/books')).body.textbooks.length, 0);
  }
  Object.assign(books[0], { isPublished: true, uploadCompletedAt: new Date() });
  subjects[0].isActive = false;
  assert.equal((await request(`/books/${id(10)}/download`)).status, 404);
  subjects[0].isActive = true;
  subjects[0].students = [];
  assert.equal((await request(`/books/${id(10)}/download`)).status, 404);
  assert.equal(signedDownloads, 0);
});

const validUpload = () => ({ subjectId, title: ' Essential Physics ', description: 'Revision guide',
  fileName: 'physics.pdf', fileSize: 100, contentType: 'application/pdf' });
test('admin upload stays private until validated and published, and can be unpublished and removed', async () => {
  const uploaded = await request('/admin/uploads', { role: 'admin', method: 'POST', body: validUpload() });
  assert.equal(uploaded.status, 201);
  const book = uploaded.body.textbook;
  assert.equal(book.title, 'Essential Physics');
  assert.equal(book.isPublished, false);
  assert.equal('objectKey' in book, false);
  assert.equal((await request('/books')).body.textbooks.length, 1);
  assert.equal((await request(`/admin/books/${book.id}`, { role: 'admin', method: 'PATCH', body: { isPublished: true } })).status, 409);
  uploadError = true;
  assert.equal((await request(`/admin/books/${book.id}/complete`, { role: 'admin', method: 'POST', body: { isPublished: true } })).status, 400);
  uploadError = false;
  assert.equal((await request(`/admin/books/${book.id}/complete`, { role: 'admin', method: 'POST', body: { isPublished: true } })).status, 200);
  assert.equal((await request(`/books/${book.id}/download`)).status, 200);
  assert.equal((await request(`/admin/books/${book.id}`, { role: 'admin', method: 'PATCH', body: { isPublished: false } })).status, 200);
  assert.equal((await request(`/books/${book.id}/download`)).status, 404);
  assert.equal((await request(`/admin/books/${book.id}`, { role: 'admin', method: 'DELETE' })).status, 200);
  assert.equal((await request(`/admin/books/${book.id}/download`, { role: 'admin' })).status, 404);
});

test('invalid metadata, files, subjects, and IDs are rejected', async () => {
  for (const change of [{ title: ' ' }, { title: 'x'.repeat(256) }, { description: 'x'.repeat(2001) },
    { fileSize: 52428801 }, { fileSize: -1 }, { fileSize: 1.5 }, { fileSize: '100' }, { contentType: 'image/png' },
    { fileName: '../book.pdf' }, { fileName: 'book.exe' }, { subjectId: 'invalid' }, { subjectId: [subjectId] }, { description: 123 }]) {
    assert.equal((await request('/admin/uploads', { role: 'admin', method: 'POST', body: { ...validUpload(), ...change } })).status, 400);
  }
  assert.equal((await request('/admin/uploads', { role: 'admin', method: 'POST', body: { ...validUpload(), subjectId: id(99) } })).status, 404);
  assert.equal((await request('/books/invalid/download')).status, 400);
  assert.equal((await request(`/books/${id(99)}/download`)).status, 404);
});

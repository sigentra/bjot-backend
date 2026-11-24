const test = require('node:test');
const assert = require('node:assert/strict');
const { S3Client } = require('@aws-sdk/client-s3');
const storage = require('../utils/textbook-storage');
const send = S3Client.prototype.send;
const keys = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_TEXTBOOK_BUCKET_NAME', 'R2_BUCKET_NAME', 'R2_JURISDICTION'];
let previous;
test.beforeEach(() => {
  previous = keys.map((key) => process.env[key]);
  Object.assign(process.env, { R2_ACCOUNT_ID: 'a'.repeat(32), R2_ACCESS_KEY_ID: 'test-access', R2_SECRET_ACCESS_KEY: 'test-secret',
    R2_TEXTBOOK_BUCKET_NAME: 'private-textbooks', R2_BUCKET_NAME: 'public-media', R2_JURISDICTION: 'default' });
});
test.afterEach(() => {
  S3Client.prototype.send = send;
  keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
});

test('upload signatures bind the PDF type and file size; downloads expire after 60 seconds', async () => {
  const upload = new URL(await storage.createUploadUrl('textbooks/test.pdf', 500));
  assert.equal(upload.hostname, `${'a'.repeat(32)}.r2.cloudflarestorage.com`);
  assert.equal(upload.pathname, '/private-textbooks/textbooks/test.pdf');
  assert.equal(upload.searchParams.get('X-Amz-Expires'), '300');
  assert.match(upload.searchParams.get('X-Amz-SignedHeaders'), /content-type/);
  assert.match(upload.searchParams.get('X-Amz-SignedHeaders'), /content-length/);
  const download = new URL(await storage.createDownloadUrl('textbooks/test.pdf', 'book"\r\n.pdf'));
  assert.equal(download.searchParams.get('X-Amz-Expires'), '60');
  assert.equal(download.searchParams.get('response-content-type'), 'application/pdf');
  assert.equal(download.searchParams.get('response-cache-control'), 'private, no-store');
  assert.equal(download.searchParams.get('response-content-disposition'), 'inline; filename="book___.pdf"');
});

test('private storage configuration is required and cannot reuse the public media bucket', async () => {
  delete process.env.R2_TEXTBOOK_BUCKET_NAME;
  await assert.rejects(storage.createUploadUrl('test.pdf', 500), { status: 503 });
  process.env.R2_TEXTBOOK_BUCKET_NAME = 'public-media';
  await assert.rejects(storage.createUploadUrl('test.pdf', 500), { status: 503 });
});

test('upload completion checks stored size, MIME type, and PDF signature', async () => {
  let size = 500, mime = 'application/pdf', signature = '%PDF-';
  S3Client.prototype.send = async function (command) {
    if (command.constructor.name === 'HeadObjectCommand') return { ContentLength: size, ContentType: mime };
    assert.equal(command.input.Range, 'bytes=0-4');
    return { Body: { transformToByteArray: async () => Buffer.from(signature) } };
  };
  await storage.verifyUpload('test.pdf', 500);
  size = 501;
  await assert.rejects(storage.verifyUpload('test.pdf', 500), { status: 400 });
  size = 500; mime = 'image/png';
  await assert.rejects(storage.verifyUpload('test.pdf', 500), { status: 400 });
  mime = 'application/pdf'; signature = '<html';
  await assert.rejects(storage.verifyUpload('test.pdf', 500), { status: 400 });
});

test('missing uploads return a retryable completion error', async () => {
  S3Client.prototype.send = async () => { throw { $metadata: { httpStatusCode: 404 } }; };
  await assert.rejects(storage.verifyUpload('missing.pdf', 500), { status: 409 });
});

test('only the server can read PDF bytes for rendering; unexpected storage objects are rejected', async () => {
  let size = 500;
  S3Client.prototype.send = async () => ({ ContentLength: size, ContentType: 'application/pdf',
    Body: { transformToByteArray: async () => Buffer.from('%PDF-test'), destroy() {} } });
  assert.equal(Buffer.from(await storage.readFile('test.pdf')).toString(), '%PDF-test');
  size = storage.MAX_TEXTBOOK_BYTES + 1;
  await assert.rejects(storage.readFile('test.pdf'), { status: 422 });
});

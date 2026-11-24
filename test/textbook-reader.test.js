const test = require('node:test');
const assert = require('node:assert/strict');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const { textbookPdf } = require('./helpers/pdf-fixture');
let reads = 0;
const storagePath = require.resolve('../utils/textbook-storage');
require.cache[storagePath] = { id: storagePath, filename: storagePath, loaded: true, exports: {
  readFile: async (key) => { reads++; return key === 'invalid.pdf' ? Buffer.from('%PDF-broken') : textbookPdf(); },
} };
const reader = require('../utils/textbook-reader');
const book = { objectKey: 'textbook.pdf', uploadCompletedAt: new Date('2026-11-24') };

test('real PDFs are rendered into distinct, readable WebP pages without returning PDF bytes', async () => {
  assert.equal(await reader.getPageCount(book), 2);
  const first = await reader.renderPage(book, 1);
  const second = await reader.renderPage(book, 2);
  for (const bytes of [first, second]) {
    assert.equal(bytes.subarray(0, 4).toString(), 'RIFF');
    assert.equal(bytes.subarray(8, 12).toString(), 'WEBP');
    const image = await loadImage(bytes);
    assert.equal(image.width, 600);
    assert.equal(image.height, 800);
    const canvas = createCanvas(600, 800);
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const corner = context.getImageData(5, 5, 1, 1).data;
    assert.ok(corner[0] > 200 && corner[1] > 200 && corner[2] > 180);
    // Check that standard-font text was rendered, rather than delivering blank pages.
    const text = context.getImageData(50, 100, 500, 60).data;
    assert.ok(text.some((value, index) => index % 4 !== 3 && value < 80));
  }
  assert.notDeepEqual(first, second);
  assert.deepEqual(await reader.renderPage(book, 1), first);
  assert.equal(reads, 1, 'page navigation reuses a bounded source cache');
});

test('rendering rejects invalid page numbers and malformed PDFs', async () => {
  for (const page of [0, 3, 1.5]) await assert.rejects(reader.renderPage(book, page), { status: 404 });
  await assert.rejects(reader.getPageCount({ ...book, objectKey: 'invalid.pdf' }), { status: 422 });
});

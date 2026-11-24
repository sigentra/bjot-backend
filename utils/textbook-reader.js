const path = require('node:path');
const storage = require('./textbook-storage');

const PDF_ROOT = path.dirname(require.resolve('pdfjs-dist/package.json'));
const CACHE_MS = 120000;
const MAX_IMAGE_CACHE_BYTES = 16 * 1024 * 1024;
let sourceCache;
let imageCacheBytes = 0;
let activeJobs = 0;
const pageCounts = new Map();
const images = new Map();
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const versionKey = (book) => `${book.objectKey}:${new Date(book.uploadCompletedAt).getTime()}`;

async function withDocument(book, action) {
  // Bound simultaneous PDF copies and canvases in a serverless process.
  if (activeJobs >= 2) fail(503, 'The textbook reader is busy. Please try again.');
  activeJobs++;
  let task;
  try {
    const key = versionKey(book);
    if (!sourceCache || sourceCache.key !== key || sourceCache.expiresAt <= Date.now()) {
      sourceCache = { key, expiresAt: Date.now() + CACHE_MS, data: storage.readFile(book.objectKey) };
    }
    const cached = sourceCache;
    let bytes;
    try { bytes = await cached.data; }
    catch (error) { if (sourceCache === cached) sourceCache = undefined; throw error; }
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    task = getDocument({ data: new Uint8Array(bytes), isEvalSupported: false,
      standardFontDataUrl: `${PDF_ROOT}/standard_fonts/`, cMapUrl: `${PDF_ROOT}/cmaps/`, cMapPacked: true,
      wasmUrl: `${PDF_ROOT}/wasm/`, useSystemFonts: false, verbosity: 0 });
    const document = await task.promise;
    pageCounts.delete(key);
    pageCounts.set(key, { count: document.numPages, expiresAt: Date.now() + CACHE_MS });
    if (pageCounts.size > 32) pageCounts.delete(pageCounts.keys().next().value);
    return await action(document);
  } catch (error) {
    if (['PasswordException', 'InvalidPDFException', 'FormatError'].includes(error.name)) {
      fail(422, 'This PDF cannot be displayed. Please ask your tutor for an unlocked, valid PDF.');
    }
    throw error;
  } finally {
    try { if (task) await task.destroy(); }
    finally { activeJobs--; }
  }
}

async function getPageCount(book) {
  const cached = pageCounts.get(versionKey(book));
  if (cached && cached.expiresAt > Date.now()) return cached.count;
  return withDocument(book, (document) => document.numPages);
}

async function renderPage(book, pageNumber) {
  const key = `${versionKey(book)}:${pageNumber}`;
  const cached = images.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.bytes;
  const bytes = await withDocument(book, async (document) => {
    if (!Number.isSafeInteger(pageNumber) || pageNumber < 1 || pageNumber > document.numPages) fail(404, 'Textbook page not found.');
    const page = await document.getPage(pageNumber);
    const original = page.getViewport({ scale: 1 });
    const scale = Math.min(2, 1400 / original.width, 4096 / original.height,
      Math.sqrt(3000000 / (original.width * original.height)));
    const viewport = page.getViewport({ scale });
    const { createCanvas } = require('@napi-rs/canvas');
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    try {
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      return await canvas.encode('webp', 85);
    } finally { canvas.width = 0; canvas.height = 0; }
  });
  const previous = images.get(key);
  if (previous) { imageCacheBytes -= previous.bytes.length; images.delete(key); }
  images.set(key, { bytes, expiresAt: Date.now() + CACHE_MS });
  imageCacheBytes += bytes.length;
  while (imageCacheBytes > MAX_IMAGE_CACHE_BYTES || images.size > 32) {
    const oldest = images.keys().next().value;
    imageCacheBytes -= images.get(oldest).bytes.length;
    images.delete(oldest);
  }
  return bytes;
}

module.exports = { getPageCount, renderPage };

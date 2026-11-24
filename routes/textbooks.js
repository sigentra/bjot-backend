const express = require('express');
const { randomUUID } = require('node:crypto');
const prisma = require('../utils/database');
const { verifyAdmin, verifyQuizTaker } = require('../middleware/auth');
const { subscriptionFor } = require('../utils/subscriptions');
const storage = require('../utils/textbook-storage');
const reader = require('../utils/textbook-reader');

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const summary = { id: true, title: true, description: true, subjectId: true, fileName: true, fileSize: true,
  isPublished: true, uploadCompletedAt: true, createdAt: true, subject: { select: { id: true, title: true } } };
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const handle = (action) => async (req, res) => {
  try { await action(req, res); }
  catch (error) {
    if (!error.status) console.error('Textbook request failed:', error);
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Unable to complete textbook request.' });
  }
};
router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
router.use('/admin', verifyAdmin);

router.get('/admin/subjects', handle(async (_req, res) => {
  const subjects = await prisma.questionSet.findMany({ where: { isActive: true }, select: { id: true, title: true }, orderBy: { title: 'asc' } });
  res.json({ success: true, subjects });
}));

router.get('/admin/books', handle(async (_req, res) => {
  const textbooks = await prisma.textbook.findMany({ select: summary, orderBy: { createdAt: 'desc' } });
  res.json({ success: true, textbooks });
}));

router.post('/admin/uploads', handle(async (req, res) => {
  const { subjectId, fileSize, contentType } = req.body || {};
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
  const fileName = typeof req.body?.fileName === 'string' ? req.body.fileName.trim() : '';
  if (typeof subjectId !== 'string' || !UUID.test(subjectId) || !title || title.length > 255 ||
    (req.body?.description !== undefined && typeof req.body.description !== 'string') || description.length > 2000 || !fileName ||
    fileName.length > 255 || /[\x00-\x1f/\\]/.test(fileName) || !/\.pdf$/i.test(fileName) || contentType !== 'application/pdf' ||
    !Number.isSafeInteger(fileSize) || fileSize < 5 || fileSize > storage.MAX_TEXTBOOK_BYTES) {
    fail(400, 'Choose a subject, enter a title, and select a PDF of at most 50 MB.');
  }
  const subject = await prisma.questionSet.findFirst({ where: { id: subjectId, isActive: true }, select: { id: true } });
  if (!subject) fail(404, 'Active subject not found.');
  const id = randomUUID();
  const objectKey = `textbooks/${id}.pdf`;
  const uploadUrl = await storage.createUploadUrl(objectKey, fileSize);
  const textbook = await prisma.textbook.create({ data: { id, subjectId, title, description, fileName, fileSize,
    objectKey, createdById: req.admin.id }, select: summary });
  res.status(201).json({ success: true, textbook, uploadUrl });
}));

router.post('/admin/books/:id/complete', handle(async (req, res) => {
  if (!UUID.test(req.params.id) || typeof req.body?.isPublished !== 'boolean') fail(400, 'Invalid textbook completion request.');
  const current = await prisma.textbook.findUnique({ where: { id: req.params.id } });
  if (!current) fail(404, 'Textbook not found.');
  await storage.verifyUpload(current.objectKey, current.fileSize);
  const textbook = await prisma.textbook.update({ where: { id: current.id },
    data: { uploadCompletedAt: new Date(), isPublished: req.body.isPublished }, select: summary });
  res.json({ success: true, textbook });
}));

router.patch('/admin/books/:id', handle(async (req, res) => {
  if (!UUID.test(req.params.id) || typeof req.body?.isPublished !== 'boolean') fail(400, 'Invalid textbook publication request.');
  const current = await prisma.textbook.findUnique({ where: { id: req.params.id } });
  if (!current) fail(404, 'Textbook not found.');
  if (req.body.isPublished && !current.uploadCompletedAt) fail(409, 'Complete the PDF upload before publishing.');
  const textbook = await prisma.textbook.update({ where: { id: current.id }, data: { isPublished: req.body.isPublished }, select: summary });
  res.json({ success: true, textbook });
}));

router.get('/admin/books/:id/download', handle(async (req, res) => {
  if (!UUID.test(req.params.id)) fail(400, 'Invalid textbook ID.');
  const book = await prisma.textbook.findUnique({ where: { id: req.params.id } });
  if (!book?.uploadCompletedAt) fail(404, 'Uploaded textbook not found.');
  res.json({ success: true, url: await storage.createDownloadUrl(book.objectKey, book.fileName), expiresIn: storage.DOWNLOAD_SECONDS });
}));

router.delete('/admin/books/:id', handle(async (req, res) => {
  if (!UUID.test(req.params.id)) fail(400, 'Invalid textbook ID.');
  const book = await prisma.textbook.findUnique({ where: { id: req.params.id } });
  if (!book) fail(404, 'Textbook not found.');
  // Keep the record available for retry if storage deletion fails.
  await storage.deleteFile(book.objectKey);
  await prisma.textbook.delete({ where: { id: book.id } });
  res.json({ success: true });
}));

router.use(verifyQuizTaker);
router.use(function requireTextbookPlan(req, res, next) {
  if (!subscriptionFor(req.quizTaker).hasProAccess) {
    return res.status(403).json({ success: false, code: 'PRO_REQUIRED',
      message: 'Choose an active Pro or Pro Max plan to access textbooks.', upgradeUrl: '/pricing' });
  }
  next();
});
const studentAccess = (studentId) => ({ isPublished: true, uploadCompletedAt: { not: null },
  subject: { isActive: true, quizTakerQuestionSets: { some: { quizTakerId: studentId } } } });

router.get('/books', handle(async (req, res) => {
  const textbooks = await prisma.textbook.findMany({ where: studentAccess(req.quizTaker.id), select: summary,
    orderBy: [{ subject: { title: 'asc' } }, { title: 'asc' }] });
  res.json({ success: true, textbooks });
}));

async function studentBook(req) {
  if (!UUID.test(req.params.id)) fail(400, 'Invalid textbook ID.');
  const book = await prisma.textbook.findFirst({ where: { id: req.params.id, ...studentAccess(req.quizTaker.id) } });
  if (!book) fail(404, 'Textbook not found for your subjects.');
  return book;
}

router.get('/books/:id/reader', handle(async (req, res) => {
  const book = await studentBook(req);
  res.json({ success: true, textbook: { id: book.id, title: book.title }, pageCount: await reader.getPageCount(book) });
}));

router.get('/books/:id/pages/:page', handle(async (req, res) => {
  if (!/^[1-9]\d{0,5}$/.test(req.params.page)) fail(400, 'Invalid textbook page.');
  const book = await studentBook(req);
  const image = await reader.renderPage(book, Number(req.params.page));
  res.set({ 'Content-Type': 'image/webp', 'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Disposition': 'inline' });
  res.send(image);
}));

router.get('/books/:id/download', (_req, res) => res.status(403).json({
  success: false, code: 'DOWNLOAD_DISABLED', message: 'Textbooks are available only in the online reader.',
}));

module.exports = router;

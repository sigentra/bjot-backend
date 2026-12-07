const express = require('express');
const XLSX = require('xlsx');
const Papa = require('papaparse');
const router = express.Router();
const { verifyAdmin } = require('../middleware/auth');
const prisma = require('../utils/database');
const { AUTO_GRADED_TYPES } = require('../utils/public-exam');

const TYPES = new Set(['multiple-choice', 'essay', 'true-false', 'fill-in-the-blanks']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INCLUDE = {
  createdBy: { select: { id: true, email: true } },
  batches: { include: { questions: { orderBy: { orderNum: 'asc' } } }, orderBy: { batchNumber: 'asc' } },
  topics: { include: { _count: { select: { questions: true } } }, orderBy: { name: 'asc' } },
  questions: { orderBy: { orderNum: 'asc' } },
};

const parseQuestion = (source, index) => {
  const row = Object.fromEntries(Object.entries(source).map(([key, value]) => [key.trim().toLowerCase(), value]));
  const type = String(row.type || '').trim().toLowerCase();
  const question = String(row.question || '').trim();
  if (!TYPES.has(type) || !question) return null;
  const answer = row.correctanswer ?? row['correct answer'];
  const result = { type, question, passage: String(row.passage || '').trim(), diagram: row.diagram ? String(row.diagram).trim() : null, diagramAlt: String(row.diagramalt ?? row['diagram alt'] ?? '').trim(), points: Number.parseInt(row.points, 10) || 1, orderNum: index + 1 };
  if (type === 'multiple-choice') {
    const options = String(row.options || '').split('|').map((item) => item.trim()).filter(Boolean);
    if (!options.length || answer === undefined || String(answer).trim() === '') return null;
    result.options = options; result.correctAnswer = String(answer).trim();
  } else if (type === 'true-false') {
    const value = String(answer || '').trim().toLowerCase();
    if (['true', 't', '1'].includes(value)) result.correctAnswer = true;
    else if (['false', 'f', '0'].includes(value)) result.correctAnswer = false;
    else return null;
  } else result.correctAnswer = String(answer || '').trim();
  return result;
};

function parseUpload(file) {
  let rows;
  if (file.mimetype === 'text/csv') {
    const parsed = Papa.parse(file.buffer.toString('utf8'), { header: true, skipEmptyLines: true });
    if (parsed.errors.length) throw new Error('Error parsing CSV file');
    rows = parsed.data;
  } else {
    const workbook = XLSX.read(file.buffer, { type: 'buffer' });
    rows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { defval: '' });
  }
  return rows.map(parseQuestion).filter(Boolean);
}

function normalizeQuestions(questions, start, attrs = {}) {
  return questions.map((input, index) => ({
    type: input.type, question: input.question, passage: input.passage || '', diagram: input.diagram || null,
    diagramAlt: input.diagramAlt || '', options: input.options || null, correctAnswer: input.correctAnswer ?? null,
    points: Number(input.points) || 1, orderNum: start + index + 1, tags: input.tags || [], ...attrs,
  }));
}

async function refreshTotals(tx, questionSetId) {
  const questions = await tx.question.findMany({ where: { questionSetId, isArchived: false }, select: { points: true, batchId: true } });
  await tx.questionSet.update({ where: { id: questionSetId }, data: { questionCount: questions.length, totalPoints: questions.reduce((sum, item) => sum + item.points, 0) } });
  const batches = await tx.batch.findMany({ where: { questionSetId }, select: { id: true } });
  await Promise.all(batches.map(({ id }) => {
    const items = questions.filter((item) => item.batchId === id);
    return tx.batch.update({ where: { id }, data: { questionCount: items.length, totalPoints: items.reduce((sum, item) => sum + item.points, 0) } });
  }));
}

const getSet = (id, include = INCLUDE) => prisma.questionSet.findUnique({ where: { id }, include });

function topicCoverImageUrl(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 500) return false;
  try {
    const url = new URL(trimmed);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 500) return false;
    return url.href;
  } catch { return false; }
}

// Publish a reviewed question draft across several topics in one transaction.
// The organizer sends answer letters; stored answers use option text so all
// existing exam grading paths continue to compare the selected option value.
router.post('/topics/import', verifyAdmin, async (req, res) => {
  const body = req.body || {};
  const questionSetId = typeof body.questionSetId === 'string' ? body.questionSetId.trim() : '';
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const input = body.questions;
  if (!questionSetId && (!title || title.length > 255)) return res.status(400).json({ success: false, message: 'Enter a subject title of 255 characters or fewer' });
  if (!Array.isArray(input) || input.length < 1 || input.length > 500) return res.status(400).json({ success: false, message: 'Provide between 1 and 500 questions' });

  const questions = [];
  for (let index = 0; index < input.length; index++) {
    const item = input[index];
    const topic = typeof item?.topic === 'string' ? item.topic.trim() : '';
    const question = typeof item?.question === 'string' ? item.question.trim() : '';
    const options = item?.options;
    const letter = typeof item?.correctLetter === 'string' ? item.correctLetter.toUpperCase() : '';
    const explanation = typeof item?.explanation === 'string' ? item.explanation.trim() : '';
    if (!topic || topic.length > 255 || !question || question.length > 10000 || !Array.isArray(options) || options.length !== 4 ||
      options.some((value) => typeof value !== 'string' || !value.trim() || value.length > 2000) || !/^[A-D]$/.test(letter) || explanation.length > 10000) {
      return res.status(400).json({ success: false, message: `Question ${index + 1} has a missing or invalid topic, text, option, answer, or explanation` });
    }
    questions.push({ topic, question, options: options.map((value) => value.trim()), correctAnswer: options[letter.charCodeAt(0) - 65].trim(), explanation });
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const set = questionSetId
        ? await tx.questionSet.findUnique({ where: { id: questionSetId } })
        : await tx.questionSet.create({ data: { title, createdById: req.admin.id } });
      if (!set) return null;
      const existing = await tx.topic.findMany({ where: { questionSetId: set.id } });
      const topicByName = new Map(existing.map((item) => [item.name.toLocaleLowerCase(), item]));
      const uniqueNames = new Map(questions.map((item) => [item.topic.toLocaleLowerCase(), item.topic]));
      for (const [key, name] of uniqueNames) {
        if (!topicByName.has(key)) {
          const created = await tx.topic.create({ data: { questionSetId: set.id, name } });
          topicByName.set(key, created);
        }
      }
      for (const item of questions) {
        if (!topicByName.get(item.topic.toLocaleLowerCase()).isActive) {
          throw new Error(`Topic "${item.topic}" is inactive`);
        }
      }
      const last = await tx.question.aggregate({ where: { questionSetId: set.id }, _max: { orderNum: true } });
      await tx.question.createMany({ data: questions.map((item, index) => ({
        questionSetId: set.id, topicId: topicByName.get(item.topic.toLocaleLowerCase()).id,
        type: 'multiple-choice', question: item.question, options: item.options,
        correctAnswer: item.correctAnswer, points: 1, orderNum: (last._max.orderNum || 0) + index + 1,
        metadata: item.explanation ? { explanation: item.explanation } : undefined,
      })) });
      await refreshTotals(tx, set.id);
      return { id: set.id, title: set.title, count: questions.length, topics: [...uniqueNames.values()] };
    }, { timeout: 20000 });
    if (!result) return res.status(404).json({ success: false, message: 'Subject not found' });
    res.status(201).json({ success: true, message: `Added ${result.count} questions across ${result.topics.length} topics`, ...result });
  } catch (error) {
    res.status(error.code === 'P2002' ? 409 : 400).json({ success: false, message: error.message || 'Could not import questions' });
  }
});

// Production-compatible creation route. It accepts the existing CSV/XLSX upload format.
router.post('/bulk-upload', verifyAdmin, async (req, res) => {
  const upload = req.app.get('upload');
  upload.single('file')(req, res, async (uploadError) => {
    if (uploadError) return res.status(400).json({ success: false, message: uploadError.message });
    if (!req.file) return res.status(400).json({ success: false, message: 'Please upload a CSV or Excel file' });
    try {
      const title = req.body.title?.trim();
      const questions = parseUpload(req.file);
      if (!title) return res.status(400).json({ success: false, message: 'Question set title is required' });
      if (!questions.length) return res.status(400).json({ success: false, message: 'No valid questions found in file' });
      const topicName = req.body.topicName?.trim();
      const usesBatches = req.body.usesBatches === 'true';
      const batchNumber = Number.parseInt(req.body.batchNumber, 10) || 1;
      if (topicName && usesBatches) return res.status(400).json({ success: false, message: 'Upload questions to either a topic or a batch, not both' });
      const questionSet = await prisma.$transaction(async (tx) => {
        const created = await tx.questionSet.create({ data: { title, createdById: req.admin.id, usesBatches } });
        const batch = usesBatches ? await tx.batch.create({ data: { questionSetId: created.id, batchNumber, name: req.body.batchName?.trim() || `Batch ${batchNumber}` } }) : null;
        const topic = topicName ? await tx.topic.create({ data: { questionSetId: created.id, name: topicName } }) : null;
        await tx.question.createMany({ data: normalizeQuestions(questions, 0, { questionSetId: created.id, topicId: topic?.id || null, batchId: batch?.id || null, batchNumber: batch?.batchNumber || null }) });
        await refreshTotals(tx, created.id);
        return tx.questionSet.findUnique({ where: { id: created.id }, include: INCLUDE });
      });
      res.status(201).json({ success: true, message: `Question set created successfully with ${questions.length} questions`, questionSet });
    } catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
  });
});

// Topics are the current, flat grouping for questions in a subject. These
// endpoints intentionally coexist with batches so old data stays usable.
router.get('/:id/topics', verifyAdmin, async (req, res) => {
  try {
    const set = await prisma.questionSet.findUnique({ where: { id: req.params.id } });
    if (!set) return res.status(404).json({ success: false, message: 'Question set not found' });
    const where = { questionSetId: set.id, ...(req.query.isActive !== undefined && { isActive: req.query.isActive === 'true' }) };
    const topics = await prisma.topic.findMany({ where, include: { _count: { select: { questions: true } }, tests: { orderBy: { createdAt: 'desc' } } }, orderBy: { name: 'asc' } });
    res.json({ success: true, count: topics.length, topics: topics.map((topic) => ({ ...topic, studentPath: `/topic-test?topicId=${topic.id}` })) });
  } catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
});

router.post('/:id/topics/:topicId/tests', verifyAdmin, async (req, res) => {
  try {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const questionIds = req.body?.questionIds;
    if (!title || title.length > 255) return res.status(400).json({ success: false, message: 'Enter a test title of 255 characters or fewer' });
    if (!Array.isArray(questionIds) || !questionIds.length || questionIds.length > 500 ||
      questionIds.some((id) => typeof id !== 'string' || !UUID.test(id)) || new Set(questionIds).size !== questionIds.length) {
      return res.status(400).json({ success: false, message: 'Select between 1 and 500 different questions' });
    }
    const topic = await prisma.topic.findFirst({ where: { id: req.params.topicId, questionSetId: req.params.id, isActive: true, questionSet: { isActive: true } } });
    if (!topic) return res.status(404).json({ success: false, message: 'Active topic not found' });
    const available = await prisma.question.findMany({ where: { id: { in: questionIds }, questionSetId: req.params.id, topicId: topic.id, isArchived: false, type: { in: [...AUTO_GRADED_TYPES] } }, select: { id: true } });
    if (available.length !== questionIds.length) return res.status(400).json({ success: false, message: 'Some selected questions are unavailable for this topic test' });
    const test = await prisma.topicTest.create({ data: { topicId: topic.id, title, questionIds } });
    res.status(201).json({ success: true, test: { ...test, studentPath: `/topic-test?topicId=${test.id}` } });
  } catch (error) { res.status(500).json({ success: false, message: 'Could not create topic test' }); }
});

router.post('/:id/topics/:topicId/tests/:testId/questions', verifyAdmin, async (req, res) => {
  try {
    const questionIds = req.body?.questionIds;
    if (!Array.isArray(questionIds) || !questionIds.length || questionIds.length > 500 ||
      questionIds.some((id) => typeof id !== 'string' || !UUID.test(id)) || new Set(questionIds).size !== questionIds.length) {
      return res.status(400).json({ success: false, message: 'Select between 1 and 500 different questions' });
    }
    const test = await prisma.topicTest.findFirst({ where: {
      id: req.params.testId, topicId: req.params.topicId,
      topic: { questionSetId: req.params.id, isActive: true, questionSet: { isActive: true } },
    } });
    if (!test) return res.status(404).json({ success: false, message: 'Active topic test not found' });
    const existing = Array.isArray(test.questionIds) ? test.questionIds : [];
    if (existing.length + questionIds.length > 500) return res.status(400).json({ success: false, message: 'A topic test can have at most 500 questions' });
    if (questionIds.some((id) => existing.includes(id))) return res.status(400).json({ success: false, message: 'Some questions are already in this topic test' });
    const available = await prisma.question.findMany({ where: {
      id: { in: questionIds }, questionSetId: req.params.id, topicId: req.params.topicId,
      isArchived: false, type: { in: [...AUTO_GRADED_TYPES] },
    }, select: { id: true } });
    if (available.length !== questionIds.length) return res.status(400).json({ success: false, message: 'Some selected questions are unavailable for this topic test' });
    const result = await prisma.topicTest.updateMany({
      where: { id: test.id, questionIds: { equals: existing } },
      data: { questionIds: [...existing, ...questionIds] },
    });
    if (!result.count) return res.status(409).json({ success: false, message: 'This topic test changed. Refresh and try again' });
    const updated = await prisma.topicTest.findUnique({ where: { id: test.id } });
    res.json({ success: true, test: { ...updated, studentPath: `/topic-test?topicId=${updated.id}` } });
  } catch (error) { res.status(500).json({ success: false, message: 'Could not add questions to topic test' }); }
});

router.post('/:id/topics', verifyAdmin, async (req, res) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name || name.length > 255) return res.status(400).json({ success: false, message: 'Enter a topic name of 255 characters or fewer' });
    const coverImageUrl = topicCoverImageUrl(req.body?.coverImageUrl);
    if (coverImageUrl === false) return res.status(400).json({ success: false, message: 'Enter a valid HTTP or HTTPS cover image URL of 500 characters or fewer' });
    const set = await prisma.questionSet.findUnique({ where: { id: req.params.id } });
    if (!set) return res.status(404).json({ success: false, message: 'Question set not found' });
    const topic = await prisma.topic.create({ data: { questionSetId: set.id, name, ...(coverImageUrl !== undefined && { coverImageUrl }) } });
    res.status(201).json({ success: true, message: 'Topic created successfully', topic: { ...topic, studentPath: `/topic-test?topicId=${topic.id}` } });
  } catch (error) {
    if (error.code === 'P2002') return res.status(409).json({ success: false, message: 'A topic with this name already exists for this question set' });
    res.status(500).json({ success: false, message: 'Server error', error: error.message });
  }
});

router.put('/:id/topics/:topicId', verifyAdmin, async (req, res) => {
  try {
    const topic = await prisma.topic.findFirst({ where: { id: req.params.topicId, questionSetId: req.params.id } });
    if (!topic) return res.status(404).json({ success: false, message: 'Topic not found' });
    const name = req.body.name === undefined ? undefined : typeof req.body.name === 'string' ? req.body.name.trim() : '';
    if (name !== undefined && (!name || name.length > 255)) return res.status(400).json({ success: false, message: 'Enter a topic name of 255 characters or fewer' });
    const coverImageUrl = topicCoverImageUrl(req.body.coverImageUrl);
    if (coverImageUrl === false) return res.status(400).json({ success: false, message: 'Enter a valid HTTP or HTTPS cover image URL of 500 characters or fewer' });
    const updated = await prisma.topic.update({ where: { id: topic.id }, data: { ...(name !== undefined && { name }), ...(coverImageUrl !== undefined && { coverImageUrl }), ...(req.body.isActive !== undefined && { isActive: req.body.isActive }) } });
    res.json({ success: true, message: 'Topic updated successfully', topic: { ...updated, studentPath: `/topic-test?topicId=${updated.id}` } });
  } catch (error) {
    if (error.code === 'P2002') return res.status(409).json({ success: false, message: 'A topic with this name already exists for this question set' });
    res.status(500).json({ success: false, message: 'Server error', error: error.message });
  }
});

// Upload or add questions directly to one existing topic. Multipart requests
// use the same CSV/XLSX format as the legacy bulk-upload route.
router.post('/:id/topics/:topicId/questions', verifyAdmin, async (req, res) => {
  const upload = req.app.get('upload');
  upload.single('file')(req, res, async (uploadError) => {
    if (uploadError) return res.status(400).json({ success: false, message: uploadError.message });
    try {
      const rawQuestions = req.file ? parseUpload(req.file) : req.body.questions;
      const questions = typeof rawQuestions === 'string' ? JSON.parse(rawQuestions) : rawQuestions;
      if (!Array.isArray(questions) || !questions.length) return res.status(400).json({ success: false, message: 'Either a file upload or a questions array in the body is required' });
      const questionSet = await prisma.$transaction(async (tx) => {
        const topic = await tx.topic.findFirst({ where: { id: req.params.topicId, questionSetId: req.params.id, isActive: true }, include: { questionSet: { include: { questions: true } } } });
        if (!topic) return null;
        const last = topic.questionSet.questions.reduce((max, item) => Math.max(max, item.orderNum), 0);
        await tx.question.createMany({ data: normalizeQuestions(questions, last, { questionSetId: topic.questionSetId, topicId: topic.id }) });
        await refreshTotals(tx, topic.questionSetId);
        return tx.questionSet.findUnique({ where: { id: topic.questionSetId }, include: INCLUDE });
      });
      if (!questionSet) return res.status(404).json({ success: false, message: 'Active topic not found for this question set' });
      res.status(201).json({ success: true, message: `Added ${questions.length} questions to topic successfully`, questionSet });
    } catch (error) { res.status(500).json({ success: false, message: 'Server error while adding topic questions', error: error.message }); }
  });
});

// Add a batch from either multipart file input or the production JSON-string body input.
router.post('/:id/batches', verifyAdmin, async (req, res) => {
  const upload = req.app.get('upload');
  upload.single('file')(req, res, async (uploadError) => {
    if (uploadError) return res.status(400).json({ success: false, message: uploadError.message });
    try {
      const batchNumber = Number.parseInt(req.body.batchNumber, 10);
      const name = req.body.name?.trim();
      let questions = req.file ? parseUpload(req.file) : (req.body.questions ? JSON.parse(req.body.questions) : []);
      if (!Number.isInteger(batchNumber) || batchNumber < 1) return res.status(400).json({ success: false, message: 'Valid batchNumber (positive integer) is required' });
      if (!name) return res.status(400).json({ success: false, message: 'Batch name is required' });
      if (!Array.isArray(questions) || !questions.length) return res.status(400).json({ success: false, message: 'Either a file upload or a questions array in the body is required' });
      const questionSet = await prisma.$transaction(async (tx) => {
        const set = await tx.questionSet.findUnique({ where: { id: req.params.id }, include: { questions: true } });
        if (!set) return null;
        const batch = await tx.batch.create({ data: { questionSetId: set.id, batchNumber, name } });
        const last = set.questions.reduce((max, item) => Math.max(max, item.orderNum), 0);
        await tx.question.createMany({ data: normalizeQuestions(questions, last, { questionSetId: set.id, batchId: batch.id, batchNumber }) });
        await tx.questionSet.update({ where: { id: set.id }, data: { usesBatches: true } });
        await refreshTotals(tx, set.id);
        return tx.questionSet.findUnique({ where: { id: set.id }, include: INCLUDE });
      });
      if (!questionSet) return res.status(404).json({ success: false, message: 'Question set not found' });
      res.status(201).json({ success: true, message: `Batch added successfully with ${questions.length} questions`, questionSet });
    } catch (error) { res.status(500).json({ success: false, message: 'Server error while adding batch', error: error.message }); }
  });
});

router.put('/:id/batches/:batchId', verifyAdmin, async (req, res) => {
  try {
    const batch = await prisma.batch.findFirst({ where: { id: req.params.batchId, questionSetId: req.params.id } });
    if (!batch) return res.status(404).json({ success: false, message: 'Batch not found' });
    await prisma.batch.update({ where: { id: batch.id }, data: { ...(req.body.name !== undefined && { name: req.body.name }), ...(req.body.isActive !== undefined && { isActive: req.body.isActive }) } });
    res.json({ success: true, message: 'Batch updated successfully', questionSet: await getSet(req.params.id) });
  } catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
});

router.delete('/:id/batches/:batchId', verifyAdmin, async (req, res) => {
  try {
    const batch = await prisma.batch.findFirst({ where: { id: req.params.batchId, questionSetId: req.params.id } });
    if (!batch) return res.status(404).json({ success: false, message: 'Batch not found' });
    const inUse = await prisma.quizQuestionSet.count({ where: { questionSetId: req.params.id, batchId: batch.id } });
    if (inUse) return res.status(400).json({ success: false, message: `Cannot delete batch. It is being used in ${inUse} quiz(zes).` });
    await prisma.$transaction(async (tx) => { await tx.batch.delete({ where: { id: batch.id } }); await refreshTotals(tx, req.params.id); });
    res.json({ success: true, message: 'Batch deleted successfully' });
  } catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
});

router.patch('/:id/batches/:batchId/toggle-active', verifyAdmin, async (req, res) => {
  try {
    const batch = await prisma.batch.findFirst({ where: { id: req.params.batchId, questionSetId: req.params.id } });
    if (!batch) return res.status(404).json({ success: false, message: 'Batch not found' });
    const updated = await prisma.batch.update({ where: { id: batch.id }, data: { isActive: !batch.isActive } });
    res.json({ success: true, message: `Batch ${updated.isActive ? 'activated' : 'deactivated'} successfully`, batch: updated });
  } catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
});

router.post('/:id/convert-to-batches', verifyAdmin, async (req, res) => {
  try {
    const set = await getSet(req.params.id);
    if (!set) return res.status(404).json({ success: false, message: 'Question set not found' });
    if (set.usesBatches) return res.status(400).json({ success: false, message: 'Question set already uses batches' });
    const questionSet = await prisma.$transaction(async (tx) => {
      const batch = await tx.batch.create({ data: { questionSetId: set.id, batchNumber: 1, name: 'Batch 1 (Legacy Questions)' } });
      await tx.question.updateMany({ where: { questionSetId: set.id }, data: { batchId: batch.id, batchNumber: 1 } });
      await tx.questionSet.update({ where: { id: set.id }, data: { usesBatches: true } });
      await refreshTotals(tx, set.id);
      return tx.questionSet.findUnique({ where: { id: set.id }, include: INCLUDE });
    });
    res.json({ success: true, message: 'Question set converted to batches successfully', questionSet });
  } catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
});

router.get('/', async (req, res) => {
  try {
    const where = { ...(req.query.isActive !== undefined && { isActive: req.query.isActive === 'true' }), ...(req.query.search && { title: { contains: req.query.search, mode: 'insensitive' } }) };
    const questionSets = await prisma.questionSet.findMany({ where, include: { createdBy: { select: { id: true, email: true } }, _count: { select: { questions: true } } }, orderBy: { createdAt: 'desc' } });
    res.json({ success: true, count: questionSets.length, questionSets });
  } catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
});

router.get('/template/download', verifyAdmin, (req, res) => {
  res.setHeader('Content-Type', 'text/csv'); res.setHeader('Content-Disposition', 'attachment; filename=questionset-template.csv');
  res.send('type,question,options,correctanswer,points\nmultiple-choice,What is 2+2?,1|2|3|4,4,1\ntrue-false,JavaScript is a programming language,,true,1\nessay,Explain the concept of closures in JavaScript,,,5\nfill-in-the-blanks,The capital of France is ____,,Paris,1');
});

router.get('/:id', verifyAdmin, async (req, res) => {
  try { const questionSet = await getSet(req.params.id); if (!questionSet) return res.status(404).json({ success: false, message: 'Question set not found' }); res.json({ success: true, questionSet }); }
  catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
});

router.put('/:id', verifyAdmin, async (req, res) => {
  try {
    const set = await prisma.questionSet.findUnique({ where: { id: req.params.id } }); if (!set) return res.status(404).json({ success: false, message: 'Question set not found' });
    const questionSet = await prisma.questionSet.update({ where: { id: set.id }, data: { ...(req.body.title !== undefined && { title: req.body.title }), ...(req.body.isActive !== undefined && { isActive: req.body.isActive }) }, include: INCLUDE });
    res.json({ success: true, message: 'Question set updated successfully', questionSet });
  } catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
});

router.delete('/:id', verifyAdmin, async (req, res) => {
  try {
    const set = await prisma.questionSet.findUnique({ where: { id: req.params.id } }); if (!set) return res.status(404).json({ success: false, message: 'Question set not found' });
    const inUse = await prisma.quizQuestionSet.count({ where: { questionSetId: set.id } });
    if (inUse) return res.status(400).json({ success: false, message: `Cannot delete question set. It is being used in ${inUse} quiz(zes). Please remove it from those quizzes first or deactivate it instead.` });
    await prisma.questionSet.delete({ where: { id: set.id } }); res.json({ success: true, message: 'Question set deleted successfully' });
  } catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
});

router.patch('/:id/toggle-active', verifyAdmin, async (req, res) => {
  try { const set = await prisma.questionSet.findUnique({ where: { id: req.params.id } }); if (!set) return res.status(404).json({ success: false, message: 'Question set not found' }); const questionSet = await prisma.questionSet.update({ where: { id: set.id }, data: { isActive: !set.isActive }, include: INCLUDE }); res.json({ success: true, message: `Question set ${questionSet.isActive ? 'activated' : 'deactivated'} successfully`, questionSet }); }
  catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
});

router.post('/:id/questions', verifyAdmin, async (req, res) => {
  try {
    if (!Array.isArray(req.body.questions) || !req.body.questions.length) return res.status(400).json({ success: false, message: 'Questions array is required' });
    const questionSet = await prisma.$transaction(async (tx) => {
      const set = await tx.questionSet.findUnique({ where: { id: req.params.id }, include: { questions: true } }); if (!set) return null;
      if (set.usesBatches) throw new Error('This question set uses batches; add questions to a batch instead');
      await tx.question.createMany({ data: normalizeQuestions(req.body.questions, set.questions.reduce((max, item) => Math.max(max, item.orderNum), 0), { questionSetId: set.id }) }); await refreshTotals(tx, set.id);
      return tx.questionSet.findUnique({ where: { id: set.id }, include: INCLUDE });
    });
    if (!questionSet) return res.status(404).json({ success: false, message: 'Question set not found' }); res.json({ success: true, message: 'Questions added successfully', questionSet });
  } catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
});

router.put('/:id/questions/:questionId', verifyAdmin, async (req, res) => {
  try {
    const original = await prisma.question.findFirst({ where: { id: req.params.questionId, questionSetId: req.params.id } }); if (!original) return res.status(404).json({ success: false, message: 'Question not found' });
    if (req.body.topicId !== undefined && req.body.topicId !== null) {
      const topic = await prisma.topic.findFirst({ where: { id: req.body.topicId, questionSetId: req.params.id } });
      if (!topic) return res.status(400).json({ success: false, message: 'Topic does not belong to this question set' });
    }
    const allowed = ['type', 'question', 'passage', 'diagram', 'diagramAlt', 'options', 'correctAnswer', 'points', 'orderNum', 'tags', 'version', 'metadata', 'topicId'];
    const data = Object.fromEntries(allowed.filter((field) => req.body[field] !== undefined).map((field) => [field, req.body[field]]));
    await prisma.$transaction(async (tx) => { await tx.question.update({ where: { id: original.id }, data }); await refreshTotals(tx, req.params.id); });
    res.json({ success: true, message: 'Question updated successfully', questionSet: await getSet(req.params.id) });
  } catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
});

router.delete('/:id/questions/:questionId', verifyAdmin, async (req, res) => {
  if (!UUID.test(req.params.id) || !UUID.test(req.params.questionId)) return res.status(400).json({ success: false, message: 'Invalid subject or question ID' });
  try {
    const deleted = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM question_sets WHERE id = ${req.params.id}::uuid FOR UPDATE`;
      const question = await tx.question.findFirst({ where: { id: req.params.questionId, questionSetId: req.params.id } });
      if (!question) return false;
      await tx.question.delete({ where: { id: question.id } });
      await refreshTotals(tx, req.params.id);
      return true;
    });
    if (!deleted) return res.status(404).json({ success: false, message: 'Question not found' });
    res.json({ success: true, message: 'Question deleted successfully', questionSet: await getSet(req.params.id) });
  } catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
});

// Metadata endpoints introduced on main during the PostgreSQL migration.
router.post('/:id/questions/batch', verifyAdmin, async (req, res) => {
  try {
    const questions = req.body.questions; if (!Array.isArray(questions) || !questions.length) return res.status(400).json({ success: false, message: 'Questions array is required' });
    const set = await getSet(req.params.id); if (!set) return res.status(404).json({ success: false, message: 'Question set not found' });
    const metadata = req.body.metadata || {}; const max = await prisma.batch.aggregate({ where: { questionSetId: set.id }, _max: { batchNumber: true } }); const batchNumber = metadata.batchNumber || (max._max.batchNumber || 0) + 1;
    const questionSet = await prisma.$transaction(async (tx) => {
      const batch = await tx.batch.create({ data: { questionSetId: set.id, batchNumber, name: metadata.name || `Batch ${batchNumber}` } });
      await tx.question.createMany({ data: normalizeQuestions(questions, set.questions.reduce((largest, item) => Math.max(largest, item.orderNum), 0), { questionSetId: set.id, batchId: batch.id, batchNumber, version: metadata.version || `v${batchNumber}.0`, tags: metadata.tags || ['new'], metadata: metadata.additionalData || null }) });
      await tx.questionSet.update({ where: { id: set.id }, data: { usesBatches: true } }); await refreshTotals(tx, set.id); return tx.questionSet.findUnique({ where: { id: set.id }, include: INCLUDE });
    });
    res.status(201).json({ success: true, message: `Added ${questions.length} questions to batch ${batchNumber}`, batchNumber, questionSet });
  } catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
});

router.get('/:id/questions/filter', verifyAdmin, async (req, res) => {
  try {
    const where = { questionSetId: req.params.id };
    if (req.query.topicId) where.topicId = req.query.topicId; if (req.query.batch) where.batchNumber = Number.parseInt(req.query.batch, 10); if (req.query.version) where.version = req.query.version; if (req.query.archived !== undefined) where.isArchived = req.query.archived === 'true';
    if (req.query.dateFrom || req.query.dateTo) where.addedDate = { ...(req.query.dateFrom && { gte: new Date(req.query.dateFrom) }), ...(req.query.dateTo && { lte: new Date(req.query.dateTo) }) };
    if (req.query.tags) where.tags = { array_contains: req.query.tags.split(',').map((tag) => tag.trim()) };
    const questions = await prisma.question.findMany({ where, orderBy: { orderNum: 'asc' } }); res.json({ success: true, count: questions.length, filters: req.query, questions });
  } catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
});

router.patch('/:id/questions/:questionId/archive', verifyAdmin, async (req, res) => {
  try {
    const question = await prisma.question.findFirst({ where: { id: req.params.questionId, questionSetId: req.params.id } }); if (!question) return res.status(404).json({ success: false, message: 'Question not found' });
    const updated = await prisma.$transaction(async (tx) => { const result = await tx.question.update({ where: { id: question.id }, data: { isArchived: req.body.archive === true } }); await refreshTotals(tx, req.params.id); return result; });
    res.json({ success: true, message: `Question ${req.body.archive ? 'archived' : 'unarchived'} successfully`, question: updated });
  } catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
});

router.put('/:id/questions/:questionId/metadata', verifyAdmin, async (req, res) => {
  try {
    const question = await prisma.question.findFirst({ where: { id: req.params.questionId, questionSetId: req.params.id } }); if (!question) return res.status(404).json({ success: false, message: 'Question not found' });
    const { tags, batchNumber, version, metadata } = req.body; const updated = await prisma.question.update({ where: { id: question.id }, data: { ...(tags !== undefined && { tags }), ...(batchNumber !== undefined && { batchNumber }), ...(version !== undefined && { version }), ...(metadata !== undefined && { metadata }) } });
    res.json({ success: true, message: 'Question metadata updated successfully', question: updated });
  } catch (error) { res.status(500).json({ success: false, message: 'Server error', error: error.message }); }
});

module.exports = router;

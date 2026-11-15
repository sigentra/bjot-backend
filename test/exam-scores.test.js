const test = require('node:test');
const assert = require('node:assert/strict');
const { multiSubjectScores } = require('../utils/exam-scores');

test('each subject contributes 100 marks even when English has more questions', () => {
  const subjects = [
    { score: 60, totalPoints: 60 },
    { score: 20, totalPoints: 40 },
    { score: 10, totalPoints: 40 },
    { score: 0, totalPoints: 40 },
  ];
  const original = structuredClone(subjects);
  const result = multiSubjectScores(subjects);
  assert.deepEqual(result.subjectScores.map((subject) => subject.scoreOutOf100), [100, 50, 25, 0]);
  assert.equal(result.scoreOutOf400, 175);
  assert.notEqual(result.scoreOutOf400, Math.round(90 / 180 * 400));
  assert.deepEqual(subjects, original);
});

test('total equals the sum of the displayed subject marks, rounded to two decimals', () => {
  const result = multiSubjectScores(Array.from({ length: 4 }, () => ({ score: 1, totalPoints: 3 })));
  assert.deepEqual(result.subjectScores.map((subject) => subject.scoreOutOf100), [33.33, 33.33, 33.33, 33.33]);
  assert.equal(result.scoreOutOf400, 133.32);
});

test('zero, perfect, and empty-subject results stay within their proper denominators', () => {
  assert.equal(multiSubjectScores(Array.from({ length: 4 }, () => ({ score: 40, totalPoints: 40 }))).scoreOutOf400, 400);
  assert.equal(multiSubjectScores(Array.from({ length: 4 }, () => ({ score: 0, totalPoints: 40 }))).scoreOutOf400, 0);
  assert.equal(multiSubjectScores(Array.from({ length: 4 }, () => ({ score: 0, totalPoints: 0 }))).scoreOutOf400, 0);
  assert.deepEqual(multiSubjectScores([{ score: 20, totalPoints: 40 }]), { subjectScores: [{ score: 20, totalPoints: 40 }] });
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { leaderboard, leaderboardAttempts, filters } = require('../utils/admin-leaderboard');
const uuid = (n) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const english = uuid(8001);
const physics = uuid(8002);
const paper = { id: uuid(9001), title: 'Mock exam', studentSelectsSubjects: false,
  questionSets: [english, physics].map((id, index) => ({ questionSetId: id, title: index ? 'Physics' : 'English', orderNum: index + 1,
    questions: [{ id: uuid(8101 + index), type: 'multiple-choice', options: ['Right', 'Wrong'], correctAnswer: 'A', points: 1 }] })) };
const assigned = (n, extra = {}) => ({ id: uuid(10000 + n), quizId: paper.id, quiz: paper, quizTakerId: uuid(n),
  quizTaker: { id: uuid(n), name: `Premium Student ${n}`, email: `student${n}@example.com`, accountType: 'premium', accessCode: 'PRIVATE-CODE' },
  score: 80, totalPoints: 100, percentage: 80, status: 'auto-graded', submittedAt: new Date(), timeTaken: 125,
  questionSetSubmissions: [{ questionSetOrder: 1, score: 80, percentage: 80, submittedAt: new Date() }], ...extra });
const publicAttempt = (n, extra = {}) => ({ id: uuid(20000 + n), score: 100 - n, totalPoints: 100, percentage: 100 - n,
  submittedAt: new Date('2026-12-01T10:00:00Z'), answers: paper.questionSets.map((set) => ({ questionId: set.questions[0].id, answer: n === 59 ? 'Right' : 'Wrong' })),
  session: { quizId: paper.id, name: `Public Student ${n}`, email: `guest${n}@example.com`, selectedQuestionSetIds: [],
    createdAt: new Date('2026-12-01T09:58:00Z'), quiz: paper }, ...extra });

// Project fields as Prisma would, so tests catch accidental reliance on omitted
// columns and leaking a paper or access code through the compact response.
function project(row, select) {
  return Object.fromEntries(Object.entries(select).map(([key, spec]) => [key,
    spec === true ? row[key] : Array.isArray(row[key]) ? row[key].map((child) => project(child, spec.select))
      : project(row[key], spec.select)]));
}
function database({ assignedRows = [], publicRows = [], gradeIds = publicRows.map((row) => row.id), papers = [paper] } = {}) {
  const calls = [];
  const db = { calls,
    quizSubmission: { findMany: async (args) => {
      calls.push(['assigned', args]);
      const { where, select } = args;
      assert.equal(where.quizTaker.accountType, 'premium');
      assert.equal(where.status.not, 'in-progress');
      assert.equal(select.answers, undefined);
      assert.equal(select.quizTaker.select.accessCode, undefined);
      return assignedRows.filter((row) => row.quizTaker.accountType === 'premium' && row.status !== 'in-progress' && row.totalPoints > 0 &&
        (!where.quizId || where.quizId === row.quizId) && (!where.quizTakerId || where.quizTakerId === row.quizTakerId) &&
        (!where.submittedAt || row.submittedAt >= where.submittedAt.gte)).map((row) => project(row, select));
    } },
    publicMockGrade: { findMany: async ({ where }) => {
      calls.push(['grades']);
      return publicRows.filter((row) => gradeIds.includes(row.id) && (!where.quizId || row.session.quizId === where.quizId) &&
        (!where.email || row.session.email === where.email)).map((row) => ({ attemptId: row.id }));
    } },
    publicMockAttempt: { findMany: async (args) => {
      calls.push([args.select.answers ? 'answers' : 'public', args]);
      const { where, select } = args;
      return publicRows.filter((row) => (!where.id || where.id.in.includes(row.id)) && (!where.totalPoints || row.totalPoints > 0) &&
        (!where.submittedAt || row.submittedAt >= where.submittedAt.gte) &&
        (!where.session || row.session.email === where.session.email && (!where.session.quizId || row.session.quizId === where.session.quizId)))
        .map((row) => project(row, select));
    } },
    quiz: { findMany: async ({ where, select }) => { calls.push(['papers']); return papers.filter((row) => where.id.in.includes(row.id)).map((row) => project(row, select)); } },
  };
  return db;
}

test('all 1,205 premium participants load in one filtered query without public queries or history payloads', async () => {
  const rows = Array.from({ length: 1205 }, (_, n) => assigned(n + 1));
  rows.push(assigned(2000, { quizTaker: { accountType: 'regular' } }), assigned(2001, { status: 'in-progress' }));
  const db = database({ assignedRows: rows });
  const data = await leaderboard(db);
  assert.equal(data.entries.length, 1205);
  assert.equal(db.calls.length, 1);
  assert.equal(data.entries.at(-1).rank, 1205);
  assert.equal(data.entries[0].subjectScores[`subject:${english}`], 80);
  assert.equal(data.entries[0].averageTimeTaken, 125);
  assert.doesNotMatch(JSON.stringify(data), /PRIVATE-CODE|answers|correctAnswer|submittedAt|questionSets|accessCode/);
});

test('averages, subject identity, missing vs zero scores, and best-subject ranking retain their meaning', async () => {
  const otherPaper = { ...paper, id: uuid(9002), questionSets: [{ ...paper.questionSets[0], orderNum: 5 }] };
  const db = database({ assignedRows: [assigned(1), assigned(1, { id: uuid(30000), quizId: otherPaper.id, quiz: otherPaper,
    percentage: 100, score: 100, timeTaken: 175, questionSetSubmissions: [{ questionSetOrder: 5, percentage: 100, score: 100 }] }),
    assigned(2, { percentage: 95, questionSetSubmissions: [{ questionSetOrder: 2, percentage: 0, score: 0 }] })] });
  const global = await leaderboard(db);
  const repeat = global.entries.find((entry) => entry.id === uuid(1));
  assert.equal(repeat.averageScore, 90);
  assert.equal(repeat.totalQuizzes, 2);
  assert.equal(repeat.totalPoints, 720);
  assert.equal(repeat.averageTimeTaken, 150);
  assert.equal(repeat.subjectScores[`subject:${english}`], 90);
  assert.equal(repeat.subjectScores[`subject:${physics}`], undefined);
  assert.equal(global.entries[0].subjectScores[`subject:${physics}`], 0);
  const subject = await leaderboard(db, { subject: `subject:${english}` });
  assert.equal(subject.entries.length, 1);
  assert.deepEqual(subject.entries[0].subject, { average: 90, best: 100, attempts: 2 });
});

test('public global standings hydrate only the winning 50 and exclude replay scores from ranking', async () => {
  const first = Array.from({ length: 60 }, (_, n) => publicAttempt(n));
  const replay = publicAttempt(59, { id: uuid(30001), percentage: 100, score: 100 });
  const db = database({ publicRows: [...first, replay], gradeIds: first.map((row) => row.id) });
  const data = await leaderboard(db, { cohort: 'public' });
  assert.equal(data.entries.length, 50);
  assert.equal(data.entries[0].name, 'Public Student 0');
  assert.equal(data.entries.at(-1).name, 'Public Student 49');
  assert.equal(data.entries.at(-1).averageScore, 51);
  assert.equal(db.calls.length, 4);
  assert.equal(db.calls.find(([name]) => name === 'answers')[1].where.id.in.length, 50);
  assert(!db.calls.find(([name]) => name === 'answers')[1].where.id.in.includes(replay.id));
  assert.doesNotMatch(JSON.stringify(data), /answers|correctAnswer|accessCode|submissions|session/);
});

test('public subject rankings consider candidates outside the overall top 50', async () => {
  const db = database({ publicRows: Array.from({ length: 60 }, (_, n) => publicAttempt(n)) });
  const data = await leaderboard(db, { cohort: 'public', subject: `subject:${english}` });
  assert.equal(data.entries.length, 50);
  assert.equal(data.entries[0].name, 'Public Student 59');
  assert.equal(data.entries[0].subject.best, 100);
  assert.equal(db.calls.find(([name]) => name === 'answers')[1].where.id.in.length, 60);
});

test('public student history includes every replay with dates and scores but no answer keys', async () => {
  const first = publicAttempt(59);
  const replay = publicAttempt(59, { id: uuid(30001), percentage: 100, score: 100, submittedAt: new Date('2026-12-02T10:00:00Z') });
  const db = database({ publicRows: [first, replay, publicAttempt(1)], gradeIds: [first.id] });
  const data = await leaderboardAttempts(db, { cohort: 'public', student: 'public:guest59@example.com', subject: `subject:${english}` });
  assert.equal(data.submissions.length, 2);
  assert.equal(data.submissions[0].id, replay.id);
  assert.equal(data.submissions[0].countsForGrade, false);
  assert.equal(data.submissions[1].countsForGrade, true);
  assert.equal(data.submissions[0].questionSetSubmissions[0].percentage, 100);
  assert.equal(db.calls.find(([name]) => name === 'answers')[1].where.id.in.length, 2);
  assert.doesNotMatch(JSON.stringify(data), /answers|correctAnswer|accessCode|PRIVATE-CODE/);
});

test('student history and standings apply student, exam, date, and subject filters on the server', async () => {
  const old = assigned(1, { id: uuid(30001), submittedAt: new Date('2000-01-01') });
  const differentExam = assigned(1, { id: uuid(30002), quizId: uuid(9002), quiz: { ...paper, id: uuid(9002) } });
  const db = database({ assignedRows: [assigned(1), old, differentExam, assigned(2)] });
  const data = await leaderboardAttempts(db, { student: uuid(1), exam: paper.id, range: 'day', subject: `subject:${english}` });
  assert.equal(data.submissions.length, 1);
  assert.equal(data.submissions[0].id, uuid(10001));
  assert.equal((await leaderboardAttempts(db, { student: uuid(1), subject: `subject:${physics}` })).submissions.length, 0);
  assert.equal((await leaderboard(db, { exam: paper.id, range: 'day' })).entries.length, 2);
  assert.equal((await leaderboard(db, { subject: 'missing' })).subject, null);
});

test('empty data and invalid filters are handled without falling back to the submissions crawler', async () => {
  const db = database();
  assert.deepEqual((await leaderboard(db)).entries, []);
  assert.deepEqual((await leaderboard(db, { cohort: 'public' })).entries, []);
  for (const query of [{ cohort: 'regular' }, { exam: 'bad-id' }, { range: 'year' }, { subject: [] }, { student: '' }, { student: 'bad' }, { cohort: 'public', student: 'public:' }]) {
    assert.throws(() => filters(query), { statusCode: 400 });
  }
  await assert.rejects(leaderboardAttempts(db), { statusCode: 400 });
});

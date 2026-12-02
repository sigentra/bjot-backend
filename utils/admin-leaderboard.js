const { publicSubmission } = require('./admin-submissions');
const { sessionSubjects } = require('./mock-subjects');

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = () => Object.assign(new Error('Invalid leaderboard filters'), { statusCode: 400 });
const subjectKey = (set, quizId) => set.questionSetId ? `subject:${set.questionSetId}` : `exam:${quizId}:subject:${set.questionSetOrder}`;
const setMetadata = { questionSetId: true, title: true, orderNum: true };
const quizMetadata = { id: true, title: true, studentSelectsSubjects: true, questionSets: { select: setMetadata } };

function filters(query, now = new Date()) {
  const { cohort = 'premium', exam = '', range = 'all', subject = '', student } = query;
  if (!['premium', 'public'].includes(cohort) || !['all', 'day', 'week', 'month'].includes(range) ||
      typeof exam !== 'string' || (exam && !uuid.test(exam)) || typeof subject !== 'string' || subject.length > 250 ||
      (student !== undefined && (typeof student !== 'string' || (cohort === 'premium' ? !uuid.test(student)
        : !student.startsWith('public:') || student.length <= 7 || student.length > 262)))) throw invalid();
  const since = new Date(now);
  since.setDate(since.getDate() - ({ day: 1, week: 7, month: 30 }[range] || 0));
  return { cohort, exam, range, subject: subject || null, student,
    dateWhere: range === 'all' ? {} : { submittedAt: { gte: since } } };
}

async function assignedRows(db, scope) {
  const rows = await db.quizSubmission.findMany({
    where: { quizTaker: { accountType: 'premium' }, status: { not: 'in-progress' }, totalPoints: { gt: 0 },
      ...scope.dateWhere, ...(scope.exam ? { quizId: scope.exam } : {}), ...(scope.student ? { quizTakerId: scope.student } : {}) },
    select: { id: true, quizId: true, quizTakerId: true, score: true, totalPoints: true, percentage: true,
      status: true, submittedAt: true, timeTaken: true,
      quizTaker: { select: { id: true, name: true, email: true } }, quiz: { select: quizMetadata },
      questionSetSubmissions: { select: { questionSetOrder: true, score: true, percentage: true, submittedAt: true } } },
  });
  return rows.map((row) => ({ ...row, source: 'assigned', countsForGrade: true,
    questionSetSubmissions: row.questionSetSubmissions.map((set) => {
      const metadata = row.quiz.questionSets.find((item) => item.orderNum === set.questionSetOrder);
      return { ...set, questionSetId: metadata?.questionSetId, questionSetTitle: metadata?.title || 'Unknown subject' };
    }) }));
}

// Read only the grade ledger's eligible attempts for standings. Replay answers
// are fetched only when an administrator expands that student's history.
async function publicRows(db, scope) {
  const grades = await db.publicMockGrade.findMany({
    where: { ...(scope.exam ? { quizId: scope.exam } : {}), ...(scope.student ? { email: scope.student.slice(7) } : {}) },
    select: { attemptId: true },
  });
  if (!scope.student && !grades.length) return [];
  const graded = new Set(grades.map((grade) => grade.attemptId));
  const attempts = await db.publicMockAttempt.findMany({
    where: { totalPoints: { gt: 0 }, ...scope.dateWhere,
      ...(scope.student ? { session: { email: scope.student.slice(7), ...(scope.exam ? { quizId: scope.exam } : {}) } }
        : { id: { in: [...graded] } }) },
    select: { id: true, score: true, totalPoints: true, percentage: true, submittedAt: true,
      session: { select: { quizId: true, name: true, email: true, createdAt: true, selectedQuestionSetIds: true,
        quiz: { select: quizMetadata } } } },
  });
  return attempts.map((attempt) => {
    const session = attempt.session;
    const id = `public:${session.email.trim().toLowerCase()}`;
    return { id: attempt.id, source: 'public', quizId: session.quizId, quiz: session.quiz, quizTakerId: id,
      quizTaker: { id, name: session.name, email: session.email }, score: attempt.score, totalPoints: attempt.totalPoints,
      percentage: Number(attempt.percentage), status: 'auto-graded', countsForGrade: graded.has(attempt.id),
      submittedAt: attempt.submittedAt, timeTaken: Math.max(0, Math.floor((attempt.submittedAt - session.createdAt) / 1000)),
      questionSetSubmissions: sessionSubjects(session).map((set) => ({ questionSetOrder: set.orderNum,
        questionSetId: set.questionSetId, questionSetTitle: set.title })), session };
  });
}

async function publicScores(db, rows) {
  if (!rows.length) return [];
  const [attempts, quizzes] = await Promise.all([
    db.publicMockAttempt.findMany({ where: { id: { in: rows.map((row) => row.id) } }, select: { id: true, answers: true } }),
    db.quiz.findMany({ where: { id: { in: [...new Set(rows.map((row) => row.quizId))] } }, select: {
      ...quizMetadata, questionSets: { orderBy: { orderNum: 'asc' }, select: { ...setMetadata,
        questions: { select: { id: true, type: true, options: true, correctAnswer: true, points: true } } } },
    } }),
  ]);
  const answers = new Map(attempts.map((attempt) => [attempt.id, attempt.answers]));
  const papers = new Map(quizzes.map((quiz) => [quiz.id, quiz]));
  return rows.map((row) => publicSubmission({ ...row, answers: answers.get(row.id),
    session: { ...row.session, quiz: papers.get(row.quizId) } }, row.countsForGrade));
}

function availableSubjects(rows) {
  const subjects = new Map();
  for (const row of rows) for (const set of row.questionSetSubmissions) {
    subjects.set(subjectKey(set, row.quizId), set.questionSetTitle?.trim() || 'Unknown subject');
  }
  return [...subjects].map(([id, title]) => ({ id, title })).sort((a, b) => a.title.localeCompare(b.title));
}

function rankRows(rows, { cohort, subject }) {
  const people = new Map();
  for (const row of rows) {
    if (!row.countsForGrade) continue;
    let person = people.get(row.quizTakerId);
    if (!person) {
      person = { id: row.quizTakerId, source: row.source, name: row.quizTaker.name || row.quizTaker.email || 'Candidate',
        total: 0, totalQuizzes: 0, totalPoints: 0, subjects: new Map(), time: 0, timeCount: 0 };
      people.set(row.quizTakerId, person);
    }
    person.total += Number(row.percentage) || 0;
    person.totalQuizzes++;
    person.totalPoints += Math.round(row.score / row.totalPoints * 400);
    let hasSubject = !subject;
    for (const set of row.questionSetSubmissions) {
      const key = subjectKey(set, row.quizId);
      if (key === subject) hasSubject = true;
      if (set.percentage === undefined) continue;
      const value = Number(set.percentage) || 0;
      const score = person.subjects.get(key) || { total: 0, attempts: 0, best: 0 };
      score.total += value; score.attempts++; score.best = Math.max(score.best, value);
      person.subjects.set(key, score);
    }
    if (hasSubject && row.timeTaken !== null && row.timeTaken !== undefined && Number.isFinite(Number(row.timeTaken)) && Number(row.timeTaken) >= 0) {
      person.time += Number(row.timeTaken); person.timeCount++;
    }
  }
  return [...people.values()].filter((person) => !subject || person.subjects.has(subject)).map((person) => {
    const selected = person.subjects.get(subject);
    return { id: person.id, source: person.source, name: person.name, averageScore: person.total / person.totalQuizzes,
      totalQuizzes: person.totalQuizzes, totalPoints: person.totalPoints, timeCount: person.timeCount,
      averageTimeTaken: person.timeCount ? person.time / person.timeCount : undefined,
      subjectScores: Object.fromEntries([...person.subjects].map(([key, value]) => [key, value.total / value.attempts])),
      ...(selected ? { subject: { best: selected.best, average: selected.total / selected.attempts, attempts: selected.attempts } } : {}) };
  }).sort((a, b) => (subject ? b.subject.best - a.subject.best : b.averageScore - a.averageScore) || a.id.localeCompare(b.id))
    .slice(0, cohort === 'public' ? 50 : undefined).map((person, index) => ({ ...person, rank: index + 1 }));
}

async function leaderboard(db, query = {}) {
  const scope = filters(query);
  let rows = await (scope.cohort === 'premium' ? assignedRows(db, scope) : publicRows(db, scope));
  const subjects = availableSubjects(rows);
  const subject = subjects.some((item) => item.id === scope.subject) ? scope.subject : null;
  if (scope.cohort === 'public') {
    // Global/per-exam standings need answers only for the winning 50 people.
    // Subject standings must compare that subject across all eligible candidates.
    if (!subject) {
      const winners = new Set(rankRows(rows, { ...scope, subject: null }).map((entry) => entry.id));
      rows = rows.filter((row) => winners.has(row.quizTakerId));
    }
    rows = await publicScores(db, rows);
  }
  return { success: true, subject, subjects, entries: rankRows(rows, { ...scope, subject }) };
}

async function leaderboardAttempts(db, query = {}) {
  const scope = filters(query);
  if (!scope.student) throw invalid();
  let rows = await (scope.cohort === 'premium' ? assignedRows(db, scope) : publicRows(db, scope));
  if (scope.subject) rows = rows.filter((row) => row.questionSetSubmissions.some((set) => subjectKey(set, row.quizId) === scope.subject));
  if (scope.cohort === 'public') rows = await publicScores(db, rows);
  rows.sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt) || a.id.localeCompare(b.id));
  // Explicitly serialize score history: no answer keys, access codes, or papers.
  return { success: true, submissions: rows.map((row) => ({ id: row.id, source: row.source,
    quizId: row.quizId, quiz: { id: row.quizId, title: row.quiz.title }, quizTakerId: row.quizTakerId,
    score: row.score, totalPoints: row.totalPoints, percentage: Number(row.percentage), status: row.status,
    countsForGrade: row.countsForGrade, submittedAt: row.submittedAt, timeTaken: row.timeTaken,
    questionSetSubmissions: row.questionSetSubmissions })) };
}

module.exports = { leaderboard, leaderboardAttempts, rankRows, filters };

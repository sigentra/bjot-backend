const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { subscriptionFor } = require('../utils/subscriptions');
const { ATTENDANCE_BENCHMARK, SESSION_LIFETIME_MS, attendanceBenchmarkStatus, attendanceSessionState, attendanceStudentWhere, withAttendanceCounts } = require('../utils/attendance');

let students, sessions, records, writes;
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
const date = new Date(`${today}T00:00:00.000Z`);

// Evaluate the relevant Prisma predicates against fixtures, without a database or
// production credentials. Omitting an eligibility predicate changes the results.
function matches(row, where = {}) {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'OR') return value.some((condition) => matches(row, condition));
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      if ('some' in value) return row[key].some((item) => matches(item, value.some));
      return Object.entries(value).every(([operator, operand]) => {
        if (operator === 'in') return operand.includes(row[key]);
        if (operator === 'gt') return row[key] != null && row[key] > operand;
        if (operator === 'gte') return row[key] >= operand;
        if (operator === 'lte') return row[key] <= operand;
        throw new Error(`Unsupported fixture predicate: ${operator}`);
      });
    }
    return value instanceof Date ? row[key]?.getTime() === value.getTime() : row[key] === value;
  });
}

function sessionResult(session, args = {}) {
  if (!session) return session;
  const { windowHistory, ...fields } = session;
  return session && {
    ...fields,
    ...(args.include?.windowHistory ? { windowHistory } : {}),
    records: records.filter((record) => record.sessionId === session.id && matches(record, args.include?.records?.where)),
  };
}
const db = {
  $queryRaw: async (parts, now, ids) => {
    const sql = parts.join('?');
    assert.match(sql, /count\(q\.id\)::int/);
    assert.match(sql, /enrollment\.question_set_id = s\.question_set_id/);
    assert.match(sql, /q\.department = s\.department AND q\.is_active = true AND q\.account_type = 'premium'/);
    assert.match(sql, /q\.subscription_expires_at IS NULL OR q\.subscription_expires_at > \?/);
    assert.match(sql, /r\.session_id = s\.id AND r\.student_id = q\.id/);
    assert.match(sql, /s\.id = ANY\(\?::uuid\[\]\)/);
    return sessions.filter(session => ids.includes(session.id)).map(session => {
      const eligible = students.filter(student => matches(student, attendanceStudentWhere({
        department: session.department, questionSetId: session.questionSetId,
      }, now)));
      const eligibleIds = new Set(eligible.map(student => student.id));
      const attendance = records.filter(record => record.sessionId === session.id && eligibleIds.has(record.studentId));
      return { sessionId: session.id, totalStudents: eligible.length,
        presentCount: attendance.filter(record => record.status === 'present').length,
        excusedCount: attendance.filter(record => record.status === 'excused').length };
    });
  },
  quizTaker: {
    findUnique: async ({ where }) => students.find((student) => student.id === where.id) || null,
    findMany: async ({ where }) => students.filter((student) => matches(student, where)),
    count: async ({ where }) => students.filter((student) => matches(student, where)).length,
  },
  attendanceSession: {
    findUnique: async (args) => sessionResult(sessions.find((session) => session.id === args.where.id), args),
    findMany: async (args) => sessions.filter((session) => matches(session, args.where)).map((session) => sessionResult(session, args)),
    count: async ({ where }) => sessions.filter((session) => matches(session, where)).length,
    create: async ({ data }) => {
      writes++;
      const session = { id: 'new-session', createdAt: new Date(), status: 'scheduled', windowIsOpen: false, presentCount: 0, ...data };
      sessions.push(session);
      return session;
    },
    update: async ({ where, data }) => {
      writes++;
      const { windowHistory, ...fields } = data;
      const session = sessions.find((item) => matches(item, where));
      if (!session) throw Object.assign(new Error('Session changed'), { code: 'P2025' });
      Object.assign(session, fields);
      session.updatedAt = new Date();
      if (windowHistory) session.windowHistory.push(windowHistory.create);
      return session;
    },
  },
  attendanceRecord: {
    findMany: async ({ where, include, skip = 0, take }) => {
      const found = records.filter((record) => matches(record, where)).slice(skip, take === undefined ? undefined : skip + take);
      return found.map((record) => include?.session
        ? { ...record, session: sessionResult(sessions.find((session) => session.id === record.sessionId), include.session) }
        : record);
    },
    findUnique: async ({ where }) => records.find((record) => matches(record, where.unique_session_student)) || null,
    count: async ({ where }) => records.filter((record) => matches(record, where)).length,
    create: async ({ data }) => {
      if (records.some((record) => record.sessionId === data.sessionId && record.studentId === data.studentId)) {
        throw Object.assign(new Error('Duplicate attendance'), { code: 'P2002' });
      }
      writes++;
      const record = { id: `record-${records.length}`, ...data };
      records.push(record);
      return record;
    },
    upsert: async ({ where, create, update }) => {
      const record = records.find((item) => matches(item, where.unique_session_student));
      if (!record) return db.attendanceRecord.create({ data: create });
      writes++;
      return Object.assign(record, update);
    },
  },
  schedule: {
    findUnique: async () => ({
      isActive: true, overrides: [],
      weeklyClasses: [{ isActive: true, dayOfWeek: date.getUTCDay(), questionSetId: 'physics', questionSetTitle: 'Physics', startTime: '10:00', endTime: '11:00' }],
    }),
  },
};
const databasePath = require.resolve('../utils/database');
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: db };
const adminRouter = require('../routes/attendance');
const studentRouter = require('../routes/attendance-student');
const { verifyAdmin, verifyQuizTaker } = require('../middleware/auth');

beforeEach(() => {
  students = [
    { id: 'premium-present' },
    { id: 'premium-absent', subscriptionExpiresAt: new Date('2099-01-01') },
    { id: 'premium-excused', subscriptionExpiresAt: new Date('2099-01-01') },
    { id: 'regular-present', accountType: 'regular' },
    { id: 'regular-absent', accountType: 'regular' },
    { id: 'regular-unmarked', accountType: 'regular' },
    { id: 'regular-excused', accountType: 'regular' },
    { id: 'expired', subscriptionExpiresAt: new Date(0) },
    { id: 'inactive', isActive: false },
    { id: 'other-subject', questionSets: [{ questionSetId: 'biology' }] },
    { id: 'other-department', department: 'Arts' },
  ].map((student) => ({
    name: student.id, email: `${student.id}@example.com`, accountType: 'premium',
    subscriptionExpiresAt: null, isActive: true, department: 'Sciences',
    questionSets: [{ questionSetId: 'physics' }], ...student,
  }));
  sessions = [{
    id: 'session', department: 'Sciences', questionSetId: 'physics', questionSetTitle: 'Physics',
    date, scheduledStartTime: '10:00', scheduledEndTime: '11:00',
    windowIsOpen: true, windowOpenedAt: new Date(Date.now() - 5 * 60000), windowDurationMinutes: 30,
    windowBufferMinutes: 15, windowHistory: [], status: 'ongoing', createdById: 'admin',
    createdAt: new Date(Date.now() - 10 * 60000),
    updatedAt: new Date(Date.now() - 10 * 60000),
    totalStudents: 50, presentCount: 20, absentCount: 30,
  }];
  records = [
    ['premium-present', 'present'], ['premium-excused', 'excused'],
    ['regular-present', 'present'], ['regular-absent', 'absent'], ['regular-excused', 'excused'],
    ['expired', 'present'], ['inactive', 'present'], ['other-subject', 'present'], ['other-department', 'present'],
  ].map(([studentId, status]) => ({ id: `record-${studentId}`, sessionId: 'session', studentId, status, markedAt: new Date(), isLate: false }));
  writes = 0;
});

function response() {
  return { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}
async function call(router, method, path, request = {}) {
  const layer = router.stack.find((entry) => entry.route?.path === path && entry.route.methods[method]);
  const res = response();
  await layer.route.stack.at(-1).handle({ params: {}, query: {}, body: {}, admin: { id: 'admin' }, ...request }, res);
  return res;
}
async function callStudent(method, path, studentId, request = {}) {
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'attendance-test-only';
  try {
    const token = jwt.sign({ id: studentId, role: 'quiztaker' }, process.env.JWT_SECRET);
    const req = { header: () => `Bearer ${token}`, ...request };
    const res = response();
    let authenticated = false;
    await studentRouter.stack[0].handle(req, res, () => { authenticated = true; });
    if (!authenticated) return res;
    let allowed = false;
    studentRouter.stack[1].handle(req, res, () => { allowed = true; });
    return allowed ? call(studentRouter, method, path, req) : res;
  } finally {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  }
}
function assertCounts(session, expected = [3, 1, 1]) {
  assert.deepEqual([session.totalStudents, session.presentCount, session.absentCount], expected);
}

test('attendance eligibility matches effective premium access, including the exact expiry boundary', () => {
  const now = new Date('2026-11-30T12:00:00Z');
  for (const accountType of ['regular', 'premium']) {
    for (const subscriptionExpiresAt of [null, new Date(now.getTime() - 1), now, new Date(now.getTime() + 1)]) {
      const student = { accountType, subscriptionExpiresAt, isActive: true };
      assert.equal(matches(student, attendanceStudentWhere({}, now)), subscriptionFor(student, now).accountType === 'premium');
    }
  }
});

test('session details exclude regular students from both recorded and unmarked attendance', async () => {
  const res = await call(adminRouter, 'get', '/sessions/:sessionId/attendance', { params: { sessionId: 'session' } });
  assert.equal(res.statusCode, 200);
  const data = res.body.data;
  assert.deepEqual(data.presentRecords.map((record) => record.student), ['premium-present', 'premium-excused']);
  assert.deepEqual(data.absentStudents.map((student) => student._id), ['premium-absent']);
  assert.deepEqual(data.statistics, { total: 3, present: 1, absent: 1, percentage: '33.3' });
  assertCounts(data.session);
  assert.equal(records.length, 9, 'historical records are preserved');
  assert.equal(writes, 0, 'reading attendance does not mutate stored data');
});

test('daily totals recompute old counters and reflect account downgrades', async () => {
  let res = await call(adminRouter, 'get', '/sessions', { query: { date: today } });
  assertCounts(res.body.data.Sciences[0]);
  students.find((student) => student.id === 'premium-present').accountType = 'regular';
  res = await call(adminRouter, 'get', '/sessions', { query: { date: today } });
  assertCounts(res.body.data.Sciences[0], [2, 0, 1]);
});

test('department analytics exclude regular and expired accounts from rows, rates, and risk totals', async () => {
  sessions[0].status = 'completed';
  const res = await call(adminRouter, 'get', '/analytics/department/:department', { params: { department: 'Sciences' } });
  const data = res.body.data;
  assert.deepEqual(data.students.map((student) => student.studentId), ['premium-present', 'premium-absent', 'premium-excused', 'other-subject']);
  assert.deepEqual(data.statistics, { totalStudents: 4, averageAttendanceRate: '33.3', atRiskStudents: 2, perfectAttendance: 1 });
});

test('new sessions count only active premium students taking that subject', async () => {
  sessions = [];
  const res = await call(adminRouter, 'post', '/sessions/create', { body: { department: 'Sciences', date: today } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.length, 1);
  assertCounts(res.body.data[0], [3, 0, 3]);
  assertCounts(sessions[0], [3, 0, 3]);
});

test('opening, closing, and repeated window actions return eligible attendance totals', async () => {
  for (const action of ['close', 'close', 'open', 'open']) {
    const res = await call(adminRouter, 'patch', '/sessions/:sessionId/:action', { params: { sessionId: 'session', action } });
    assert.equal(res.statusCode, 200);
    assertCounts(res.body.data);
    assertCounts(sessions[0]);
  }
});

test('admins cannot write any attendance status for regular, expired, inactive, or unenrolled students', async () => {
  for (const studentId of ['regular-present', 'regular-absent', 'regular-unmarked', 'regular-excused', 'expired', 'inactive', 'other-subject']) {
    for (const status of ['present', 'absent', 'excused']) {
      const res = await call(adminRouter, 'post', '/sessions/:sessionId/students/:studentId/mark', {
        params: { sessionId: 'session', studentId }, body: { status },
      });
      assert.equal(res.statusCode, 403, `${studentId}: ${status}`);
    }
  }
  assert.equal(writes, 0);
});

test('premium manual marks refresh saved counters without counting regular records or excused students as absent', async () => {
  for (const [status, expected] of [['present', [3, 2, 0]], ['absent', [3, 1, 1]], ['excused', [3, 1, 0]]]) {
    const res = await call(adminRouter, 'post', '/sessions/:sessionId/students/:studentId/mark', {
      params: { sessionId: 'session', studentId: 'premium-absent' }, body: { status },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.status, status);
    assertCounts(sessions[0], expected);
  }
});

test('student authentication blocks regular, expired, and inactive accounts from all attendance routes', async () => {
  for (const studentId of ['regular-unmarked', 'expired', 'inactive']) {
    for (const [method, path] of [['get', '/classes/today'], ['get', '/attendance/history'], ['get', '/schedule/weekly'], ['post', '/sessions/:sessionId/mark']]) {
      const res = await callStudent(method, path, studentId, { params: { sessionId: 'session' } });
      assert.equal(res.statusCode, 403, `${studentId}: ${path}`);
    }
  }
  assert.equal(writes, 0);
});

test('premium students can check in and see eligible counts in classes and history', async () => {
  const originalClasses = await callStudent('get', '/classes/today', 'premium-present');
  assertCounts(originalClasses.body.data.classes[0]);
  const originalHistory = await callStudent('get', '/attendance/history', 'premium-present');
  assertCounts(originalHistory.body.data.records[0].session);
  const marked = await callStudent('post', '/sessions/:sessionId/mark', 'premium-absent', { params: { sessionId: 'session' } });
  assert.equal(marked.statusCode, 200);
  assert.equal(marked.body.data.status, 'present');
  assert.equal(writes, 1, 'student check-in writes only the individual attendance record');
  const classes = await callStudent('get', '/classes/today', 'premium-absent');
  assertCounts(classes.body.data.classes[0], [3, 2, 0]);
  assert.equal(classes.body.data.classes[0].attendanceMarked, true);
  const history = await callStudent('get', '/attendance/history', 'premium-absent');
  assert.equal(history.body.data.records.length, 1);
  assertCounts(history.body.data.records[0].session, [3, 2, 0]);
});

test('350 simultaneous check-ins never scan the roster or update the shared class row', async () => {
  students = Array.from({ length: 350 }, (_, i) => ({
    ...students[1], id: `student-${i}`, email: `student-${i}@example.com`,
  }));
  records = [];
  const originalFindMany = db.quizTaker.findMany;
  const originalUpdate = db.attendanceSession.update;
  db.quizTaker.findMany = async () => { throw new Error('A check-in must not load the class roster'); };
  db.attendanceSession.update = async () => { throw new Error('A check-in must not update the shared session'); };
  try {
    const responses = await Promise.all(students.map((student) => call(studentRouter, 'post', '/sessions/:sessionId/mark', {
      quizTaker: student, params: { sessionId: 'session' },
    })));
    assert(responses.every((response) => response.statusCode === 200));
    assert.equal(records.length, 350);
    assert.equal(writes, 350);
    const duplicate = await call(studentRouter, 'post', '/sessions/:sessionId/mark', {
      quizTaker: students[0], params: { sessionId: 'session' },
    });
    assert.equal(duplicate.statusCode, 409);
    assert.equal(records.length, 350);
  } finally {
    db.quizTaker.findMany = originalFindMany;
    db.attendanceSession.update = originalUpdate;
  }
  const classes = await callStudent('get', '/classes/today', students[0].id);
  assertCounts(classes.body.data.classes[0], [350, 350, 0]);
});

test('database overload returns a retryable service error instead of invalidating a student token', async () => {
  const original = db.quizTaker.findUnique;
  try {
    for (const code of ['P2024', 'P1001', 'P2028']) {
      db.quizTaker.findUnique = async () => { throw Object.assign(new Error('Database unavailable'), { code }); };
      const res = await callStudent('get', '/classes/today', 'premium-present');
      assert.equal(res.statusCode, 503);
      assert.match(res.body.message, /try again/);
    }
  } finally { db.quizTaker.findUnique = original; }
});

test('Lite, Pro, Pro Max, and legacy premium students can mark attendance without Pro access', async () => {
  const student = students.find((item) => item.id === 'premium-absent');
  for (const level of ['lite', 'pro', 'pro-max', null]) {
    student.subscriptionLevel = level;
    student.subscriptionPlanId = level ? `admin-${level}` : null;
    records = records.filter((record) => record.studentId !== student.id);
    assert.equal(subscriptionFor(student).hasProAccess, ['pro', 'pro-max'].includes(level));
    const schedule = await callStudent('get', '/schedule/weekly', student.id);
    assert.equal(schedule.statusCode, 200, `${level}: schedule`);
    assert.equal(schedule.body.data.length, 1);
    const classes = await callStudent('get', '/classes/today', student.id);
    assert.equal(classes.statusCode, 200, `${level}: classes`);
    assert.equal(classes.body.data.classes[0].attendanceWindow.isOpen, true);
    const marked = await callStudent('post', '/sessions/:sessionId/mark', student.id, { params: { sessionId: 'session' } });
    assert.equal(marked.statusCode, 200, `${level}: check-in`);
    assert.equal(marked.body.data.status, 'present');
    const history = await callStudent('get', '/attendance/history', student.id);
    assert.equal(history.body.data.records.length, 1, `${level}: history`);
  }
});

test('departments with only regular students have empty attendance and zero totals', async () => {
  students.forEach((student) => { student.accountType = 'regular'; });
  const detail = await call(adminRouter, 'get', '/sessions/:sessionId/attendance', { params: { sessionId: 'session' } });
  assert.deepEqual(detail.body.data.presentRecords, []);
  assert.deepEqual(detail.body.data.absentStudents, []);
  assertCounts(detail.body.data.session, [0, 0, 0]);
  const list = await call(adminRouter, 'get', '/sessions', { query: { date: today } });
  assertCounts(list.body.data.Sciences[0], [0, 0, 0]);
  const analytics = await call(adminRouter, 'get', '/analytics/department/:department', { params: { department: 'Sciences' } });
  assert.deepEqual(analytics.body.data.students, []);
  assert.deepEqual(analytics.body.data.statistics, { totalStudents: 0, averageAttendanceRate: '0.0', atRiskStudents: 0, perfectAttendance: 0 });
});

test('batched counts keep subjects and departments separate and handle an empty day', async () => {
  sessions.push({ ...sessions[0], id: 'biology', questionSetId: 'biology' }, { ...sessions[0], id: 'arts', department: 'Arts' });
  records.push({ sessionId: 'biology', studentId: 'other-subject', status: 'present' });
  const counted = await withAttendanceCounts(db, sessions);
  assertCounts(counted[0]);
  assertCounts(counted[1], [1, 1, 0]);
  assertCounts(counted[2], [1, 0, 1]);
  assert.deepEqual(await withAttendanceCounts({}, []), []);
});

test('both routers retain their authentication guards', async () => {
  assert.equal(adminRouter.stack[0].handle, verifyAdmin);
  assert.equal(studentRouter.stack[0].handle, verifyQuizTaker);
  for (const router of [adminRouter, studentRouter]) {
    const res = response();
    await router.stack[0].handle({ header: () => undefined }, res, () => assert.fail('Unauthenticated request allowed'));
    assert.equal(res.statusCode, 401);
  }
});

test('sessions close at exactly three hours from creation even when a window opens later', () => {
  const session = { ...sessions[0], createdAt: new Date('2026-11-30T10:00:00Z'), windowOpenedAt: new Date('2026-11-30T12:55:00Z'), windowDurationMinutes: 180 };
  const before = attendanceSessionState(session, new Date('2026-11-30T12:59:59.999Z'));
  assert.equal(before.status, 'ongoing');
  assert.equal(before.windowIsOpen, true);
  assert.equal(before.autoClosesAt.toISOString(), '2026-11-30T13:00:00.000Z');
  const ended = attendanceSessionState(session, new Date('2026-11-30T13:00:00Z'));
  assert.equal(ended.status, 'completed');
  assert.equal(ended.windowIsOpen, false);
  assert.equal(ended.windowClosedAt.toISOString(), '2026-11-30T13:00:00.000Z');
  assert.equal(attendanceSessionState({ ...session, status: 'scheduled', windowIsOpen: false }, new Date('2026-11-30T13:00:00Z')).status, 'completed');
  assert.equal(attendanceSessionState({ ...session, status: 'cancelled' }, new Date('2026-11-30T13:00:00Z')).status, 'cancelled');
});

test('attendance windows close at exactly 30 minutes, including legacy three-hour windows', () => {
  const session = { ...sessions[0], createdAt: new Date('2026-11-30T10:00:00Z'), windowOpenedAt: new Date('2026-11-30T10:05:00Z'), windowDurationMinutes: 30 };
  const ended = attendanceSessionState(session, new Date('2026-11-30T10:35:00Z'));
  assert.equal(ended.status, 'completed');
  assert.equal(ended.windowIsOpen, false);
  assert.equal(ended.windowClosedAt.toISOString(), '2026-11-30T10:35:00.000Z');
  const legacy = { ...session, windowDurationMinutes: 180 };
  assert.equal(attendanceSessionState(legacy, new Date('2026-11-30T10:34:59.999Z')).windowIsOpen, true);
  const legacyEnded = attendanceSessionState(legacy, new Date('2026-11-30T10:35:00Z'));
  assert.equal(legacyEnded.windowIsOpen, false);
  assert.equal(legacyEnded.windowDurationMinutes, 30);
  assert.equal(legacyEnded.windowClosedAt.toISOString(), '2026-11-30T10:35:00.000Z');
});

test('open and restart enforce 30 minutes and reject duration overrides without writing', async () => {
  sessions[0].windowIsOpen = false;
  sessions[0].status = 'completed';
  sessions[0].windowDurationMinutes = 180;
  for (const action of ['open', 'restart']) {
    for (const durationMinutes of [1, 15, 31, 180, 1440, '30', null]) {
      const rejected = await call(adminRouter, 'patch', '/sessions/:sessionId/:action', {
        params: { sessionId: 'session', action }, body: { durationMinutes },
      });
      assert.equal(rejected.statusCode, 400);
      assert.equal(writes, 0);
    }
  }
  const opened = await call(adminRouter, 'patch', '/sessions/:sessionId/:action', {
    params: { sessionId: 'session', action: 'open' },
  });
  assert.equal(opened.statusCode, 200);
  assert.equal(sessions[0].windowDurationMinutes, 30);
  assert.equal(opened.body.data.autoClosesAt - opened.body.data.attendanceWindow.openedAt, 30 * 60000);
});

test('students cannot mark a legacy longer window once 30 minutes have elapsed', async () => {
  sessions[0].createdAt = new Date(Date.now() - 40 * 60000);
  sessions[0].windowOpenedAt = new Date(Date.now() - 31 * 60000);
  sessions[0].windowDurationMinutes = 180;
  const classes = await callStudent('get', '/classes/today', 'premium-absent');
  assert.equal(classes.body.data.classes[0].attendanceWindow.durationMinutes, 30);
  assert.equal(classes.body.data.classes[0].attendanceWindow.isOpen, false);
  const marked = await callStudent('post', '/sessions/:sessionId/mark', 'premium-absent', { params: { sessionId: 'session' } });
  assert.equal(marked.statusCode, 409);
  assert.equal(writes, 0);
});

test('expired sessions display as completed everywhere and cannot be reopened or checked into', async () => {
  sessions[0].createdAt = new Date(Date.now() - SESSION_LIFETIME_MS - 1000);
  const list = await call(adminRouter, 'get', '/sessions', { query: { date: today } });
  const detail = await call(adminRouter, 'get', '/sessions/:sessionId/attendance', { params: { sessionId: 'session' } });
  const classes = await callStudent('get', '/classes/today', 'premium-present');
  const history = await callStudent('get', '/attendance/history', 'premium-present');
  for (const session of [list.body.data.Sciences[0], detail.body.data.session, classes.body.data.classes[0], history.body.data.records[0].session]) {
    assert.equal(session.status, 'completed');
    assert.equal(session.attendanceWindow.isOpen, false);
    assert.equal(new Date(session.expiresAt) - sessions[0].createdAt, SESSION_LIFETIME_MS);
  }
  assert.equal((await call(adminRouter, 'patch', '/sessions/:sessionId/:action', { params: { sessionId: 'session', action: 'open' } })).statusCode, 409);
  assert.equal((await callStudent('post', '/sessions/:sessionId/mark', 'premium-absent', { params: { sessionId: 'session' } })).statusCode, 409);
  assert.equal(writes, 0);
});

test('reopening before the deadline preserves the original expiry and clears the earlier close time', async () => {
  sessions[0].createdAt = new Date(Date.now() - 2 * 60 * 60000);
  const expiry = attendanceSessionState(sessions[0]).expiresAt;
  await call(adminRouter, 'patch', '/sessions/:sessionId/:action', { params: { sessionId: 'session', action: 'close' } });
  const reopened = await call(adminRouter, 'patch', '/sessions/:sessionId/:action', { params: { sessionId: 'session', action: 'open' }, body: { durationMinutes: 30 } });
  assert.equal(reopened.statusCode, 200);
  assert.equal(reopened.body.data.attendanceWindow.isOpen, true);
  assert.equal(reopened.body.data.attendanceWindow.closedAt, null);
  assert.equal(reopened.body.data.expiresAt.getTime(), expiry.getTime());
  assert.equal(reopened.body.data.autoClosesAt - reopened.body.data.attendanceWindow.openedAt, 30 * 60000);
});

test('70 percent passes, lower rates fail without rounding, and students with no completed classes remain pending', () => {
  assert.equal(attendanceBenchmarkStatus(7, 10), 'pass');
  assert.equal(attendanceBenchmarkStatus(6, 10), 'below-benchmark');
  assert.equal(attendanceBenchmarkStatus(3498, 5000), 'below-benchmark');
  assert.equal(attendanceBenchmarkStatus(0, 0), 'pending');
});

test('an admin starts a fresh 30-minute window for only the selected expired class, retaining its records and creation time', async () => {
  sessions[0].createdAt = new Date(Date.now() - 12 * 60 * 60000);
  sessions.push({ ...structuredClone(sessions[0]), id: 'untouched' });
  const originalCreatedAt = sessions[0].createdAt.getTime();
  const otherSession = structuredClone(sessions[1]);
  const existingRecords = structuredClone(records);
  const res = await call(adminRouter, 'patch', '/sessions/:sessionId/:action', { params: { sessionId: 'session', action: 'restart' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.status, 'ongoing');
  assert.equal(res.body.data.attendanceWindow.isOpen, true);
  assert.equal(res.body.data.attendanceWindow.durationMinutes, 30);
  assert.equal(res.body.data.autoClosesAt - res.body.data.attendanceWindow.openedAt, 30 * 60000);
  assert.equal(res.body.data.expiresAt - res.body.data.attendanceWindow.openedAt, SESSION_LIFETIME_MS);
  assert.equal(sessions[0].createdAt.getTime(), originalCreatedAt);
  assert.deepEqual(sessions[1], otherSession);
  assert.deepEqual(records, existingRecords);
  assert.equal(sessions.length, 2, 'restarting does not double-count the class');
  assert.deepEqual(sessions[0].windowHistory.at(-1), { action: 'restarted', timestamp: res.body.data.attendanceWindow.openedAt, adminId: 'admin' });
  assertCounts(res.body.data);

  const list = await call(adminRouter, 'get', '/sessions', { query: { date: today } });
  const detail = await call(adminRouter, 'get', '/sessions/:sessionId/attendance', { params: { sessionId: 'session' } });
  const classes = await callStudent('get', '/classes/today', 'premium-present');
  const history = await callStudent('get', '/attendance/history', 'premium-present');
  for (const session of [list.body.data.Sciences[0], detail.body.data.session, classes.body.data.classes[0], history.body.data.records[0].session]) {
    assert.equal(session.status, 'ongoing');
    assert.equal(session.expiresAt.getTime(), res.body.data.expiresAt.getTime());
  }
  const analytics = await call(adminRouter, 'get', '/analytics/department/:department', { params: { department: 'Sciences' } });
  assert.equal(analytics.body.data.students.find((student) => student.studentId === 'premium-present').totalClasses, 1,
    'the restarted class stays out of completed-class assessments while its fresh window is open');
  const marked = await callStudent('post', '/sessions/:sessionId/mark', 'premium-absent', { params: { sessionId: 'session' } });
  assert.equal(marked.statusCode, 200);
  assert.equal(records.length, existingRecords.length + 1);
  const elapsed = attendanceSessionState(sessions[0], res.body.data.autoClosesAt);
  assert.equal(elapsed.status, 'completed');
  assert.equal(elapsed.windowIsOpen, false);
});

test('a retry of a fresh-session request does not extend an active window or add audit events', async () => {
  sessions[0].createdAt = new Date(Date.now() - 12 * 60 * 60000);
  const request = { params: { sessionId: 'session', action: 'restart' } };
  const first = await call(adminRouter, 'patch', '/sessions/:sessionId/:action', request);
  const savedWrites = writes;
  const second = await call(adminRouter, 'patch', '/sessions/:sessionId/:action', request);
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal(second.body.data.expiresAt.getTime(), first.body.data.expiresAt.getTime());
  assert.equal(writes, savedWrites);
  assert.equal(sessions[0].windowHistory.filter((event) => event.action === 'restarted').length, 1);
});

test('fresh-session actions reject past and future dates without changing attendance', async () => {
  for (const offset of [-86400000, 86400000]) {
    sessions[0].date = new Date(date.getTime() + offset);
    const res = await call(adminRouter, 'patch', '/sessions/:sessionId/:action', { params: { sessionId: 'session', action: 'restart' } });
    assert.equal(res.statusCode, 400);
  }
  assert.equal(writes, 0);
});

test('a concurrent session update prevents a stale restart from overwriting the new state', async () => {
  sessions[0].createdAt = new Date(Date.now() - 12 * 60 * 60000);
  const update = db.attendanceSession.update;
  db.attendanceSession.update = async (args) => {
    sessions[0].updatedAt = new Date(sessions[0].updatedAt.getTime() + 1000);
    return update(args);
  };
  try {
    const res = await call(adminRouter, 'patch', '/sessions/:sessionId/:action', { params: { sessionId: 'session', action: 'restart' } });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(sessions[0].windowHistory, []);
  } finally {
    db.attendanceSession.update = update;
  }
});

test('admin assessment starts on November 30 and counts only completed eligible classes through today', async () => {
  const base = { ...sessions[0], date: new Date('2026-11-30T00:00:00Z'), status: 'completed' };
  sessions = Array.from({ length: 10 }, (_, index) => ({ ...base, id: `counted-${index}` }));
  sessions.push(
    { ...base, id: 'old', date: new Date('2026-11-29T00:00:00Z') },
    { ...base, id: 'future', date: new Date(date.getTime() + 86400000) },
    { ...base, id: 'cancelled', status: 'cancelled' },
    { ...base, id: 'open', status: 'ongoing' },
    { ...base, id: 'scheduled', status: 'scheduled', windowIsOpen: false },
  );
  records = sessions.filter((session) => !['counted-7', 'counted-8', 'counted-9'].includes(session.id))
    .map((session) => ({ sessionId: session.id, studentId: 'premium-present', status: 'present' }));
  const res = await call(adminRouter, 'get', '/analytics/department/:department', {
    params: { department: 'Sciences' }, query: { startDate: '2026-01-01', endDate: '2099-01-01' },
  });
  const data = res.body.data;
  assert.deepEqual(data.benchmark, ATTENDANCE_BENCHMARK);
  assert.deepEqual(data.dateRange, { startDate: '2026-11-30', endDate: today });
  const student = data.students.find((row) => row.studentId === 'premium-present');
  assert.equal(student.totalClasses, 10);
  assert.equal(student.present, 7);
  assert.equal(student.attendanceRate, 70);
  assert.equal(student.benchmarkStatus, 'pass');
  assert.equal(data.statistics.atRiskStudents, 2);
  assert.equal(data.students.find((row) => row.studentId === 'other-subject').benchmarkStatus, 'pending');
  const oldRange = await call(adminRouter, 'get', '/analytics/department/:department', {
    params: { department: 'Sciences' }, query: { endDate: '2026-11-29' },
  });
  assert.equal(oldRange.statusCode, 400);
});

const ATTENDANCE_BENCHMARK = { passPercentage: 70, startDate: '2026-11-30' };
const SESSION_LIFETIME_MS = 3 * 60 * 60 * 1000;
const ATTENDANCE_WINDOW_MINUTES = 30;
const restartHistory = { where: { action: 'restarted' }, orderBy: { timestamp: 'desc' }, take: 1 };

function attendanceSessionExpiresAt(session) {
  const startedAt = (session.windowHistory || []).reduce((latest, event) =>
    event.action === 'restarted' ? Math.max(latest, new Date(event.timestamp).getTime()) : latest,
  new Date(session.createdAt).getTime());
  return new Date(startedAt + SESSION_LIFETIME_MS);
}

// Derive closure from timestamps on every read and write. This also works when
// the server is asleep at the deadline. Only an explicit admin restart starts a
// fresh lifetime; ordinary reopening preserves the existing deadline.
function attendanceSessionState(session, now = new Date()) {
  // Enforce the fixed window for existing sessions too, including records saved
  // by older versions that restarted attendance for three hours.
  session = { ...session, windowDurationMinutes: ATTENDANCE_WINDOW_MINUTES };
  const expiresAt = attendanceSessionExpiresAt(session);
  const windowEndsAt = session.windowIsOpen && session.windowOpenedAt
    ? new Date(new Date(session.windowOpenedAt).getTime() + session.windowDurationMinutes * 60000)
    : expiresAt;
  const closesAt = windowEndsAt < expiresAt ? windowEndsAt : expiresAt;
  if (['completed', 'cancelled'].includes(session.status)) {
    return { ...session, expiresAt, autoClosesAt: closesAt, windowIsOpen: false };
  }
  if (now >= closesAt) {
    return { ...session, expiresAt, autoClosesAt: closesAt, status: 'completed', windowIsOpen: false, windowClosedAt: closesAt, windowClosedById: null };
  }
  return { ...session, expiresAt, autoClosesAt: closesAt };
}

function attendanceBenchmarkStatus(present, totalClasses) {
  if (!totalClasses) return 'pending';
  return present * 100 >= totalClasses * ATTENDANCE_BENCHMARK.passPercentage ? 'pass' : 'below-benchmark';
}

// Match the effective premium access enforced by verifyQuizTaker, including expiry.
function attendanceStudentWhere({ department, questionSetId } = {}, now = new Date()) {
  return {
    isActive: true,
    accountType: 'premium',
    OR: [{ subscriptionExpiresAt: null }, { subscriptionExpiresAt: { gt: now } }],
    ...(department ? { department } : {}),
    ...(questionSetId ? { questionSets: { some: { questionSetId } } } : {}),
  };
}

function summarizeAttendance(students, records) {
  const studentIds = new Set(students.map((student) => student.id));
  const eligibleRecords = records.filter((record) => studentIds.has(record.studentId));
  const presentCount = eligibleRecords.filter((record) => record.status === 'present').length;
  const excusedCount = eligibleRecords.filter((record) => record.status === 'excused').length;
  return {
    records: eligibleRecords,
    counts: {
      totalStudents: students.length,
      presentCount,
      absentCount: Math.max(0, students.length - presentCount - excusedCount),
    },
  };
}

// Recompute saved sessions as well: older counters and records may include regular
// students, and an account's access or subject combination can change later.
async function withAttendanceCounts(db, sessions, now = new Date()) {
  if (!sessions.length) return [];
  const [students, records] = await Promise.all([
    db.quizTaker.findMany({
      where: attendanceStudentWhere({
        department: { in: [...new Set(sessions.map((session) => session.department))] },
        questionSetId: { in: [...new Set(sessions.map((session) => session.questionSetId))] },
      }, now),
      select: { id: true, department: true, questionSets: { select: { questionSetId: true } } },
    }),
    db.attendanceRecord.findMany({
      where: { sessionId: { in: [...new Set(sessions.map((session) => session.id))] } },
      select: { sessionId: true, studentId: true, status: true },
    }),
  ]);
  const rosters = new Map();
  for (const student of students) {
    for (const { questionSetId } of student.questionSets) {
      const key = `${student.department}:${questionSetId}`;
      if (!rosters.has(key)) rosters.set(key, []);
      rosters.get(key).push(student);
    }
  }
  const recordsBySession = new Map();
  for (const record of records) {
    if (!recordsBySession.has(record.sessionId)) recordsBySession.set(record.sessionId, []);
    recordsBySession.get(record.sessionId).push(record);
  }
  return sessions.map((session) => {
    const { counts } = summarizeAttendance(
      rosters.get(`${session.department}:${session.questionSetId}`) || [],
      recordsBySession.get(session.id) || [],
    );
    return { ...attendanceSessionState(session, now), ...counts };
  });
}

module.exports = { ATTENDANCE_BENCHMARK, SESSION_LIFETIME_MS, ATTENDANCE_WINDOW_MINUTES, restartHistory, attendanceSessionExpiresAt, attendanceSessionState, attendanceBenchmarkStatus, attendanceStudentWhere, summarizeAttendance, withAttendanceCounts };

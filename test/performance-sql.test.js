const test = require('node:test');
const assert = require('node:assert/strict');
const { performanceQueries } = require('./helpers/performance-sql');

test('PostgreSQL aggregates preserve attendance eligibility and Lagos activity days', {
  skip: !process.env.BJOT_TEST_DATABASE_URL && 'Set BJOT_TEST_DATABASE_URL to run the PostgreSQL fixture queries',
}, async () => {
  const { PrismaClient } = require('@prisma/client');
  const db = new PrismaClient({ datasourceUrl: process.env.BJOT_TEST_DATABASE_URL });
  try {
    const queries = await performanceQueries();
    const attendance = await db.$queryRawUnsafe(queries.attendance);
    assert.deepEqual(attendance.map(({ totalStudents, presentCount, excusedCount }) =>
      [totalStudents, presentCount, excusedCount]), [[3, 1, 1], [1, 0, 0]]);
    const days = await db.$queryRawUnsafe(queries.streak);
    assert.deepEqual(days.map(row => row.day), ['2026-12-06', '2026-12-07', '2026-12-08']);
  } finally { await db.$disconnect(); }
});

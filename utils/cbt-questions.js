const { Prisma } = require('@prisma/client');
const { AUTO_GRADED_TYPES } = require('./public-exam');

const eligible = {
  isArchived: false, type: { in: [...AUTO_GRADED_TYPES] },
  OR: [{ topicId: null }, { topic: { isActive: true } }],
};
const eligibilitySql = Prisma.sql`NOT q.is_archived
  AND q.type IN (${Prisma.join([...AUTO_GRADED_TYPES])})
  AND (q.topic_id IS NULL OR t.is_active)`;
const questionSelect = { id: true, type: true, question: true, passage: true, diagram: true,
  diagramAlt: true, options: true, correctAnswer: true, points: true, orderNum: true };

// Aggregate in Postgres: listing thirteen subjects must not download every
// question in their banks. Regular accounts see their stable first ten only.
function listCbtSubjects(db, regular) {
  return db.$queryRaw(Prisma.sql`
    SELECT s.id AS "_id", s.title, totals.count AS "questionCount", totals.points AS "totalPoints"
    FROM question_sets s
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS count, coalesce(sum(limited.points), 0)::int AS points
      FROM (
        SELECT q.points FROM questions q
        LEFT JOIN question_set_topics t ON t.id = q.topic_id
        WHERE q.question_set_id = s.id AND ${eligibilitySql}
        ORDER BY q.order_num, q.id
        LIMIT CASE WHEN ${regular} THEN 10 ELSE NULL END
      ) limited
    ) totals
    WHERE s.is_active AND totals.count > 0 ORDER BY s.title`);
}

// Sample before transferring question contents. No answer keys or import
// metadata are needed to create the server-owned paper.
function selectCbtQuestions(db, subjectId, limit, regular) {
  return db.$queryRaw(Prisma.sql`
    SELECT q.id, q.type, q.question, q.passage, q.diagram, q.diagram_alt AS "diagramAlt",
      q.options, q.points, q.order_num AS "orderNum"
    FROM questions q LEFT JOIN question_set_topics t ON t.id = q.topic_id
    WHERE q.question_set_id = ${subjectId}::uuid AND ${eligibilitySql}
    ORDER BY ${regular ? Prisma.sql`q.order_num, q.id` : Prisma.sql`random()`}
    LIMIT ${limit}`);
}

module.exports = { eligible, questionSelect, listCbtSubjects, selectCbtQuestions };

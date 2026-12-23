// Keep potentially thousands of queued IDs inside Postgres. Prisma reads and
// UPDATE ... RETURNING responses only need these small scalar session fields.
const sessionSelect = {
  id: true, userId: true, gameType: true, questionSetId: true, subject: true,
  currentScore: true, goalScore: true, questionsAnswered: true, correctAnswers: true,
  timerStartedAt: true, status: true, duration: true, startedAt: true, completedAt: true,
};

async function questionQueue(db, session) {
  // Existing queues keep their exact order. Only an empty queue is initialized,
  // excluding questions already answered by this round (including legacy rounds).
  await db.$executeRaw`
    UPDATE game_sessions s SET question_order = ARRAY(
      SELECT q.id FROM questions q
      WHERE q.question_set_id = s.question_set_id AND q.type = 'multiple-choice' AND NOT q.is_archived
        AND NOT EXISTS (SELECT 1 FROM game_used_questions used WHERE used.game_session_id = s.id AND used.question_id = q.id)
      ORDER BY random()
    ), updated_at = NOW()
    WHERE s.id = ${session.id}::uuid AND cardinality(s.question_order) = 0`;
  return db.$queryRaw`
    SELECT q.id, q.type, q.question, q.passage, q.diagram, q.diagram_alt AS "diagramAlt",
      q.options, q.correct_answer AS "correctAnswer", q.points, q.order_num AS "orderNum",
      queue.position::int AS "queuePosition"
    FROM game_sessions s
    CROSS JOIN LATERAL unnest(s.question_order) WITH ORDINALITY AS queue(id, position)
    JOIN questions q ON q.id = queue.id AND q.question_set_id = s.question_set_id
    WHERE s.id = ${session.id}::uuid AND q.type = 'multiple-choice' AND NOT q.is_archived
    ORDER BY queue.position LIMIT 6`;
}

function advanceQueue(db, sessionId, position) {
  return db.$executeRaw`
    UPDATE game_sessions SET question_order = question_order[(${position}::int + 1):cardinality(question_order)]
    WHERE id = ${sessionId}::uuid`;
}

module.exports = { sessionSelect, questionQueue, advanceQueue };

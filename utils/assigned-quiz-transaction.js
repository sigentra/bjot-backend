const { isDatabaseUnavailable } = require('./service-errors');
const transactionOptions = Object.freeze({ maxWait: 10_000, timeout: 20_000 });

function assignedQuizTransaction(db, { quizTakerId, quizId }, run) {
  return db.$transaction(async (tx) => {
    // Different students share this paper lock. Admin question replacement still
    // takes FOR UPDATE, so the question snapshot cannot change during a save.
    // Acquire the paper first everywhere to keep the lock order consistent.
    await tx.$queryRaw`SELECT id FROM quizzes WHERE id = ${quizId}::uuid FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM assigned_quizzes
      WHERE quiz_taker_id = ${quizTakerId}::uuid AND quiz_id = ${quizId}::uuid FOR UPDATE`;
    const assignment = await tx.assignedQuiz.findFirst({ where: { quizTakerId, quizId } });
    return run(tx, assignment);
  }, transactionOptions);
}

function isAssignedQuizBusyError(error) {
  return isDatabaseUnavailable(error);
}

module.exports = { assignedQuizTransaction, isAssignedQuizBusyError };

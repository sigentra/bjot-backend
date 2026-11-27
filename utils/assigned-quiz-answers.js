const { Prisma } = require('@prisma/client');

async function saveAssignedAnswers(tx, { submission, questionSet, questionSetOrder, answers, gradeAnswer }) {
  const questions = new Map(questionSet.questions.map((question) => [question.id, question]));
  const existing = new Map(submission.answers.map((answer) => [answer.quizQuestionId, answer]));
  const incoming = new Map();
  for (const answerData of answers) {
    const question = answerData && questions.get(answerData.questionId);
    if (!question || answerData.answer === undefined) {
      throw Object.assign(new Error('Answers must belong to the subject being submitted.'), { statusCode: 400 });
    }
    const graded = gradeAnswer(question.type, answerData.answer, question.correctAnswer);
    const previous = existing.get(question.id);
    // Repeated IDs in a payload represent one answer, with the last value winning.
    incoming.set(question.id, {
      ...(previous ? { id: previous.id, createdAt: previous.createdAt } : {}),
      submissionId: submission.id,
      quizQuestionId: question.id,
      questionSetOrder,
      questionType: question.type,
      answer: answerData.answer === null ? Prisma.JsonNull : answerData.answer,
      isCorrect: graded.isCorrect,
      pointsAwarded: graded.isCorrect === true ? question.points : 0,
      pointsPossible: question.points,
    });
  }

  const rows = [...incoming.values()];
  if (rows.length) {
    // The assignment lock serializes this student's writers. Replace only the
    // answers included in this request, atomically, using two bulk statements.
    // Earlier subjects and answers omitted from a partial retry remain intact.
    await tx.submissionAnswer.deleteMany({ where: {
      submissionId: submission.id, quizQuestionId: { in: [...incoming.keys()] },
    } });
    await tx.submissionAnswer.createMany({ data: rows });
  }
  const allAnswers = [...submission.answers.filter((answer) => !incoming.has(answer.quizQuestionId)), ...rows];
  return {
    questionSetScore: allAnswers.filter((answer) => answer.questionSetOrder === questionSetOrder)
      .reduce((sum, answer) => sum + answer.pointsAwarded, 0),
    totalScore: allAnswers.reduce((sum, answer) => sum + answer.pointsAwarded, 0),
    hasEssay: allAnswers.some((answer) => answer.questionType === 'essay'),
  };
}

module.exports = { saveAssignedAnswers };

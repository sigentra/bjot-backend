const { isEnglishSubject } = require('./mock-subjects');
const { orderedQuestions } = require('./question-order');

// Read only the source topic needed to classify existing question snapshots.
const mockQuestionInclude = {
  originalQuestion: { select: { topic: { select: { name: true } } } },
};

function isComprehensionQuestion(question) {
  const topicName = question.originalQuestion?.topic?.name;
  if (topicName?.trim()) return /\bcomprehension\b/i.test(topicName);
  // Older snapshots may have no source question or topic left to look up.
  return typeof question.passage === 'string' && question.passage.trim().length > 0;
}

function orderedMockQuestions(set, seed) {
  if (!isEnglishSubject(set.title)) return orderedQuestions(set.questions, seed);

  const comprehension = [];
  const remaining = [];
  for (const question of set.questions) {
    (isComprehensionQuestion(question) ? comprehension : remaining).push(question);
  }
  // Keep the saved reading sequence even if the database returns rows unordered.
  comprehension.sort((a, b) => a.orderNum - b.orderNum);
  return [...comprehension, ...orderedQuestions(remaining, seed)];
}

module.exports = { mockQuestionInclude, orderedMockQuestions };

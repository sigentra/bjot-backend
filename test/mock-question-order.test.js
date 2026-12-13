const test = require('node:test');
const assert = require('node:assert/strict');
const { orderedMockQuestions } = require('../utils/mock-question-order');
const { orderedQuestions } = require('../utils/question-order');

const question = (id, orderNum, name, passage = '') => ({
  id, orderNum, passage, originalQuestion: name ? { topic: { name } } : null,
});
const questions = [
  question('grammar', 1, 'Grammar', 'Grammar instructions'),
  question('reading-two', 4, 'Reading COMPREHENSION'),
  question('vocabulary', 3, 'Vocabulary'),
  question('reading-one', 2, 'Comprehension passage 1', 'Reading passage'),
  ...Array.from({ length: 10 }, (_, i) => question(`other-${i}`, i + 5, 'Lexis and Structure')),
];

test('English comprehension topics come first in saved order; the rest shuffle per attempt', () => {
  const original = structuredClone(questions);
  const comprehensionIds = ['reading-one', 'reading-two'];
  const remaining = questions.filter((q) => !comprehensionIds.includes(q.id));
  for (const title of ['English', ' english LANGUAGE ', ' Use   of English ']) {
    const first = orderedMockQuestions({ title, questions }, 'attempt-one');
    const second = orderedMockQuestions({ title, questions }, 'attempt-two');
    assert.deepEqual(first.slice(0, 2).map((q) => q.id), comprehensionIds);
    assert.deepEqual(second.slice(0, 2), first.slice(0, 2));
    assert.deepEqual(first.slice(2), orderedQuestions(remaining, 'attempt-one'));
    assert.notDeepEqual(first.slice(2), second.slice(2));
    assert.deepEqual(orderedMockQuestions({ title, questions: [...questions].reverse() }, 'attempt-one'), first);
    assert.deepEqual(first.map((q) => q.id).sort(), questions.map((q) => q.id).sort());
  }
  assert.deepEqual(questions, original);
});

test('other subjects and English papers without comprehension retain the full shuffle', () => {
  assert.deepEqual(orderedMockQuestions({ title: 'Literature in English', questions }, 'attempt'), orderedQuestions(questions, 'attempt'));
  const grammar = questions.filter((q) => !q.id.startsWith('reading-'));
  assert.deepEqual(orderedMockQuestions({ title: 'English', questions: grammar }, 'attempt'), orderedQuestions(grammar, 'attempt'));
});

test('English passage snapshots without a source topic still lead while named non-comprehension topics shuffle', () => {
  const legacy = [
    question('cloze', 1, 'Cloze Test', 'Fill in the gaps'),
    question('unassigned', 4, null, '   '),
    question('passage-two', 3, null, 'Read this passage'),
    { ...question('passage-one', 2, null, 'Read this passage'), originalQuestion: { topic: null } },
  ];
  const ordered = orderedMockQuestions({ title: 'English', questions: legacy }, 'attempt');
  assert.deepEqual(ordered.slice(0, 2).map((q) => q.id), ['passage-one', 'passage-two']);
  assert.deepEqual(ordered.slice(2), orderedQuestions(legacy.slice(0, 2), 'attempt'));
});

test('empty and all-comprehension papers preserve their question counts and saved sequence', () => {
  assert.deepEqual(orderedMockQuestions({ title: 'English', questions: [] }, 'attempt'), []);
  const reading = [question('second', 2, 'Comprehension'), question('first', 1, 'Comprehension')];
  assert.deepEqual(orderedMockQuestions({ title: 'English', questions: reading }, 'attempt').map((q) => q.id), ['first', 'second']);
});

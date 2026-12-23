const { AUTO_GRADED_TYPES } = require('./public-exam');

const questionCount = (set) => set._count?.questions ?? set.questions?.length ?? 0;
const catalogueWhere = {
  isActive: true, isOpenQuiz: true, viewResults: true,
  questionSets: { every: { questions: { some: {}, every: { type: { in: [...AUTO_GRADED_TYPES] } } } } },
};
const catalogueSelect = {
  id: true, title: true, description: true, coverImage: true,
  isActive: true, isOpenQuiz: true, instructions: true, displayCalculator: true,
  multipleAttempts: true, looseFocus: true, studentSelectsSubjects: true, viewResults: true,
  durationHours: true, durationMinutes: true, durationSeconds: true,
  questionSets: { orderBy: { orderNum: 'asc' }, select: { id: true, questionSetId: true,
    title: true, orderNum: true, totalPoints: true, _count: { select: { questions: true } } } },
};

module.exports = { questionCount, catalogueWhere, catalogueSelect };

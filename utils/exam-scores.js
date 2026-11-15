const roundScore = (value) => Math.round(value * 100) / 100;

// Keep raw points for answer review, but give each of the four subjects an
// equal 100 marks, regardless of its question count or possible raw points.
function multiSubjectScores(subjectScores) {
  if (subjectScores.length !== 4) return { subjectScores };
  const normalized = subjectScores.map((subject) => ({ ...subject,
    scoreOutOf100: subject.totalPoints > 0 ? roundScore(subject.score / subject.totalPoints * 100) : 0,
  }));
  return { subjectScores: normalized,
    scoreOutOf400: roundScore(normalized.reduce((sum, subject) => sum + subject.scoreOutOf100, 0)),
  };
}

module.exports = { multiSubjectScores };

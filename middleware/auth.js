const jwt = require('jsonwebtoken');
const prisma = require('../utils/database');
const { subscriptionFor } = require('../utils/subscriptions');
const { isDatabaseUnavailable } = require('../utils/service-errors');
const { singleFlight } = require('../utils/single-flight');

const readStudent = singleFlight((id) => prisma.quizTaker.findUnique({
  where: { id },
  select: {
    id: true, email: true, accountType: true, subscriptionPlanId: true,
    subscriptionLevel: true, subscriptionExpiresAt: true, isActive: true,
  },
}));

function authenticationError(res, error) {
  if (['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError'].includes(error.name)) {
    return res.status(401).json({ success: false, message: 'Invalid token' });
  }
  console.error('Authentication service error:', error);
  return res.status(isDatabaseUnavailable(error) ? 503 : 500).json({
    success: false, message: 'Unable to verify your session. Please try again.',
  });
}

// Verify Admin
exports.verifyAdmin = async (req, res, next) => {
  try {
    const token = req.header('Authorization')?.replace('Bearer ', '');

    if (!token) {
      return res.status(401).json({
        success: false,
        message: 'No token provided',
      });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    if (decoded.role !== 'admin') {
      return res.status(403).json({
        success: false,
        message: 'Access denied. Admin only.',
      });
    }

    const admin = await prisma.admin.findUnique({
      where: { id: decoded.id },
      select: { id: true, email: true, role: true },
    });

    if (!admin) {
      return res.status(401).json({
        success: false,
        message: 'Invalid token',
      });
    }

    req.admin = admin;
    next();
  } catch (error) {
    return authenticationError(res, error);
  }
};

// Verify Quiz Taker
exports.verifyQuizTaker = async (req, res, next) => {
  try {
    const token = req.header('Authorization')?.replace('Bearer ', '');

    if (!token) {
      return res.status(401).json({
        success: false,
        message: 'No token provided',
      });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    if (decoded.role !== 'quiztaker') {
      return res.status(403).json({
        success: false,
        message: 'Access denied. Quiz taker only.',
      });
    }

    const quizTaker = await readStudent(decoded.id);

    if (!quizTaker) {
      return res.status(401).json({
        success: false,
        message: 'Invalid token',
      });
    }

    if (!quizTaker.isActive) {
      return res.status(403).json({
        success: false,
        message: 'Account is inactive',
      });
    }

    req.quizTaker = { ...quizTaker, accountType: subscriptionFor(quizTaker).accountType };
    next();
  } catch (error) {
    return authenticationError(res, error);
  }
};

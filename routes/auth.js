const { subscriptionFor } = require('../utils/subscriptions');
const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const prisma = require('../utils/database');
const bcrypt = require('bcryptjs'); // You'll need this for password hashing
const { sendAccessCodeEmail } = require('../utils/emailService');

const generateAccessCode = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from({ length: 9 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
};


// Generate JWT Token
const generateToken = (id, role) => {
  return jwt.sign({ id, role }, process.env.JWT_SECRET, {
    expiresIn: '7d',
  });
};

// @route   POST /api/auth/admin/login
// @desc    Admin login
// @access  Public
router.post('/admin/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    // Validation
    if (!email || !password) {
      return res.status(400).json({ 
        success: false, 
        message: 'Please provide email and password' 
      });
    }

    // Check if admin exists
    // Changed from: Admin.findOne({ email })
    const admin = await prisma.admin.findUnique({
      where: { email }
    });

    if (!admin) {
      return res.status(401).json({ 
        success: false, 
        message: 'Invalid credentials' 
      });
    }

    // Check password
    // NOTE: You'll need to implement password comparison
    // If you had a comparePassword method on the Mongoose model,
    // you'll need to use bcrypt.compare here
    const isMatch = await bcrypt.compare(password, admin.password);
    
    if (!isMatch) {
      return res.status(401).json({ 
        success: false, 
        message: 'Invalid credentials' 
      });
    }

    // Generate token
    // Changed from: admin._id to admin.id (UUIDs in Prisma)
    const token = generateToken(admin.id, 'admin');

    res.json({
      success: true,
      message: 'Login successful',
      token,
      admin: {
        id: admin.id,
        email: admin.email,
        role: admin.role,
      },
    });
  } catch (error) {
    res.status(500).json({ 
      success: false, 
      message: 'Server error', 
      error: error.message 
    });
  }
});

// @route   POST /api/auth/admin/register
// @desc    Register admin (for initial setup only)
// @access  Public (You may want to restrict this in production)
router.post('/admin/register', async (req, res) => {
  try {
    const { email, password } = req.body;

    // Validation
    if (!email || !password) {
      return res.status(400).json({ 
        success: false, 
        message: 'Please provide email and password' 
      });
    }

    if (password.length < 6) {
      return res.status(400).json({ 
        success: false, 
        message: 'Password must be at least 6 characters' 
      });
    }

    // Check if admin already exists
    // Changed from: Admin.findOne({ email })
    const existingAdmin = await prisma.admin.findUnique({
      where: { email }
    });

    if (existingAdmin) {
      return res.status(400).json({ 
        success: false, 
        message: 'Admin already exists' 
      });
    }

    // Hash password
    // NOTE: In Mongoose, you likely had a pre-save hook to hash passwords
    // With Prisma, you need to hash manually before saving
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create admin
    // Changed from: new Admin({ ... }) then admin.save()
    const admin = await prisma.admin.create({
      data: {
        email,
        password: hashedPassword,
        // role defaults to "admin" in schema, so no need to specify unless different
      }
    });

    // Generate token
    const token = generateToken(admin.id, 'admin');

    res.status(201).json({
      success: true,
      message: 'Admin registered successfully',
      token,
      admin: {
        id: admin.id,
        email: admin.email,
        role: admin.role,
      },
    });
  } catch (error) {
    res.status(500).json({ 
      success: false, 
      message: 'Server error', 
      error: error.message 
    });
  }
});

// @route   POST /api/auth/quiztaker/login
// @desc    Quiz taker login with access code
// @access  Public
router.post('/quiztaker/login', async (req, res) => {
  try {
    const accessCode = typeof req.body?.accessCode === 'string' ? req.body.accessCode.trim().toUpperCase() : '';

    // Validation
    if (!accessCode) {
      return res.status(400).json({ 
        success: false, 
        message: 'Please provide your access code'
      });
    }

    // Look up the code directly; email addresses cannot authenticate students.
    const quizTaker = await prisma.quizTaker.findUnique({ where: { accessCode } });

    if (!quizTaker) {
      return res.status(401).json({ 
        success: false, 
        message: 'Invalid access code' 
      });
    }

    // Check if account is active
    if (!quizTaker.isActive) {
      return res.status(403).json({ 
        success: false, 
        message: 'Account is inactive. Contact admin.' 
      });
    }

    // Generate token
    const token = generateToken(quizTaker.id, 'quiztaker');

    res.json({
      success: true,
      message: 'Login successful',
      token,
      quizTaker: {
        id: quizTaker.id,
        email: quizTaker.email,
        accountType: subscriptionFor(quizTaker).accountType,
        subscription: subscriptionFor(quizTaker),
      },
    });
  } catch (error) {
    res.status(500).json({ 
      success: false, 
      message: 'Server error', 
      error: error.message 
    });
  }
});

// Resend the existing code without authenticating the requester or exposing
// whether an email is registered. The database claim works across server instances.
router.post('/quiztaker/resend-access-code', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (email.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ success: false, message: 'Enter your registration email address.' });
  }
  const message = 'If an active BJOT account matches that email, its access code has been sent. Check your inbox and spam folder. Please allow a minute before requesting another email.';
  let student, claimedAt;
  try {
    student = await prisma.quizTaker.findFirst({
      where: { email: { equals: email, mode: 'insensitive' }, isActive: true, accessCode: { not: null } },
      // Legacy data may have a regular and a premium account for one address.
      // Prefer the premium login and keep the choice stable across requests.
      orderBy: [{ accountType: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, email: true, accessCode: true, accessCodeResentAt: true },
    });
    if (!student?.accessCode) return res.json({ success: true, message });
    const now = new Date();
    const claim = await prisma.quizTaker.updateMany({
      where: { id: student.id, isActive: true, accessCode: student.accessCode,
        OR: [{ accessCodeResentAt: null }, { accessCodeResentAt: { lte: new Date(now.getTime() - 60000) } }] },
      data: { accessCodeResentAt: now },
    });
    if (!claim.count) return res.json({ success: true, message });
    claimedAt = now;
    await sendAccessCodeEmail(student.email, student.name, student.accessCode, { resend: true });
    return res.json({ success: true, message });
  } catch (error) {
    // Failed delivery can be retried; never clear a newer request's claim.
    if (claimedAt) {
      try {
        await prisma.quizTaker.updateMany({ where: { id: student.id, accessCodeResentAt: claimedAt },
          data: { accessCodeResentAt: student.accessCodeResentAt || null } });
      } catch (releaseError) { console.error('Access code resend claim release failed:', releaseError.code); }
    }
    console.error('Access code resend failed:', error.code || error.name);
    return res.status(503).json({ success: false, message: 'Unable to send your access code right now. Please try again shortly.' });
  }
});

// @route   POST /api/auth/quiztaker/register
// @desc    Register a quiz taker and preserve the production route contract.
// @access  Public
router.post('/quiztaker/register', async (req, res) => {
  try {
    const {
      firstname,
      lastname,
      email,
      questionSetCombination,
      phone,
      parentName,
      parentPhone,
      department,
      course,
      firstJamb,
      lastJambScore,
    } = req.body;

    if (!firstname || !lastname || !email || !questionSetCombination) {
      return res.status(400).json({ success: false, message: 'Please provide all required fields' });
    }

    if (!Array.isArray(questionSetCombination) || questionSetCombination.length !== 4 ||
        !questionSetCombination.every((id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) ||
        new Set(questionSetCombination).size !== 4) {
      return res.status(400).json({
        success: false,
        message: 'Please select English plus exactly three other subjects',
      });
    }

    const normalizedEmail = email.trim();
    const existingQuizTaker = await prisma.quizTaker.findFirst({
      where: { email: normalizedEmail },
    });
    if (existingQuizTaker) {
      return res.status(400).json({ success: false, message: 'Quiz taker with this email already exists' });
    }

    const questionSets = await prisma.questionSet.findMany({
      where: { id: { in: questionSetCombination }, isActive: true },
      select: { id: true, title: true },
    });
    const englishCount = questionSets.filter((subject) =>
      /^(?:use of english|english(?: language)?)$/.test(subject.title.trim().toLowerCase().replace(/\s+/g, ' '))
    ).length;
    if (questionSets.length !== 4 || englishCount !== 1) {
      return res.status(400).json({
        success: false,
        message: 'Please select compulsory English plus exactly three other active subjects',
      });
    }

    let accessCode;
    do {
      accessCode = generateAccessCode();
    } while (await prisma.quizTaker.findUnique({ where: { accessCode } }));

    const quizTaker = await prisma.$transaction(async (tx) => {
      const created = await tx.quizTaker.create({
        data: {
          accountType: 'regular',
          name: `${firstname.trim()} ${lastname.trim()}`,
          email: normalizedEmail,
          accessCode,
          isActive: true,
          phone: phone ? BigInt(phone) : null,
          parentName: parentName?.trim() || null,
          parentPhone: parentPhone ? BigInt(parentPhone) : null,
          department: department || null,
          course: course?.trim() || null,
          firstJamb: firstJamb ?? true,
          lastJambScore: lastJambScore ?? 0,
        },
      });
      await tx.quizTakerQuestionSet.createMany({
        data: questionSetCombination.map((questionSetId) => ({ quizTakerId: created.id, questionSetId })),
      });
      return created;
    });

    res.status(201).json({
      success: true,
      message: 'Quiz taker registered successfully',
      quizTaker: { id: quizTaker.id, email: quizTaker.email, accessCode: quizTaker.accessCode, accountType: quizTaker.accountType },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Server error', error: error.message });
  }
});

module.exports = router;

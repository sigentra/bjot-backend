const { paymentPlans } = require('./payment-plans');
const { sendPremiumOnboardingEmail } = require('./emailService');

// Matches the existing BJOT support contact in the student app and content seed.
const DEFAULT_SUPPORT_NUMBER = '2349164896938';
const LEASE_MS = 5 * 60 * 1000;

function supportNumber(value) {
  const number = String(value).trim().replace(/[\s()+-]/g, '');
  if (!/^[1-9]\d{7,14}$/.test(number)) throw new Error('Configure a WhatsApp support number with country code');
  return number;
}

async function onboardingDetails(prisma, payment) {
  const contact = process.env.SUPPORT_WHATSAPP_NUMBER ? null : await prisma.landingPageContact.findUnique({ where: { id: 'default' } });
  const number = supportNumber(process.env.SUPPORT_WHATSAPP_NUMBER || contact?.whatsapp || contact?.phone || DEFAULT_SUPPORT_NUMBER);
  const plan = paymentPlans().find((item) => item.id === payment.planId);
  const planName = plan ? `${plan.track} — ${plan.name}` : payment.planId;
  const message = `Hello BJOT Support, I have paid for ${planName}. Receipt reference: ${payment.reference}. Please help me join the BJOT channels included in my plan and complete the next onboarding stages.`;
  return { planName, supportNumber: number, whatsappUrl: `https://wa.me/${number}?text=${encodeURIComponent(message)}` };
}

// The payment ledger is the durable pending-mail queue. A lease prevents competing
// callbacks/webhooks/workers from sending together and recovers after a crash.
async function ensurePaymentOnboarding(prisma, paymentId) {
  let payment, details, startedAt;
  let claimed = false;
  try {
    payment = await prisma.payment.findUnique({ where: { id: paymentId }, include: { quizTaker: { select: { name: true } } } });
    if (!payment?.fulfilledAt || payment.status !== 'success') return null;
    details = await onboardingDetails(prisma, payment);
    if (payment.onboardingEmailSentAt) return { emailStatus: 'sent', whatsappUrl: details.whatsappUrl };
    startedAt = new Date();
    const claim = await prisma.payment.updateMany({
      where: {
        id: payment.id, status: 'success', fulfilledAt: { not: null }, onboardingEmailSentAt: null,
        OR: [{ onboardingEmailStartedAt: null }, { onboardingEmailStartedAt: { lt: new Date(startedAt.getTime() - LEASE_MS) } }],
      },
      data: { onboardingEmailStartedAt: startedAt },
    });
    if (!claim.count) {
      const current = await prisma.payment.findUnique({ where: { id: payment.id } });
      return { emailStatus: current.onboardingEmailSentAt ? 'sent' : 'pending', whatsappUrl: details.whatsappUrl };
    }
    claimed = true;
    await sendPremiumOnboardingEmail({ payment, name: payment.quizTaker?.name, ...details });
    const saved = await prisma.payment.updateMany({
      where: { id: payment.id, onboardingEmailStartedAt: startedAt, onboardingEmailSentAt: null },
      data: { onboardingEmailSentAt: new Date(), onboardingEmailStartedAt: null },
    });
    // If our lease was replaced, let the owning delivery finish/retry before
    // acknowledging the webhook; never claim the sent marker was persisted.
    if (!saved.count) return { emailStatus: 'pending', whatsappUrl: details.whatsappUrl };
    return { emailStatus: 'sent', whatsappUrl: details.whatsappUrl };
  } catch (error) {
    // A mail outage must never undo access or tell a student to pay again.
    console.error('Payment onboarding email pending:', payment?.reference || paymentId, error.code || error.name);
    if (claimed) {
      await prisma.payment.updateMany({
        where: { id: paymentId, onboardingEmailStartedAt: startedAt, onboardingEmailSentAt: null },
        data: { onboardingEmailStartedAt: null },
      }).catch(() => {}); // A database outage leaves a lease that expires naturally.
    }
    return { emailStatus: payment?.onboardingEmailSentAt ? 'sent' : 'pending', whatsappUrl: details?.whatsappUrl || null };
  }
}

module.exports = { ensurePaymentOnboarding, onboardingDetails, supportNumber, LEASE_MS };

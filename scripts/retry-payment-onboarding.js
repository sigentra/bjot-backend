require('dotenv').config();
const prisma = require('../utils/database');
const { ensurePaymentOnboarding, LEASE_MS } = require('../utils/payment-onboarding');

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--reference' || !/^bjot-[0-9a-f-]{36}$/.test(args[1]))) {
    console.error('Usage: npm run payments:retry-onboarding -- [--reference bjot-UUID]');
    process.exitCode = 1;
    return;
  }
  const payments = await prisma.payment.findMany({
    where: { status: 'success', fulfilledAt: { not: null }, onboardingEmailSentAt: null,
      ...(args[1] ? { reference: args[1] } : {}),
      OR: [{ onboardingEmailStartedAt: null }, { onboardingEmailStartedAt: { lt: new Date(Date.now() - LEASE_MS) } }],
    },
    select: { id: true }, orderBy: { updatedAt: 'asc' }, take: 100,
  });
  let sent = 0;
  for (const payment of payments) {
    const result = await ensurePaymentOnboarding(prisma, payment.id);
    if (result?.emailStatus === 'sent') sent++;
  }
  console.log(`Onboarding emails: ${sent} sent, ${payments.length - sent} pending.`);
  if (sent !== payments.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error('Onboarding retry failed:', error.code || error.name);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());

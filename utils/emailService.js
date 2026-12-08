// Create this file: utils/emailService.js

const nodemailer = require('nodemailer');

// Configure your email transporter
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,        // e.g., 'smtp.gmail.com'
  port: Number(process.env.SMTP_PORT || 587),
  secure: Number(process.env.SMTP_PORT || 587) === 465,
  dnsTimeout: 5000,
  connectionTimeout: 5000,
  greetingTimeout: 5000,
  socketTimeout: 5000,
  auth: {
    user: process.env.SMTP_USER,      // Your email address
    pass: process.env.SMTP_PASS,      // Your email password or app password
  },
});
// Alternative configuration for other services:
/*
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: process.env.SMTP_PORT,
  secure: true,
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASSWORD,
  },
});
*/

/**
 * Send an access code welcome email or a reminder for an existing student.
 * @param {string} email - Recipient email
 * @param {string} name - Recipient name
 * @param {string} accessCode - Generated access code
 */
const sendAccessCodeEmail = async (email, name, accessCode, { resend = false } = {}) => {
  try {
    const intro = resend
      ? 'You requested a reminder of your BJOT student access code. Use your existing code below to sign in.'
      : 'Your premium account has been successfully created. You can now access all assigned exams using your unique access code.';
    const portalUrl = process.env.STUDENT_APP_URL || process.env.FRONTEND_URL || 'http://localhost:3000';
    const loginUrl = new URL('/login', portalUrl).toString();
    const mailOptions = {
      from: `"BJOT Admin" <${process.env.SMTP_USER}>`,
      to: email,
      subject: resend ? 'Your BJOT access code reminder' : 'Your BJOT Student Access Code',
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body {
              font-family: Arial, sans-serif;
              line-height: 1.6;
              color: #333;
            }
            .container {
              max-width: 600px;
              margin: 0 auto;
              padding: 20px;
            }
            .header {
              background-color: #2b73c5;
              color: white;
              padding: 20px;
              text-align: center;
              border-radius: 5px 5px 0 0;
            }
            .content {
              background-color: #f9f9f9;
              padding: 30px;
              border: 1px solid #ddd;
              border-top: none;
            }
            .access-code {
              background-color: #fff;
              border: 2px dashed #2b73c5;
              padding: 20px;
              text-align: center;
              font-size: 24px;
              font-weight: bold;
              letter-spacing: 3px;
              margin: 20px 0;
              color: #2b73c5;
            }
            .footer {
              text-align: center;
              margin-top: 20px;
              padding-top: 20px;
              border-top: 1px solid #ddd;
              color: #777;
              font-size: 12px;
            }
            .button {
              display: inline-block;
              padding: 12px 30px;
              background-color: #2b73c5;
              color: white;
              text-decoration: none;
              border-radius: 5px;
              margin-top: 20px;
            }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1>${resend ? 'Your BJOT student access code' : 'Welcome to BJOT Student'}</h1>
            </div>
            <div class="content">
              <p>Hello ${escapeHtml(name || 'Student')},</p>
              
              <p>${intro}</p>
              
              <div class="access-code">
                ${escapeHtml(accessCode)}
              </div>
              
              <p><strong>How to use your access code:</strong></p>
              <ol>
                <li>Visit the bjot student login page</li>
                <li>Enter your access code shown above</li>
                <li>Start taking your assigned exams, and take time to explore our cbt-simulator and fun games!</li>
              </ol>
              
              <p><strong>Important:</strong></p>
              <ul>
                <li>Keep this access code secure and do not share it with others</li>
                <li>You can use this code to login anytime</li>
                <li>If you forget your code, use “Resend access code” on the login page</li>
              </ul>
              
              <div style="text-align: center;">
                <a href="${escapeHtml(loginUrl)}" class="button">
                  Go to BJOT Student Login
                </a>
              </div>
            </div>
            <div class="footer">
              <p>This is an automated email. Please do not reply to this message.</p>
              <p>&copy; ${new Date().getFullYear()} BJOT Online. All rights reserved.</p>
            </div>
          </div>
        </body>
        </html>
      `,
      text: `
Hello ${name || 'Student'},

${intro}

Your Access Code: ${accessCode}

How to login:
1. Visit the quiz platform
2. Enter your access code: ${accessCode}

Keep this code secure and do not share it with others.

Visit: ${loginUrl}

Best regards,
BJOT Tech Support Team
      `,
    };

    const info = await transporter.sendMail(mailOptions);
    console.log(`Email sent to ${email}: ${info.messageId}`);
    return info;
  } catch (error) {
    console.error(`Error sending email to ${email}:`, error);
    throw error;
  }
};

/**
 * Send bulk welcome email (optional - for notifications)
 * @param {Array} recipients - Array of {email, name, accessCode}
 */
const sendBulkWelcomeEmails = async (recipients) => {
  const results = {
    successful: [],
    failed: [],
  };

  for (const recipient of recipients) {
    try {
      await sendAccessCodeEmail(recipient.email, recipient.name, recipient.accessCode);
      results.successful.push(recipient.email);
    } catch (error) {
      results.failed.push({
        email: recipient.email,
        error: error.message,
      });
    }
  }

  return results;
};

// Verify email configuration on startup
const verifyEmailConfig = async () => {
  try {
    await transporter.verify();
    console.log('✅ Email service is ready');
  } catch (error) {
    console.error('❌ Email service configuration error:', error);
  }
};

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

/** Send the receipt and next steps only after the server has fulfilled a payment. */
const sendPremiumOnboardingEmail = async ({ payment, name, planName, whatsappUrl, supportNumber }) => {
  const amount = new Intl.NumberFormat('en-NG', { style: 'currency', currency: payment.currency }).format(payment.amount / 100);
  const date = (value) => new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'long', timeStyle: 'short', timeZone: 'Africa/Lagos',
  }).format(new Date(value));
  const receipt = [
    ['Receipt reference', payment.reference],
    ['Plan', planName],
    ['Amount paid', amount],
    ['Payment date (Lagos)', date(payment.paidAt || payment.fulfilledAt)],
    ['Access until (Lagos)', date(payment.expiresAt)],
  ];
  const greeting = `Hello ${name || 'Student'},`;
  const intro = 'Thank you for your payment. Your BJOT premium payment is confirmed.';
  const nextSteps = 'To complete your onboarding, message BJOT support on WhatsApp using the link below. Your message already includes your receipt reference. Send it to get help joining the BJOT class groups and other channels included in your plan, and receive instructions for the next stages.';
  return transporter.sendMail({
    from: `"BJOT Support" <${process.env.SMTP_USER}>`,
    to: payment.email,
    subject: 'Your BJOT payment receipt and premium onboarding',
    // Stable across retries; SMTP cannot guarantee exactly-once delivery.
    messageId: `<${payment.reference}.onboarding@bjotofficial.com>`,
    text: `${greeting}\n\n${intro}\n\n${receipt.map(([label, value]) => `${label}: ${value}`).join('\n')}\n\nNext steps\n${nextSteps}\n\nContinue on WhatsApp: ${whatsappUrl}\nSupport number: +${supportNumber}\n\nKeep this email as your payment receipt.\n\nBJOT Support`,
    html: `<!DOCTYPE html><html><body style="margin:0;background:#f6f4ee;font-family:Arial,sans-serif;color:#0f3d2c;line-height:1.6">
      <div style="max-width:600px;margin:24px auto;padding:28px;background:#fff;border-radius:16px">
        <h1 style="font-size:24px">Welcome to BJOT Premium</h1>
        <p>${escapeHtml(greeting)}</p><p>${escapeHtml(intro)}</p>
        <h2 style="font-size:18px">Your payment receipt</h2>
        <dl>${receipt.map(([label, value]) => `<dt style="font-weight:bold">${escapeHtml(label)}</dt><dd style="margin:0 0 12px;overflow-wrap:anywhere">${escapeHtml(value)}</dd>`).join('')}</dl>
        <h2 style="font-size:18px">Complete your onboarding</h2><p>${escapeHtml(nextSteps)}</p>
        <p><a href="${escapeHtml(whatsappUrl)}" style="display:inline-block;background:#0f3d2c;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none">Continue on WhatsApp</a></p>
        <p>Support number: +${escapeHtml(supportNumber)}</p>
        <p>If the button does not open, use this link:<br><a href="${escapeHtml(whatsappUrl)}" style="overflow-wrap:anywhere">${escapeHtml(whatsappUrl)}</a></p>
        <p>Keep this email as your payment receipt.</p><p>BJOT Support</p>
      </div></body></html>`,
  });
};

module.exports = {
  sendPremiumOnboardingEmail,
  sendAccessCodeEmail,
  sendBulkWelcomeEmails,
  verifyEmailConfig,
  transporter,
};

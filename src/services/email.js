const config = require('../config');
const { HttpError } = require('../utils/httpError');

let transport = null; // created on first use; tests inject a fake with setTransport()

function getTransport() {
  if (transport) return transport;
  const { host, port, secure, user, pass } = config.email.smtp;
  if (!host) throw new Error('SMTP_HOST must be set when EMAIL_PROVIDER=smtp');
  const nodemailer = require('nodemailer');
  transport = nodemailer.createTransport({
    host,
    port,
    secure,
    auth: user ? { user, pass } : undefined,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });
  return transport;
}

/** Test hook: replace the SMTP transport (pass null to reset). */
function setTransport(t) { transport = t; }

async function sendMail({ to, subject, text, html, logLabel }) {
  if (config.email.provider !== 'smtp') {
    throw new Error(`Unknown EMAIL_PROVIDER "${config.email.provider}"`);
  }
  try {
    await getTransport().sendMail({ from: config.email.from, to, subject, text, html });
  } catch (err) {
    console.error(`[email] could not send ${logLabel} e-mail:`, err.message);
    throw new HttpError(502, 'Could not send the e-mail. Try again shortly', 'email_failed');
  }
}

/** Sends the 6-digit e-mail verification code over SMTP. Never logs the address or the code. */
async function sendVerificationEmail(to, code, ttlMinutes) {
  await sendMail({
    to, logLabel: 'verification', subject: 'Your E-Season verification code',
    text: [
      `Your E-Season e-mail verification code is ${code}.`,
      '',
      `It expires in ${ttlMinutes} minutes. If you did not ask for it, ignore this e-mail.`,
      'Never share this code with anyone.',
    ].join('\n'),
    html: `<p>Your E-Season e-mail verification code is</p>
<p style="font-size:28px;letter-spacing:6px;font-weight:bold">${code}</p>
<p>It expires in ${ttlMinutes} minutes. If you did not ask for it, ignore this e-mail.<br>Never share this code with anyone.</p>`,
  });
}

/** Sends the code that lets someone choose a new password. */
async function sendPasswordResetEmail(to, code, ttlMinutes) {
  await sendMail({
    to, logLabel: 'password reset', subject: 'Reset your E-Season password',
    text: [
      `Your E-Season password reset code is ${code}.`,
      '',
      `It expires in ${ttlMinutes} minutes. If you did not ask to reset your password, ignore this e-mail: your password has not changed.`,
      'Never share this code with anyone.',
    ].join('\n'),
    html: `<p>Your E-Season password reset code is</p>
<p style="font-size:28px;letter-spacing:6px;font-weight:bold">${code}</p>
<p>It expires in ${ttlMinutes} minutes. If you did not ask to reset your password, ignore this e-mail: your password has not changed.<br>Never share this code with anyone.</p>`,
  });
}

// Mock mode keeps what would have been sent, so tests (and a demo) can see it. Nothing leaves the server.
const outbox = [];

/** A plain notification e-mail. Mock mode records it instead of sending. */
async function sendPlainEmail({ to, subject, text }) {
  if (config.email.provider === 'mock') {
    outbox.push({ to, subject, text });
    if (outbox.length > 50) outbox.shift();
    console.log(`[mock e-mail] "${subject}" to ${String(to).replace(/^(.{2}).*(@.*)$/, '$1***$2')}`);
    return;
  }
  await sendMail({ to, subject, text, html: `<p>${String(text).replace(/\n/g, '<br>')}</p>`, logLabel: 'notification' });
}

module.exports = { sendVerificationEmail, sendPasswordResetEmail, sendPlainEmail, outbox, setTransport };

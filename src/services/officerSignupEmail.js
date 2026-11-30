// E-mail check for institution officers who sign themselves up.
//   1. POST /auth/staff/register-officer/email-code  { email }       -> a 6-digit code is e-mailed
//   2. POST /auth/staff/register-officer             { ..., code }   -> the account is only created when the code is right
// Codes last 10 minutes, allow 5 wrong tries, work once, and one new code can be asked for per minute per address.
// They are kept in the password_resets table (audience 'signup'); account_id holds an MD5 of the address,
// because no account exists yet. Nothing is stored in clear text.
const crypto = require('crypto');
const { z } = require('zod');
const db = require('../db');
const config = require('../config');
const { bad, conflict, HttpError } = require('../utils/httpError');
const { newId, randomOtp, hmac, safeEqual } = require('../utils/crypto');
const { nowSql } = require('../utils/time');
const { sendVerificationEmail } = require('./email');

const AUDIENCE = 'signup';
const cooldownSeconds = () => Number(process.env.EMAIL_COOLDOWN_SECONDS ?? 60);
const sqlToMs = (s) => Date.parse(`${s.replace(' ', 'T')}Z`);
const maskEmail = (e) => e.replace(/^(.{2}).*(@.*)$/, '$1***$2');
const keyFor = (email) => crypto.createHash('md5').update(email).digest('hex');
const invalid = () => bad('That code is incorrect or has expired. Ask for a new one', 'email_code_invalid');
const emailSchema = z.string().trim().toLowerCase().email().max(255);

async function requestCode(rawEmail) {
  const mock = config.email.provider === 'mock';
  if (mock && config.isProd) throw new Error('EMAIL_PROVIDER=mock cannot be used in production. Set EMAIL_PROVIDER=smtp');
  const email = emailSchema.parse(rawEmail);
  if (await db.one('SELECT id FROM staff_users WHERE email = ?', [email])) {
    throw conflict('A staff account with this e-mail already exists', 'duplicate');
  }
  const reply = (extra = {}) => ({ sent: true, expiresInSeconds: config.email.ttlMinutes * 60, ...extra });
  const key = keyFor(email);
  const last = await db.one(
    'SELECT created_at FROM password_resets WHERE audience = ? AND account_id = ? ORDER BY created_at DESC LIMIT 1', [AUDIENCE, key]);
  if (last && Date.now() - sqlToMs(last.created_at) < cooldownSeconds() * 1000) {
    throw new HttpError(429, 'A code was just sent. Wait a minute before asking for another', 'email_cooldown');
  }
  const code = randomOtp();
  const id = newId();
  const expires = new Date(Date.now() + config.email.ttlMinutes * 60 * 1000);
  await db.execute('DELETE FROM password_resets WHERE audience = ? AND account_id = ?', [AUDIENCE, key]);
  await db.execute(
    `INSERT INTO password_resets (id, audience, account_id, code_hash, expires_at, attempts, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)`,
    [id, AUDIENCE, key, hmac(`${id}:${code}`), nowSql(expires), nowSql()]);
  if (mock) {
    console.log(`[mock e-mail] officer sign-up code for ${maskEmail(email)}: ${code}`);
  } else {
    try { await sendVerificationEmail(email, code, config.email.ttlMinutes); } catch (err) {
      await db.execute('DELETE FROM password_resets WHERE id = ?', [id]);
      throw err;
    }
  }
  return reply(mock ? { devCode: code } : {});
}

/** Checks the code without using it. Returns a function that marks it used once the account exists. */
async function checkCode(email, rawCode) {
  const code = String(rawCode || '').trim();
  if (!/^\d{6}$/.test(code)) throw bad('Enter the 6-digit code that was e-mailed to you', 'bad_code');
  const key = keyFor(email);
  const row = await db.one(
    `SELECT * FROM password_resets WHERE audience = ? AND account_id = ? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1`,
    [AUDIENCE, key]);
  if (!row || row.expires_at < nowSql()) throw invalid();
  if (row.attempts >= config.email.maxAttempts) throw new HttpError(429, 'Too many wrong attempts. Ask for a new code', 'email_code_locked');
  if (!safeEqual(hmac(`${row.id}:${code}`), row.code_hash)) {
    await db.execute('UPDATE password_resets SET attempts = attempts + 1 WHERE id = ?', [row.id]);
    throw invalid();
  }
  return () => db.execute('UPDATE password_resets SET consumed_at = ? WHERE audience = ? AND account_id = ?', [nowSql(), AUDIENCE, key]);
}

/** Lets the sign-up wizard check the code on its own step. The code stays valid until the account is created. */
async function verifyCode(rawEmail, rawCode) {
  const email = emailSchema.parse(rawEmail);
  await checkCode(email, rawCode);
  return { verified: true };
}

module.exports = { requestCode, checkCode, verifyCode };

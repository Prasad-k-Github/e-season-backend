// "Forgot password" for passengers and staff.
//   1. POST /auth/password/forgot        { identifier }                 (passengers: e-mail or phone)
//      POST /auth/staff/password/forgot  { email }
//      -> a 6-digit code is e-mailed to the address on the account
//   2. POST /auth/password/reset         { identifier, code, newPassword }
//      POST /auth/staff/password/reset   { email, code, newPassword }
//
// The answer never says whether the account exists. Codes last 10 minutes, allow 5 wrong tries, work once, and
// one new code can be asked for per minute per account. Tokens that were issued earlier stay valid until they
// expire (passengers 7 days, staff 8 hours): the prototype does not keep a token blacklist.
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const db = require('../db');
const config = require('../config');
const { bad, HttpError } = require('../utils/httpError');
const { normalizeEmail, normalizePhone } = require('../utils/validators');
const { newId, randomOtp, hmac, safeEqual } = require('../utils/crypto');
const { nowSql } = require('../utils/time');
const { sendPasswordResetEmail } = require('./email');
const { audit } = require('./audit');

const cooldownSeconds = () => Number(process.env.EMAIL_COOLDOWN_SECONDS ?? 60);
const sqlToMs = (s) => Date.parse(`${s.replace(' ', 'T')}Z`);
const maskEmail = (e) => e.replace(/^(.{2}).*(@.*)$/, '$1***$2');
const invalid = () => bad('That code is incorrect or has expired. Ask for a new one', 'reset_code_invalid');

const passwordSchema = z.string().min(8, 'Password must be at least 8 characters').max(128);

/** The account (with the e-mail to write to) for an audience, or null. */
async function findAccount(audience, rawIdentifier) {
  const text = String(rawIdentifier || '').trim();
  if (audience === 'staff') {
    const email = normalizeEmail(text);
    const s = email && await db.one(
      "SELECT id, email FROM staff_users WHERE email = ? AND is_active = 1 AND approval_status = 'approved'", [email]);
    return s ? { id: s.id, email: s.email } : null;
  }
  let u = null;
  if (text.includes('@')) {
    const email = normalizeEmail(text);
    u = email && await db.one('SELECT id, email FROM users WHERE email = ? AND deleted_at IS NULL', [email]);
  } else {
    const phone = normalizePhone(text);
    u = phone && await db.one('SELECT id, email FROM users WHERE phone = ? AND deleted_at IS NULL', [phone]);
  }
  return u && u.email ? { id: u.id, email: u.email } : null;
}

async function requestReset(audience, identifier) {
  const mock = config.email.provider === 'mock';
  if (mock && config.isProd) {
    throw new Error('EMAIL_PROVIDER=mock cannot be used in production. Set EMAIL_PROVIDER=smtp');
  }
  const reply = (extra = {}) => ({ sent: true, expiresInSeconds: config.email.ttlMinutes * 60, ...extra });
  const account = await findAccount(audience, identifier);
  if (!account) return reply(); // same answer as for a real account

  const last = await db.one(
    'SELECT created_at FROM password_resets WHERE audience = ? AND account_id = ? ORDER BY created_at DESC LIMIT 1',
    [audience, account.id]);
  if (last && Date.now() - sqlToMs(last.created_at) < cooldownSeconds() * 1000) return reply();

  const code = randomOtp();
  const id = newId();
  const now = nowSql();
  const expires = new Date(Date.now() + config.email.ttlMinutes * 60 * 1000);
  // Only the newest code is valid: drop the earlier ones (used, expired, locked or still open).
  await db.execute('DELETE FROM password_resets WHERE audience = ? AND account_id = ?', [audience, account.id]);
  await db.execute(
    `INSERT INTO password_resets (id, audience, account_id, code_hash, expires_at, attempts, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?)`,
    [id, audience, account.id, hmac(`${id}:${code}`), nowSql(expires), now]);

  if (mock) {
    console.log(`[mock e-mail] password reset code for ${maskEmail(account.email)}: ${code}`);
  } else {
    try {
      await sendPasswordResetEmail(account.email, code, config.email.ttlMinutes);
    } catch (err) {
      await db.execute('DELETE FROM password_resets WHERE id = ?', [id]);
      throw err;
    }
  }
  return reply(mock ? { devCode: code } : {});
}

async function resetPassword(audience, identifier, rawCode, rawNewPassword) {
  const newPassword = passwordSchema.parse(rawNewPassword);
  const code = String(rawCode || '').trim();
  if (!/^\d{6}$/.test(code)) throw bad('The code must be 6 digits', 'bad_code');

  const account = await findAccount(audience, identifier);
  if (!account) throw invalid();
  const row = await db.one(
    `SELECT * FROM password_resets WHERE audience = ? AND account_id = ? AND consumed_at IS NULL
      ORDER BY created_at DESC LIMIT 1`, [audience, account.id]);
  if (!row || row.expires_at < nowSql()) throw invalid();
  if (row.attempts >= config.email.maxAttempts) {
    throw new HttpError(429, 'Too many wrong attempts. Ask for a new code', 'reset_code_locked');
  }
  if (!safeEqual(hmac(`${row.id}:${code}`), row.code_hash)) {
    await db.execute('UPDATE password_resets SET attempts = attempts + 1 WHERE id = ?', [row.id]);
    throw invalid();
  }

  const hash = await bcrypt.hash(newPassword, 10);
  const now = nowSql();
  await db.transaction(async (tx) => {
    const used = await tx.execute('UPDATE password_resets SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL', [now, row.id]);
    if (used.affectedRows !== 1) throw invalid(); // single use, even if two requests race
    if (audience === 'staff') {
      await tx.execute('UPDATE staff_users SET password_hash = ? WHERE id = ?', [hash, account.id]);
      await audit({ staffId: account.id, action: 'staff.password_reset', entity: 'staff', entityId: account.id }, tx);
    } else {
      await tx.execute('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', [hash, now, account.id]);
      await audit({ userId: account.id, action: 'user.password_reset', entity: 'user', entityId: account.id }, tx);
    }
    await tx.execute('UPDATE password_resets SET consumed_at = ? WHERE audience = ? AND account_id = ? AND consumed_at IS NULL',
      [now, audience, account.id]);
  });
  return { reset: true };
}

module.exports = { requestReset, resetPassword };

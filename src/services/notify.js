// Tells people what happened to their request. Best effort: a failed e-mail never breaks the action that caused it.
const db = require('../db');
const { sendPlainEmail } = require('./email');

async function send(to, subject, lines) {
  if (!to) return false;
  try {
    await sendPlainEmail({ to, subject, text: [...lines, '', 'E-Season'].join('\n') });
    return true;
  } catch (err) {
    console.error('[notify] could not send a notification:', err.message);
    return false;
  }
}

/** Passengers: e-mailed when they have an address on file (the phone number is only a contact number). */
async function notifyUser(userId, subject, lines) {
  const u = await db.one('SELECT email, full_name FROM users WHERE id = ?', [userId]);
  if (!u || !u.email) return false;
  return send(u.email, subject, [`Hello ${u.full_name},`, '', ...lines]);
}

async function notifyStaff(staffId, subject, lines) {
  const s = await db.one('SELECT email, full_name FROM staff_users WHERE id = ?', [staffId]);
  if (!s) return false;
  return send(s.email, subject, [`Hello ${s.full_name},`, '', ...lines]);
}

module.exports = { notifyUser, notifyStaff };

// Tells people what happened to their request. Best effort: a failed e-mail never breaks the action that caused it.
const db = require('../db');
const { sendPlainEmail } = require('./email');
const { newId } = require('../utils/crypto');
const { nowSql } = require('../utils/time');
const realtime = require('./realtime');
const push = require('./push');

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
  if (!u) return false;
  // Always keep it in the app, so passengers without an e-mail address still see it.
  try {
    const id = newId();
    const createdAt = nowSql();
    await db.execute('INSERT INTO notifications (id, user_id, title, body, created_at) VALUES (?, ?, ?, ?, ?)',
      [id, userId, subject, lines.join('\n'), createdAt]);
    realtime.publish(userId, 'notification', { id, title: subject, body: lines.join('\n'), createdAt });
    push.sendToUser(userId, { title: subject, body: lines.join(' '), data: { type: 'notification', id } }); // fire and forget
  } catch (err) {
    console.error('[notify] could not save an in-app notification:', err.message);
  }
  if (!u.email) return true;
  return send(u.email, subject, [`Hello ${u.full_name},`, '', ...lines]);
}

async function listMine(user) {
  const rows = await db.query('SELECT id, title, body, read_at, created_at FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 50', [user.id]);
  return {
    unread: rows.filter((r) => !r.read_at).length,
    items: rows.map((r) => ({ id: r.id, title: r.title, body: r.body, read: !!r.read_at, createdAt: r.created_at })),
  };
}

async function markAllRead(user) {
  await db.execute('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', [nowSql(), user.id]);
  return { ok: true };
}

async function notifyStaff(staffId, subject, lines) {
  const s = await db.one('SELECT email, full_name FROM staff_users WHERE id = ?', [staffId]);
  if (!s) return false;
  return send(s.email, subject, [`Hello ${s.full_name},`, '', ...lines]);
}

module.exports = { notifyUser, notifyStaff, listMine, markAllRead };

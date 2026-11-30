// Passenger-initiated changes that need checking: a new profile photo (an admin approves it) and a new
// e-mail address (the passenger proves they own it with a code).
const path = require('path');
const { z } = require('zod');
const db = require('../db');
const config = require('../config');
const { bad, conflict, notFound } = require('../utils/httpError');
const { newId } = require('../utils/crypto');
const { nowSql } = require('../utils/time');
const { normalizeEmail } = require('../utils/validators');
const { removeFile, looksLikeImage } = require('../middleware/upload');
const { audit } = require('./audit');
const { notifyUser } = require('./notify');
const emailVerification = require('./emailVerification');
const { isDuplicateError } = require('./registration');

// ---------------------------------------------------------------- photo
/** The passenger sends a new photo. It waits for an admin; asking again replaces the waiting one. */
async function requestPhotoChange(user, file) {
  if (!file) throw bad('Choose a photo', 'missing_photo');
  const discard = () => removeFile(file.filename);
  try {
    if (user.verification_status !== 'verified') {
      throw conflict('You can change your photo after your account is verified', 'not_verified');
    }
    if (!looksLikeImage(path.join(config.uploadDir, file.filename))) {
      throw bad('The photo is not a valid JPEG or PNG image', 'bad_image');
    }
  } catch (err) { discard(); throw err; }

  const old = await db.query("SELECT id, file_url FROM photo_changes WHERE user_id = ? AND status = 'pending'", [user.id]);
  for (const o of old) {
    await db.execute('DELETE FROM photo_changes WHERE id = ?', [o.id]);
    removeFile(o.file_url);
  }
  const id = newId();
  await db.execute('INSERT INTO photo_changes (id, user_id, file_url, status, created_at) VALUES (?, ?, ?, ?, ?)',
    [id, user.id, file.filename, 'pending', nowSql()]);
  await audit({ userId: user.id, action: 'photo.change_requested', entity: 'user', entityId: user.id });
  return { id, status: 'pending' };
}

async function hasPendingPhoto(userId) {
  return !!(await db.one("SELECT 1 AS x FROM photo_changes WHERE user_id = ? AND status = 'pending'", [userId]));
}

/** Admin: the requests waiting for a decision, oldest first. */
async function listPhotoChanges() {
  const rows = await db.query(
    `SELECT c.id, c.user_id, c.created_at, u.full_name
       FROM photo_changes c JOIN users u ON u.id = c.user_id
      WHERE c.status = 'pending' ORDER BY c.created_at ASC LIMIT 200`);
  return rows.map((r) => ({ id: r.id, userId: r.user_id, fullName: r.full_name,
    referenceNumber: `ES-${String(r.user_id).slice(0, 8).toUpperCase()}`, requestedAt: r.created_at,
    imageUrl: `/api/admin/photo-changes/${r.id}/image`, currentUrl: `/api/staff/users/${r.user_id}/docs/photo` }));
}

async function photoChangePath(id) {
  const c = await db.one('SELECT file_url FROM photo_changes WHERE id = ?', [id]);
  if (!c) throw notFound('Photo request not found');
  return path.join(config.uploadDir, path.basename(c.file_url));
}

const decisionSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  reason: z.string().trim().max(500).optional(),
});

async function decidePhotoChange(admin, id, body) {
  const { decision, reason } = decisionSchema.parse(body);
  if (decision === 'rejected' && !reason) throw bad('Say why the photo was not accepted', 'reason_required');
  const c = await db.one('SELECT * FROM photo_changes WHERE id = ?', [id]);
  if (!c) throw notFound('Photo request not found');
  if (c.status !== 'pending') throw conflict('This request was already decided', 'already_decided');
  const now = nowSql();
  let oldFile = null;
  await db.transaction(async (tx) => {
    const upd = await tx.execute(
      "UPDATE photo_changes SET status = ?, reason = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
      [decision, reason || null, admin.id, now, id]);
    if (upd.affectedRows !== 1) throw conflict('This request was already decided', 'already_decided');
    if (decision === 'approved') {
      const [doc] = await tx.query("SELECT id, file_url FROM verification_docs WHERE user_id = ? AND doc_type = 'photo'", [c.user_id]);
      if (doc) {
        oldFile = doc.file_url;
        await tx.execute('UPDATE verification_docs SET file_url = ?, uploaded_at = ? WHERE id = ?', [c.file_url, now, doc.id]);
      } else {
        await tx.execute('INSERT INTO verification_docs (id, user_id, doc_type, file_url, uploaded_at) VALUES (?, ?, ?, ?, ?)',
          [newId(), c.user_id, 'photo', c.file_url, now]);
      }
    }
    await audit({ staffId: admin.id, action: `photo.${decision}`, entity: 'user', entityId: c.user_id }, tx);
  });
  if (decision === 'approved') removeFile(oldFile);
  else removeFile(c.file_url);
  await notifyUser(c.user_id,
    decision === 'approved' ? 'Your new profile photo was approved' : 'Your new profile photo was not accepted',
    decision === 'approved' ? ['Your new profile photo is now on your account.'] : [`Reason: ${reason}`, 'You can send a different photo from your Profile.']);
  return { id, status: decision };
}

// ---------------------------------------------------------------- e-mail
// The code is kept in email_verifications under a short key for this passenger (that column is 15 characters).
const keyFor = (userId) => `c:${String(userId).replace(/-/g, '').slice(0, 13)}`;

async function requestEmailChange(user, body) {
  const email = normalizeEmail(body && body.email);
  if (!email) throw bad('Enter a valid e-mail address', 'bad_email');
  if (user.email && normalizeEmail(user.email) === email) throw bad('That is already your e-mail address', 'same_email');
  return emailVerification.requestEmailCode(keyFor(user.id), email);
}

async function confirmEmailChange(user, body) {
  const email = normalizeEmail(body && body.email);
  if (!email) throw bad('Enter a valid e-mail address', 'bad_email');
  await emailVerification.verifyEmailCode(keyFor(user.id), email, body && body.code);
  const previous = user.email;
  const now = nowSql();
  try {
    await db.execute('UPDATE users SET email = ?, email_verified_at = ?, updated_at = ? WHERE id = ?', [email, now, now, user.id]);
  } catch (err) {
    if (isDuplicateError(err)) throw conflict('An account with this e-mail already exists', 'email_in_use');
    throw err;
  }
  await audit({ userId: user.id, action: 'user.email_changed', entity: 'user', entityId: user.id });
  // Tell the old address too, so a stolen session cannot quietly take over the account.
  if (previous) {
    const { sendPlainEmail } = require('./email');
    sendPlainEmail(previous, 'Your e-season e-mail address was changed',
      [`Hello,`, '', 'The e-mail address on your e-season account was changed. If this was not you, contact the railway office now.']).catch(() => {});
  }
  return { email };
}

module.exports = { requestPhotoChange, hasPendingPhoto, listPhotoChanges, photoChangePath, decidePhotoChange,
  requestEmailChange, confirmEmailChange };

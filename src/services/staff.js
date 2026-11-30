const path = require('path');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const db = require('../db');
const config = require('../config');
const { bad, conflict, forbidden, notFound, unauthorized } = require('../utils/httpError');
const { nowSql } = require('../utils/time');
const { newId } = require('../utils/crypto');
const { removeFile, looksLikeImage } = require('../middleware/upload');
const { signStaffToken } = require('../middleware/auth');
const { audit } = require('./audit');
const { isDuplicateError } = require('./registration');
const { normalizePhone } = require('../utils/validators');
const officerSignupEmail = require('./officerSignupEmail');
const { notifyUser } = require('./notify');

// Compared against when the e-mail is unknown, so response time doesn't reveal valid accounts.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

async function login(email, password) {
  const staff = await db.one('SELECT * FROM staff_users WHERE email = ?',
    [String(email || '').trim().toLowerCase()]);
  const ok = await bcrypt.compare(String(password || ''), staff ? staff.password_hash : DUMMY_HASH);
  if (!staff || !ok) throw unauthorized('Incorrect e-mail or password');
  // Only said after the password was right, so it does not reveal which e-mails exist.
  if (staff.approval_status === 'pending') {
    throw forbidden('Your registration is waiting for an administrator to approve it', 'pending_approval');
  }
  if (staff.approval_status === 'rejected') {
    throw forbidden(`Your registration was not approved${staff.rejection_reason ? `: ${staff.rejection_reason}` : ''}`,
      'registration_rejected');
  }
  if (!staff.is_active) throw unauthorized('Incorrect e-mail or password');
  return {
    token: signStaffToken(staff.id),
    staff: { id: staff.id, fullName: staff.full_name, role: staff.role },
  };
}

const registerOfficerSchema = z.object({
  fullName: z.string().trim().min(3).max(255),
  email: z.string().trim().toLowerCase().email().max(255),
  password: z.string().min(8).max(128),
  institutionId: z.string().trim().min(1).max(36),
  designation: z.string().trim().min(2, 'Enter your job title').max(150),
  employeeNo: z.string().trim().min(1, 'Enter your institutional ID number').max(100),
  phone: z.string().trim().min(1, 'Enter your phone number'),
  code: z.string().trim().min(1, 'Enter the code that was e-mailed to you').max(10),
});

/**
 * An institution officer signs themselves up with their job title, institutional ID number and a photo of the
 * ID card. The account stays unusable until an admin approves it. `file` is the multer file for the ID card.
 */
async function registerOfficer(body, file) {
  const d = registerOfficerSchema.parse(body);
  const phone = normalizePhone(d.phone);
  if (!phone) throw bad('Enter a valid Sri Lankan mobile number', 'bad_phone');
  if (!file) throw bad('Upload a photo of your institutional ID card', 'id_card_required');
  if (!looksLikeImage(file.path)) throw bad('The ID card must be a JPEG or PNG photo', 'bad_file_type');
  const inst = await db.one('SELECT id FROM institutions WHERE id = ? AND is_active = 1', [d.institutionId]);
  if (!inst) throw bad('Choose your institution from the list', 'bad_institution');
  if (await db.one('SELECT id FROM staff_users WHERE email = ?', [d.email])) throw conflict('A staff account with this e-mail already exists', 'duplicate');
  if (await db.one('SELECT id FROM staff_users WHERE institution_id = ? AND employee_no = ?', [inst.id, d.employeeNo])) {
    throw conflict('This ID number is already registered for that institution', 'duplicate_employee_no');
  }
  const markUsed = await officerSignupEmail.checkCode(d.email, d.code); // the e-mail address must be proven first
  const id = newId();
  try {
    await db.execute(
      `INSERT INTO staff_users (id, full_name, email, password_hash, role, institution_id, is_active, approval_status,
                                designation, employee_no, phone, id_card_path, created_at)
       VALUES (?, ?, ?, ?, 'institution_officer', ?, 0, 'pending', ?, ?, ?, ?, ?)`,
      [id, d.fullName, d.email, await bcrypt.hash(d.password, 10), inst.id, d.designation, d.employeeNo, phone, file.filename, nowSql()]);
  } catch (err) {
    if (isDuplicateError(err)) throw conflict('A staff account with this e-mail or ID number already exists', 'duplicate');
    throw err;
  }
  await markUsed();
  await audit({ action: 'officer.registered', entity: 'staff', entityId: id });
  return { status: 'pending_approval' };
}

async function getOwnAccount(staff) {
  const inst = staff.institution_id
    ? await db.one('SELECT id, name FROM institutions WHERE id = ?', [staff.institution_id]) : null;
  return {
    id: staff.id, fullName: staff.full_name, email: staff.email, role: staff.role,
    designation: staff.designation || null, employeeNo: staff.employee_no || null, phone: staff.phone || null,
    institution: inst ? { id: inst.id, name: inst.name } : null,
  };
}

const ownAccountSchema = z.object({
  fullName: z.string().trim().min(3).max(255).optional(),
  email: z.string().trim().toLowerCase().email().max(255).optional(),
  currentPassword: z.string().max(128).optional(),
  newPassword: z.string().min(8).max(128).optional(),
  designation: z.string().trim().min(2).max(150).optional(),
  phone: z.string().trim().max(30).optional(),
});

/** Staff update their own name, e-mail and password. The institution and role can only be changed by an admin. */
async function updateOwnAccount(staff, body) {
  const d = ownAccountSchema.parse(body);
  const emailChanged = d.email && d.email !== staff.email;
  if (emailChanged || d.newPassword) {
    if (!d.currentPassword || !(await bcrypt.compare(d.currentPassword, staff.password_hash))) {
      throw bad('Enter your current password to change the e-mail or password', 'wrong_password');
    }
  }
  const sets = [];
  const params = [];
  if (d.fullName) { sets.push('full_name = ?'); params.push(d.fullName); }
  if (emailChanged) { sets.push('email = ?'); params.push(d.email); }
  if (d.newPassword) { sets.push('password_hash = ?'); params.push(await bcrypt.hash(d.newPassword, 10)); }
  if (d.designation) { sets.push('designation = ?'); params.push(d.designation); }
  if (d.phone) {
    const phone = normalizePhone(d.phone);
    if (!phone) throw bad('Enter a valid Sri Lankan mobile number', 'bad_phone');
    sets.push('phone = ?'); params.push(phone);
  }
  if (!sets.length) throw bad('Nothing to update', 'no_change');
  try {
    await db.execute(`UPDATE staff_users SET ${sets.join(', ')} WHERE id = ?`, [...params, staff.id]);
  } catch (err) {
    if (isDuplicateError(err)) throw conflict('A staff account with this e-mail already exists', 'duplicate');
    throw err;
  }
  await audit({ staffId: staff.id, action: 'staff.updated', entity: 'staff', entityId: staff.id,
    details: { fields: sets.map((x) => x.split(' ')[0]) } });
  return getOwnAccount(await db.one('SELECT * FROM staff_users WHERE id = ?', [staff.id]));
}

const decisionSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  reason: z.string().trim().max(500).optional(),
}).refine((v) => v.decision === 'approved' || (v.reason && v.reason.length >= 3),
  { message: 'A reason is required when rejecting', path: ['reason'] });

const userRow = (r) => ({
  id: r.id,
  fullName: r.full_name,
  passengerType: r.passenger_type,
  phone: r.phone,
  nicLast4: r.nic_last4,
  verificationStatus: r.verification_status,
  institution: r.institution || null,
  employeeNo: r.employee_no || null,
  designation: r.designation || null,
  submittedAt: r.created_at,
  institutionApprovedBy: r.approved_by_name || null,
  institutionApprovedAt: r.approved_at || null,
});

const USER_SELECT = `
  SELECT u.id, u.full_name, u.passenger_type, u.phone, u.nic_last4, u.verification_status, u.created_at,
         g.employee_no, g.designation, g.institution_id, g.approved_at, a.full_name AS approved_by_name, i.name AS institution
    FROM users u
    LEFT JOIN gov_profiles g ON g.user_id = u.id
    LEFT JOIN staff_users a ON a.id = g.approved_by
    LEFT JOIN institutions i ON i.id = g.institution_id`;

/** Work queue: officers see their institution's employees; station staff / admins see identity checks. */
async function listPendingUsers(staff) {
  if (staff.role === 'institution_officer') {
    const rows = await db.query(
      `${USER_SELECT} WHERE g.institution_id = ? AND u.verification_status = 'pending_institution_approval'
         AND u.deleted_at IS NULL ORDER BY u.created_at`, [staff.institution_id]);
    return rows.map(userRow);
  }
  const rows = await db.query(
    `${USER_SELECT} WHERE u.verification_status = 'pending_verification' AND u.deleted_at IS NULL
      ORDER BY u.created_at`);
  return rows.map(userRow);
}

async function loadUserForStaff(staff, userId, runner) {
  const u = await db.one(`${USER_SELECT} WHERE u.id = ? AND u.deleted_at IS NULL`, [userId], runner);
  if (!u) throw notFound('Passenger not found');
  if (staff.role === 'institution_officer' && u.institution_id !== staff.institution_id) {
    throw forbidden('This passenger belongs to a different institution');
  }
  return u;
}

async function getUserDetail(staff, userId) {
  const u = await loadUserForStaff(staff, userId);
  const docs = await db.query('SELECT doc_type, uploaded_at FROM verification_docs WHERE user_id = ?', [userId]);
  return {
    ...userRow(u),
    documents: docs.map((d) => ({
      type: d.doc_type,
      uploadedAt: d.uploaded_at,
      url: `/api/staff/users/${userId}/docs/${d.doc_type}`,
    })),
  };
}

/** Returns the absolute path of a stored document (access-checked). */
async function getDocumentPath(staff, userId, docType) {
  await loadUserForStaff(staff, userId);
  const doc = await db.one('SELECT file_url FROM verification_docs WHERE user_id = ? AND doc_type = ?',
    [userId, docType]);
  if (!doc) throw notFound('Document not found (NIC images are deleted once a passenger is verified)');
  await audit({ staffId: staff.id, action: 'document.viewed', entity: 'user', entityId: userId,
    details: { docType } });
  return path.join(config.uploadDir, path.basename(doc.file_url));
}

/** Institution officer: confirm that the person works at the institution. */
async function decideInstitution(officer, userId, body) {
  const { decision, reason } = decisionSchema.parse(body);
  const now = nowSql();
  await db.transaction(async (tx) => {
    const u = await loadUserForStaff(officer, userId, tx);
    if (u.verification_status !== 'pending_institution_approval') {
      throw conflict(`Passenger is not waiting for institution approval (status: ${u.verification_status})`,
        'wrong_status');
    }
    const next = decision === 'approved' ? 'pending_verification' : 'rejected';
    const upd = await tx.execute(
      `UPDATE users SET verification_status = ?, rejection_reason = ?, updated_at = ?
        WHERE id = ? AND verification_status = 'pending_institution_approval'`,
      [next, decision === 'rejected' ? reason : null, now, userId]);
    if (upd.affectedRows !== 1) throw conflict('Passenger was already reviewed', 'wrong_status');
    if (decision === 'approved') {
      await tx.execute('UPDATE gov_profiles SET approved_by = ?, approved_at = ? WHERE user_id = ?',
        [officer.id, now, userId]);
    }
    await tx.execute(
      'INSERT INTO verification_reviews (id, user_id, reviewer_id, decision, reason, reviewed_at) VALUES (?, ?, ?, ?, ?, ?)',
      [newId(), userId, officer.id, decision, reason || null, now]);
    await audit({ staffId: officer.id, action: `institution.${decision}`, entity: 'user', entityId: userId }, tx);
  });
  return { status: decision === 'approved' ? 'pending_verification' : 'rejected' };
}

/** Admin: final identity check of NIC + photo. Approval deletes the NIC images (data minimisation). */
async function decideVerification(staff, userId, body) {
  const { decision, reason } = decisionSchema.parse(body);
  const now = nowSql();
  const filesToDelete = [];
  await db.transaction(async (tx) => {
    const u = await loadUserForStaff(staff, userId, tx);
    if (u.verification_status !== 'pending_verification') {
      throw conflict(`Passenger is not waiting for identity verification (status: ${u.verification_status})`,
        'wrong_status');
    }
    const next = decision === 'approved' ? 'verified' : 'rejected';
    const upd = await tx.execute(
      `UPDATE users SET verification_status = ?, rejection_reason = ?, updated_at = ?
        WHERE id = ? AND verification_status = 'pending_verification'`,
      [next, decision === 'rejected' ? reason : null, now, userId]);
    if (upd.affectedRows !== 1) throw conflict('Passenger was already reviewed', 'wrong_status');

    if (decision === 'approved') {
      const nicDocs = await tx.query(
        "SELECT file_url FROM verification_docs WHERE user_id = ? AND doc_type IN ('nic_front','nic_back')", [userId]);
      nicDocs.forEach((d) => filesToDelete.push(d.file_url));
      await tx.execute("DELETE FROM verification_docs WHERE user_id = ? AND doc_type IN ('nic_front','nic_back')",
        [userId]);
    }
    await tx.execute(
      'INSERT INTO verification_reviews (id, user_id, reviewer_id, decision, reason, reviewed_at) VALUES (?, ?, ?, ?, ?, ?)',
      [newId(), userId, staff.id, decision, reason || null, now]);
    await audit({ staffId: staff.id, action: `verification.${decision}`, entity: 'user', entityId: userId }, tx);
  });
  filesToDelete.forEach(removeFile);
  await notifyUser(userId, decision === 'approved' ? 'Your identity is verified' : 'Your identity check was not approved',
    decision === 'approved' ? ['Your identity was verified. You can now apply for a season ticket in the app.'] : [`Reason: ${reason}`, 'Open the app to correct your details and send them again.']);
  return { status: decision === 'approved' ? 'verified' : 'rejected' };
}

module.exports = {
  login, registerOfficer, getOwnAccount, updateOwnAccount, listPendingUsers, getUserDetail, getDocumentPath, decideInstitution, decideVerification, decisionSchema,
};

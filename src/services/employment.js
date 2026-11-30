// Government employees: job details on the profile, moving to another institution, and the officer's roster.
//
// Who sees what:
//  - an employee's change request goes ONLY to the officers of the institution they want to be in (the target);
//    the officers of the old institution never see it;
//  - until the target officer approves, the employee stays on the old institution's roster; after approval they
//    are on the new roster and gone from the old one.
const { z } = require('zod');
const db = require('../db');
const { bad, conflict, forbidden, notFound } = require('../utils/httpError');
const { newId } = require('../utils/crypto');
const { nowSql } = require('../utils/time');
const { audit } = require('./audit');
const { decisionSchema } = require('./staff');
const { isDuplicateError } = require('./registration');

const changeSchema = z.object({
  institutionId: z.string().trim().min(1).max(36).optional(),
  designation: z.string().trim().min(2).max(150).optional(),
  employeeNo: z.string().trim().min(1).max(100).optional(),
});

const OPEN_APPLICATION_STATUSES = "('draft','pending_institution_approval','approved_awaiting_payment')";

const GOV_SELECT = `
  SELECT g.user_id, g.institution_id, g.employee_no, g.designation, g.approved_at, g.employment_status,
         g.removed_reason, g.removed_at, i.name AS institution
    FROM gov_profiles g JOIN institutions i ON i.id = g.institution_id`;

function changeRow(c) {
  const transfer = c.from_institution_id !== c.to_institution_id;
  return {
    id: c.id,
    kind: transfer ? 'transfer' : c.rejoin ? 'rejoin' : 'details',
    status: c.status,
    fromInstitution: c.from_institution || null,
    toInstitution: c.to_institution || null,
    newDesignation: c.new_designation,
    newEmployeeNo: c.new_employee_no,
    reason: c.reason,
    requestedAt: c.requested_at,
    decidedAt: c.decided_at,
  };
}

const CHANGE_SELECT = `
  SELECT c.*, fi.name AS from_institution, ti.name AS to_institution
    FROM employment_changes c
    JOIN institutions fi ON fi.id = c.from_institution_id
    JOIN institutions ti ON ti.id = c.to_institution_id`;

async function requireGovernment(user) {
  if (user.passenger_type !== 'government') {
    throw forbidden('Only government employees have employment details', 'not_government');
  }
  const g = await db.one(`${GOV_SELECT} WHERE g.user_id = ?`, [user.id]);
  if (!g) throw notFound('Employment details not found');
  return g;
}

/** What the passenger app shows: current details, whether the institution removed them, and any open request. */
async function getEmployment(user) {
  const g = await requireGovernment(user);
  const pending = await db.one(`${CHANGE_SELECT} WHERE c.user_id = ? AND c.status = 'pending'`, [user.id]);
  const last = await db.one(
    `${CHANGE_SELECT} WHERE c.user_id = ? AND c.status IN ('approved','rejected') ORDER BY c.decided_at DESC LIMIT 1`,
    [user.id]);
  const rejoin = g.employment_status === 'removed';
  return {
    institutionId: g.institution_id,
    institution: g.institution,
    employeeNo: g.employee_no,
    designation: g.designation,
    employmentStatus: g.employment_status,
    removedReason: g.employment_status === 'removed' ? g.removed_reason : null,
    pendingChange: pending ? changeRow({ ...pending, rejoin }) : null,
    lastDecision: last ? changeRow(last) : null,
  };
}

async function requestChange(user, body) {
  const d = changeSchema.parse(body);
  const g = await requireGovernment(user);
  if (user.verification_status !== 'verified') {
    throw forbidden('Your account must be verified before you can change your employment details', 'not_verified');
  }
  if (await db.one("SELECT id FROM employment_changes WHERE user_id = ? AND status = 'pending'", [user.id])) {
    throw conflict('You already have a change waiting for approval. Cancel it first to send a new one', 'change_pending');
  }

  const toInstitutionId = d.institutionId || g.institution_id;
  if (!(await db.one('SELECT id FROM institutions WHERE id = ? AND is_active = 1', [toInstitutionId]))) {
    throw notFound('Institution not found');
  }
  const transfer = toInstitutionId !== g.institution_id;
  const rejoin = g.employment_status === 'removed';
  const designation = d.designation && d.designation !== g.designation ? d.designation : null;
  const employeeNo = d.employeeNo && (transfer || d.employeeNo !== g.employee_no) ? d.employeeNo : null;
  if (!transfer && !rejoin && !designation && !employeeNo) throw bad('Nothing has changed', 'no_change');

  if (employeeNo && await db.one(
    'SELECT user_id FROM gov_profiles WHERE institution_id = ? AND employee_no = ? AND user_id <> ?',
    [toInstitutionId, employeeNo, user.id])) {
    throw conflict('That employee number is already used at this institution', 'employee_no_taken');
  }

  const id = newId();
  await db.execute(
    `INSERT INTO employment_changes (id, user_id, from_institution_id, to_institution_id, new_designation,
                                     new_employee_no, status, requested_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
    [id, user.id, g.institution_id, toInstitutionId, designation, employeeNo, nowSql()]);
  await audit({ userId: user.id, action: 'employment.change_requested', entity: 'user', entityId: user.id,
    details: { kind: transfer ? 'transfer' : rejoin ? 'rejoin' : 'details' } });
  return getEmployment(user);
}

async function cancelChange(user) {
  await requireGovernment(user);
  const upd = await db.execute(
    "UPDATE employment_changes SET status = 'cancelled', decided_at = ? WHERE user_id = ? AND status = 'pending'",
    [nowSql(), user.id]);
  if (upd.affectedRows !== 1) throw conflict('There is no pending change to cancel', 'nothing_pending');
  await audit({ userId: user.id, action: 'employment.change_cancelled', entity: 'user', entityId: user.id });
  return getEmployment(user);
}

// ---------- institution officer ----------

/** Requests addressed to this officer's institution (new details and people moving in). */
async function listChangesForOfficer(officer) {
  const rows = await db.query(
    `SELECT c.*, fi.name AS from_institution, ti.name AS to_institution,
            u.full_name, u.nic_last4, u.phone, g.designation AS current_designation,
            g.employee_no AS current_employee_no, g.employment_status
       FROM employment_changes c
       JOIN institutions fi ON fi.id = c.from_institution_id
       JOIN institutions ti ON ti.id = c.to_institution_id
       JOIN users u ON u.id = c.user_id
       JOIN gov_profiles g ON g.user_id = c.user_id
      WHERE c.to_institution_id = ? AND c.status = 'pending' AND u.deleted_at IS NULL
      ORDER BY c.requested_at`, [officer.institution_id]);
  return rows.map((r) => ({
    ...changeRow({ ...r, rejoin: r.employment_status === 'removed' }),
    userId: r.user_id,
    fullName: r.full_name,
    nicLast4: r.nic_last4,
    phone: r.phone,
    currentDesignation: r.current_designation,
    currentEmployeeNo: r.current_employee_no,
  }));
}

async function decideChange(officer, changeId, body) {
  const { decision, reason } = decisionSchema.parse(body);
  const now = nowSql();
  try {
    await db.transaction(async (tx) => {
      const c = await db.one('SELECT * FROM employment_changes WHERE id = ?', [changeId], tx);
      if (!c) throw notFound('Request not found');
      if (c.to_institution_id !== officer.institution_id) {
        throw forbidden('This request is for a different institution');
      }
      if (c.status !== 'pending') throw conflict(`Request was already handled (status: ${c.status})`, 'wrong_status');

      const upd = await tx.execute(
        `UPDATE employment_changes SET status = ?, reason = ?, decided_by = ?, decided_at = ?
          WHERE id = ? AND status = 'pending'`,
        [decision, decision === 'rejected' ? reason : null, officer.id, now, changeId]);
      if (upd.affectedRows !== 1) throw conflict('Request was already handled', 'wrong_status');

      if (decision === 'approved') {
        const transfer = c.from_institution_id !== c.to_institution_id;
        // A new institution has its own employee numbers, so the old one is not carried over.
        const employeeNo = transfer ? c.new_employee_no : (c.new_employee_no
          || (await db.one('SELECT employee_no FROM gov_profiles WHERE user_id = ?', [c.user_id], tx)).employee_no);
        const g = await tx.execute(
          `UPDATE gov_profiles
              SET institution_id = ?, employee_no = ?, designation = COALESCE(?, designation),
                  employment_status = 'active', removed_reason = NULL, removed_at = NULL, removed_by = NULL,
                  approved_by = ?, approved_at = ?
            WHERE user_id = ?`,
          [c.to_institution_id, employeeNo, c.new_designation, officer.id, now, c.user_id]);
        if (g.affectedRows !== 1) throw notFound('Employee not found');
        await tx.execute('UPDATE users SET updated_at = ? WHERE id = ?', [now, c.user_id]);
      }
      await audit({ staffId: officer.id, action: `employment.${decision}`, entity: 'user', entityId: c.user_id,
        details: { changeId } }, tx);
    });
  } catch (err) {
    if (isDuplicateError(err)) throw conflict('That employee number is already used at this institution', 'employee_no_taken');
    throw err;
  }
  return { status: decision };
}

/** People the officer's institution has confirmed. status = 'active' (default) or 'removed'. */
async function listEmployees(officer, status = 'active') {
  const wanted = status === 'removed' ? 'removed' : 'active';
  const rows = await db.query(
    `SELECT u.id, u.full_name, u.nic_last4, u.phone, u.verification_status,
            g.employee_no, g.designation, g.approved_at, g.employment_status, g.removed_reason, g.removed_at
       FROM gov_profiles g JOIN users u ON u.id = g.user_id
      WHERE g.institution_id = ? AND g.approved_at IS NOT NULL AND g.employment_status = ?
        AND u.deleted_at IS NULL
      ORDER BY u.full_name`, [officer.institution_id, wanted]);
  return rows.map((r) => ({
    id: r.id, fullName: r.full_name, nicLast4: r.nic_last4, phone: r.phone,
    verificationStatus: r.verification_status, employeeNo: r.employee_no, designation: r.designation,
    confirmedAt: r.approved_at, employmentStatus: r.employment_status,
    removedReason: r.removed_reason, removedAt: r.removed_at,
  }));
}

const removeSchema = z.object({ reason: z.string().trim().min(3).max(500) });

/** The employee no longer works at the institution: unpaid applications are cancelled, no new ones can be made. */
async function removeEmployee(officer, userId, body) {
  const { reason } = removeSchema.parse(body);
  const now = nowSql();
  await db.transaction(async (tx) => {
    const g = await db.one(
      `SELECT g.institution_id, g.employment_status, g.approved_at FROM gov_profiles g
         JOIN users u ON u.id = g.user_id WHERE g.user_id = ? AND u.deleted_at IS NULL`, [userId], tx);
    if (!g) throw notFound('Employee not found');
    if (g.institution_id !== officer.institution_id) throw forbidden('This person belongs to a different institution');
    if (!g.approved_at || g.employment_status !== 'active') {
      throw conflict('This person is not an active employee of your institution', 'wrong_status');
    }
    await tx.execute(
      `UPDATE gov_profiles SET employment_status = 'removed', removed_reason = ?, removed_at = ?, removed_by = ?
        WHERE user_id = ?`, [reason, now, officer.id, userId]);
    await tx.execute(
      `UPDATE applications SET status = 'cancelled' WHERE user_id = ? AND status IN ${OPEN_APPLICATION_STATUSES}`,
      [userId]);
    await audit({ staffId: officer.id, action: 'employee.removed', entity: 'user', entityId: userId }, tx);
  });
  return { employmentStatus: 'removed' };
}

module.exports = {
  getEmployment, requestChange, cancelChange, listChangesForOfficer, decideChange, listEmployees, removeEmployee,
};

const path = require('path');
const bcrypt = require('bcryptjs');
const config = require('../config');
const { removeFile } = require('../middleware/upload');
const { z } = require('zod');
const db = require('../db');
const { bad, conflict, notFound } = require('../utils/httpError');
const { isIsoDate } = require('../utils/validators');
const { newId, randomToken } = require('../utils/crypto');
const { nowSql } = require('../utils/time');
const { audit } = require('./audit');
const { notifyUser, notifyStaff } = require('./notify');
const { isDuplicateError } = require('./registration');
const { decisionSchema } = require('./staff');

async function insertOrConflict(fn, message) {
  try { return await fn(); } catch (err) {
    if (isDuplicateError(err)) throw conflict(message, 'duplicate');
    throw err;
  }
}

// ----- institutions -----
const refField = z.string().trim().max(100).optional().transform((v) => v || null);
const institutionSchema = z.object({ name: z.string().trim().min(3).max(255), officialRef: refField });

async function createInstitution(admin, body) {
  const { name, officialRef } = institutionSchema.parse(body);
  const id = newId();
  const code = `ORG-${randomToken(4).toUpperCase()}`;
  await insertOrConflict(() => db.execute(
    'INSERT INTO institutions (id, name, org_auth_code, official_ref, is_active, registered_at) VALUES (?, ?, ?, ?, 1, ?)',
    [id, name, code, officialRef, nowSql()]), 'An institution with this name or official number already exists');
  await audit({ staffId: admin.id, action: 'institution.created', entity: 'institution', entityId: id });
  return { id, name, officialRef, orgAuthCode: code }; // shown to the admin so they can hand it to the institution
}

async function updateInstitution(admin, id, body) {
  const d = z.object({ officialRef: refField }).parse(body);
  if (!(await db.one('SELECT id FROM institutions WHERE id = ?', [id]))) throw notFound('Institution not found');
  await insertOrConflict(() => db.execute('UPDATE institutions SET official_ref = ? WHERE id = ?', [d.officialRef, id]),
    'Another institution already has this official number');
  await audit({ staffId: admin.id, action: 'institution.updated', entity: 'institution', entityId: id });
  return { id, officialRef: d.officialRef };
}

async function setInstitutionActive(admin, id, body) {
  const { isActive } = z.object({ isActive: z.boolean() }).parse(body);
  const r = await db.execute('UPDATE institutions SET is_active = ? WHERE id = ?', [isActive ? 1 : 0, id]);
  if (!r.affectedRows) throw notFound('Institution not found');
  await audit({ staffId: admin.id, action: isActive ? 'institution.enabled' : 'institution.disabled', entity: 'institution', entityId: id });
  return { isActive };
}

async function listInstitutions() {
  const rows = await db.query('SELECT id, name, org_auth_code, official_ref, is_active FROM institutions ORDER BY name');
  return rows.map((r) => ({ id: r.id, name: r.name, orgAuthCode: r.org_auth_code, officialRef: r.official_ref, isActive: !!r.is_active }));
}

// ----- staff -----
const staffSchema = z.object({
  fullName: z.string().trim().min(3).max(255),
  email: z.string().trim().toLowerCase().email().max(255),
  password: z.string().min(8).max(128),
  role: z.enum(['station_staff', 'institution_officer', 'admin']),
  stationId: z.string().optional(),
  institutionId: z.string().optional(),
}).refine((v) => v.role !== 'institution_officer' || v.institutionId,
  { message: 'institutionId is required for institution officers', path: ['institutionId'] })
  .refine((v) => v.role !== 'station_staff' || v.stationId,
    { message: 'stationId is required for station staff (the station they work at)', path: ['stationId'] });

async function createStaff(admin, body) {
  const d = staffSchema.parse(body);
  if (d.institutionId && !(await db.one('SELECT id FROM institutions WHERE id = ?', [d.institutionId]))) {
    throw notFound('Institution not found');
  }
  if (d.stationId && !(await db.one('SELECT id FROM stations WHERE id = ?', [d.stationId]))) {
    throw notFound('Station not found');
  }
  const id = newId();
  await insertOrConflict(async () => db.execute(
    `INSERT INTO staff_users (id, full_name, email, password_hash, role, station_id, institution_id, is_active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    [id, d.fullName, d.email, await bcrypt.hash(d.password, 10), d.role,
      d.stationId || null, d.role === 'institution_officer' ? d.institutionId : null, nowSql()]),
  'A staff account with this e-mail already exists');
  await audit({ staffId: admin.id, action: 'staff.created', entity: 'staff', entityId: id, details: { role: d.role } });
  return { id, email: d.email, role: d.role };
}

async function listStaff() {
  const rows = await db.query(
    `SELECT s.id, s.full_name, s.email, s.role, s.station_id, s.institution_id, s.is_active, s.approval_status,
            s.rejection_reason, s.created_at, s.designation, s.employee_no, s.phone, s.id_card_path, i.name AS institution
       FROM staff_users s LEFT JOIN institutions i ON i.id = s.institution_id ORDER BY s.created_at`);
  return rows.map((r) => ({
    id: r.id, fullName: r.full_name, email: r.email, role: r.role,
    stationId: r.station_id, institutionId: r.institution_id, institution: r.institution || null,
    isActive: !!r.is_active, approvalStatus: r.approval_status, rejectionReason: r.rejection_reason,
    designation: r.designation || null, employeeNo: r.employee_no || null, phone: r.phone || null, hasIdCard: !!r.id_card_path,
    createdAt: r.created_at,
  }));
}

/** The officer's ID card photo, for the admin who is deciding. */
async function getOfficerIdCardPath(admin, staffId) {
  const row = await db.one("SELECT id_card_path FROM staff_users WHERE id = ? AND role = 'institution_officer'", [staffId]);
  if (!row || !row.id_card_path) throw notFound('No ID card photo on file (it is deleted once the registration is decided)');
  await audit({ staffId: admin.id, action: 'officer.id_card_viewed', entity: 'staff', entityId: staffId });
  return path.join(config.uploadDir, path.basename(row.id_card_path));
}

/** Approve or reject an institution officer who registered themselves. */
async function decideOfficer(admin, staffId, body) {
  const { decision, reason } = decisionSchema.parse(body);
  const target = await db.one('SELECT id, role, approval_status, id_card_path FROM staff_users WHERE id = ?', [staffId]);
  if (!target || target.role !== 'institution_officer') throw notFound('Officer not found');
  if (target.approval_status !== 'pending') {
    throw conflict(`This registration was already handled (status: ${target.approval_status})`, 'wrong_status');
  }
  const approved = decision === 'approved';
  const upd = await db.execute(
    `UPDATE staff_users SET approval_status = ?, is_active = ?, rejection_reason = ?
      WHERE id = ? AND approval_status = 'pending'`,
    [approved ? 'approved' : 'rejected', approved ? 1 : 0, approved ? null : reason, staffId]);
  if (upd.affectedRows !== 1) throw conflict('This registration was already handled', 'wrong_status');
  // The ID card photo is only needed for the decision: delete it now, like passenger NIC photos.
  await db.execute('UPDATE staff_users SET id_card_path = NULL WHERE id = ?', [staffId]);
  removeFile(target.id_card_path);
  await audit({ staffId: admin.id, action: `officer.${decision}`, entity: 'staff', entityId: staffId });
  await notifyStaff(staffId, approved ? 'Your E-Season officer account is approved' : 'Your E-Season officer registration was not approved',
    approved ? ['An administrator approved your account. You can now sign in on the Institution tab.'] : [`Reason: ${reason}`]);
  return { approvalStatus: approved ? 'approved' : 'rejected' };
}

// ----- season applications (admin sees everyone's) -----
async function listApplications(status) {
  const rows = await db.query(
    `SELECT a.id, a.status, a.ticket_class, a.period, a.duration_months, a.start_date, a.fare_lkr, a.created_at,
            a.rejection_reason, u.full_name, u.passenger_type, fs.name AS from_name, ts.name AS to_name,
            i.name AS institution
       FROM applications a
       JOIN users u ON u.id = a.user_id
       JOIN stations fs ON fs.id = a.from_station_id
       JOIN stations ts ON ts.id = a.to_station_id
       LEFT JOIN gov_profiles g ON g.user_id = u.id
       LEFT JOIN institutions i ON i.id = g.institution_id
      ${status ? 'WHERE a.status = ?' : ''}
      ORDER BY a.created_at DESC LIMIT 200`, status ? [String(status)] : []);
  return rows.map((r) => ({
    id: r.id, status: r.status, holderName: r.full_name, passengerType: r.passenger_type,
    institution: r.institution || null, fromStation: r.from_name, toStation: r.to_name,
    ticketClass: r.ticket_class, period: r.period, durationMonths: r.duration_months,
    startDate: r.start_date, fareLkr: Number(r.fare_lkr), rejectionReason: r.rejection_reason,
    createdAt: r.created_at,
  }));
}

/** Admin stops an application that has not been paid yet. */
async function rejectApplication(admin, applicationId, body) {
  const { reason } = rejectSchema.parse(body);
  const upd = await db.execute(
    `UPDATE applications SET status = 'rejected', rejection_reason = ?
      WHERE id = ? AND status IN ('pending_institution_approval','approved_awaiting_payment')`,
    [reason, applicationId]);
  if (upd.affectedRows !== 1) {
    if (!(await db.one('SELECT id FROM applications WHERE id = ?', [applicationId]))) throw notFound('Application not found');
    throw conflict('Only applications that are not paid yet can be rejected', 'wrong_status');
  }
  await audit({ staffId: admin.id, action: 'application.rejected', entity: 'application', entityId: applicationId });
  const owner = await db.one('SELECT user_id FROM applications WHERE id = ?', [applicationId]);
  if (owner) await notifyUser(owner.user_id, 'Your season ticket application was rejected', [`Reason: ${reason}`, 'You can send a new application from the app.']);
  return { status: 'rejected' };
}
const rejectSchema = z.object({ reason: z.string().trim().min(3).max(500) });

// ----- overview, passengers, enable/disable -----
async function overview() {
  const n = async (sql, params = []) => Number((await db.one(sql, params)).n);
  return {
    identityChecks: await n("SELECT COUNT(*) AS n FROM users WHERE verification_status = 'pending_verification' AND deleted_at IS NULL"),
    waitingForOfficer: await n("SELECT COUNT(*) AS n FROM users WHERE verification_status = 'pending_institution_approval' AND deleted_at IS NULL"),
    officerRegistrations: await n("SELECT COUNT(*) AS n FROM staff_users WHERE approval_status = 'pending'"),
    employmentChanges: await n("SELECT COUNT(*) AS n FROM employment_changes WHERE status = 'pending'"),
    passengers: await n('SELECT COUNT(*) AS n FROM users WHERE deleted_at IS NULL'),
    verifiedPassengers: await n("SELECT COUNT(*) AS n FROM users WHERE verification_status = 'verified' AND deleted_at IS NULL"),
    rejectedPassengers: await n("SELECT COUNT(*) AS n FROM users WHERE verification_status = 'rejected' AND deleted_at IS NULL"),
    applicationsAwaitingPayment: await n("SELECT COUNT(*) AS n FROM applications WHERE status = 'approved_awaiting_payment'"),
    activeTickets: await n("SELECT COUNT(*) AS n FROM season_tickets WHERE status = 'active'"),
    staffAccounts: await n("SELECT COUNT(*) AS n FROM staff_users WHERE approval_status = 'approved'"),
  };
}

const PASSENGER_STATUSES = ['pending_institution_approval', 'pending_verification', 'verified', 'rejected'];

/** Search passengers by name, phone, e-mail or the last 4 digits of the NIC. Latest 100. */
async function listPassengers({ q, status } = {}) {
  const where = ['u.deleted_at IS NULL'];
  const params = [];
  if (status && PASSENGER_STATUSES.includes(String(status))) { where.push('u.verification_status = ?'); params.push(String(status)); }
  const text = String(q || '').trim().slice(0, 100);
  if (text) {
    const like = `%${text.toLowerCase().replace(/[%_]/g, '')}%`;
    where.push('(LOWER(u.full_name) LIKE ? OR u.phone LIKE ? OR LOWER(COALESCE(u.email, \'\')) LIKE ? OR u.nic_last4 = ?)');
    params.push(like, like, like, text);
  }
  const rows = await db.query(
    `SELECT u.id, u.full_name, u.passenger_type, u.verification_status, u.phone, u.email, u.nic_last4, u.created_at,
            u.is_disabled, i.name AS institution, g.employment_status
       FROM users u
       LEFT JOIN gov_profiles g ON g.user_id = u.id
       LEFT JOIN institutions i ON i.id = g.institution_id
      WHERE ${where.join(' AND ')}
      ORDER BY u.created_at DESC LIMIT 100`, params);
  return rows.map((r) => ({
    id: r.id, fullName: r.full_name, passengerType: r.passenger_type, verificationStatus: r.verification_status,
    phone: r.phone, email: r.email, nicLast4: r.nic_last4, institution: r.institution || null,
    employmentStatus: r.employment_status || null, isDisabled: !!r.is_disabled, createdAt: r.created_at,
  }));
}

const passwordSchema = z.object({ newPassword: z.string().min(8).max(128) });

/** Admin gives a staff member a temporary password (they change it from "My account"). */
async function setStaffPassword(admin, staffId, body) {
  const { newPassword } = passwordSchema.parse(body);
  const target = await db.one('SELECT id FROM staff_users WHERE id = ?', [staffId]);
  if (!target) throw notFound('Staff account not found');
  await db.execute('UPDATE staff_users SET password_hash = ? WHERE id = ?', [await bcrypt.hash(newPassword, 10), staffId]);
  await audit({ staffId: admin.id, action: 'staff.password_set', entity: 'staff', entityId: staffId });
  return { changed: true };
}

const activeSchema = z.object({ isActive: z.boolean() });

/** Turn a staff account off or on. Admins cannot switch themselves off. */
async function setStaffActive(admin, staffId, body) {
  const { isActive } = activeSchema.parse(body);
  if (staffId === admin.id) throw conflict('You cannot disable your own account', 'self_disable');
  const target = await db.one('SELECT id, approval_status FROM staff_users WHERE id = ?', [staffId]);
  if (!target) throw notFound('Staff account not found');
  if (target.approval_status !== 'approved') {
    throw conflict('This account has not been approved yet', 'wrong_status');
  }
  await db.execute('UPDATE staff_users SET is_active = ? WHERE id = ?', [isActive ? 1 : 0, staffId]);
  await audit({ staffId: admin.id, action: isActive ? 'staff.enabled' : 'staff.disabled', entity: 'staff', entityId: staffId });
  return { isActive };
}

// ----- stations & fares -----
const stationSchema = z.object({
  name: z.string().trim().min(2).max(150),
  line: z.string().trim().max(100).optional(),
  lineOrder: z.number().int().min(1).max(999).nullable().optional(),
  hasSeatReservation: z.boolean().optional(),
});

async function createStation(admin, body) {
  const d = stationSchema.parse(body);
  const id = newId();
  await insertOrConflict(() => db.execute(
    'INSERT INTO stations (id, name, line, line_order, has_seat_reservation) VALUES (?, ?, ?, ?, ?)',
    [id, d.name, d.line || null, d.lineOrder ?? null, d.hasSeatReservation ? 1 : 0]), 'A station with this name already exists');
  await audit({ staffId: admin.id, action: 'station.created', entity: 'station', entityId: id });
  return { id, name: d.name };
}

async function updateStation(admin, id, body) {
  const d = stationSchema.partial().parse(body);
  const sets = []; const params = [];
  if (d.name !== undefined) { sets.push('name = ?'); params.push(d.name); }
  if (d.line !== undefined) { sets.push('line = ?'); params.push(d.line || null); }
  if (d.lineOrder !== undefined) { sets.push('line_order = ?'); params.push(d.lineOrder); }
  if (d.hasSeatReservation !== undefined) { sets.push('has_seat_reservation = ?'); params.push(d.hasSeatReservation ? 1 : 0); }
  if (!sets.length) throw bad('Nothing to change', 'no_change');
  const r = await insertOrConflict(() => db.execute(`UPDATE stations SET ${sets.join(', ')} WHERE id = ?`, [...params, id]),
    'A station with this name already exists');
  if (!r || !r.affectedRows) throw notFound('Station not found');
  await audit({ staffId: admin.id, action: 'station.updated', entity: 'station', entityId: id });
  return { id };
}

const fareSchema = z.object({
  fromStationId: z.string(),
  toStationId: z.string(),
  ticketClass: z.enum(['first', 'second', 'third']),
  period: z.enum(['weekly', 'monthly', 'quarterly']),
  passengerType: z.enum(['government', 'private']).nullable().optional(),
  amountLkr: z.number().nonnegative().max(1000000),
  effectiveFrom: z.string().refine(isIsoDate, 'Use YYYY-MM-DD').optional(),
});

async function createFare(admin, body) {
  const d = fareSchema.parse(body);
  if (d.fromStationId === d.toStationId) throw bad('Choose two different stations', 'same_station');
  const id = newId();
  const effective = d.effectiveFrom || new Date().toISOString().slice(0, 10);
  await insertOrConflict(() => db.execute(
    `INSERT INTO fares (id, from_station_id, to_station_id, ticket_class, period, passenger_type, amount_lkr, effective_from)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, d.fromStationId, d.toStationId, d.ticketClass, d.period, d.passengerType || null, d.amountLkr, effective]),
  'This fare already exists');
  await audit({ staffId: admin.id, action: 'fare.created', entity: 'fare', entityId: id });
  return { id };
}

// ----- application windows -----
// A month's season tickets can be bought from the 25th of the month before until the 5th of that month.
const WINDOW_OPENS_DAY = 25;
const WINDOW_CLOSES_DAY = 5;

/** '2026-12' or '2026-12-01' -> { monthFor, opensOn, closesOn } following the rule above. */
function windowDates(month) {
  const m = /^(\d{4})-(\d{2})(?:-01)?$/.exec(String(month || '').trim());
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) throw bad('Choose a month like 2026-12', 'bad_month');
  const year = Number(m[1]); const mon = Number(m[2]);
  const prevYear = mon === 1 ? year - 1 : year; const prevMon = mon === 1 ? 12 : mon - 1;
  const pad = (n) => String(n).padStart(2, '0');
  return {
    monthFor: `${year}-${pad(mon)}-01`,
    opensOn: `${prevYear}-${pad(prevMon)}-${WINDOW_OPENS_DAY}`,
    closesOn: `${year}-${pad(mon)}-${pad(WINDOW_CLOSES_DAY)}`,
  };
}

const windowSchema = z.object({
  monthFor: z.string(),
  opensOn: z.string().optional(),
  closesOn: z.string().optional(),
});

async function createWindow(admin, body) {
  const d = windowSchema.parse(body);
  const w = windowDates(d.monthFor);
  if ((d.opensOn && d.opensOn !== w.opensOn) || (d.closesOn && d.closesOn !== w.closesOn)) {
    throw bad(`Applications for a month open on the ${WINDOW_OPENS_DAY}th of the month before and close on the ${WINDOW_CLOSES_DAY}th of that month (${w.opensOn} to ${w.closesOn})`, 'bad_window');
  }
  if (await db.one('SELECT id FROM application_windows WHERE month_for = ?', [w.monthFor])) {
    throw conflict('This month already has an application window', 'duplicate');
  }
  const id = newId();
  await db.execute('INSERT INTO application_windows (id, month_for, opens_on, closes_on) VALUES (?, ?, ?, ?)',
    [id, w.monthFor, w.opensOn, w.closesOn]);
  await audit({ staffId: admin.id, action: 'window.created', entity: 'application_window', entityId: id });
  return { id, ...w };
}

async function listWindows() {
  const rows = await db.query('SELECT id, month_for, opens_on, closes_on FROM application_windows ORDER BY month_for DESC');
  return rows.map((r) => ({ id: r.id, monthFor: r.month_for, opensOn: r.opens_on, closesOn: r.closes_on }));
}

async function listAudit(limit = 50, filters = {}) {
  const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const where = []; const params = [];
  const act = String(filters.action || '').trim().slice(0, 60).replace(/[%_]/g, '');
  if (act) { where.push('action LIKE ?'); params.push(`%${act}%`); }
  const ent = String(filters.entity || '').trim().slice(0, 40);
  if (ent) { where.push('entity = ?'); params.push(ent); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(filters.from || '')) { where.push('created_at >= ?'); params.push(`${filters.from} 00:00:00`); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(filters.to || '')) { where.push('created_at <= ?'); params.push(`${filters.to} 23:59:59`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = await db.query(
    `SELECT id, actor_user_id, actor_staff_id, action, entity, entity_id, created_at
       FROM audit_logs ${w} ORDER BY id DESC LIMIT ${n}`, params);
  return rows.map((r) => ({
    id: Number(r.id), userId: r.actor_user_id, staffId: r.actor_staff_id, action: r.action,
    entity: r.entity, entityId: r.entity_id, createdAt: r.created_at,
  }));
}

module.exports = {
  setInstitutionActive, getOfficerIdCardPath, createInstitution, updateInstitution, listInstitutions, createStaff, listStaff, decideOfficer, overview, listPassengers, setStaffActive, setStaffPassword,
  listApplications, rejectApplication, createStation, updateStation, createFare, createWindow, listWindows, listAudit,
};

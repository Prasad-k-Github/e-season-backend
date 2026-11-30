// Admin tools for passengers, season tickets and payments.
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const db = require('../db');
const { bad, conflict, notFound } = require('../utils/httpError');
const { normalizePhone, normalizeEmail } = require('../utils/validators');
const { nowSql, todayLK } = require('../utils/time');
const { audit } = require('./audit');
const { isDuplicateError } = require('./registration');
const { notifyUser } = require('./notify');

const reasonSchema = z.object({ reason: z.string().trim().min(3).max(500) });

async function loadPassenger(id) {
  const u = await db.one('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!u) throw notFound('Passenger not found');
  return u;
}

async function getPassenger(id) {
  const u = await loadPassenger(id);
  const gov = await db.one(
    `SELECT g.designation, g.employee_no, g.employment_status, i.name AS institution
       FROM gov_profiles g JOIN institutions i ON i.id = g.institution_id WHERE g.user_id = ?`, [id]);
  const n = async (sql) => Number((await db.one(sql, [id])).n);
  return {
    id: u.id, fullName: u.full_name, passengerType: u.passenger_type, verificationStatus: u.verification_status,
    phone: u.phone, email: u.email, emailVerified: !!u.email_verified_at, nicLast4: u.nic_last4, address: u.address,
    preferredLanguage: u.preferred_language, createdAt: u.created_at, rejectionReason: u.rejection_reason,
    isDisabled: !!u.is_disabled, disabledReason: u.disabled_reason || null,
    institution: gov ? gov.institution : null, designation: gov ? gov.designation : null,
    employeeNo: gov ? gov.employee_no : null, employmentStatus: gov ? gov.employment_status : null,
    applications: await n('SELECT COUNT(*) AS n FROM applications WHERE user_id = ?'),
    activeTickets: await n("SELECT COUNT(*) AS n FROM season_tickets WHERE user_id = ? AND status = 'active'"),
  };
}

/** Switch a passenger's account off (they can no longer sign in or use the app) or back on. */
async function setPassengerDisabled(admin, id, body) {
  const b = z.object({ isDisabled: z.boolean(), reason: z.string().trim().max(500).optional() }).parse(body);
  await loadPassenger(id);
  if (b.isDisabled && (!b.reason || b.reason.length < 3)) throw bad('Give a reason for switching the account off', 'reason_required');
  await db.execute('UPDATE users SET is_disabled = ?, disabled_reason = ?, updated_at = ? WHERE id = ?',
    [b.isDisabled ? 1 : 0, b.isDisabled ? b.reason : null, nowSql(), id]);
  await audit({ staffId: admin.id, action: b.isDisabled ? 'passenger.disabled' : 'passenger.enabled', entity: 'user', entityId: id });
  await notifyUser(id, b.isDisabled ? 'Your E-Season account was switched off' : 'Your E-Season account is active again',
    b.isDisabled ? [`An administrator switched off your account. Reason: ${b.reason}`, 'Contact the E-Season office if you think this is a mistake.']
      : ['An administrator switched your account back on. You can sign in again.']);
  return { isDisabled: b.isDisabled };
}

/** Fix a wrong phone number or e-mail. The new e-mail counts as unverified until the passenger confirms it. */
async function updatePassengerContact(admin, id, body) {
  const b = z.object({ phone: z.string().trim().optional(), email: z.string().trim().optional() }).parse(body);
  const u = await loadPassenger(id);
  const sets = []; const params = [];
  if (b.phone) {
    const phone = normalizePhone(b.phone);
    if (!phone) throw bad('Enter a valid Sri Lankan mobile number', 'bad_phone');
    if (phone !== u.phone) { sets.push('phone = ?'); params.push(phone); }
  }
  if (b.email) {
    const email = normalizeEmail(b.email);
    if (!email) throw bad('Enter a valid e-mail address', 'bad_email');
    if (email !== u.email) { sets.push('email = ?', 'email_verified_at = NULL'); params.push(email); }
  }
  if (!sets.length) throw bad('Nothing to change', 'no_change');
  try {
    await db.execute(`UPDATE users SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`, [...params, nowSql(), id]);
  } catch (err) {
    if (isDuplicateError(err)) throw conflict('Another passenger already uses that phone number or e-mail', 'duplicate');
    throw err;
  }
  await audit({ staffId: admin.id, action: 'passenger.contact_updated', entity: 'user', entityId: id,
    details: { fields: sets.filter((x) => !x.includes('NULL')).map((x) => x.split(' ')[0]) } });
  return getPassenger(id);
}

/** Temporary password for a passenger who cannot reset it themselves (for example no e-mail on the account). */
async function setPassengerPassword(admin, id, body) {
  const { newPassword } = z.object({ newPassword: z.string().min(8).max(128) }).parse(body);
  await loadPassenger(id);
  await db.execute('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', [await bcrypt.hash(newPassword, 10), nowSql(), id]);
  await audit({ staffId: admin.id, action: 'passenger.password_set', entity: 'user', entityId: id });
  return { changed: true };
}

// ----- season tickets and payments -----
const TICKET_STATUS = ['active', 'expired', 'revoked'];

async function listTickets({ q, status, limit, offset } = {}) {
  const where = []; const params = [];
  const today = todayLK();
  if (status === 'active') { where.push("t.status = 'active' AND t.valid_to >= ?"); params.push(today); }
  else if (status === 'expired') { where.push("t.status = 'active' AND t.valid_to < ?"); params.push(today); }
  else if (status === 'revoked') where.push("t.status = 'revoked'");
  else if (status) throw bad(`Unknown status: ${status}`, 'bad_filter');
  const text = String(q || '').trim().slice(0, 100).toLowerCase().replace(/[%_]/g, '');
  if (text) { where.push('(LOWER(u.full_name) LIKE ? OR u.phone LIKE ?)'); params.push(`%${text}%`, `%${text}%`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const lim = Math.min(Math.max(parseInt(limit, 10) || 30, 1), 100);
  const off = Math.max(parseInt(offset, 10) || 0, 0);
  const base = `FROM season_tickets t JOIN users u ON u.id = t.user_id
      JOIN stations fs ON fs.id = t.from_station_id JOIN stations ts ON ts.id = t.to_station_id
      LEFT JOIN payments p ON p.application_id = t.application_id AND p.status IN ('success','refunded') ${w}`;
  const [{ n }] = await db.query(`SELECT COUNT(*) AS n ${base}`, params);
  const rows = await db.query(
    `SELECT t.id, t.status, t.ticket_class, t.valid_from, t.valid_to, t.issued_at, t.revoked_reason, t.revoked_at,
            u.id AS user_id, u.full_name, u.phone, fs.name AS from_name, ts.name AS to_name,
            p.amount_lkr, p.status AS payment_status, p.paid_at
       ${base} ORDER BY t.issued_at DESC LIMIT ${lim} OFFSET ${off}`, params);
  return {
    total: Number(n), limit: lim, offset: off,
    items: rows.map((r) => ({
      id: r.id, userId: r.user_id, holderName: r.full_name, phone: r.phone, fromStation: r.from_name, toStation: r.to_name,
      ticketClass: r.ticket_class, validFrom: r.valid_from, validTo: r.valid_to, issuedAt: r.issued_at,
      status: r.status === 'active' && String(r.valid_to).slice(0, 10) < today ? 'expired' : r.status,
      revokedReason: r.revoked_reason || null,
      amountLkr: r.amount_lkr === null || r.amount_lkr === undefined ? null : Number(r.amount_lkr),
      paymentStatus: r.payment_status || null, paidAt: r.paid_at || null,
    })),
  };
}

/** Cancel a season ticket: inspectors will see it as revoked, and the payment is marked refunded. */
async function cancelTicket(admin, id, body) {
  const { reason } = reasonSchema.parse(body);
  const now = nowSql();
  const t = await db.one('SELECT id, user_id, status, application_id FROM season_tickets WHERE id = ?', [id]);
  if (!t) throw notFound('Ticket not found');
  if (t.status === 'revoked') throw conflict('This ticket is already cancelled', 'already_cancelled');
  await db.transaction(async (tx) => {
    const upd = await tx.execute(
      "UPDATE season_tickets SET status = 'revoked', revoked_reason = ?, revoked_at = ? WHERE id = ? AND status <> 'revoked'", [reason, now, id]);
    if (upd.affectedRows !== 1) throw conflict('This ticket is already cancelled', 'already_cancelled');
    await tx.execute("UPDATE payments SET status = 'refunded' WHERE application_id = ? AND status = 'success'", [t.application_id]);
    await audit({ staffId: admin.id, action: 'ticket.cancelled', entity: 'ticket', entityId: id, details: { reason } }, tx);
  });
  await notifyUser(t.user_id, 'Your season ticket was cancelled',
    [`An administrator cancelled your season ticket. Reason: ${reason}`, 'Your payment is marked as refunded.']);
  return { status: 'revoked', refunded: true };
}

/** Payments that did not go through (or were refunded), newest first. */
async function listPayments({ status, limit } = {}) {
  const st = status || 'failed';
  if (!['failed', 'pending', 'refunded', 'success'].includes(st)) throw bad(`Unknown status: ${st}`, 'bad_filter');
  const lim = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);
  const rows = await db.query(
    `SELECT p.id, p.amount_lkr, p.status, p.created_at, u.full_name, u.phone, fs.name AS from_name, ts.name AS to_name
       FROM payments p JOIN applications a ON a.id = p.application_id JOIN users u ON u.id = a.user_id
       JOIN stations fs ON fs.id = a.from_station_id JOIN stations ts ON ts.id = a.to_station_id
      WHERE p.status = ? ORDER BY p.created_at DESC LIMIT ${lim}`, [st]);
  return rows.map((r) => ({ id: r.id, holderName: r.full_name, phone: r.phone, fromStation: r.from_name, toStation: r.to_name,
    amountLkr: Number(r.amount_lkr), status: r.status, createdAt: r.created_at }));
}

module.exports = { listPayments, getPassenger, setPassengerDisabled, updatePassengerContact, setPassengerPassword, listTickets, cancelTicket, TICKET_STATUS };

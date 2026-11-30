const jwt = require('jsonwebtoken');
const config = require('../config');
const db = require('../db');
const { unauthorized, forbidden } = require('../utils/httpError');

function sign(payload, expiresIn) {
  return jwt.sign(payload, config.jwtSecret, { algorithm: 'HS256', expiresIn });
}

const signUserToken = (userId) => sign({ typ: 'user', sub: userId }, '7d');
const signStaffToken = (staffId) => sign({ typ: 'staff', sub: staffId }, '8h');
// Phone mode: the phone was verified by SMS. E-mail mode: the e-mail was verified by a code (no phone proof).
const signRegistrationToken = (phone) => sign({ typ: 'register', phone }, '30m');
const signEmailRegistrationToken = (email) => sign({ typ: 'register', email }, '30m');
/** Proof that `email` was verified by the person who verified `phone`. Checked by POST /register. */
const signEmailToken = (email, phone) => sign({ typ: 'email', email, phone }, '30m');

/** Returns { email, phone } from a valid e-mail token, or null (bad signature, expired, wrong type). */
function verifyEmailToken(token) {
  try {
    const p = jwt.verify(String(token || ''), config.jwtSecret, { algorithms: ['HS256'] });
    return p.typ === 'email' && p.email && p.phone ? { email: p.email, phone: p.phone } : null;
  } catch (_) {
    return null;
  }
}

function readBearer(req, expectedType) {
  const header = req.headers.authorization || '';
  const m = /^Bearer (.+)$/.exec(header);
  if (!m) throw unauthorized('Missing bearer token');
  let payload;
  try {
    payload = jwt.verify(m[1], config.jwtSecret, { algorithms: ['HS256'] });
  } catch (_) {
    throw unauthorized('Invalid or expired token');
  }
  if (payload.typ !== expectedType) throw unauthorized('Wrong token type');
  return payload;
}

const wrap = (fn) => (req, res, next) => fn(req, res).then(() => next(), next);

/** Logged-in passenger. Sets req.user. */
const requireUser = wrap(async (req) => {
  const p = readBearer(req, 'user');
  const user = await db.one('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', [p.sub]);
  if (!user) throw unauthorized('Account not found');
  if (user.is_disabled) throw forbidden('This account was switched off. Contact the E-Season office.', 'account_disabled');
  req.user = user;
});

/** Phone-verified person who has not registered yet. Sets req.registration = { phone }. */
const requireRegistration = wrap(async (req) => {
  const p = readBearer(req, 'register');
  req.registration = { phone: p.phone || null, email: p.email || null };
});

/** Like requireRegistration, but anonymous callers are allowed (req.registration stays null). */
const optionalRegistration = wrap(async (req) => {
  req.registration = null;
  if (!req.headers.authorization) return;
  const p = readBearer(req, 'register');
  req.registration = { phone: p.phone || null, email: p.email || null };
});

/** Staff member with one of the given roles. Sets req.staff. */
const requireStaff = (...roles) => wrap(async (req) => {
  const p = readBearer(req, 'staff');
  const staff = await db.one(
    "SELECT * FROM staff_users WHERE id = ? AND is_active = 1 AND approval_status = 'approved'", [p.sub]);
  if (!staff) throw unauthorized('Staff account not found or disabled');
  if (roles.length && !roles.includes(staff.role)) throw forbidden('Your role cannot do this');
  req.staff = staff;
});

module.exports = {
  signUserToken,
  signStaffToken,
  signRegistrationToken,
  signEmailToken,
  signEmailRegistrationToken,
  optionalRegistration,
  verifyEmailToken,
  requireUser,
  requireRegistration,
  requireStaff,
};

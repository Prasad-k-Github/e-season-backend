const express = require('express');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');

const db = require('../db');
const config = require('../config');
const { bad } = require('../utils/httpError');
const { normalizePhone } = require('../utils/validators');
const { getPublicKeyPem } = require('../utils/ticketToken');
const {
  requireUser, requireRegistration, optionalRegistration, requireStaff,
} = require('../middleware/auth');
const { registrationFiles, officerFiles, pickDocs, removeUploaded } = require('../middleware/upload');

const otp = require('../services/otp');
const emailVerification = require('../services/emailVerification');
const passengerAuth = require('../services/passengerAuth');
const registration = require('../services/registration');
const me = require('../services/me');
const staffSvc = require('../services/staff');
const applications = require('../services/applications');
const employment = require('../services/employment');
const passwordReset = require('../services/passwordReset');
const tickets = require('../services/tickets');
const admin = require('../services/admin');
const fares = require('../services/fares');
const people = require('../services/adminPeople');
const timetable = require('../services/timetable');
const institutionImport = require('../services/institutionImport');
const notifications = require('../services/notify');
const realtime = require('../services/realtime');
const push = require('../services/push');
const renewals = require('../services/renewals');
const scans = require('../services/scans');
const googleAuth = require('../services/googleAuth');
const reports = require('../services/reports');
const news = require('../services/news');
const announcements = require('../services/announcements');
const profileChanges = require('../services/profileChanges');

const router = express.Router();
const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const inTest = process.env.NODE_ENV === 'test';
const limiter = (windowMinutes, limit) => rateLimit({
  windowMs: windowMinutes * 60 * 1000,
  limit,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => inTest,
  message: { error: { code: 'rate_limited', message: 'Too many requests. Try again later.' } },
});

/** multer wrapper that deletes already-saved files if the upload itself fails. */
function withUploads(req, res, next) {
  registrationFiles(req, res, (err) => {
    if (err) { removeUploaded(req); return next(err); }
    next();
  });
}

// ---------------------------------------------------------------- public
router.get('/health', (req, res) => res.json({ status: 'ok' }));

router.get('/announcements', h(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=60');
  res.json(await announcements.listActive());
}));
router.get('/news', h(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  res.json(await news.latest());
}));
router.get('/stations', h(async (req, res) => {
  const rows = await db.query('SELECT id, name, line, line_order, has_seat_reservation FROM stations ORDER BY name');
  res.json(rows.map((s) => ({ id: s.id, name: s.name, line: s.line, lineOrder: s.line_order == null ? null : Number(s.line_order), hasSeatReservation: !!s.has_seat_reservation })));
}));

router.get('/timetable', h(async (req, res) => res.json(await timetable.search(req.query))));

// Names only. The organisation code stays secret, so this is safe to show in the sign-up dropdown.
router.get('/institutions', h(async (req, res) => {
  const rows = await db.query('SELECT id, name FROM institutions WHERE is_active = 1 ORDER BY name');
  res.json(rows);
}));

// Lets the inspector app verify QR tickets offline.
router.get('/ticket-public-key', (req, res) => res.type('text/plain').send(getPublicKeyPem()));

// ---------------------------------------------------------------- auth
router.post('/auth/otp/request', limiter(60, 10), h(async (req, res) => {
  res.json(await otp.requestOtp(req.body.phone));
}));

router.post('/auth/otp/verify', limiter(15, 20), h(async (req, res) => {
  res.json(await otp.verifyOtp(req.body.phone, req.body.code));
}));

// E-mail verification during registration. Without a token it is the e-mail-first flow (the result is
// a registrationToken); with the registration token from the phone OTP step it is the older phone-first flow.
router.post('/auth/email/request', optionalRegistration, limiter(60, 10), h(async (req, res) => {
  res.json(await emailVerification.requestEmailCode(req.registration && req.registration.phone, req.body.email));
}));

router.post('/auth/email/verify', optionalRegistration, limiter(15, 20), h(async (req, res) => {
  res.json(await emailVerification.verifyEmailCode(req.registration && req.registration.phone, req.body.email, req.body.code));
}));

router.post('/auth/login', limiter(15, 20), h(async (req, res) => {
  res.json(await passengerAuth.login(req.body.identifier || req.body.email || req.body.phone, req.body.password));
}));

router.post('/auth/google', limiter(15, 20), h(async (req, res) => res.json(await googleAuth.signIn(req.body))));
router.post('/auth/staff/login', limiter(15, 20), h(async (req, res) => {
  res.json(await staffSvc.login(req.body.email, req.body.password));
}));

// Forgot password: a code is e-mailed, then the new password is set with it.
router.post('/auth/password/forgot', limiter(60, 10), h(async (req, res) => {
  res.json(await passwordReset.requestReset('user', req.body.identifier || req.body.email || req.body.phone));
}));
router.post('/auth/password/reset', limiter(15, 20), h(async (req, res) => {
  res.json(await passwordReset.resetPassword('user', req.body.identifier || req.body.email || req.body.phone, req.body.code, req.body.newPassword));
}));
router.post('/auth/staff/password/forgot', limiter(60, 10), h(async (req, res) => {
  res.json(await passwordReset.requestReset('staff', req.body.email));
}));
router.post('/auth/staff/password/reset', limiter(15, 20), h(async (req, res) => {
  res.json(await passwordReset.resetPassword('staff', req.body.email, req.body.code, req.body.newPassword));
}));

// Institution officers sign themselves up; an admin has to approve the account before it can log in.
router.post('/auth/staff/register-officer/email-code', limiter(60, 10), h(async (req, res) => {
  res.json(await require('../services/officerSignupEmail').requestCode(req.body.email));
}));
router.post('/auth/staff/register-officer/email-verify', limiter(15, 20), h(async (req, res) => {
  res.json(await require('../services/officerSignupEmail').verifyCode(req.body.email, req.body.code));
}));
router.post('/auth/staff/register-officer', limiter(60, 10), (req, res, next) => {
  officerFiles(req, res, (err) => { if (err) { removeUploaded(req); return next(err); } next(); });
}, h(async (req, res) => {
  const file = req.files && req.files.idCard && req.files.idCard[0];
  try {
    res.status(201).json(await staffSvc.registerOfficer(req.body, file));
  } catch (err) {
    removeUploaded(req); // nothing was saved, so the photo must not stay on disk
    throw err;
  }
}));


// ---------------------------------------------------------------- registration
router.post('/register', requireRegistration, withUploads, h(async (req, res) => {
  try {
    let result;
    if (req.registration.phone) {
      if (req.body.phone && normalizePhone(req.body.phone) !== req.registration.phone) {
        throw bad('Phone number does not match the verified number', 'phone_mismatch');
      }
      result = await registration.registerPassenger({
        phone: req.registration.phone, body: req.body, docs: pickDocs(req),
      });
    } else {
      // E-mail-first: the e-mail is the verified proof; the phone is just a contact number.
      const phone = normalizePhone(req.body.phone);
      if (!phone) throw bad('Enter a valid Sri Lankan mobile number (07XXXXXXXX)', 'bad_phone');
      result = await registration.registerPassenger({
        phone, verifiedEmail: req.registration.email, body: req.body, docs: pickDocs(req),
      });
    }
    res.status(201).json(result);
  } catch (err) {
    removeUploaded(req); // never keep ID images for a failed registration
    throw err;
  }
}));

// ---------------------------------------------------------------- passenger
router.get('/me', requireUser, h(async (req, res) => res.json(await me.getMe(req.user))));

router.get('/me/photo', requireUser, h(async (req, res) => {
  const file = await me.photoPath(req.user);
  res.set('Cache-Control', 'private, no-cache');
  res.sendFile(file);
}));
router.post('/me/photo', requireUser, withUploads, h(async (req, res) => {
  try {
    res.status(201).json(await profileChanges.requestPhotoChange(req.user, pickDocs(req).photo));
  } catch (err) {
    removeUploaded(req);
    throw err;
  }
}));
router.post('/me/email/request', requireUser, h(async (req, res) => res.json(await profileChanges.requestEmailChange(req.user, req.body))));
router.post('/me/email/confirm', requireUser, h(async (req, res) => res.json(await profileChanges.confirmEmailChange(req.user, req.body))));
router.post('/me/details/request', requireUser, h(async (req, res) => res.json(await profileChanges.requestDetailsChange(req.user, req.body))));
router.post('/me/details/confirm', requireUser, h(async (req, res) => res.json(await profileChanges.confirmDetailsChange(req.user, req.body))));
router.put('/me/password', requireUser, h(async (req, res) => {
  res.json(await passengerAuth.changePassword(req.user, req.body));
}));

router.delete('/me', requireUser, h(async (req, res) => {
  await me.deleteAccount(req.user);
  res.status(204).end();
}));

router.post('/me/resubmit', requireUser, withUploads, h(async (req, res) => {
  try {
    res.json(await me.resubmit(req.user, pickDocs(req)));
  } catch (err) {
    removeUploaded(req);
    throw err;
  }
}));

// Government employees: job details and moving between institutions (an officer of the target institution decides).
router.get('/me/employment', requireUser, h(async (req, res) => res.json(await employment.getEmployment(req.user))));
router.post('/me/employment-change', requireUser, h(async (req, res) => {
  res.status(201).json(await employment.requestChange(req.user, req.body));
}));
router.post('/me/employment-change/cancel', requireUser, h(async (req, res) => {
  res.json(await employment.cancelChange(req.user));
}));

router.post('/fares/quote', requireUser, h(async (req, res) => res.json(await applications.quote(req.user, req.body))));

router.post('/applications', requireUser, h(async (req, res) => {
  res.status(201).json(await applications.createApplication(req.user, req.body));
}));
router.get('/applications', requireUser, h(async (req, res) => res.json(await applications.listMine(req.user))));
router.get('/applications/:id', requireUser, h(async (req, res) => {
  res.json(await applications.getMine(req.user, req.params.id));
}));
router.post('/applications/:id/cancel', requireUser, h(async (req, res) => {
  res.json(await applications.cancelMine(req.user, req.params.id));
}));
router.post('/applications/:id/pay', requireUser, h(async (req, res) => {
  const result = await tickets.payForApplication(req.user, req.params.id, req.body, {
    allowSimulatedFailure: !config.isProd,
  });
  res.status(result.paid ? 201 : 402).json(result);
}));

// Live stream: the app keeps this open and receives each new notification the moment it is written.
router.get('/me/stream', requireUser, (req, res) => realtime.open(req.user.id, req, res));
router.post('/me/devices', requireUser, h(async (req, res) => res.json(await push.registerDevice(req.user, req.body))));
router.post('/me/devices/remove', requireUser, h(async (req, res) => res.json(await push.removeDevice(req.user, req.body))));
router.get('/notifications', requireUser, h(async (req, res) => res.json(await notifications.listMine(req.user))));
router.post('/notifications/read', requireUser, h(async (req, res) => res.json(await notifications.markAllRead(req.user))));
router.get('/payments', requireUser, h(async (req, res) => res.json(await tickets.listPayments(req.user))));
router.get('/tickets/renewal', requireUser, h(async (req, res) => res.json({ renewal: await renewals.renewalInfo(req.user) })));
router.get('/tickets', requireUser, h(async (req, res) => res.json(await tickets.listMine(req.user))));
router.get('/tickets/:id/scans', requireUser, h(async (req, res) => res.json(await scans.listForPassenger(req.user, req.params.id))));
router.get('/tickets/:id', requireUser, h(async (req, res) => res.json(await tickets.getMine(req.user, req.params.id))));

// ---------------------------------------------------------------- staff
const anyStaff = requireStaff('station_staff', 'institution_officer', 'admin');
const docTypeSchema = z.enum(['photo', 'nic_front', 'nic_back']);

router.get('/staff/users/pending', anyStaff, h(async (req, res) => {
  res.json(await staffSvc.listPendingUsers(req.staff));
}));
router.get('/staff/users/:id', anyStaff, h(async (req, res) => {
  res.json(await staffSvc.getUserDetail(req.staff, req.params.id));
}));
router.get('/staff/users/:id/docs/:type', anyStaff, h(async (req, res) => {
  const type = docTypeSchema.parse(req.params.type);
  const file = await staffSvc.getDocumentPath(req.staff, req.params.id, type);
  res.set('Cache-Control', 'no-store');
  res.sendFile(file);
}));

router.post('/staff/users/:id/institution-decision', requireStaff('institution_officer'), h(async (req, res) => {
  res.json(await staffSvc.decideInstitution(req.staff, req.params.id, req.body));
}));
router.post('/staff/users/:id/verification-decision', requireStaff('admin'), h(async (req, res) => {
  res.json(await staffSvc.decideVerification(req.staff, req.params.id, req.body));
}));

// Officer: confirm employees, handle their profile changes / transfers, remove people who left.
const officerOnly = requireStaff('institution_officer');
router.get('/staff/employees', officerOnly, h(async (req, res) => {
  res.json(await employment.listEmployees(req.staff, req.query.status));
}));
router.post('/staff/employees/:id/remove', officerOnly, h(async (req, res) => {
  res.json(await employment.removeEmployee(req.staff, req.params.id, req.body));
}));
router.get('/staff/employment-changes', officerOnly, h(async (req, res) => {
  res.json(await employment.listChangesForOfficer(req.staff));
}));
router.post('/staff/employment-changes/:id/decision', officerOnly, h(async (req, res) => {
  res.json(await employment.decideChange(req.staff, req.params.id, req.body));
}));

// Every staff role: own account.
router.get('/staff/me', anyStaff, h(async (req, res) => res.json(await staffSvc.getOwnAccount(req.staff))));
router.patch('/staff/me', anyStaff, h(async (req, res) => res.json(await staffSvc.updateOwnAccount(req.staff, req.body))));

router.post('/staff/tickets/checkin', requireStaff('station_staff', 'admin'), h(async (req, res) => res.json(await tickets.checkIn(req.staff, req.body))));
router.post('/staff/tickets/scan', requireStaff('station_staff', 'admin'), h(async (req, res) => {
  res.json(await tickets.scanTicket(req.staff, req.body));
}));

// ---------------------------------------------------------------- admin (system management only)
const adminOnly = requireStaff('admin');
router.get('/admin/staff/:id/id-card', adminOnly, h(async (req, res) => {
  const file = await admin.getOfficerIdCardPath(req.staff, req.params.id);
  res.set('Cache-Control', 'no-store');
  res.sendFile(file);
}));
router.get('/admin/passengers/:id', adminOnly, h(async (req, res) => res.json(await people.getPassenger(req.params.id))));
router.post('/admin/passengers/:id/active', adminOnly, h(async (req, res) => res.json(await people.setPassengerDisabled(req.staff, req.params.id, req.body))));
router.patch('/admin/passengers/:id', adminOnly, h(async (req, res) => res.json(await people.updatePassengerContact(req.staff, req.params.id, req.body))));
router.post('/admin/passengers/:id/password', adminOnly, h(async (req, res) => res.json(await people.setPassengerPassword(req.staff, req.params.id, req.body))));
router.get('/admin/payments', adminOnly, h(async (req, res) => res.json(await people.listPayments(req.query))));
router.get('/admin/scans', adminOnly, h(async (req, res) => res.json(await scans.listForAdmin(req.query))));
router.get('/admin/tickets', adminOnly, h(async (req, res) => res.json(await people.listTickets(req.query))));
router.post('/admin/tickets/:id/cancel', adminOnly, h(async (req, res) => res.json(await people.cancelTicket(req.staff, req.params.id, req.body))));
router.post('/admin/institutions/:id/active', adminOnly, h(async (req, res) => res.json(await admin.setInstitutionActive(req.staff, req.params.id, req.body))));
router.get('/admin/institutions', adminOnly, h(async (req, res) => res.json(await admin.listInstitutions())));
router.patch('/admin/institutions/:id', adminOnly, h(async (req, res) => res.json(await admin.updateInstitution(req.staff, req.params.id, req.body))));
router.post('/admin/institutions', adminOnly, h(async (req, res) => {
  res.status(201).json(await admin.createInstitution(req.staff, req.body));
}));
router.get('/admin/staff', adminOnly, h(async (req, res) => res.json(await admin.listStaff())));
router.post('/admin/staff', adminOnly, h(async (req, res) => {
  res.status(201).json(await admin.createStaff(req.staff, req.body));
}));
router.post('/admin/staff/:id/decision', adminOnly, h(async (req, res) => {
  res.json(await admin.decideOfficer(req.staff, req.params.id, req.body));
}));
router.get('/admin/overview', adminOnly, h(async (req, res) => res.json(await admin.overview())));
router.get('/admin/passengers', adminOnly, h(async (req, res) => res.json(await admin.listPassengers(req.query))));
router.post('/admin/staff/:id/password', adminOnly, h(async (req, res) => {
  res.json(await admin.setStaffPassword(req.staff, req.params.id, req.body));
}));
router.post('/admin/staff/:id/active', adminOnly, h(async (req, res) => {
  res.json(await admin.setStaffActive(req.staff, req.params.id, req.body));
}));
router.get('/admin/applications', adminOnly, h(async (req, res) => res.json(await admin.listApplications(req.query.status))));
router.post('/admin/applications/:id/reject', adminOnly, h(async (req, res) => {
  res.json(await admin.rejectApplication(req.staff, req.params.id, req.body));
}));
router.post('/admin/stations', adminOnly, h(async (req, res) => {
  res.status(201).json(await admin.createStation(req.staff, req.body));
}));
router.patch('/admin/stations/:id', adminOnly, h(async (req, res) => res.json(await admin.updateStation(req.staff, req.params.id, req.body))));
router.post('/admin/institutions/import', adminOnly, h(async (req, res) => res.json(await institutionImport.importInstitutions(req.staff, req.body))));
router.get('/admin/photo-changes', adminOnly, h(async (req, res) => res.json(await profileChanges.listPhotoChanges())));
router.get('/admin/photo-changes/:id/image', adminOnly, h(async (req, res) => {
  const file = await profileChanges.photoChangePath(req.params.id);
  res.set('Cache-Control', 'no-store');
  res.sendFile(file);
}));
router.post('/admin/photo-changes/:id/decision', adminOnly, h(async (req, res) => res.json(await profileChanges.decidePhotoChange(req.staff, req.params.id, req.body))));
router.get('/admin/announcements', adminOnly, h(async (req, res) => res.json(await announcements.listAll())));
router.post('/admin/announcements', adminOnly, h(async (req, res) => res.status(201).json(await announcements.create(req.staff, req.body))));
router.put('/admin/announcements/:id', adminOnly, h(async (req, res) => res.json(await announcements.update(req.staff, req.params.id, req.body))));
router.delete('/admin/announcements/:id', adminOnly, h(async (req, res) => res.json(await announcements.remove(req.staff, req.params.id))));
router.get('/admin/timetable', adminOnly, h(async (req, res) => res.json(await timetable.summary())));
router.post('/admin/timetable/import', adminOnly, h(async (req, res) => res.json(await timetable.importTimetable(req.staff, req.body))));
router.get('/admin/fares', adminOnly, h(async (req, res) => res.json(await fares.listFares(req.query))));
router.post('/admin/fares/import', adminOnly, h(async (req, res) => res.json(await fares.importFares(req.staff, req.body))));
router.patch('/admin/fares/:id', adminOnly, h(async (req, res) => res.json(await fares.updateFare(req.staff, req.params.id, req.body))));
router.delete('/admin/fares/:id', adminOnly, h(async (req, res) => res.json(await fares.deleteFare(req.staff, req.params.id))));
router.get('/admin/application-windows', adminOnly, h(async (req, res) => res.json(await admin.listWindows())));
router.post('/admin/fares', adminOnly, h(async (req, res) => {
  res.status(201).json(await admin.createFare(req.staff, req.body));
}));
router.post('/admin/application-windows', adminOnly, h(async (req, res) => {
  res.status(201).json(await admin.createWindow(req.staff, req.body));
}));
router.get('/admin/reports/summary', adminOnly, h(async (req, res) => res.json(await reports.summary(req.query))));
router.get('/admin/reports/export.csv', adminOnly, h(async (req, res) => {
  res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', 'attachment; filename="e-season-sales.csv"');
  res.send(await reports.salesCsv(req.query));
}));
router.get('/admin/audit', adminOnly, h(async (req, res) => res.json(await admin.listAudit(req.query.limit, req.query))));

module.exports = router;

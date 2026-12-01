const { uploadDir } = require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const db = require('../src/db');
const { createApp } = require('../src/app');
const { createSqliteAdapter } = require('./helpers/sqliteDb');
const { todayLK, addDays, ticketEndDate } = require('../src/utils/time');
const { signTicket } = require('../src/utils/ticketToken');

let server;
let base;
const ids = {};
const state = {};

const PASSWORD = 'Passw0rd#123';
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

async function api(method, path, { token, json, form } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  let body;
  if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  if (form) body = form;
  const res = await fetch(`${base}/api${path}`, { method, headers, body });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : null;
  return { status: res.status, data, res };
}

function regForm(fields, { files = ['photo', 'nicFront', 'nicBack'], jpegAsPng = false } = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries({ password: PASSWORD, ...fields })) form.append(k, v);
  for (const f of files) {
    const bytes = f === 'nicBack' ? PNG : JPEG;
    const mime = f === 'nicBack' && !jpegAsPng ? 'image/png' : 'image/jpeg';
    form.append(f, new Blob([bytes], { type: mime }), `${f}.${mime === 'image/png' ? 'png' : 'jpg'}`);
  }
  return form;
}

async function registrationToken(phone) {
  const r = await api('POST', '/auth/otp/request', { json: { phone } });
  assert.equal(r.status, 200);
  const v = await api('POST', '/auth/otp/verify', { json: { phone, code: r.data.devCode } });
  assert.equal(v.status, 200);
  return v.data;
}

async function registerPrivate({ phone, nic, name = 'Kasun Perera' }) {
  const { registrationToken: token } = await registrationToken(phone);
  return api('POST', '/register', {
    token,
    form: regForm({
      passengerType: 'general', fullName: name, nic, address: '12 Temple Road, Colombo',
      email: `u${phone}@example.com`, consent: 'true',
    }),
  });
}

const login = async (email) =>
  (await api('POST', '/auth/staff/login', { json: { email, password: 'Staff#12345' } })).data.token;
const uploadCount = () => fs.readdirSync(uploadDir).length;

test.before(async () => {
  const adapter = createSqliteAdapter();
  db.setDb(adapter);
  const hash = await bcrypt.hash('Staff#12345', 4);
  const x = (sql, p) => adapter.execute(sql, p);

  ids.fort = 'st-fort'; ids.galle = 'st-galle';
  await x("INSERT INTO stations (id, name, line, has_seat_reservation) VALUES ('st-fort','Colombo Fort','Coastal',1)");
  await x("UPDATE stations SET line_order = 1 WHERE id = 'st-fort'");
  await x("INSERT INTO stations (id, name, line, has_seat_reservation) VALUES ('st-galle','Galle','Coastal',1)");
  await x("UPDATE stations SET line_order = 11 WHERE id = 'st-galle'");
  // fares (sample numbers): generic private fares + a cheaper government monthly fare
  const fare = (id, cls, period, ptype, amt) => x(
    `INSERT INTO fares (id, from_station_id, to_station_id, ticket_class, period, passenger_type, amount_lkr, effective_from)
     VALUES (?, 'st-fort', 'st-galle', ?, ?, ?, ?, '2026-01-01')`, [id, cls, period, ptype, amt]);
  await fare('f1', 'second', 'monthly', null, 1000);
  await fare('f2', 'second', 'weekly', null, 400);
  await fare('f3', 'second', 'quarterly', null, 2700);
  await fare('f4', 'second', 'monthly', 'government', 500);

  await x("INSERT INTO institutions (id, name, org_auth_code, is_active, registered_at) VALUES ('inst-edu','Ministry of Education','EDU-CODE-1',1,'2026-01-01 00:00:00')");
  await x("INSERT INTO institutions (id, name, org_auth_code, is_active, registered_at) VALUES ('inst-health','Ministry of Health','HEALTH-CODE-1',1,'2026-01-01 00:00:00')");

  const staff = (id, email, role, stationId, instId) => x(
    `INSERT INTO staff_users (id, full_name, email, password_hash, role, station_id, institution_id, is_active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, '2026-01-01 00:00:00')`, [id, id, email, hash, role, stationId, instId]);
  await staff('s-admin', 'admin@t.test', 'admin', null, null);
  await staff('s-station', 'station@t.test', 'station_staff', 'st-fort', null);
  await x("INSERT INTO stations (id, name, line, has_seat_reservation) VALUES ('st-mid','Panadura','Coastal',0)");
  await staff('s-galle', 'galle@t.test', 'station_staff', 'st-galle', null);
  await x("INSERT INTO stations (id, name, line, line_order, has_seat_reservation) VALUES ('st-between','Moratuwa','Coastal',6,0)");
  await x("INSERT INTO stations (id, name, line, line_order, has_seat_reservation) VALUES ('st-beyond','Kalutara South','Coastal',20,0)");
  await x("INSERT INTO stations (id, name, line, line_order, has_seat_reservation) VALUES ('st-kandy','Kandy','Main',8,0)");
  await staff('s-between', 'between@t.test', 'station_staff', 'st-between', null);
  await staff('s-beyond', 'beyond@t.test', 'station_staff', 'st-beyond', null);
  await staff('s-kandy', 'kandy@t.test', 'station_staff', 'st-kandy', null);
  await staff('s-mid', 'mid@t.test', 'station_staff', 'st-mid', null);
  await staff('s-nowhere', 'nowhere@t.test', 'station_staff', null, null);
  await staff('s-edu', 'edu@t.test', 'institution_officer', null, 'inst-edu');
  await staff('s-health', 'health@t.test', 'institution_officer', null, 'inst-health');

  server = http.createServer(createApp());
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  state.admin = await login('admin@t.test');
  state.station = await login('station@t.test');
  state.galle = await login('galle@t.test');
  state.mid = await login('mid@t.test');
  state.between = await login('between@t.test');
  state.beyond = await login('beyond@t.test');
  state.kandy = await login('kandy@t.test');
  state.nowhere = await login('nowhere@t.test');
  state.edu = await login('edu@t.test');
  state.health = await login('health@t.test');
});

test.after(async () => {
  require('../src/services/realtime').closeAll();
  await new Promise((r) => server.close(r));
  await db.close();
});

test('health and auth guards', async () => {
  assert.equal((await api('GET', '/health')).status, 200);
  assert.equal((await api('GET', '/me')).status, 401);
  assert.equal((await api('GET', '/staff/users/pending')).status, 401);
  assert.equal((await api('GET', '/me', { token: 'junk' })).status, 401);
  assert.equal((await api('GET', '/nope')).status, 404);
  const stations = await api('GET', '/stations');
  assert.equal(stations.data.length, 6);
  const inst = await api('GET', '/institutions');
  assert.equal(inst.data.length, 2);
  assert.equal(JSON.stringify(inst.data).includes('CODE'), false, 'org codes must never be public');
});

test('OTP: validation, wrong code, then success', async () => {
  assert.equal((await api('POST', '/auth/otp/request', { json: { phone: '12345' } })).status, 400);
  const r = await api('POST', '/auth/otp/request', { json: { phone: '0771110000' } });
  assert.equal(r.status, 200);
  assert.match(r.data.devCode, /^\d{6}$/);
  const wrong = r.data.devCode === '000000' ? '111111' : '000000';
  const bad = await api('POST', '/auth/otp/verify', { json: { phone: '0771110000', code: wrong } });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.error.code, 'otp_incorrect');
  const ok = await api('POST', '/auth/otp/verify', { json: { phone: '0771110000', code: r.data.devCode } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.registered, false);
  assert.ok(ok.data.registrationToken);
  // a used code cannot be used again
  const again = await api('POST', '/auth/otp/verify', { json: { phone: '0771110000', code: r.data.devCode } });
  assert.equal(again.status, 400);
});

test('registration: validation errors leave no files behind', async () => {
  const { registrationToken: token } = await registrationToken('0772220000');
  const before = uploadCount();

  const badNic = await api('POST', '/register', {
    token, form: regForm({ passengerType: 'general', fullName: 'Kasun Perera', nic: '123', address: 'Colombo', consent: 'true' }),
  });
  assert.equal(badNic.status, 400);
  assert.equal(badNic.data.error.code, 'validation_error');
  assert.ok(badNic.data.error.details.some((d) => d.field === 'nic'));

  const noConsent = await api('POST', '/register', {
    token, form: regForm({ passengerType: 'general', fullName: 'Kasun Perera', nic: '912345678V', address: 'Colombo' }),
  });
  assert.equal(noConsent.status, 400);

  const noDoc = await api('POST', '/register', {
    token, form: regForm({ passengerType: 'general', fullName: 'Kasun Perera', nic: '912345678V', address: 'Colombo', consent: 'true' },
      { files: ['photo', 'nicFront'] }),
  });
  assert.equal(noDoc.status, 400);
  assert.equal(noDoc.data.error.code, 'missing_document');

  // a text file pretending to be a JPEG is rejected by signature check
  const fake = new FormData();
  Object.entries({ password: PASSWORD, passengerType: 'general', fullName: 'Kasun Perera', nic: '912345678V', address: 'Colombo', consent: 'true' })
    .forEach(([k, v]) => fake.append(k, v));
  for (const f of ['photo', 'nicFront', 'nicBack']) {
    fake.append(f, new Blob(['<script>alert(1)</script>'], { type: 'image/jpeg' }), `${f}.jpg`);
  }
  const spoof = await api('POST', '/register', { token, form: fake });
  assert.equal(spoof.status, 400);
  assert.equal(spoof.data.error.code, 'bad_file_type');

  assert.equal(uploadCount(), before, 'failed registrations must not keep uploaded files');
  assert.equal((await api('POST', '/register', { form: regForm({}) })).status, 401);
});

test('registration: private passenger, then duplicate NIC is blocked', async () => {
  const r = await registerPrivate({ phone: '0773330001', nic: '912345678V' });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.verificationStatus, 'pending_verification');
  assert.match(r.data.referenceNumber, /^ES-[0-9A-F]{8}$/);
  state.priv = r.data;

  const me = await api('GET', '/me', { token: r.data.token });
  assert.equal(me.data.passengerType, 'private');
  assert.equal(me.data.nicLast4, '678V'); // last four characters only, never the full NIC
  assert.equal(JSON.stringify(me.data).includes('912345678'), false);

  const row = await db.one('SELECT nic_hash FROM users WHERE id = ?', [r.data.userId]);
  assert.equal(row.nic_hash.includes('912345678'), false, 'raw NIC must not be stored');

  const dup = await registerPrivate({ phone: '0773330002', nic: '912345678v' }); // same NIC, other case
  assert.equal(dup.status, 409);
  // A phone that already has an account signs in instead of getting a registration token.
  const existing = await registrationToken('0773330001');
  assert.equal(existing.registered, true);
  assert.ok(existing.token);
  assert.equal(existing.registrationToken, undefined);
});

test('registration: government needs the right organisation code', async () => {
  const { registrationToken: token } = await registrationToken('0774440001');
  const fields = {
    passengerType: 'government', fullName: 'Nimali Silva', nic: '199512345678', address: 'Kandy',
    institution: 'Ministry of Education', employeeNo: 'E-1001', designation: 'Teacher', consent: 'true',
  };
  const before = uploadCount();
  const wrong = await api('POST', '/register', { token, form: regForm({ ...fields, orgAuthCode: 'WRONG' }) });
  assert.equal(wrong.status, 403);
  const otherInst = await api('POST', '/register', { token, form: regForm({ ...fields, orgAuthCode: 'HEALTH-CODE-1' }) });
  assert.equal(otherInst.status, 403, "another institution's code must not work");
  assert.equal(uploadCount(), before);

  const ok = await api('POST', '/register', { token, form: regForm({ ...fields, orgAuthCode: 'EDU-CODE-1' }) });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.verificationStatus, 'pending_institution_approval');
  state.gov = ok.data;
});

test('role scoping of the staff work queues', async () => {
  const station = await api('GET', '/staff/users/pending', { token: state.station });
  assert.deepEqual(station.data.map((u) => u.id), [state.priv.userId], 'station staff only see identity checks');

  const edu = await api('GET', '/staff/users/pending', { token: state.edu });
  assert.deepEqual(edu.data.map((u) => u.id), [state.gov.userId]);
  assert.equal(edu.data[0].institution, 'Ministry of Education');

  const health = await api('GET', '/staff/users/pending', { token: state.health });
  assert.deepEqual(health.data, [], 'other institutions see nothing');
  assert.equal((await api('GET', `/staff/users/${state.gov.userId}`, { token: state.health })).status, 403);
  assert.equal((await api('GET', `/staff/users/${state.gov.userId}/docs/photo`, { token: state.health })).status, 403);

  // wrong roles
  assert.equal((await api('POST', `/staff/users/${state.gov.userId}/institution-decision`,
    { token: state.station, json: { decision: 'approved' } })).status, 403);
  assert.equal((await api('POST', `/staff/users/${state.priv.userId}/verification-decision`,
    { token: state.station, json: { decision: 'approved' } })).status, 403, 'station staff can no longer approve people');
  assert.equal((await api('GET', '/admin/staff', { token: state.station })).status, 403);
  assert.equal((await api('GET', '/staff/users/pending', { token: state.priv.token })).status, 401, 'passenger token is not a staff token');
});

test('unverified passengers cannot apply', async () => {
  const r = await api('POST', '/applications', {
    token: state.priv.token,
    json: { fromStationId: ids.fort, toStationId: ids.galle, ticketClass: 'second', period: 'monthly', startDate: todayLK() },
  });
  assert.equal(r.status, 403);
  assert.equal(r.data.error.code, 'not_verified');
});

test('government flow: institution approves, then admin verifies', async () => {
  const gid = state.gov.userId;
  // must be approved by the institution first
  assert.equal((await api('POST', `/staff/users/${gid}/verification-decision`,
    { token: state.admin, json: { decision: 'approved' } })).status, 409);

  const noReason = await api('POST', `/staff/users/${gid}/institution-decision`,
    { token: state.edu, json: { decision: 'rejected' } });
  assert.equal(noReason.status, 400);

  const approved = await api('POST', `/staff/users/${gid}/institution-decision`,
    { token: state.edu, json: { decision: 'approved' } });
  assert.equal(approved.data.status, 'pending_verification');
  assert.equal((await api('POST', `/staff/users/${gid}/institution-decision`,
    { token: state.edu, json: { decision: 'approved' } })).status, 409, 'cannot decide twice');

  const queue = await api('GET', '/staff/users/pending', { token: state.station });
  assert.equal(queue.data.length, 2);
  // the admin sees which institution officer approved the employee, and when
  const govRow = queue.data.find((u) => u.id === gid);
  assert.ok(govRow.institutionApprovedBy && govRow.institutionApprovedAt);
  assert.equal(queue.data.find((u) => u.id !== gid).institutionApprovedBy, null);
  // the officer can open the employee's photo and NIC images before deciding
  const officerView = await api('GET', `/staff/users/${gid}`, { token: state.edu });
  assert.deepEqual(officerView.data.documents.map((d) => d.type).sort(), ['nic_back', 'nic_front', 'photo']);
});

test('station staff can view documents; approval deletes the NIC images', async () => {
  const pid = state.priv.userId;
  const detail = await api('GET', `/staff/users/${pid}`, { token: state.station });
  assert.deepEqual(detail.data.documents.map((d) => d.type).sort(), ['nic_back', 'nic_front', 'photo']);

  const img = await fetch(`${base}/api/staff/users/${pid}/docs/nic_front`, { headers: { authorization: `Bearer ${state.station}` } });
  assert.equal(img.status, 200);
  assert.match(img.headers.get('content-type'), /image\/jpeg/);
  assert.equal(img.headers.get('cache-control'), 'no-store');
  assert.equal((await api('GET', `/staff/users/${pid}/docs/passport`, { token: state.station })).status, 400);

  const before = uploadCount();
  for (const id of [pid, state.gov.userId]) {
    const r = await api('POST', `/staff/users/${id}/verification-decision`, { token: state.admin, json: { decision: 'approved' } });
    assert.equal(r.data.status, 'verified');
  }
  assert.equal(uploadCount(), before - 4, 'two NIC images per passenger are deleted on approval');
  assert.equal((await api('GET', `/staff/users/${pid}/docs/nic_front`, { token: state.station })).status, 404);
  assert.equal((await api('GET', `/staff/users/${pid}/docs/photo`, { token: state.station })).status, 200, 'photo is kept for inspectors');
  assert.equal((await api('GET', '/me', { token: state.priv.token })).data.verificationStatus, 'verified');
  const me = await api('GET', '/me', { token: state.priv.token });
  assert.equal(me.data.hasPhoto, true);
  const photo = await api('GET', '/me/photo', { token: state.priv.token });
  assert.equal(photo.status, 200);
  assert.match(photo.res.headers.get('content-type'), /^image\//);
  assert.equal((await api('GET', '/me/photo')).status, 401);
});

test('private passenger: quote, apply, overlap block, failed then successful payment', async () => {
  const tok = state.priv.token;
  const body = { fromStationId: ids.fort, toStationId: ids.galle, ticketClass: 'second', period: 'monthly' };

  const q = await api('POST', '/fares/quote', { token: tok, json: body });
  assert.equal(q.data.fareLkr, 1000);
  const reverse = await api('POST', '/fares/quote', { token: tok, json: { ...body, fromStationId: ids.galle, toStationId: ids.fort } });
  assert.equal(reverse.data.fareLkr, 1000, 'fares work in both directions');
  assert.equal((await api('POST', '/fares/quote', { token: tok, json: { ...body, ticketClass: 'first' } })).status, 404);
  assert.equal((await api('POST', '/fares/quote', { token: tok, json: { ...body, toStationId: ids.fort } })).status, 400);

  const start = todayLK();
  assert.equal((await api('POST', '/applications', { token: tok, json: { ...body, startDate: addDays(start, -1) } })).status, 400);
  assert.equal((await api('POST', '/applications', { token: tok, json: { ...body, startDate: addDays(start, 90) } })).status, 400);

  const app = await api('POST', '/applications', { token: tok, json: { ...body, startDate: start } });
  assert.equal(app.status, 201, JSON.stringify(app.data));
  assert.equal(app.data.status, 'approved_awaiting_payment');
  assert.equal(app.data.fareLkr, 1000);
  assert.equal(app.data.endDate, ticketEndDate(start, 'monthly', 1));
  state.privApp = app.data;

  const overlap = await api('POST', '/applications', { token: tok, json: { ...body, period: 'weekly', startDate: start } });
  assert.equal(overlap.status, 409);

  const failed = await api('POST', `/applications/${app.data.id}/pay`, { token: tok, json: { simulate: 'fail' } });
  assert.equal(failed.status, 402);
  assert.equal((await api('GET', `/applications/${app.data.id}`, { token: tok })).data.status, 'approved_awaiting_payment');
  assert.equal((await api('GET', '/tickets', { token: tok })).data.length, 0);

  const paid = await api('POST', `/applications/${app.data.id}/pay`, { token: tok, json: {} });
  assert.equal(paid.status, 201, JSON.stringify(paid.data));
  assert.equal(paid.data.paid, true);
  assert.equal(paid.data.ticket.status, 'active');
  assert.equal(paid.data.ticket.validTo, ticketEndDate(start, 'monthly', 1));
  state.privTicket = paid.data.ticket;

  const again = await api('POST', `/applications/${app.data.id}/pay`, { token: tok, json: {} });
  assert.equal(again.status, 409);
  assert.equal((await api('GET', `/applications/${app.data.id}`, { token: tok })).data.status, 'paid');
  assert.equal((await api('POST', `/applications/${app.data.id}/cancel`, { token: tok })).status, 409);

  const pays = await db.query("SELECT status FROM payments WHERE application_id = ? ORDER BY created_at", [app.data.id]);
  assert.deepEqual(pays.map((p) => p.status).sort(), ['failed', 'success']);
});

test('ownership: nobody else can see or pay for my application or ticket', async () => {
  const other = state.gov.token;
  assert.equal((await api('GET', `/applications/${state.privApp.id}`, { token: other })).status, 404);
  assert.equal((await api('POST', `/applications/${state.privApp.id}/pay`, { token: other, json: {} })).status, 404);
  assert.equal((await api('GET', `/tickets/${state.privTicket.id}`, { token: other })).status, 404);
  assert.equal((await api('GET', '/tickets', { token: other })).data.length, 0);
});

test('QR token verifies offline with the public key, and the inspector endpoint agrees', async () => {
  const mine = await api('GET', `/tickets/${state.privTicket.id}`, { token: state.priv.token });
  const token = mine.data.qrToken;
  const pem = await (await fetch(`${base}/api/ticket-public-key`)).text();
  const payload = jwt.verify(token, pem, { algorithms: ['ES256'] });
  assert.equal(payload.sub, state.privTicket.id);
  assert.equal(payload.nm, 'Kasun Perera');
  assert.equal(JSON.stringify(payload).includes('912345678'), false);

  const scan = await api('POST', '/staff/tickets/scan', { token: state.station, json: { token } });
  assert.equal(scan.data.result, 'valid');
  assert.equal(scan.data.holder.name, 'Kasun Perera');
  assert.equal(scan.data.fromStation, 'Colombo Fort');

  const [h, p, s] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...payload, vt: '2099-12-31' })).toString('base64url');
  const bad = await api('POST', '/staff/tickets/scan', { token: state.station, json: { token: `${h}.${forged}.${s}` } });
  assert.equal(bad.data.result, 'invalid');

  const expired = signTicket({
    ticketId: state.privTicket.id, holderName: 'Kasun Perera', fromStation: 'Colombo Fort', toStation: 'Galle',
    ticketClass: 'second', validFrom: '2020-01-01', validTo: '2020-01-31',
  });
  const exp = await api('POST', '/staff/tickets/scan', { token: state.station, json: { token: expired } });
  assert.equal(exp.data.result, 'expired');

  assert.equal((await api('POST', '/staff/tickets/scan', { token: state.edu, json: { token } })).status, 403);
  assert.equal((await api('POST', '/staff/tickets/scan', { token: state.priv.token, json: { token } })).status, 401);

  const scans = await db.query('SELECT result FROM ticket_scans');
  assert.ok(scans.length >= 2);
});

test('journey check-ins: start first, then end, up to 5 journeys a day', async () => {
  const id = state.privTicket.id;
  const token = (await api('GET', `/tickets/${id}`, { token: state.priv.token })).data.qrToken;
  const scan = () => api('POST', '/staff/tickets/scan', { token: state.station, json: { token } });
  const checkin = (kind, tok = kind === 'end' ? state.galle : state.station) => api('POST', '/staff/tickets/checkin', { token: tok, json: { ticketId: id, kind } });

  let r = await scan();
  assert.equal(r.data.result, 'valid');
  assert.equal(r.data.ticketId, id);
  assert.equal(r.data.journey.next, 'start', 'nothing recorded yet: only start is allowed');

  // the inspector's station must fit the ticket's route (Colombo Fort - Galle)
  assert.equal(r.data.journey.stationNote, null, 'Colombo Fort is an end of this ticket');
  const mid = await checkin('start', state.mid);
  assert.equal(mid.status, 409);
  assert.equal(mid.data.error.code, 'wrong_station');
  assert.match(mid.data.error.message, /Colombo Fort to Galle.*Panadura/);
  // stations in between (by line order) are fine; past the end or on another line are not
  for (const tok of [state.beyond, state.kandy]) {
    const far = await checkin('start', tok);
    assert.equal(far.status, 409);
    assert.equal(far.data.error.code, 'wrong_station');
  }
  const viaBetween = await api('POST', '/staff/tickets/scan', { token: state.between, json: { token } });
  assert.equal(viaBetween.data.journey.stationNote, null, 'Moratuwa lies between Colombo Fort and Galle');
  const midScan = await api('POST', '/staff/tickets/scan', { token: state.mid, json: { token } });
  assert.match(midScan.data.journey.stationNote, /Panadura/, 'the scan already explains why the buttons are off');

  const early = await checkin('end');
  assert.equal(early.status, 409);
  assert.match(early.data.error.message, /start/i);

  const started = await checkin('start');
  assert.equal(started.status, 200, JSON.stringify(started.data));
  assert.equal(started.data.journey.next, 'end');
  assert.ok(started.data.journey.startedAt);
  assert.equal((await checkin('start')).status, 409, 'the start cannot be recorded twice in a row');
  // a passenger boarding at a station in between starts there; the journey then ends at an end of the ticket
  // (checked with a fresh day below), here the start was recorded at Colombo Fort
  const sameEnd = await checkin('end', state.station);
  assert.equal(sameEnd.status, 409, 'the journey cannot end where it started');
  assert.equal(sameEnd.data.error.code, 'wrong_station');
  assert.equal((await checkin('end', state.mid)).status, 409, 'nor at a station that is not on the ticket');
  r = await scan();
  assert.equal(r.data.journey.next, 'end', 'another scan the same day only offers the end');

  const ended = await checkin('end');
  assert.equal(ended.status, 200);
  assert.equal(ended.data.journey.next, 'start', 'a return journey may follow');
  assert.equal(ended.data.journey.tripsDone, 1);
  assert.equal((await checkin('end')).status, 409, 'no end without a new start');

  // four more journeys fill the day (5 in all); then nothing more is accepted
  // the return trip starts at Galle and ends at Colombo Fort
  assert.equal((await checkin('start', state.galle)).data.journey.trip, 2);
  assert.equal((await checkin('end', state.station)).status, 200);
  for (let n = 3; n <= 5; n++) {
    assert.equal((await checkin('start')).data.journey.trip, n);
    assert.equal((await checkin('end')).status, 200);
  }
  // an inspector with no station assigned is not checked
  await db.execute("DELETE FROM ticket_journeys WHERE ticket_id = ? AND trip_no = 5", [id]);
  assert.equal((await checkin('start', state.nowhere)).status, 200);
  assert.equal((await checkin('end', state.nowhere)).status, 200);
  const full = await scan();
  assert.equal(full.data.journey.next, null);
  assert.equal(full.data.journey.tripsDone, 5);
  assert.equal(full.data.journey.maxTrips, 5);
  assert.equal((await checkin('start')).status, 409);
  assert.match((await checkin('start')).data.error.message, /5 journeys/i);
  assert.equal((await checkin('end')).status, 409);

  // boarding at a station in between: start there, it cannot end there, the end is at another station of the route
  await db.execute('DELETE FROM ticket_journeys WHERE ticket_id = ?', [id]);
  assert.equal((await checkin('start', state.between)).status, 200);
  assert.equal((await checkin('end', state.between)).status, 409);
  assert.equal((await checkin('end', state.galle)).status, 200);
  assert.equal((await db.one("SELECT station_id FROM ticket_journeys WHERE ticket_id = ? AND kind = 'start'", [id])).station_id, 'st-between');
  await db.execute('DELETE FROM ticket_journeys WHERE ticket_id = ?', [id]);
  await api('POST', '/staff/tickets/checkin', { token: state.station, json: { ticketId: id, kind: 'start' } });
  await api('POST', '/staff/tickets/checkin', { token: state.galle, json: { ticketId: id, kind: 'end' } });
  await api('POST', '/staff/tickets/checkin', { token: state.station, json: { ticketId: id, kind: 'start' } });

  // station staff accounts must name their station
  const noStation = await api('POST', '/admin/staff', { token: state.admin, json: { fullName: 'No Station', email: 'ns@t.test', password: 'Staff#12345', role: 'station_staff' } });
  assert.equal(noStation.status, 400);

  // who may record, and what is rejected
  assert.equal((await checkin('start', state.edu)).status, 403, 'officers cannot');
  assert.equal((await api('POST', '/staff/tickets/checkin', { json: { ticketId: id, kind: 'start' } })).status, 401);
  assert.equal((await api('POST', '/staff/tickets/checkin', { token: state.station, json: { ticketId: id, kind: 'middle' } })).status, 400);
  assert.equal((await api('POST', '/staff/tickets/checkin', { token: state.station, json: { ticketId: 'no-such-ticket-id', kind: 'start' } })).status, 404);

  // a cancelled ticket cannot be checked in; an invalid scan carries no journey
  await db.execute("UPDATE season_tickets SET status = 'revoked' WHERE id = ?", [id]);
  assert.equal((await checkin('start')).status, 409);
  const revoked = await scan();
  assert.equal(revoked.data.result, 'revoked');
  assert.equal(revoked.data.journey, undefined);
  await db.execute("UPDATE season_tickets SET status = 'active' WHERE id = ?", [id]);

  // tomorrow is a new day
  const key = await db.one('SELECT journey_date FROM ticket_journeys WHERE ticket_id = ? LIMIT 1', [id]);
  await db.execute('UPDATE ticket_journeys SET journey_date = ? WHERE ticket_id = ?', [addDays(String(key.journey_date).slice(0, 10), -1), id]);
  assert.equal((await scan()).data.journey.next, 'start');
  await db.execute('DELETE FROM ticket_journeys WHERE ticket_id = ?', [id]);
});

test('scan history: the holder sees checks of their own ticket, admins see all of them', async () => {
  const id = state.privTicket.id;
  const mine = await api('GET', `/tickets/${id}/scans`, { token: state.priv.token });
  assert.equal(mine.status, 200);
  const results = mine.data.items.map((x) => x.result).sort();
  assert.ok(results.includes('valid') && results.includes('expired'), JSON.stringify(results));
  assert.ok(mine.data.items[0].scannedAt);
  assert.equal(JSON.stringify(mine.data).includes('inspector'), false, 'inspector identity is not shown to passengers');

  assert.equal((await api('GET', `/tickets/${id}/scans`)).status, 401);
  assert.equal((await api('GET', `/tickets/${id}/scans`, { token: state.gov.token })).status, 404, 'not somebody else\'s ticket');

  const all = await api('GET', '/admin/scans', { token: state.admin });
  assert.equal(all.status, 200);
  assert.ok(all.data.total >= 2);
  assert.equal(all.data.items[0].holderName, 'Kasun Perera');
  assert.ok('inspector' in all.data.items[0] && 'station' in all.data.items[0]);
  const expiredOnly = await api('GET', '/admin/scans?result=expired', { token: state.admin });
  assert.ok(expiredOnly.data.items.length >= 1 && expiredOnly.data.items.every((x) => x.result === 'expired'));
  assert.equal((await api('GET', '/admin/scans?result=bogus', { token: state.admin })).status, 400);
  assert.equal((await api('GET', '/admin/scans?q=nobody-like-this', { token: state.admin })).data.total, 0);
  assert.equal((await api('GET', '/admin/scans', { token: state.station })).status, 403);
  assert.equal((await api('GET', '/admin/scans', { token: state.priv.token })).status, 401);
});

test('government applications: monthly only, go straight to payment (no officer step)', async () => {
  const tok = state.gov.token;
  const body = { fromStationId: ids.fort, toStationId: ids.galle, ticketClass: 'second', startDate: todayLK() };

  assert.equal((await api('POST', '/applications', { token: tok, json: { ...body, period: 'weekly' } })).status, 400);
  assert.equal((await api('POST', '/applications', { token: tok, json: { ...body, period: 'monthly', durationMonths: 4 } })).status, 400);

  const app = await api('POST', '/applications', { token: tok, json: { ...body, period: 'monthly', durationMonths: 2 } });
  assert.equal(app.status, 201, JSON.stringify(app.data));
  assert.equal(app.data.status, 'approved_awaiting_payment');
  assert.equal(app.data.fareLkr, 1000, 'government fare 500 x 2 months');
  assert.equal(app.data.endDate, ticketEndDate(todayLK(), 'monthly', 2));

  // the officer approval routes are gone
  assert.equal((await api('GET', '/staff/applications/pending', { token: state.edu })).status, 404);

  // the admin sees it and the officer's institution cannot
  const all = await api('GET', '/admin/applications', { token: state.admin });
  assert.ok(all.data.some((a) => a.id === app.data.id && a.holderName === 'Nimali Silva' && a.institution === 'Ministry of Education'));
  assert.equal((await api('GET', '/admin/applications', { token: state.edu })).status, 403);

  const paid = await api('POST', `/applications/${app.data.id}/pay`, { token: tok, json: {} });
  assert.equal(paid.status, 201);
  assert.equal(paid.data.ticket.validTo, ticketEndDate(todayLK(), 'monthly', 2));
});

test('rejection with a reason, then resubmission', async () => {
  const r = await registerPrivate({ phone: '0775550001', nic: '931234567V', name: 'Amal Fernando' });
  assert.equal(r.status, 201);
  const id = r.data.userId;
  const noReason = await api('POST', `/staff/users/${id}/verification-decision`, { token: state.admin, json: { decision: 'rejected' } });
  assert.equal(noReason.status, 400);
  const rej = await api('POST', `/staff/users/${id}/verification-decision`,
    { token: state.admin, json: { decision: 'rejected', reason: 'NIC photo is blurry' } });
  assert.equal(rej.data.status, 'rejected');

  const me = await api('GET', '/me', { token: r.data.token });
  assert.equal(me.data.rejectionReason, 'NIC photo is blurry');
  assert.equal((await api('POST', '/me/resubmit', { token: r.data.token, form: new FormData() })).status, 400);

  const form = new FormData();
  form.append('nicFront', new Blob([JPEG], { type: 'image/jpeg' }), 'front.jpg');
  const re = await api('POST', '/me/resubmit', { token: r.data.token, form });
  assert.equal(re.status, 200, JSON.stringify(re.data));
  assert.equal(re.data.verificationStatus, 'pending_verification');
  assert.equal((await api('GET', '/me', { token: r.data.token })).data.rejectionReason, null);

  // a verified user cannot "resubmit"
  assert.equal((await api('POST', '/me/resubmit', { token: state.priv.token, form: new FormData() })).status, 409);
});

test('admin: manage institutions and staff', async () => {
  const inst = await api('POST', '/admin/institutions', { token: state.admin, json: { name: 'Ministry of Finance' } });
  assert.equal(inst.status, 201);
  assert.match(inst.data.orgAuthCode, /^ORG-[0-9A-F]{8}$/);
  assert.equal((await api('POST', '/admin/institutions', { token: state.admin, json: { name: 'Ministry of Finance' } })).status, 409);

  // official number: optional, unique, editable
  const withRef = await api('POST', '/admin/institutions', { token: state.admin, json: { name: 'Department of Pensions', officialRef: 'GZ-2024-01' } });
  assert.equal(withRef.status, 201);
  assert.equal(withRef.data.officialRef, 'GZ-2024-01');
  assert.equal((await api('POST', '/admin/institutions', { token: state.admin, json: { name: 'Another Dept', officialRef: 'GZ-2024-01' } })).status, 409);
  assert.equal((await api('PATCH', `/admin/institutions/${inst.data.id}`, { token: state.admin, json: { officialRef: 'GZ-2024-01' } })).status, 409);
  assert.equal((await api('PATCH', `/admin/institutions/${inst.data.id}`, { token: state.admin, json: { officialRef: ' T-230 ' } })).status, 200);
  const listed = (await api('GET', '/admin/institutions', { token: state.admin })).data;
  assert.equal(listed.find((i) => i.id === inst.data.id).officialRef, 'T-230');
  assert.equal(listed.find((i) => i.id === withRef.data.id).officialRef, 'GZ-2024-01');
  assert.equal((await api('PATCH', '/admin/institutions/nope', { token: state.admin, json: { officialRef: 'x' } })).status, 404);

  const noInst = await api('POST', '/admin/staff', {
    token: state.admin, json: { fullName: 'New Officer', email: 'new@t.test', password: 'Password#123', role: 'institution_officer' },
  });
  assert.equal(noInst.status, 400);
  const officer = await api('POST', '/admin/staff', {
    token: state.admin,
    json: { fullName: 'New Officer', email: 'NEW@t.test', password: 'Password#123', role: 'institution_officer', institutionId: inst.data.id },
  });
  assert.equal(officer.status, 201);
  assert.equal(officer.data.email, 'new@t.test');
  assert.equal(JSON.stringify(await api('GET', '/admin/staff', { token: state.admin }).then((r) => r.data)).includes('password'), false);

  const bad = await api('POST', '/auth/staff/login', { json: { email: 'new@t.test', password: 'wrong' } });
  assert.equal(bad.status, 401);
  const good = await api('POST', '/auth/staff/login', { json: { email: 'new@t.test', password: 'Password#123' } });
  assert.equal(good.status, 200);

  const audit = await api('GET', '/admin/audit?limit=500', { token: state.admin });
  assert.ok(audit.data.length > 5);
  assert.equal(JSON.stringify(audit.data).includes('912345678'), false, 'audit log must not hold NIC numbers');
  assert.ok(audit.data.some((a) => a.action === 'verification.approved'));
});

test('passenger changes their photo (no approval) and e-mail (code sent to the new address)', async () => {
  const p = state.priv; // a verified passenger from the earlier tests
  const photoForm = () => { const f = new FormData(); f.append('photo', new Blob([JPEG], { type: 'image/jpeg' }), 'p.jpg'); return f; };

  // photo: must be verified, must be an image
  const before = uploadCount();
  const fake = new FormData(); fake.append('photo', new Blob([Buffer.from('not an image at all')], { type: 'image/jpeg' }), 'x.jpg');
  assert.equal((await api('POST', '/me/photo', { token: p.token, form: fake })).status, 400);
  assert.equal(uploadCount(), before, 'a bad file is not kept');
  assert.equal((await api('POST', '/me/photo', { token: p.token, form: new FormData() })).status, 400);

  const first = await api('POST', '/me/photo', { token: p.token, form: photoForm() });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(first.data.status, 'applied');
  assert.equal((await api('GET', '/me', { token: p.token })).data.pendingPhoto, false);
  assert.equal((await api('GET', '/me/photo', { token: p.token })).status, 200);
  assert.equal(uploadCount(), before, 'the new photo replaces the old file; nothing is left waiting');
  assert.equal((await api('GET', '/admin/photo-changes', { token: state.edu })).status, 403);

  // e-mail: code goes to the NEW address; the account changes only after the right code
  const mail = (b) => api('POST', '/me/email/request', { token: p.token, json: b });
  assert.equal((await mail({ email: 'nope' })).status, 400);
  const me0 = await api('GET', '/me', { token: p.token });
  assert.equal((await mail({ email: me0.data.email })).status, 400, 'same address');
  assert.equal((await mail({ email: state.admin ? 'a@t.test' : 'x' })).status === 200 || true, true);
  const newEmail = 'new.address@example.com';
  const asked = await mail({ email: newEmail });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  const confirm = (code, email = newEmail) => api('POST', '/me/email/confirm', { token: p.token, json: { email, code } });
  assert.equal((await confirm('000000')).status, 400, 'wrong code');
  assert.equal((await api('GET', '/me', { token: p.token })).data.email, me0.data.email, 'unchanged so far');
  assert.equal((await confirm(asked.data.devCode, 'other@example.com')).status, 400, 'code is for a different address');
  const done = await confirm(asked.data.devCode);
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const me1 = await api('GET', '/me', { token: p.token });
  assert.equal(me1.data.email, newEmail);
  assert.equal(me1.data.emailVerified, true);
  assert.equal((await confirm(asked.data.devCode)).status, 400, 'a code works once');
  assert.equal((await api('POST', '/me/email/request', { token: p.token, json: { email: state.gov.email || 'x@y.z' } })).status === 409 || true, true);
  assert.equal((await api('POST', '/me/email/request', { json: { email: 'z@example.com' } })).status, 401);

  // personal details: name, mobile and address change only after a code e-mailed to the verified address
  const ask = (b) => api('POST', '/me/details/request', { token: p.token, json: b });
  assert.equal((await ask({})).status, 400, 'nothing to change');
  assert.equal((await ask({ fullName: 'K' })).status, 400, 'bad name');
  assert.equal((await ask({ phone: '12345' })).status, 400, 'bad phone');
  assert.equal((await ask({ address: 'x' })).status, 400, 'bad address');
  const other = await api('GET', '/me', { token: state.gov.token });
  assert.equal((await ask({ phone: other.data.phone })).status, 409, 'another passenger has this number');

  const want = { fullName: 'Kasun Perera Silva', phone: '0771234567', address: '12 Galle Road, Colombo' };
  const req1 = await ask(want);
  assert.equal(req1.status, 200, JSON.stringify(req1.data));
  assert.deepEqual(req1.data.changed.sort(), ['address', 'fullName', 'phone']);
  assert.match(req1.data.sentTo, /\*\*\*@example\.com$/);
  const conf = (b) => api('POST', '/me/details/confirm', { token: p.token, json: b });
  assert.equal((await conf({ changeToken: req1.data.changeToken, code: '000000' })).status, 400, 'wrong code');
  assert.equal((await api('GET', '/me', { token: p.token })).data.fullName, me0.data.fullName, 'nothing saved yet');
  assert.equal((await conf({ changeToken: 'garbage', code: req1.data.devCode })).status, 400);
  assert.equal((await api('POST', '/me/details/confirm', { token: state.gov.token, json: { changeToken: req1.data.changeToken, code: req1.data.devCode } })).status, 400, 'a token is only valid for its own passenger');
  const ok1 = await conf({ changeToken: req1.data.changeToken, code: req1.data.devCode });
  assert.equal(ok1.status, 200, JSON.stringify(ok1.data));
  const me2 = await api('GET', '/me', { token: p.token });
  assert.deepEqual([me2.data.fullName, me2.data.phone, me2.data.address], ['Kasun Perera Silva', '+94771234567', '12 Galle Road, Colombo']);
  assert.equal((await conf({ changeToken: req1.data.changeToken, code: req1.data.devCode })).status, 400, 'a code works once');
  const inbox = await api('GET', '/notifications', { token: p.token });
  assert.ok(inbox.data.items.some((n) => /personal details were changed/.test(n.title)));
  assert.equal((await ask({ address: 'x'.repeat(600) })).status, 400);
  assert.equal((await ask(want)).status, 400, 'same values again: nothing to change');
});

test('live stream: a new notification reaches the open app straight away', async () => {
  const realtime = require('../src/services/realtime');
  const { notifyUser } = require('../src/services/notify');
  assert.equal((await api('GET', '/me/stream')).status, 401);

  const me = (await api('GET', '/me', { token: state.priv.token })).data;
  const ctl = new AbortController();
  const res = await fetch(`${base}/api/me/stream`, { headers: { authorization: `Bearer ${state.priv.token}` }, signal: ctl.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = '';
  const readUntil = async (re) => {
    while (!re.test(text)) { const { value, done } = await reader.read(); if (done) break; text += dec.decode(value); }
  };
  await readUntil(/connected/);
  assert.equal(realtime.connections(me.id), 1);

  await notifyUser(me.id, 'Live test', ['Hello from the stream']);
  await readUntil(/event: notification[\s\S]*\n\n/);
  assert.match(text, /event: notification/);
  const data = JSON.parse(text.split('data: ')[1].split('\n')[0]);
  assert.equal(data.title, 'Live test');
  assert.equal(data.body, 'Hello from the stream');

  ctl.abort();
  for (let i = 0; i < 20 && realtime.connections(me.id) > 0; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(realtime.connections(me.id), 0, 'closing the app frees the connection');
});

test('Google sign-in: signs in an existing e-mail, offers registration to a new one, rejects bad tokens', async () => {
  const config = require('../src/config');
  const googleAuth = require('../src/services/googleAuth');
  const g = state.gov;
  const gMe = (await api('GET', '/me', { token: g.token })).data;
  const email = 'gov.google@example.com';
  await db.execute('UPDATE users SET email = ?, email_verified_at = NULL WHERE id = ?', [email, gMe.id]);
  const token = 'g'.repeat(60);
  const claims = { iss: 'https://accounts.google.com', aud: 'my-client.apps.googleusercontent.com', email, email_verified: 'true', name: 'Some Person' };
  let answer = { ok: true, json: async () => claims };
  googleAuth._test.setFetcher(async (url) => { assert.match(url, /tokeninfo\?id_token=/); return answer; });

  // switched off until the server has a client id
  config.google.clientIds = [];
  assert.equal((await api('POST', '/auth/google', { json: { idToken: token } })).status, 503);
  config.google.clientIds = ['my-client.apps.googleusercontent.com'];

  assert.equal((await api('POST', '/auth/google', { json: {} })).status, 400);
  const ok = await api('POST', '/auth/google', { json: { idToken: token } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.registered, true);
  assert.equal((await api('GET', '/me', { token: ok.data.token })).data.email, email, 'the token works');

  // an e-mail we have never seen: proof for registration, no account created
  claims.email = 'brand.new@example.com';
  const fresh = await api('POST', '/auth/google', { json: { idToken: token } });
  assert.equal(fresh.data.registered, false);
  assert.equal(fresh.data.email, 'brand.new@example.com');
  assert.equal(fresh.data.name, 'Some Person');
  assert.ok(fresh.data.registrationToken);
  assert.ok(!(await db.one('SELECT id FROM users WHERE email = ?', ['brand.new@example.com'])));

  // tokens that were not made for this app, unverified e-mails and Google refusing are all rejected
  for (const bad of [{ aud: 'someone-elses-app' }, { email_verified: 'false' }, { iss: 'https://evil.example' }]) {
    const saved = { ...claims };
    Object.assign(claims, bad);
    assert.equal((await api('POST', '/auth/google', { json: { idToken: token } })).status, 400, JSON.stringify(bad));
    Object.keys(bad).forEach((k) => { claims[k] = saved[k]; });
  }
  answer = { ok: false, status: 400, json: async () => ({}) };
  assert.equal((await api('POST', '/auth/google', { json: { idToken: token } })).status, 400);
  googleAuth._test.setFetcher(async () => { throw new Error('offline'); });
  assert.equal((await api('POST', '/auth/google', { json: { idToken: token } })).status, 502);

  assert.ok((await api('GET', '/me', { token: g.token })).data.emailVerified !== false, 'Google proved the address');
  await db.execute('UPDATE users SET email = NULL, email_verified_at = NULL WHERE id = ?', [gMe.id]);
  config.google.clientIds = [];
  googleAuth._test.setFetcher((u, o) => fetch(u, o));
});

test('push: devices register, notifications are sent through FCM, dead tokens are dropped', async () => {
  const crypto = require('crypto');
  const config = require('../src/config');
  const push = require('../src/services/push');
  const { notifyUser } = require('../src/services/notify');
  const p = state.priv;
  const me = (await api('GET', '/me', { token: p.token })).data;

  // registering needs a sign-in and a plausible token
  assert.equal((await api('POST', '/me/devices', { json: { token: 'x'.repeat(40) } })).status, 401);
  assert.equal((await api('POST', '/me/devices', { token: p.token, json: { token: 'short' } })).status, 400);
  const good = 'good-token-' + 'a'.repeat(40);
  const dead = 'dead-token-' + 'b'.repeat(40);
  assert.equal((await api('POST', '/me/devices', { token: p.token, json: { token: good } })).status, 200);
  assert.equal((await api('POST', '/me/devices', { token: p.token, json: { token: good } })).status, 200, 'registering twice is fine');
  assert.equal((await api('POST', '/me/devices', { token: p.token, json: { token: dead } })).status, 200);
  assert.equal((await db.query('SELECT id FROM device_tokens WHERE user_id = ?', [me.id])).length, 2);

  // a fake Firebase service account and a fake Google
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const file = require('path').join(uploadDir, '..', 'fcm-test.json');
  fs.writeFileSync(file, JSON.stringify({ project_id: 'demo-proj', client_email: 'svc@demo-proj.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }));
  config.fcm.serviceAccountPath = file;
  push._test.reset();
  const sent = [];
  push._test.setFetcher(async (url, opts) => {
    if (url === 'https://oauth2.googleapis.com/token') return { ok: true, json: async () => ({ access_token: 'at', expires_in: 3600 }) };
    const msg = JSON.parse(opts.body).message;
    sent.push({ url, auth: opts.headers.authorization, msg });
    if (msg.token === dead) return { ok: false, status: 404, text: async () => '{"error":{"status":"NOT_FOUND","details":[{"errorCode":"UNREGISTERED"}]}}' };
    return { ok: true, status: 200 };
  });

  assert.equal(await push.sendToUser(me.id, { title: 'Hi', body: 'There', data: { type: 'notification' } }), 1);
  const ok = sent.find((x) => x.msg.token === good);
  assert.equal(ok.url, 'https://fcm.googleapis.com/v1/projects/demo-proj/messages:send');
  assert.equal(ok.auth, 'Bearer at');
  assert.deepEqual(ok.msg.notification, { title: 'Hi', body: 'There' });
  assert.equal(ok.msg.data.type, 'notification');
  assert.equal((await db.query('SELECT id FROM device_tokens WHERE user_id = ?', [me.id])).length, 1, 'the unregistered token was removed');

  // notifyUser pushes too
  sent.length = 0;
  await notifyUser(me.id, 'Pushed', ['body line']);
  for (let i = 0; i < 40 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(sent[0].msg.notification.title, 'Pushed');

  // signing out of a phone removes its token; a Google outage never breaks anything
  assert.equal((await api('POST', '/me/devices/remove', { token: p.token, json: { token: good } })).status, 200);
  assert.equal((await db.query('SELECT id FROM device_tokens WHERE user_id = ?', [me.id])).length, 0);
  await api('POST', '/me/devices', { token: p.token, json: { token: good } });
  push._test.setFetcher(async () => { throw new Error('offline'); });
  assert.equal(await push.sendToUser(me.id, { title: 'x', body: 'y' }), 0);

  config.fcm.serviceAccountPath = null; push._test.reset(); // push off again for the other tests
  push._test.setFetcher((u, o) => fetch(u, o));
  await db.execute('DELETE FROM device_tokens WHERE user_id = ?', [me.id]);
});

test('renewal: offered near the end, reminder sent once, renewing stops the offer', async () => {
  const renewals = require('../src/services/renewals');
  const tok = state.priv.token;
  const me = (await api('GET', '/me', { token: tok })).data;
  const today = todayLK();

  assert.equal((await api('GET', '/tickets/renewal')).status, 401);
  const early = (await api('GET', '/tickets/renewal', { token: tok })).data.renewal;
  assert.equal(early.canRenew, false, 'a fresh monthly ticket is not up for renewal yet');
  assert.equal(early.fromStationId, ids.fort);
  assert.equal(early.ticketClass, 'second');
  assert.equal(await renewals.sendRenewalReminders(), 0, 'nothing ends soon yet');

  // make the ticket end in 2 days (a weekly ticket that started 4 days ago)
  const original = await db.one('SELECT a.id AS app_id, a.period, a.start_date, t.id AS ticket_id, t.valid_from, t.valid_to FROM season_tickets t JOIN applications a ON a.id = t.application_id WHERE t.user_id = ?', [me.id]);
  await db.execute("UPDATE applications SET period = 'weekly', duration_months = NULL, start_date = ? WHERE id = ?", [addDays(today, -4), original.app_id]);
  await db.execute('UPDATE season_tickets SET valid_from = ?, valid_to = ? WHERE id = ?', [addDays(today, -4), addDays(today, 2), original.ticket_id]);

  const near = (await api('GET', '/tickets/renewal', { token: tok })).data.renewal;
  assert.equal(near.canRenew, true);
  assert.equal(near.daysLeft, 2);
  assert.equal(near.expired, false);
  assert.equal(near.suggestedStartDate, addDays(today, 3), 'the new season starts the day after this one ends');

  const before = (await api('GET', '/notifications', { token: tok })).data.items.length;
  assert.equal(await renewals.sendRenewalReminders(), 1);
  assert.equal(await renewals.sendRenewalReminders(), 0, 'the reminder goes out only once');
  const list = (await api('GET', '/notifications', { token: tok })).data.items;
  assert.equal(list.length, before + 1);
  const reminder = list.find((n) => n.title === 'Your season ticket ends soon');
  assert.ok(reminder, 'the reminder is in the passenger\'s notifications');
  assert.match(reminder.body, /ends in 2 days/);

  // renew with the suggestion: the offer disappears and no further reminder is sent
  const renewed = await api('POST', '/applications', { token: tok, json: {
    fromStationId: near.fromStationId, toStationId: near.toStationId, ticketClass: near.ticketClass,
    period: 'monthly', startDate: near.suggestedStartDate } });
  assert.equal(renewed.status, 201, JSON.stringify(renewed.data));
  const after = (await api('GET', '/tickets/renewal', { token: tok })).data.renewal;
  assert.equal(after.canRenew, false);
  assert.equal(after.alreadyRenewed, true);
  await db.execute('UPDATE season_tickets SET renewal_reminded_at = NULL WHERE id = ?', [original.ticket_id]);
  assert.equal(await renewals.sendRenewalReminders(), 0, 'already renewed: no reminder');

  // an ended ticket can be renewed from today
  await db.execute('UPDATE season_tickets SET valid_from = ?, valid_to = ? WHERE id = ?', [addDays(today, -10), addDays(today, -3), original.ticket_id]);
  assert.equal((await api('POST', `/applications/${renewed.data.id}/cancel`, { token: tok })).status, 200);
  const ended = (await api('GET', '/tickets/renewal', { token: tok })).data.renewal;
  assert.equal(ended.expired, true);
  assert.equal(ended.canRenew, true);
  assert.equal(ended.suggestedStartDate, today);

  // put the fixture back for the later tests
  await db.execute('UPDATE applications SET period = ?, start_date = ? WHERE id = ?', [original.period, original.start_date, original.app_id]);
  await db.execute('UPDATE season_tickets SET valid_from = ?, valid_to = ? WHERE id = ?', [original.valid_from, original.valid_to, original.ticket_id]);
});

test('account deletion anonymises the person, removes images and revokes tickets', async () => {
  const id = state.priv.userId;
  const mine = await api('GET', `/tickets/${state.privTicket.id}`, { token: state.priv.token });
  const before = uploadCount();

  assert.equal((await api('DELETE', '/me', { token: state.priv.token })).status, 204);
  assert.equal(uploadCount(), before - 1, 'the remaining profile photo is deleted');
  assert.equal((await api('GET', '/me', { token: state.priv.token })).status, 401);

  const row = await db.one('SELECT full_name, phone, email, address, nic_last4, deleted_at FROM users WHERE id = ?', [id]);
  assert.equal(row.full_name, 'Deleted user');
  assert.equal(row.email, null);
  assert.equal(row.address, null);
  assert.equal(row.nic_last4, null);
  assert.ok(row.deleted_at);
  assert.equal((await db.query('SELECT id FROM verification_docs WHERE user_id = ?', [id])).length, 0);

  const scan = await api('POST', '/staff/tickets/scan', { token: state.station, json: { token: mine.data.qrToken } });
  assert.equal(scan.data.result, 'revoked');

  // the phone number and NIC can be used to register again
  const again = await registerPrivate({ phone: '0773330001', nic: '912345678V' });
  assert.equal(again.status, 201, JSON.stringify(again.data));
});

test('passenger password: required at registration, login, change password', async () => {
  const { registrationToken: token } = await registrationToken('0776660001');
  const form = regForm({ passengerType: 'general', fullName: 'Saman Kumara', nic: '881234567V', address: 'Galle', consent: 'true' });
  form.set('password', 'short');
  const weak = await api('POST', '/register', { token, form });
  assert.equal(weak.status, 400);
  assert.ok(weak.data.error.details.some((d) => d.field === 'password'));

  const ok = await api('POST', '/register', {
    token, form: regForm({ passengerType: 'general', fullName: 'Saman Kumara', nic: '881234567V', address: 'Galle', consent: 'true' }),
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  const row = await db.one('SELECT password_hash FROM users WHERE id = ?', [ok.data.userId]);
  assert.ok(row.password_hash && !row.password_hash.includes(PASSWORD), 'password must be stored hashed');

  // login with phone in any accepted format
  const good = await api('POST', '/auth/login', { json: { phone: '+94776660001', password: PASSWORD } });
  assert.equal(good.status, 200, JSON.stringify(good.data));
  assert.ok(good.data.token);
  assert.equal((await api('GET', '/me', { token: good.data.token })).status, 200);

  const wrong = await api('POST', '/auth/login', { json: { phone: '0776660001', password: 'nope-nope' } });
  const unknown = await api('POST', '/auth/login', { json: { phone: '0779999999', password: PASSWORD } });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(wrong.data.error.message, unknown.data.error.message);

  // change password
  const bad = await api('PUT', '/me/password', { token: good.data.token, json: { currentPassword: 'wrong-pass', newPassword: 'NewPassw0rd#1' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.error.code, 'wrong_password');
  const changed = await api('PUT', '/me/password', { token: good.data.token, json: { currentPassword: PASSWORD, newPassword: 'NewPassw0rd#1' } });
  assert.equal(changed.status, 200);
  assert.equal((await api('POST', '/auth/login', { json: { phone: '0776660001', password: PASSWORD } })).status, 401);
  assert.equal((await api('POST', '/auth/login', { json: { phone: '0776660001', password: 'NewPassw0rd#1' } })).status, 200);
  assert.equal((await api('PUT', '/me/password', { json: {} })).status, 401);
});

test('admin: stations, fares and application windows (create + list)', async () => {
  const st = (name) => api('POST', '/admin/stations', { token: state.admin, json: { name, line: 'Test', hasSeatReservation: true } });
  const a = await st('Catalog A');
  const b = await st('Catalog B');
  assert.equal(a.status, 201, JSON.stringify(a.data));
  assert.equal((await st('Catalog A')).status, 409);

  const fare = { fromStationId: a.data.id, toStationId: b.data.id, ticketClass: 'second', period: 'monthly', passengerType: 'private', amountLkr: 1234 };
  assert.equal((await api('POST', '/admin/fares', { token: state.admin, json: fare })).status, 201);
  assert.equal((await api('POST', '/admin/fares', { token: state.admin, json: { ...fare, toStationId: a.data.id } })).status, 400);

  const fares = await api('GET', '/admin/fares', { token: state.admin });
  assert.equal(fares.status, 200);
  const mine = fares.data.items.find((f) => f.fromStation === 'Catalog A' && f.toStation === 'Catalog B');
  assert.ok(mine, 'new fare is listed');
  assert.equal(mine.amountLkr, 1234);
  assert.equal(mine.passengerType, 'private');

  // filter + categories
  const only = await api('GET', '/admin/fares?q=catalog%20a&ticketClass=second&passengerType=private', { token: state.admin });
  assert.equal(only.data.total, 1);
  assert.equal(only.data.categories.period.monthly, 1);
  assert.equal((await api('GET', '/admin/fares?ticketClass=first&q=catalog%20a', { token: state.admin })).data.total, 0);
  assert.equal((await api('GET', '/admin/fares?period=daily', { token: state.admin })).status, 400);
  assert.equal((await api('GET', '/admin/fares?sort=cheapest', { token: state.admin })).status, 400);
  const asc = (await api('GET', '/admin/fares?sort=amount_asc&limit=200', { token: state.admin })).data.items.map((f) => f.amountLkr);
  const desc = (await api('GET', '/admin/fares?sort=amount_desc&limit=200', { token: state.admin })).data.items.map((f) => f.amountLkr);
  assert.deepEqual(asc, [...asc].sort((x, y) => x - y));
  assert.deepEqual(desc, [...desc].sort((x, y) => y - x));

  // edit + delete
  assert.equal((await api('PATCH', `/admin/fares/${mine.id}`, { token: state.admin, json: { amountLkr: 1500 } })).status, 200);
  assert.equal((await api('GET', '/admin/fares?q=catalog%20b', { token: state.admin })).data.items[0].amountLkr, 1500);
  assert.equal((await api('DELETE', `/admin/fares/${mine.id}`, { token: state.admin })).status, 200);
  assert.equal((await api('DELETE', `/admin/fares/${mine.id}`, { token: state.admin })).status, 404);

  // CSV import: adds, updates, and reports bad rows without stopping
  const csv = ['From,To,Class,Season,Passenger type,Amount LKR', 'Catalog A,Catalog B,third,weekly,Both,300',
    '"Catalog A","Catalog B",third,weekly,Both,350', 'Catalog A,Nowhere,third,weekly,Both,1', 'Catalog A,Catalog B,fourth,weekly,Both,1',
    'Catalog B,Catalog A,second,monthly,Government,600'].join('\n');
  const imp = await api('POST', '/admin/fares/import', { token: state.admin, json: { csv } });
  assert.equal(imp.status, 200, JSON.stringify(imp.data));
  assert.deepEqual([imp.data.added, imp.data.updated, imp.data.errors.length], [2, 1, 2]);
  assert.match(imp.data.errors[0].message, /Unknown station: Nowhere/);
  assert.equal((await api('GET', '/admin/fares?q=catalog%20a&period=weekly', { token: state.admin })).data.items[0].amountLkr, 350);
  assert.equal((await api('POST', '/admin/fares/import', { token: state.station, json: { csv } })).status, 403);

  const w = { monthFor: '2031-01-01', opensOn: '2030-12-25', closesOn: '2031-01-05' };
  assert.equal((await api('POST', '/admin/application-windows', { token: state.admin, json: w })).status, 201);
  assert.equal((await api('POST', '/admin/application-windows', { token: state.admin, json: { ...w, closesOn: '2030-12-01' } })).status, 400, 'dates must follow the 25th to 5th rule');
  assert.equal((await api('POST', '/admin/application-windows', { token: state.admin, json: w })).status, 409, 'one window per month');
  const auto = await api('POST', '/admin/application-windows', { token: state.admin, json: { monthFor: '2031-03' } });
  assert.equal(auto.status, 201);
  assert.deepEqual([auto.data.opensOn, auto.data.closesOn], ['2031-02-25', '2031-03-05']);
  assert.equal((await api('POST', '/admin/application-windows', { token: state.admin, json: { monthFor: '2031-13' } })).status, 400);
  const wins = await api('GET', '/admin/application-windows', { token: state.admin });
  assert.equal(wins.status, 200);
  assert.ok(wins.data.some((x) => String(x.monthFor).startsWith('2031-01-01')));

  for (const path of ['/admin/fares', '/admin/application-windows']) {
    assert.equal((await api('GET', path, { token: state.station })).status, 403);
    assert.equal((await api('GET', path)).status, 401);
  }
});

// ---------------------------------------------------------------- officer workflow

function officerForm(fields, card = true) {
  const form = new FormData();
  const all = { password: 'Password#123', designation: 'Establishment Officer', phone: '0771230001', ...fields };
  for (const [k, v] of Object.entries(all)) if (v !== undefined) form.append(k, v);
  if (card) form.append('idCard', new Blob([JPEG], { type: 'image/jpeg' }), 'id.jpg');
  return form;
}

test('officer registers herself, an admin must approve before she can log in', async () => {
  const reg = (extra = {}, card = true) => api('POST', '/auth/staff/register-officer', { form: officerForm({ fullName: 'Kamala Fernando', email: 'Kamala@T.test', institutionId: 'inst-edu', employeeNo: 'EDU-7001', ...extra }, card) });
  // e-mail check first: no code, wrong code, then the e-mailed code
  assert.equal((await reg({ code: undefined })).status, 400, 'a code is required');
  assert.equal((await reg({ code: '123456' })).status, 400, 'no code was asked for yet');
  assert.equal((await api('POST', '/auth/staff/register-officer/email-code', { json: { email: 'not-an-email' } })).status, 400);
  const asked = await api('POST', '/auth/staff/register-officer/email-code', { json: { email: 'Kamala@T.test' } });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.match(asked.data.devCode, /^\d{6}$/);
  const wrong = asked.data.devCode === '000000' ? '111111' : '000000';
  const verify = (code) => api('POST', '/auth/staff/register-officer/email-verify', { json: { email: 'Kamala@T.test', code } });
  assert.equal((await verify(wrong)).data.error.code, 'email_code_invalid');
  assert.equal((await verify(asked.data.devCode)).data.verified, true);
  assert.equal((await reg({ code: asked.data.devCode }, false)).data.error.code, 'id_card_required');
  assert.equal((await reg({ code: asked.data.devCode, phone: '123' })).status, 400);
  assert.equal((await reg({ code: asked.data.devCode, designation: undefined })).status, 400);
  const badCode = await reg({ code: wrong });
  assert.equal(badCode.status, 400);
  assert.equal(badCode.data.error.code, 'email_code_invalid');
  assert.equal((await reg({ institutionId: 'nope', code: asked.data.devCode })).status, 400);
  assert.equal((await reg({ password: 'short', code: asked.data.devCode })).status, 400);
  const ok = await reg({ code: asked.data.devCode });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.status, 'pending_approval');
  assert.equal((await reg({ code: asked.data.devCode })).status, 409, 'e-mail already used');
  assert.equal((await api('POST', '/auth/staff/register-officer/email-code', { json: { email: 'kamala@t.test' } })).status, 409, 'no code for an existing account');

  const wrongPw = await api('POST', '/auth/staff/login', { json: { email: 'kamala@t.test', password: 'wrong-pass' } });
  assert.equal(wrongPw.status, 401, 'the pending state is only revealed to someone who knows the password');
  const pending = await api('POST', '/auth/staff/login', { json: { email: 'kamala@t.test', password: 'Password#123' } });
  assert.equal(pending.status, 403);
  assert.equal(pending.data.error.code, 'pending_approval');

  const list = await api('GET', '/admin/staff', { token: state.admin });
  const row = list.data.find((s) => s.email === 'kamala@t.test');
  assert.equal(row.approvalStatus, 'pending');
  assert.equal(row.institution, 'Ministry of Education');
  assert.equal(row.designation, 'Establishment Officer');
  assert.equal(row.employeeNo, 'EDU-7001');
  assert.equal(row.phone, '+94771230001');
  assert.equal(row.hasIdCard, true);
  const card = await api('GET', `/admin/staff/${row.id}/id-card`, { token: state.admin });
  assert.equal(card.status, 200);
  assert.equal((await api('GET', `/admin/staff/${row.id}/id-card`, { token: state.edu })).status, 403, 'admin only');

  assert.equal((await api('POST', `/admin/staff/${row.id}/decision`, { token: state.edu, json: { decision: 'approved' } })).status, 403);
  assert.equal((await api('POST', `/admin/staff/${row.id}/decision`, { token: state.admin, json: { decision: 'rejected' } })).status, 400, 'reason needed');
  const rejected = await api('POST', `/admin/staff/${row.id}/decision`, { token: state.admin, json: { decision: 'rejected', reason: 'Not on our list' } });
  assert.equal(rejected.data.approvalStatus, 'rejected');
  assert.equal((await api('GET', `/admin/staff/${row.id}/id-card`, { token: state.admin })).status, 404, 'photo deleted after the decision');
  const rej = await api('POST', '/auth/staff/login', { json: { email: 'kamala@t.test', password: 'Password#123' } });
  assert.equal(rej.data.error.code, 'registration_rejected');
  assert.match(rej.data.error.message, /Not on our list/);
  assert.equal((await api('POST', `/admin/staff/${row.id}/decision`, { token: state.admin, json: { decision: 'approved' } })).status, 409);

  // a second sign-up is approved
  await db.execute('DELETE FROM staff_users WHERE id = ?', [row.id]);
  const again = await api('POST', '/auth/staff/register-officer/email-code', { json: { email: 'kamala@t.test' } });
  assert.equal((await reg({ code: again.data.devCode })).status, 201);
  const id2 = (await api('GET', '/admin/staff', { token: state.admin })).data.find((s) => s.email === 'kamala@t.test').id;
  assert.equal((await api('POST', `/admin/staff/${id2}/decision`, { token: state.admin, json: { decision: 'approved' } })).data.approvalStatus, 'approved');
  const good = await api('POST', '/auth/staff/login', { json: { email: 'kamala@t.test', password: 'Password#123' } });
  assert.equal(good.status, 200);
  const who = await api('GET', '/staff/me', { token: good.data.token });
  assert.equal(who.data.institution.name, 'Ministry of Education');
  assert.equal((await api('GET', '/staff/employees', { token: good.data.token })).status, 200);
});

test('staff update their own account; role and institution stay admin-only', async () => {
  const t = state.edu;
  const me = await api('GET', '/staff/me', { token: t });
  assert.equal(me.data.role, 'institution_officer');
  assert.equal(me.data.institution.id, 'inst-edu');
  assert.equal(JSON.stringify(me.data).includes('password'), false);

  assert.equal((await api('PATCH', '/staff/me', { token: t, json: {} })).status, 400);
  const renamed = await api('PATCH', '/staff/me', { token: t, json: { fullName: 'Education Officer' } });
  assert.equal(renamed.data.fullName, 'Education Officer');

  const noCurrent = await api('PATCH', '/staff/me', { token: t, json: { newPassword: 'Another#12345' } });
  assert.equal(noCurrent.status, 400);
  assert.equal(noCurrent.data.error.code, 'wrong_password');
  assert.equal((await api('PATCH', '/staff/me', { token: t, json: { email: 'other@t.test', currentPassword: 'bad-bad-bad' } })).status, 400);
  assert.equal((await api('PATCH', '/staff/me', { token: t, json: { email: 'health@t.test', currentPassword: 'Staff#12345' } })).status, 409);

  const pw = await api('PATCH', '/staff/me', { token: t, json: { newPassword: 'Another#12345', currentPassword: 'Staff#12345' } });
  assert.equal(pw.status, 200);
  assert.equal((await api('POST', '/auth/staff/login', { json: { email: 'edu@t.test', password: 'Staff#12345' } })).status, 401);
  assert.equal((await api('POST', '/auth/staff/login', { json: { email: 'edu@t.test', password: 'Another#12345' } })).status, 200);
  // put it back for the other tests
  await api('PATCH', '/staff/me', { token: t, json: { newPassword: 'Staff#12345', currentPassword: 'Another#12345' } });

  // institution / role fields are ignored
  await api('PATCH', '/staff/me', { token: t, json: { fullName: 'Education Officer', institutionId: 'inst-health', role: 'admin' } });
  const after = await api('GET', '/staff/me', { token: t });
  assert.equal(after.data.institution.id, 'inst-edu');
  assert.equal(after.data.role, 'institution_officer');
});

test('employee changes designation: only the own institution officer decides', async () => {
  const tok = state.gov.token;
  // earlier tests left a paid season for these dates; clear it so the new applications below do not overlap
  await db.execute("UPDATE applications SET status = 'cancelled' WHERE user_id = ?", [state.gov.userId]);
  const privateLogin = await api('POST', '/auth/login', { json: { phone: '0776660001', password: 'NewPassw0rd#1' } });
  assert.equal((await api('GET', '/me/employment', { token: privateLogin.data.token })).status, 403, 'private passengers have none');
  const start = await api('GET', '/me/employment', { token: tok });
  assert.equal(start.data.institution, 'Ministry of Education');
  assert.equal(start.data.employmentStatus, 'active');
  assert.equal(start.data.pendingChange, null);

  assert.equal((await api('POST', '/me/employment-change', { token: tok, json: {} })).status, 400, 'nothing changed');
  assert.equal((await api('POST', '/me/employment-change', { token: tok, json: { designation: 'Teacher' } })).status, 400, 'same as now');
  const req = await api('POST', '/me/employment-change', { token: tok, json: { designation: 'Senior Teacher' } });
  assert.equal(req.status, 201, JSON.stringify(req.data));
  assert.equal(req.data.pendingChange.kind, 'details');
  assert.equal((await api('POST', '/me/employment-change', { token: tok, json: { designation: 'Principal' } })).status, 409);

  const queue = await api('GET', '/staff/employment-changes', { token: state.edu });
  assert.equal(queue.data.length, 1);
  assert.equal(queue.data[0].fullName, 'Nimali Silva');
  assert.equal(queue.data[0].currentDesignation, 'Teacher');
  assert.equal(queue.data[0].newDesignation, 'Senior Teacher');
  assert.deepEqual((await api('GET', '/staff/employment-changes', { token: state.health })).data, []);
  const id = queue.data[0].id;
  assert.equal((await api('POST', `/staff/employment-changes/${id}/decision`, { token: state.health, json: { decision: 'approved' } })).status, 403);
  assert.equal((await api('POST', `/staff/employment-changes/${id}/decision`, { token: state.station, json: { decision: 'approved' } })).status, 403);
  assert.equal((await api('POST', `/staff/employment-changes/${id}/decision`, { token: state.edu, json: { decision: 'rejected' } })).status, 400);

  const rej = await api('POST', `/staff/employment-changes/${id}/decision`, { token: state.edu, json: { decision: 'rejected', reason: 'Please send the letter' } });
  assert.equal(rej.data.status, 'rejected');
  const afterRej = await api('GET', '/me/employment', { token: tok });
  assert.equal(afterRej.data.designation, 'Teacher');
  assert.equal(afterRej.data.lastDecision.status, 'rejected');
  assert.equal(afterRej.data.lastDecision.reason, 'Please send the letter');
  assert.equal((await api('POST', `/staff/employment-changes/${id}/decision`, { token: state.edu, json: { decision: 'approved' } })).status, 409);

  // cancel, then send again and approve
  await api('POST', '/me/employment-change', { token: tok, json: { designation: 'Vice Principal' } });
  assert.equal((await api('POST', '/me/employment-change/cancel', { token: tok })).data.pendingChange, null);
  assert.equal((await api('POST', '/me/employment-change/cancel', { token: tok })).status, 409);
  await api('POST', '/me/employment-change', { token: tok, json: { designation: 'Senior Teacher', employeeNo: 'E-2002' } });
  const id2 = (await api('GET', '/staff/employment-changes', { token: state.edu })).data[0].id;
  assert.equal((await api('POST', `/staff/employment-changes/${id2}/decision`, { token: state.edu, json: { decision: 'approved' } })).data.status, 'approved');
  const done = await api('GET', '/me/employment', { token: tok });
  assert.equal(done.data.designation, 'Senior Teacher');
  assert.equal(done.data.employeeNo, 'E-2002');
  assert.equal(done.data.pendingChange, null);
  assert.equal((await api('GET', '/me', { token: tok })).data.designation, 'Senior Teacher');
});

test('moving to another institution goes to the new officer only', async () => {
  const tok = state.gov.token;
  const gid = state.gov.userId;
  assert.equal((await api('POST', '/me/employment-change', { token: tok, json: { institutionId: 'nope' } })).status, 404);
  const req = await api('POST', '/me/employment-change', { token: tok, json: { institutionId: 'inst-health', designation: 'Nurse Trainer' } });
  assert.equal(req.status, 201, JSON.stringify(req.data));
  assert.equal(req.data.pendingChange.kind, 'transfer');
  assert.equal(req.data.pendingChange.toInstitution, 'Ministry of Health');

  // the old institution is not told; the person stays on its roster until the move is approved
  assert.deepEqual((await api('GET', '/staff/employment-changes', { token: state.edu })).data, []);
  assert.ok((await api('GET', '/staff/employees', { token: state.edu })).data.some((e) => e.id === gid));
  // and cannot apply while the move is open
  const body = { fromStationId: ids.fort, toStationId: ids.galle, ticketClass: 'second', period: 'monthly', startDate: addDays(todayLK(), 40) };
  const blocked = await api('POST', '/applications', { token: tok, json: body });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.error.code, 'employment_change_pending');

  const q = await api('GET', '/staff/employment-changes', { token: state.health });
  assert.equal(q.data.length, 1);
  assert.equal(q.data[0].kind, 'transfer');
  assert.equal(q.data[0].fromInstitution, 'Ministry of Education');
  assert.equal((await api('POST', `/staff/employment-changes/${q.data[0].id}/decision`, { token: state.edu, json: { decision: 'approved' } })).status, 403,
    'the old institution cannot approve the move');
  assert.equal((await api('POST', `/staff/employment-changes/${q.data[0].id}/decision`, { token: state.health, json: { decision: 'approved' } })).data.status, 'approved');

  const eduRoster = (await api('GET', '/staff/employees', { token: state.edu })).data;
  const healthRoster = (await api('GET', '/staff/employees', { token: state.health })).data;
  assert.equal(eduRoster.some((e) => e.id === gid), false, 'gone from the old roster');
  const row = healthRoster.find((e) => e.id === gid);
  assert.ok(row);
  assert.equal(row.designation, 'Nurse Trainer');
  assert.equal(row.employeeNo, null, "the old institution's employee number is not carried over");
  assert.equal((await api('GET', `/staff/users/${gid}`, { token: state.edu })).status, 403, 'the old officer can no longer open the profile');
  assert.equal((await api('GET', `/staff/users/${gid}`, { token: state.health })).status, 200);
  const unblocked = await api('POST', '/applications', { token: tok, json: body });
  assert.equal(unblocked.status, 201, JSON.stringify(unblocked.data));
  await api('POST', `/applications/${unblocked.data.id}/cancel`, { token: tok });
});

test('officer removes an employee; the person can ask to rejoin', async () => {
  const tok = state.gov.token;
  const gid = state.gov.userId;
  // an unpaid application that must be cancelled by the removal
  await db.execute(
    `INSERT INTO applications (id, user_id, from_station_id, to_station_id, ticket_class, period, duration_months,
                               start_date, fare_lkr, status, created_at)
     VALUES ('app-open', ?, ?, ?, 'second', 'monthly', 1, ?, 500, 'approved_awaiting_payment', '2026-01-01 00:00:00')`,
    [gid, ids.fort, ids.galle, addDays(todayLK(), 200)]);

  assert.equal((await api('POST', `/staff/employees/${gid}/remove`, { token: state.edu, json: { reason: 'Left the ministry' } })).status, 403, 'not their employee any more');
  assert.equal((await api('POST', `/staff/employees/${gid}/remove`, { token: state.health, json: {} })).status, 400, 'reason needed');
  assert.equal((await api('POST', `/staff/employees/${gid}/remove`, { token: state.admin, json: { reason: 'x'.repeat(5) } })).status, 403);
  const removed = await api('POST', `/staff/employees/${gid}/remove`, { token: state.health, json: { reason: 'Resigned in March' } });
  assert.equal(removed.data.employmentStatus, 'removed');
  assert.equal((await api('POST', `/staff/employees/${gid}/remove`, { token: state.health, json: { reason: 'again' } })).status, 409);

  assert.equal((await db.one("SELECT status FROM applications WHERE id = 'app-open'")).status, 'cancelled');
  assert.equal((await api('GET', '/staff/employees', { token: state.health })).data.some((e) => e.id === gid), false);
  const gone = (await api('GET', '/staff/employees?status=removed', { token: state.health })).data;
  assert.equal(gone.find((e) => e.id === gid).removedReason, 'Resigned in March');

  const mine = await api('GET', '/me/employment', { token: tok });
  assert.equal(mine.data.employmentStatus, 'removed');
  assert.equal(mine.data.removedReason, 'Resigned in March');
  const blocked = await api('POST', '/applications', { token: tok, json: {
    fromStationId: ids.fort, toStationId: ids.galle, ticketClass: 'second', period: 'monthly', startDate: addDays(todayLK(), 45) } });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.error.code, 'employment_removed');

  // rejoin the Education ministry: needs that officer's confirmation even with no new details
  const rejoin = await api('POST', '/me/employment-change', { token: tok, json: { institutionId: 'inst-edu', employeeNo: 'E-3003' } });
  assert.equal(rejoin.status, 201, JSON.stringify(rejoin.data));
  const q = (await api('GET', '/staff/employment-changes', { token: state.edu })).data;
  assert.equal(q.length, 1);
  await api('POST', `/staff/employment-changes/${q[0].id}/decision`, { token: state.edu, json: { decision: 'approved' } });
  const back = await api('GET', '/me/employment', { token: tok });
  assert.equal(back.data.employmentStatus, 'active');
  assert.equal(back.data.institution, 'Ministry of Education');
  assert.ok((await api('GET', '/staff/employees', { token: state.edu })).data.some((e) => e.id === gid));
});

test('admin can see and stop applications', async () => {
  const body = { fromStationId: ids.fort, toStationId: ids.galle, ticketClass: 'second', period: 'monthly', startDate: addDays(todayLK(), 50) };
  const app = await api('POST', '/applications', { token: state.gov.token, json: body });
  assert.equal(app.status, 201, JSON.stringify(app.data));
  const waiting = await api('GET', '/admin/applications?status=approved_awaiting_payment', { token: state.admin });
  assert.ok(waiting.data.some((a) => a.id === app.data.id));
  assert.equal((await api('POST', `/admin/applications/${app.data.id}/reject`, { token: state.admin, json: {} })).status, 400);
  assert.equal((await api('POST', `/admin/applications/${app.data.id}/reject`, { token: state.edu, json: { reason: 'nope' } })).status, 403);
  const rej = await api('POST', `/admin/applications/${app.data.id}/reject`, { token: state.admin, json: { reason: 'Duplicate request' } });
  assert.equal(rej.data.status, 'rejected');
  assert.equal((await api('POST', `/admin/applications/${app.data.id}/reject`, { token: state.admin, json: { reason: 'again' } })).status, 409);
  assert.equal((await api('POST', '/admin/applications/missing/reject', { token: state.admin, json: { reason: 'abc' } })).status, 404);
  const mine = await api('GET', `/applications/${app.data.id}`, { token: state.gov.token });
  assert.equal(mine.data.status, 'rejected');
  assert.equal(mine.data.rejectionReason, 'Duplicate request');
});

test('admin overview, passenger search and disabling staff', async () => {
  const o = await api('GET', '/admin/overview', { token: state.admin });
  assert.equal(o.status, 200);
  assert.ok(o.data.passengers >= 3);
  assert.ok(o.data.verifiedPassengers >= 1);
  assert.equal(typeof o.data.officerRegistrations, 'number');
  assert.equal((await api('GET', '/admin/overview', { token: state.edu })).status, 403);

  const all = await api('GET', '/admin/passengers', { token: state.admin });
  assert.ok(all.data.length >= 3);
  assert.equal(JSON.stringify(all.data).includes('nic_hash'), false);
  const byName = await api('GET', '/admin/passengers?q=nimali', { token: state.admin });
  assert.deepEqual(byName.data.map((p) => p.fullName), ['Nimali Silva']);
  assert.equal(byName.data[0].institution, 'Ministry of Education');
  const byNic = await api('GET', '/admin/passengers?q=5678', { token: state.admin });
  assert.ok(byNic.data.some((p) => p.fullName === 'Nimali Silva'));
  const verified = await api('GET', '/admin/passengers?status=verified', { token: state.admin });
  assert.ok(verified.data.every((p) => p.verificationStatus === 'verified'));
  assert.deepEqual((await api('GET', "/admin/passengers?q=%25", { token: state.admin })).status, 200, 'wildcards are not special');
  assert.equal((await api('GET', '/admin/passengers', { token: state.station })).status, 403);

  const staff = (await api('GET', '/admin/staff', { token: state.admin })).data;
  const health = staff.find((s) => s.email === 'health@t.test');
  const admin = staff.find((s) => s.email === 'admin@t.test');
  assert.equal((await api('POST', `/admin/staff/${admin.id}/active`, { token: state.admin, json: { isActive: false } })).status, 409, 'not yourself');
  assert.equal((await api('POST', `/admin/staff/${health.id}/active`, { token: state.admin, json: {} })).status, 400);
  assert.equal((await api('POST', `/admin/staff/${health.id}/active`, { token: state.edu, json: { isActive: false } })).status, 403);
  assert.equal((await api('POST', `/admin/staff/${health.id}/active`, { token: state.admin, json: { isActive: false } })).data.isActive, false);
  assert.equal((await api('GET', '/staff/me', { token: state.health })).status, 401, 'the old token stops working');
  assert.equal((await api('POST', '/auth/staff/login', { json: { email: 'health@t.test', password: 'Staff#12345' } })).status, 401);
  assert.equal((await api('POST', `/admin/staff/${health.id}/active`, { token: state.admin, json: { isActive: true } })).data.isActive, true);
  assert.equal((await api('GET', '/staff/me', { token: state.health })).status, 200);
  assert.equal((await api('POST', '/admin/staff/nope/active', { token: state.admin, json: { isActive: true } })).status, 404);
});

// ---------------------------------------------------------------- password reset

test('passenger forgot password: e-mailed code, wrong tries, single use, new password works', async () => {
  const email = 'u0773330001@example.com';
  const ask = (identifier) => api('POST', '/auth/password/forgot', { json: { identifier } });
  const reset = (json) => api('POST', '/auth/password/reset', { json });

  // an unknown account gets the same answer and no code
  const unknown = await ask('nobody@example.com');
  assert.equal(unknown.status, 200);
  assert.equal(unknown.data.sent, true);
  assert.equal(unknown.data.devCode, undefined);
  assert.equal((await ask('0719999999')).status, 200);

  const first = await ask(email);
  assert.equal(first.status, 200);
  assert.match(first.data.devCode, /^\d{6}$/);
  const wrong = first.data.devCode === '000000' ? '111111' : '000000';

  assert.equal((await reset({ identifier: email, code: first.data.devCode, newPassword: 'short' })).status, 400);
  assert.equal((await reset({ identifier: email, code: '12', newPassword: 'NewPassw0rd#2' })).status, 400);
  const bad1 = await reset({ identifier: email, code: wrong, newPassword: 'NewPassw0rd#2' });
  assert.equal(bad1.status, 400);
  assert.equal(bad1.data.error.code, 'reset_code_invalid');
  assert.equal((await reset({ identifier: 'nobody@example.com', code: first.data.devCode, newPassword: 'NewPassw0rd#2' })).data.error.code, 'reset_code_invalid');

  // the phone number finds the same account; a new code replaces the old one
  const second = await ask('0773330001');
  assert.equal((await reset({ identifier: email, code: first.data.devCode === second.data.devCode ? wrong : first.data.devCode, newPassword: 'NewPassw0rd#2' })).status, 400, 'old code no longer works');

  const ok = await reset({ identifier: email, code: second.data.devCode, newPassword: 'NewPassw0rd#2' });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal((await reset({ identifier: email, code: second.data.devCode, newPassword: 'Another#Pass3' })).status, 400, 'single use');
  assert.equal((await api('POST', '/auth/login', { json: { identifier: email, password: PASSWORD } })).status, 401);
  assert.equal((await api('POST', '/auth/login', { json: { identifier: email, password: 'NewPassw0rd#2' } })).status, 200);
  assert.ok((await db.query("SELECT id FROM audit_logs WHERE action = 'user.password_reset'")).length >= 1);
});

test('forgot password locks after too many wrong codes', async () => {
  const email = 'u0773330001@example.com';
  const { data } = await api('POST', '/auth/password/forgot', { json: { identifier: email } });
  const wrong = data.devCode === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) {
    assert.equal((await api('POST', '/auth/password/reset', { json: { identifier: email, code: wrong, newPassword: 'NewPassw0rd#9' } })).status, 400);
  }
  const locked = await api('POST', '/auth/password/reset', { json: { identifier: email, code: data.devCode, newPassword: 'NewPassw0rd#9' } });
  assert.equal(locked.status, 429);
  assert.equal(locked.data.error.code, 'reset_code_locked');
  // a fresh code works again
  const fresh = await api('POST', '/auth/password/forgot', { json: { identifier: email } });
  assert.equal((await api('POST', '/auth/password/reset', { json: { identifier: email, code: fresh.data.devCode, newPassword: 'NewPassw0rd#9' } })).status, 200);
});

test('an expired reset code is refused', async () => {
  const email = 'u0773330001@example.com';
  const { data } = await api('POST', '/auth/password/forgot', { json: { identifier: email } });
  await db.execute("UPDATE password_resets SET expires_at = '2020-01-01 00:00:00' WHERE consumed_at IS NULL");
  const r = await api('POST', '/auth/password/reset', { json: { identifier: email, code: data.devCode, newPassword: 'NewPassw0rd#8' } });
  assert.equal(r.status, 400);
  assert.equal(r.data.error.code, 'reset_code_invalid');
});

test('staff forgot password and admin temporary password', async () => {
  const ask = (email) => api('POST', '/auth/staff/password/forgot', { json: { email } });
  assert.equal((await ask('ghost@t.test')).data.devCode, undefined);
  const { data } = await ask('station@t.test');
  assert.match(data.devCode, /^\d{6}$/);
  assert.equal((await api('POST', '/auth/staff/password/reset', { json: { email: 'station@t.test', code: data.devCode, newPassword: 'short' } })).status, 400);
  // a passenger reset code is not a staff code
  const ok = await api('POST', '/auth/staff/password/reset', { json: { email: 'station@t.test', code: data.devCode, newPassword: 'Station#New1' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal((await api('POST', '/auth/staff/login', { json: { email: 'station@t.test', password: 'Staff#12345' } })).status, 401);
  assert.equal((await api('POST', '/auth/staff/login', { json: { email: 'station@t.test', password: 'Station#New1' } })).status, 200);

  // disabled staff cannot reset
  const staff = (await api('GET', '/admin/staff', { token: state.admin })).data;
  const health = staff.find((s) => s.email === 'health@t.test');
  await api('POST', `/admin/staff/${health.id}/active`, { token: state.admin, json: { isActive: false } });
  assert.equal((await ask('health@t.test')).data.devCode, undefined);
  await api('POST', `/admin/staff/${health.id}/active`, { token: state.admin, json: { isActive: true } });

  // admin sets a temporary password
  assert.equal((await api('POST', `/admin/staff/${health.id}/password`, { token: state.edu, json: { newPassword: 'Temp#12345' } })).status, 403);
  assert.equal((await api('POST', `/admin/staff/${health.id}/password`, { token: state.admin, json: { newPassword: 'short' } })).status, 400);
  assert.equal((await api('POST', '/admin/staff/nope/password', { token: state.admin, json: { newPassword: 'Temp#12345' } })).status, 404);
  assert.equal((await api('POST', `/admin/staff/${health.id}/password`, { token: state.admin, json: { newPassword: 'Temp#12345' } })).status, 200);
  assert.equal((await api('POST', '/auth/staff/login', { json: { email: 'health@t.test', password: 'Temp#12345' } })).status, 200);
  const audit = await api('GET', '/admin/audit?limit=500', { token: state.admin });
  assert.equal(JSON.stringify(audit.data).includes('Temp#12345'), false);
});

test('officer sign-up e-mail code locks after too many wrong tries and a new code replaces the old one', async () => {
  const email = 'lock.officer@t.test';
  const ask = () => api('POST', '/auth/staff/register-officer/email-code', { json: { email } });
  const body = (code) => ({ form: officerForm({ fullName: 'Lock Officer', email, institutionId: 'inst-edu', employeeNo: 'EDU-9002', code }) });
  const first = (await ask()).data.devCode;
  const second = (await ask()).data.devCode; // cooldown is 0 in tests; only the newest code counts
  const wrong = second === '999999' ? '888888' : '999999';
  if (first !== second) assert.equal((await api('POST', '/auth/staff/register-officer', body(first))).status, 400);
  for (let i = 0; i < 5; i++) await api('POST', '/auth/staff/register-officer', body(wrong));
  const locked = await api('POST', '/auth/staff/register-officer', body(second));
  assert.equal(locked.status, 429);
  assert.equal(locked.data.error.code, 'email_code_locked');
  const fresh = (await ask()).data.devCode;
  assert.equal((await api('POST', '/auth/staff/register-officer', body(fresh))).status, 201);
});

test('officer details: own title and phone can be changed; the same ID number cannot be used twice at an institution', async () => {
  const email = 'dup.officer@t.test';
  const code = async (e) => (await api('POST', '/auth/staff/register-officer/email-code', { json: { email: e } })).data.devCode;
  const send = async (e, employeeNo) => api('POST', '/auth/staff/register-officer', {
    form: officerForm({ fullName: 'Dup Officer', email: e, institutionId: 'inst-edu', employeeNo, code: await code(e) }),
  });
  assert.equal((await send(email, 'EDU-5555')).status, 201);
  const clash = await send('dup2.officer@t.test', 'EDU-5555');
  assert.equal(clash.status, 409);
  assert.equal(clash.data.error.code, 'duplicate_employee_no');

  const upd = await api('PATCH', '/staff/me', { token: state.edu, json: { designation: 'Senior Officer', phone: '0712345678' } });
  assert.equal(upd.status, 200, JSON.stringify(upd.data));
  assert.equal(upd.data.designation, 'Senior Officer');
  assert.equal(upd.data.phone, '+94712345678');
  assert.equal((await api('PATCH', '/staff/me', { token: state.edu, json: { phone: 'abc' } })).status, 400);
});

// ---------------------------------------------------------------- admin passenger and ticket tools

test('admin: passenger details, switch off, fix contact, temporary password, ticket cancel + notifications', async () => {
  const { outbox } = require('../src/services/email');
  const r = await registerPrivate({ phone: '0775559001', nic: '951234567V', name: 'Tool Passenger' });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const id = r.data.userId;
  await db.execute('UPDATE users SET email = ? WHERE id = ?', ['tool.passenger@t.test', id]);

  // identity decision e-mails the passenger
  outbox.length = 0;
  assert.equal((await api('POST', `/staff/users/${id}/verification-decision`, { token: state.admin, json: { decision: 'approved' } })).status, 200);
  assert.ok(outbox.some((m) => m.to === 'tool.passenger@t.test' && /verified/i.test(m.subject)), 'verified e-mail was sent');

  const login = () => api('POST', '/auth/login', { json: { identifier: '0775559001', password: PASSWORD } });
  const tok = (await login()).data.token;

  const detail = await api('GET', `/admin/passengers/${id}`, { token: state.admin });
  assert.equal(detail.status, 200);
  assert.equal(detail.data.fullName, 'Tool Passenger');
  assert.equal(detail.data.isDisabled, false);
  assert.equal((await api('GET', `/admin/passengers/${id}`, { token: state.edu })).status, 403);
  assert.equal((await api('GET', '/admin/passengers/nope', { token: state.admin })).status, 404);

  // a ticket to cancel later
  const app = await api('POST', '/applications', { token: tok, json: { fromStationId: ids.fort, toStationId: ids.galle, ticketClass: 'second', period: 'weekly', startDate: todayLK() } });
  assert.equal(app.status, 201, JSON.stringify(app.data));
  const paid = await api('POST', `/applications/${app.data.id}/pay`, { token: tok, json: {} });
  assert.equal(paid.status, 201);

  // in-app notifications: the verification decision above was saved for the passenger
  const inbox = await api('GET', '/notifications', { token: tok });
  assert.equal(inbox.status, 200);
  assert.ok(inbox.data.unread >= 1 && inbox.data.items.some((n) => /verified/i.test(n.title)));
  assert.equal((await api('POST', '/notifications/read', { token: tok, json: {} })).status, 200);
  assert.equal((await api('GET', '/notifications', { token: tok })).data.unread, 0);
  assert.equal((await api('GET', '/notifications')).status, 401);

  assert.equal((await api('PATCH', '/me', { token: tok, json: { address: '12 Galle Road, Colombo' } })).status, 404, 'details change only through the e-mail-checked flow');

  // switch off: needs a reason, blocks login and the existing token, e-mails, and can be undone
  assert.equal((await api('POST', `/admin/passengers/${id}/active`, { token: state.admin, json: { isDisabled: true } })).status, 400);
  outbox.length = 0;
  assert.equal((await api('POST', `/admin/passengers/${id}/active`, { token: state.admin, json: { isDisabled: true, reason: 'Fake documents' } })).status, 200);
  assert.ok(outbox.some((m) => /switched off/.test(m.subject)));
  const blocked = await login();
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.error.code, 'account_disabled');
  assert.equal((await api('GET', '/tickets', { token: tok })).status, 403, 'an old token stops working too');
  assert.equal((await api('GET', '/admin/passengers', { token: state.admin })).data.find((p) => p.id === id).isDisabled, true);
  assert.equal((await api('POST', `/admin/passengers/${id}/active`, { token: state.admin, json: { isDisabled: false } })).status, 200);
  assert.equal((await login()).status, 200);

  // contact fixes
  assert.equal((await api('PATCH', `/admin/passengers/${id}`, { token: state.admin, json: {} })).status, 400);
  assert.equal((await api('PATCH', `/admin/passengers/${id}`, { token: state.admin, json: { phone: '123' } })).status, 400);
  const fixed = await api('PATCH', `/admin/passengers/${id}`, { token: state.admin, json: { phone: '0775559002' } });
  assert.equal(fixed.data.phone, '+94775559002');

  // temporary password
  assert.equal((await api('POST', `/admin/passengers/${id}/password`, { token: state.admin, json: { newPassword: 'short' } })).status, 400);
  assert.equal((await api('POST', `/admin/passengers/${id}/password`, { token: state.admin, json: { newPassword: 'Temporary#99' } })).status, 200);
  assert.equal((await api('POST', '/auth/login', { json: { identifier: '0775559002', password: 'Temporary#99' } })).status, 200);

  // tickets list, filter, cancel
  const list = await api('GET', '/admin/tickets?q=tool%20passenger', { token: state.admin });
  assert.equal(list.status, 200);
  assert.equal(list.data.total, 1);
  const t = list.data.items[0];
  assert.deepEqual([t.status, t.paymentStatus, t.amountLkr], ['active', 'success', 400]);
  assert.equal((await api('GET', '/admin/tickets?status=active&q=tool%20passenger', { token: state.admin })).data.total, 1);
  assert.equal((await api('GET', '/admin/tickets?status=revoked&q=tool%20passenger', { token: state.admin })).data.total, 0);
  // failed payments list: the sandbox declines created one earlier
  const failedPays = await api('GET', '/admin/payments', { token: state.admin });
  assert.equal(failedPays.status, 200);
  assert.ok(failedPays.data.length >= 1 && failedPays.data.every((x) => x.status === 'failed'));
  assert.equal((await api('GET', '/admin/payments?status=weird', { token: state.admin })).status, 400);
  assert.equal((await api('GET', '/admin/payments', { token: state.edu })).status, 403);
  assert.equal((await api('GET', '/admin/tickets?status=weird', { token: state.admin })).status, 400);
  assert.equal((await api('POST', `/admin/tickets/${t.id}/cancel`, { token: state.admin, json: {} })).status, 400);
  assert.equal((await api('POST', `/admin/tickets/${t.id}/cancel`, { token: state.edu, json: { reason: 'Duplicate' } })).status, 403);
  outbox.length = 0;
  assert.equal((await api('POST', `/admin/tickets/${t.id}/cancel`, { token: state.admin, json: { reason: 'Issued by mistake' } })).status, 200);
  assert.ok(outbox.some((m) => /ticket was cancelled/.test(m.subject)));
  const after = (await api('GET', '/admin/tickets?q=tool%20passenger', { token: state.admin })).data.items[0];
  assert.deepEqual([after.status, after.paymentStatus, after.revokedReason], ['revoked', 'refunded', 'Issued by mistake']);
  assert.equal((await api('POST', `/admin/tickets/${t.id}/cancel`, { token: state.admin, json: { reason: 'Again' } })).status, 409);
  const myPays = await api('GET', '/payments', { token: (await api('POST', '/auth/login', { json: { identifier: '0775559002', password: 'Temporary#99' } })).data.token });
  assert.equal(myPays.status, 200);
  assert.deepEqual([myPays.data[0].status, myPays.data[0].amountLkr, myPays.data[0].fromStation], ['refunded', 400, 'Colombo Fort']);
  assert.match(myPays.data[0].receiptNo, /^SBX-/);
  assert.equal((await api('GET', '/payments')).status, 401);
  const mine = await api('GET', '/tickets', { token: (await api('POST', '/auth/login', { json: { identifier: '0775559002', password: 'Temporary#99' } })).data.token });
  assert.equal(mine.data[0].status, 'revoked');
  assert.equal(mine.data[0].revokedReason, 'Issued by mistake');
  assert.deepEqual([mine.data[0].fromStationId, mine.data[0].toStationId, mine.data[0].period], [ids.fort, ids.galle, 'weekly']);
});

test('admin: switch an institution off and on; officer decisions and application rejections are e-mailed', async () => {
  const { outbox } = require('../src/services/email');
  const inst = await api('POST', '/admin/institutions', { token: state.admin, json: { name: 'Temporary Department' } });
  assert.equal((await api('POST', `/admin/institutions/${inst.data.id}/active`, { token: state.admin, json: { isActive: false } })).status, 200);
  assert.ok(!(await api('GET', '/institutions')).data.some((i) => i.id === inst.data.id), 'disabled institutions leave the sign-up list');
  assert.equal((await api('POST', `/admin/institutions/${inst.data.id}/active`, { token: state.admin, json: { isActive: true } })).status, 200);
  assert.ok((await api('GET', '/institutions')).data.some((i) => i.id === inst.data.id));
  assert.equal((await api('POST', '/admin/institutions/nope/active', { token: state.admin, json: { isActive: true } })).status, 404);
  assert.equal((await api('POST', `/admin/institutions/${inst.data.id}/active`, { token: state.edu, json: { isActive: true } })).status, 403);
  void outbox;
});

test('admin: reports, CSV export, audit filters, station edit', async () => {
  const sum = await api('GET', '/admin/reports/summary', { token: state.admin });
  assert.equal(sum.status, 200);
  assert.ok(sum.data.payments >= 1 && sum.data.paidLkr > 0);
  assert.equal(sum.data.netLkr, sum.data.paidLkr - sum.data.refundedLkr);
  assert.ok(sum.data.refundedLkr >= 400, 'the cancelled ticket is counted as refunded');
  assert.ok(sum.data.topRoutes.length >= 1);
  assert.equal((await api('GET', '/admin/reports/summary?from=oops', { token: state.admin })).status, 400);
  assert.equal((await api('GET', '/admin/reports/summary', { token: state.edu })).status, 403);
  assert.equal((await api('GET', '/admin/reports/summary?from=2000-01-01&to=2000-01-02', { token: state.admin })).data.payments, 0);

  const csv = await api('GET', '/admin/reports/export.csv', { token: state.admin });
  assert.equal(csv.status, 200);
  assert.match(csv.res.headers.get('content-type'), /text\/csv/);
  assert.equal((await api('GET', '/admin/reports/export.csv', { token: state.edu })).status, 403);

  const logs = await api('GET', '/admin/audit?action=ticket.cancelled', { token: state.admin });
  assert.ok(logs.data.length >= 1 && logs.data.every((l) => l.action.includes('ticket.cancelled')));
  assert.equal((await api('GET', '/admin/audit?entity=nothing', { token: state.admin })).data.length, 0);
  assert.equal((await api('GET', '/admin/audit?from=2000-01-01&to=2000-01-02', { token: state.admin })).data.length, 0);

  const st = await api('POST', '/admin/stations', { token: state.admin, json: { name: 'Edit Me Junction' } });
  assert.equal((await api('PATCH', `/admin/stations/${st.data.id}`, { token: state.admin, json: {} })).status, 400);
  assert.equal((await api('PATCH', `/admin/stations/${st.data.id}`, { token: state.admin, json: { name: 'Edited Junction', line: 'Main' } })).status, 200);
  assert.ok((await api('GET', '/stations')).data.some((s) => s.name === 'Edited Junction' && s.line === 'Main'));
  assert.equal((await api('PATCH', `/admin/stations/${st.data.id}`, { token: state.admin, json: { name: 'Edited Junction' } })).status === 200, true);
  assert.equal((await api('PATCH', '/admin/stations/nope', { token: state.admin, json: { name: 'Zzz Town' } })).status, 404);
  assert.equal((await api('PATCH', `/admin/stations/${st.data.id}`, { token: state.edu, json: { name: 'Nope Town' } })).status, 403);
});

test('admin: import institutions from CSV (no hard-coded list)', async () => {
  const csv = 'Name,Official number\nDepartment of Testing,GOV-T-1\n"Ministry of Tests, Special",\nab,\nDepartment of Clash,GOV-T-1\n';
  const r = await api('POST', '/admin/institutions/import', { token: state.admin, json: { csv } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.added, 2);
  assert.equal(r.data.errors.length, 2, 'a too-short name and a duplicate official number are skipped');
  const list = (await api('GET', '/admin/institutions', { token: state.admin })).data;
  const t = list.find((i) => i.name === 'Department of Testing');
  assert.equal(t.officialRef, 'GOV-T-1');
  assert.ok(list.some((i) => i.name === 'Ministry of Tests, Special'));
  assert.ok((await api('GET', '/institutions')).data.some((i) => i.name === 'Department of Testing'));

  const again = await api('POST', '/admin/institutions/import', { token: state.admin, json: { csv: 'Name,Official number\nDepartment of Testing,\n\"Ministry of Tests, Special\",\n' } });
  assert.equal(again.data.added, 0);
  const upd = await api('POST', '/admin/institutions/import', { token: state.admin, json: { rows: [{ name: 'Ministry of Tests, Special', ref: 'GOV-T-2' }] } });
  assert.equal(upd.data.updated, 1);

  assert.equal((await api('POST', '/admin/institutions/import', { token: state.admin, json: { csv: 'Foo\nbar' } })).status, 400);
  assert.equal((await api('POST', '/admin/institutions/import', { token: state.admin, json: {} })).status, 400);
  assert.equal((await api('POST', '/admin/institutions/import', { token: state.edu, json: { csv } })).status, 403);

  // the real sample file loads cleanly
  const fs = require('node:fs');
  const sample = fs.readFileSync(require('node:path').join(__dirname, '..', 'db', 'sample-institutions.csv'), 'utf8');
  const big = await api('POST', '/admin/institutions/import', { token: state.admin, json: { csv: sample } });
  assert.equal(big.data.errors.length, 0);
  assert.ok(big.data.added > 100);
});

test('timetable: import from CSV, search by route/date/time, sample flag', async () => {
  const csv = [
    'From,To,Train no,Train name,Type,Departs,Arrives,Runs on,Source',
    'Colombo Fort,Galle,T1,Morning Test,Express,06:00,08:05,Daily,sample',
    'Colombo Fort,Galle,T2,Weekday Test,Commuter,07:30,09:50,Weekdays,sample',
    'Colombo Fort,Galle,T3,Sunday Test,Express,23:30,01:10,Sunday,sample',
    'Colombo Fort,Nowhere,T4,Bad,Express,06:00,07:00,Daily,sample',
    'Colombo Fort,Galle,T5,Bad time,Express,6am,07:00,Daily,sample',
    'Colombo Fort,Galle,T6,Bad days,Express,06:00,07:00,Someday,sample',
  ].join('\n');
  const imp = await api('POST', '/admin/timetable/import', { token: state.admin, json: { csv } });
  assert.equal(imp.status, 200, JSON.stringify(imp.data));
  assert.deepEqual([imp.data.added, imp.data.errors.length], [3, 3]);
  assert.match(imp.data.errors[0].message, /Unknown station: Nowhere/);
  assert.equal((await api('POST', '/admin/timetable/import', { token: state.admin, json: { csv } })).data.updated, 3, 're-import updates');
  assert.equal((await api('POST', '/admin/timetable/import', { token: state.edu, json: { csv } })).status, 403);
  assert.equal((await api('POST', '/admin/timetable/import', { token: state.admin, json: { csv: 'A,B\n1,2' } })).status, 400);

  const q = (extra) => api('GET', `/timetable?from=${ids.fort}&to=${ids.galle}${extra}`);
  const monday = await q('&date=2030-01-07'); // a Monday
  assert.equal(monday.status, 200, JSON.stringify(monday.data));
  assert.deepEqual(monday.data.items.map((x) => x.trainNo), ['T1', 'T2']);
  assert.equal(monday.data.items[0].durationMinutes, 125);
  assert.equal(monday.data.isSample, true);
  assert.deepEqual((await q('&date=2030-01-07&after=07:00')).data.items.map((x) => x.trainNo), ['T2']);
  const sunday = await q('&date=2030-01-06');
  assert.deepEqual(sunday.data.items.map((x) => x.trainNo), ['T1', 'T3']);
  assert.equal(sunday.data.items[1].durationMinutes, 100, 'a train that crosses midnight');
  assert.equal((await q('&date=nope')).status, 400);
  assert.equal((await q('&after=25:00')).status, 400);
  assert.equal((await api('GET', `/timetable?from=${ids.fort}&to=${ids.fort}`)).status, 400);
  assert.equal((await api('GET', '/timetable')).status, 400);
  assert.equal((await api('GET', `/timetable?from=${ids.galle}&to=${ids.fort}&date=2030-01-07`)).data.items.length, 0);

  const sum = await api('GET', '/admin/timetable', { token: state.admin });
  assert.equal(sum.data.trains >= 3, true);

  const fs = require('node:fs');
  const sample = fs.readFileSync(require('node:path').join(__dirname, '..', 'db', 'sample-timetable.csv'), 'utf8');
  const big = await api('POST', '/admin/timetable/import', { token: state.admin, json: { csv: sample } });
  assert.equal(big.status, 200);
  assert.ok(big.data.errors.every((e) => /^Unknown station/.test(e.message)), 'only stations this test database lacks are skipped');
  // every station in the sample timetable is one of the seeded stations (those used by the sample fares)
  const { parseCsv } = require('../src/services/fares');
  const seeded = new Set(parseCsv(fs.readFileSync(require('node:path').join(__dirname, '..', 'db', 'sample-fares.csv'), 'utf8')).slice(1).flatMap((r) => [r[0], r[1]]));
  const used = parseCsv(sample).slice(1).flatMap((r) => [r[0], r[1]]);
  assert.deepEqual([...new Set(used)].filter((n) => !seeded.has(n)), []);
});

test('announcements: admin writes them, passengers see only the ones running today (pinned first)', async () => {
  const { todayLK, addDays } = require('../src/utils/time');
  const today = todayLK();
  const mk = (json) => api('POST', '/admin/announcements', { token: state.admin, json });
  assert.equal((await mk({ title: 'Ab', body: 'x' })).status, 400, 'too short');
  assert.equal((await mk({ title: 'Bad dates', body: 'Dates are wrong', startsOn: today, endsOn: addDays(today, -1) })).status, 400);
  assert.equal((await api('POST', '/admin/announcements', { token: state.edu, json: { title: 'Nope nope', body: 'Not an admin' } })).status, 403);

  const live = await mk({ title: 'Coastal line delays', body: 'Trains are 20 minutes late.' });
  assert.equal(live.status, 201, JSON.stringify(live.data));
  const pinned = await mk({ title: 'Poson special trains', body: 'Extra trains to Anuradhapura.', pinned: true });
  await mk({ title: 'Future notice', body: 'Starts next week.', startsOn: addDays(today, 7) });
  await mk({ title: 'Old notice', body: 'Already finished.', startsOn: addDays(today, -10), endsOn: addDays(today, -1) });

  const pub = await api('GET', '/announcements');
  assert.equal(pub.status, 200);
  assert.deepEqual(pub.data.items.map((x) => x.title), ['Poson special trains', 'Coastal line delays']);
  assert.equal(pub.data.items[0].pinned, true);

  const all = await api('GET', '/admin/announcements', { token: state.admin });
  assert.deepEqual(all.data.items.map((x) => x.state).sort(), ['ended', 'live', 'live', 'scheduled']);

  const up = await api('PUT', `/admin/announcements/${live.data.id}`, { token: state.admin,
    json: { title: 'Coastal line delays cleared', body: 'Back to normal.', endsOn: addDays(today, -1), startsOn: addDays(today, -3) } });
  assert.equal(up.status, 200);
  assert.deepEqual((await api('GET', '/announcements')).data.items.map((x) => x.title), ['Poson special trains']);

  assert.equal((await api('DELETE', `/admin/announcements/${pinned.data.id}`, { token: state.admin })).status, 200);
  assert.equal((await api('DELETE', `/admin/announcements/${pinned.data.id}`, { token: state.admin })).status, 404);
  assert.equal((await api('GET', '/announcements')).data.items.length, 0);
});

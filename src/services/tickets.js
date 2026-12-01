const { z } = require('zod');
const db = require('../db');
const { conflict, notFound, forbidden } = require('../utils/httpError');
const { newId, randomToken } = require('../utils/crypto');
const { nowSql, todayLK, ticketEndDate } = require('../utils/time');
const { signTicket, verifyTicketToken } = require('../utils/ticketToken');
const { audit } = require('./audit');

const paySchema = z.object({
  // Sandbox only. "fail" lets you demo a declined payment (disabled in production).
  simulate: z.enum(['success', 'fail']).optional(),
});

const TICKET_SELECT = `
  SELECT t.*, fs.name AS from_name, ts.name AS to_name, ap.period AS app_period
    FROM season_tickets t
    JOIN applications ap ON ap.id = t.application_id
    JOIN stations fs ON fs.id = t.from_station_id
    JOIN stations ts ON ts.id = t.to_station_id`;

function effectiveStatus(t) {
  return t.status === 'active' && t.valid_to < todayLK() ? 'expired' : t.status;
}

function formatTicket(t, { withToken = false } = {}) {
  return {
    id: t.id,
    applicationId: t.application_id,
    fromStationId: t.from_station_id,
    toStationId: t.to_station_id,
    fromStation: t.from_name,
    toStation: t.to_name,
    period: t.app_period,
    ticketClass: t.ticket_class,
    validFrom: t.valid_from,
    validTo: t.valid_to,
    status: effectiveStatus(t),
    issuedAt: t.issued_at,
    revokedReason: t.revoked_reason || null,
    ...(withToken ? { qrToken: t.signed_token } : {}),
  };
}

/**
 * Sandbox payment. No card data is accepted or stored. On success the application becomes
 * "paid" and a signed season ticket is issued, all in one transaction.
 */
async function payForApplication(user, applicationId, body, { allowSimulatedFailure }) {
  const { simulate } = paySchema.parse(body || {});
  const now = nowSql();

  return db.transaction(async (tx) => {
    if (user.verification_status !== 'verified') throw forbidden('Your identity is not verified', 'not_verified');
    const app = await db.one('SELECT * FROM applications WHERE id = ? AND user_id = ?', [applicationId, user.id], tx);
    if (!app) throw notFound('Application not found');
    if (app.status === 'paid') throw conflict('This application is already paid', 'already_paid');
    if (app.status !== 'approved_awaiting_payment') {
      throw conflict(`Payment is not available for this application (status: ${app.status})`, 'wrong_status');
    }

    const paymentId = newId();
    if (simulate === 'fail' && allowSimulatedFailure) {
      await tx.execute(
        `INSERT INTO payments (id, application_id, amount_lkr, status, gateway_ref, created_at)
         VALUES (?, ?, ?, 'failed', ?, ?)`, [paymentId, app.id, app.fare_lkr, `SBX-${randomToken(8)}`, now]);
      return { paid: false, paymentId, message: 'Sandbox payment declined. Try again.' };
    }

    const upd = await tx.execute(
      "UPDATE applications SET status = 'paid' WHERE id = ? AND status = 'approved_awaiting_payment'", [app.id]);
    if (upd.affectedRows !== 1) throw conflict('This application was just updated. Reload and try again', 'wrong_status');

    await tx.execute(
      `INSERT INTO payments (id, application_id, amount_lkr, status, gateway_ref, paid_at, created_at)
       VALUES (?, ?, ?, 'success', ?, ?, ?)`, [paymentId, app.id, app.fare_lkr, `SBX-${randomToken(8)}`, now, now]);

    const stations = await tx.query('SELECT id, name FROM stations WHERE id IN (?, ?)',
      [app.from_station_id, app.to_station_id]);
    const nameOf = (id) => (stations.find((s) => s.id === id) || {}).name;

    const ticketId = newId();
    const validTo = ticketEndDate(app.start_date, app.period, app.duration_months);
    const token = signTicket({
      ticketId,
      holderName: user.full_name,
      fromStation: nameOf(app.from_station_id),
      toStation: nameOf(app.to_station_id),
      ticketClass: app.ticket_class,
      validFrom: app.start_date,
      validTo,
    });
    await tx.execute(
      `INSERT INTO season_tickets (id, application_id, user_id, from_station_id, to_station_id, ticket_class,
                                   valid_from, valid_to, signed_token, status, issued_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      [ticketId, app.id, user.id, app.from_station_id, app.to_station_id, app.ticket_class,
        app.start_date, validTo, token, now]);
    await audit({ userId: user.id, action: 'payment.success', entity: 'application', entityId: app.id,
      details: { paymentId, ticketId } }, tx);

    return {
      paid: true,
      paymentId,
      ticket: formatTicket(await db.one(`${TICKET_SELECT} WHERE t.id = ?`, [ticketId], tx), { withToken: true }),
    };
  });
}

async function listMine(user) {
  const rows = await db.query(`${TICKET_SELECT} WHERE t.user_id = ? ORDER BY t.issued_at DESC`, [user.id]);
  return rows.map((t) => formatTicket(t, { withToken: true }));
}

async function getMine(user, id) {
  const t = await db.one(`${TICKET_SELECT} WHERE t.id = ? AND t.user_id = ?`, [id, user.id]);
  if (!t) throw notFound('Ticket not found');
  return formatTicket(t, { withToken: true });
}

/** The passenger's own payments, newest first, with the reference to quote on a receipt. */
async function listPayments(user) {
  const rows = await db.query(
    `SELECT p.id, p.amount_lkr, p.status, p.gateway_ref, p.paid_at, p.created_at, fs.name AS from_name, ts.name AS to_name,
            a.ticket_class, a.period, t.valid_from, t.valid_to
       FROM payments p JOIN applications a ON a.id = p.application_id
       JOIN stations fs ON fs.id = a.from_station_id JOIN stations ts ON ts.id = a.to_station_id
      LEFT JOIN season_tickets t ON t.application_id = a.id
      WHERE a.user_id = ? ORDER BY p.created_at DESC LIMIT 100`, [user.id]);
  return rows.map((r) => ({
    id: r.id, amountLkr: Number(r.amount_lkr), status: r.status, receiptNo: r.gateway_ref, paidAt: r.paid_at, createdAt: r.created_at,
    fromStation: r.from_name, toStation: r.to_name, ticketClass: r.ticket_class, period: r.period,
    validFrom: r.valid_from || null, validTo: r.valid_to || null,
  }));
}

const scanSchema = z.object({ token: z.string().min(20).max(4096) });

/** How many start/end pairs a passenger may have per day (home -> work, work -> home, and a few extra changes). */
const MAX_TRIPS_PER_DAY = 5;

/**
 * Today's journeys for a ticket, from the start/end check-ins. Each trip is a start followed by an end; up to
 * MAX_TRIPS_PER_DAY trips a day. `next` is the only check-in the inspector may record now
 * ('start', 'end', or null once all trips of the day are used). startedAt/endedAt belong to the current trip.
 */
async function journeyState(ticketId, date = todayLK(), runner) {
  const rows = await db.query('SELECT kind, trip_no, station_id, created_at FROM ticket_journeys WHERE ticket_id = ? AND journey_date = ?', [ticketId, date], runner);
  const starts = rows.filter((r) => r.kind === 'start');
  const trip = starts.reduce((m, r) => Math.max(m, Number(r.trip_no)), 0);
  const startedAt = (starts.find((r) => Number(r.trip_no) === trip) || {}).created_at || null;
  const endedAt = (rows.find((r) => r.kind === 'end' && Number(r.trip_no) === trip) || {}).created_at || null;
  const startStationId = (starts.find((r) => Number(r.trip_no) === trip) || {}).station_id || null;
  let next;
  if (trip === 0) next = 'start';
  else if (!endedAt) next = 'end';
  else next = trip < MAX_TRIPS_PER_DAY ? 'start' : null;
  // while the next step is a new start, the trip shown is the one that just finished
  return { date, trip, maxTrips: MAX_TRIPS_PER_DAY, tripsDone: rows.filter((r) => r.kind === 'end').length, startedAt, endedAt, next, startStationId };
}

/**
 * Does `here` lie on the ticket's route? The two ends always do. Stations in between are known from line_order:
 * on the same line, between the two ends. If the ticket changes lines, the part of the line up to the end that is on
 * it counts (a line starts at order 1). Without line_order data only the two ends count.
 */
function onRoute(here, from, to) {
  if (here.id === from.id || here.id === to.id) return true;
  if (!here.line || here.line_order == null) return false;
  const ends = [from, to].filter((e) => e.line === here.line && e.line_order != null).map((e) => Number(e.line_order));
  if (!ends.length) return false;
  const o = Number(here.line_order);
  const lo = ends.length === 2 ? Math.min(...ends) : 1;
  return o >= lo && o <= Math.max(...ends);
}

/**
 * Is the inspector's own station a sensible place to record the next step for this ticket? A journey starts and ends
 * at stations on the ticket's route (either direction, so return trips work) and it cannot end where it started.
 * Returns an explanation when it is not, otherwise null. Staff with no station assigned are not checked.
 */
async function stationProblem(t, staff, state, kind) {
  if (!staff.station_id || !kind) return null;
  const st = (id) => db.one('SELECT id, name, line, line_order FROM stations WHERE id = ?', [id]);
  const [here, from, to] = await Promise.all([st(staff.station_id), st(t.from_station_id), st(t.to_station_id)]);
  const route = `${t.from_name} to ${t.to_name}`;
  if (!here || !onRoute(here, from, to)) {
    return `This ticket is for ${route}. A journey cannot ${kind === 'start' ? 'start' : 'end'} at ${here ? here.name : 'this station'}`;
  }
  if (kind === 'end' && state.startStationId && staff.station_id === state.startStationId) {
    return `The journey started at ${here.name}. It must end at another station of ${route}`;
  }
  return null;
}

const checkInSchema = z.object({ ticketId: z.string().min(10).max(64), kind: z.enum(['start', 'end']) });

/** Inspector records that the passenger is starting (first station) or ending (last station) today's journey. */
async function checkIn(staff, body) {
  const d = checkInSchema.parse(body || {});
  const today = todayLK();
  const t = await db.one(
    `SELECT t.id, t.status, t.valid_from, t.valid_to, t.from_station_id, t.to_station_id, fs.name AS from_name, ts.name AS to_name,
            u.deleted_at AS user_deleted
       FROM season_tickets t JOIN users u ON u.id = t.user_id
       JOIN stations fs ON fs.id = t.from_station_id JOIN stations ts ON ts.id = t.to_station_id WHERE t.id = ?`, [d.ticketId]);
  if (!t) throw notFound('Ticket not found');
  if (t.status !== 'active' || t.user_deleted || t.valid_to < today || t.valid_from > today) {
    throw conflict('This ticket is not valid today', 'ticket_not_valid');
  }
  const state = await journeyState(t.id, today);
  if (state.next !== d.kind) {
    const why = state.next === null ? `All ${MAX_TRIPS_PER_DAY} journeys of today are already recorded`
      : state.next === 'start' ? 'Record the start of the journey first' : 'The start of this journey is already recorded. Record the end';
    throw conflict(why, 'wrong_journey_step');
  }
  const problem = await stationProblem(t, staff, state, d.kind);
  if (problem) throw conflict(problem, 'wrong_station');
  try {
    const tripNo = d.kind === 'start' ? state.trip + 1 : state.trip;
    await db.execute('INSERT INTO ticket_journeys (id, ticket_id, journey_date, trip_no, kind, station_id, inspector_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [newId(), t.id, today, tripNo, d.kind, staff.station_id || null, staff.id, nowSql()]);
  } catch (err) {
    // two inspectors pressed at the same moment: the unique key lets only one win
    if (/unique|duplicate/i.test(String(err.message))) throw conflict('That step was just recorded by someone else', 'wrong_journey_step');
    throw err;
  }
  return { ticketId: t.id, journey: await journeyForStaff(t, staff, today) };
}

/** The journey state plus, when this inspector's station does not fit the next step, why (stationProblem). */
async function journeyForStaff(t, staff, today) {
  const state = await journeyState(t.id, today);
  const stationNote = await stationProblem(t, staff, state, state.next);
  return { ...state, stationNote };
}

/** Inspector scan: signature + dates + live status (revoked tickets, deleted accounts). */
async function scanTicket(staff, body) {
  const { token } = scanSchema.parse(body);
  const v = verifyTicketToken(token);

  if (!v.ok && v.reason === 'invalid') {
    await audit({ staffId: staff.id, action: 'ticket.scan', entity: 'ticket', details: { result: 'invalid' } });
    return { result: 'invalid', message: 'Not a genuine e_season ticket' };
  }

  const t = await db.one(
    `${TICKET_SELECT.replace('SELECT t.*,', 'SELECT t.*, u.full_name AS holder_name, u.deleted_at AS user_deleted,')}
       JOIN users u ON u.id = t.user_id WHERE t.id = ?`, [v.payload.sub]);
  if (!t) {
    await audit({ staffId: staff.id, action: 'ticket.scan', entity: 'ticket', details: { result: 'invalid' } });
    return { result: 'invalid', message: 'Ticket not found' };
  }

  let result = 'valid';
  const today = todayLK();
  if (t.status === 'revoked' || t.user_deleted) result = 'revoked';
  else if (!v.ok || t.valid_to < today) result = 'expired';
  else if (t.valid_from > today) result = 'invalid';

  await db.execute(
    'INSERT INTO ticket_scans (id, ticket_id, inspector_id, result, scanned_at) VALUES (?, ?, ?, ?, ?)',
    [newId(), t.id, staff.id, result, nowSql()]);

  return {
    result,
    ticketId: t.id,
    ...(result === 'valid' ? { journey: await journeyForStaff(t, staff, today) } : {}),
    holder: { name: t.holder_name, photoUrl: `/api/staff/users/${t.user_id}/docs/photo` },
    fromStation: t.from_name,
    toStation: t.to_name,
    ticketClass: t.ticket_class,
    validFrom: t.valid_from,
    validTo: t.valid_to,
    message: result === 'valid' ? 'Valid ticket'
      : result === 'expired' ? 'Ticket has expired'
        : result === 'revoked' ? 'Ticket has been revoked' : 'Ticket is not valid yet',
  };
}

module.exports = { payForApplication, listPayments, listMine, getMine, scanTicket, checkIn, journeyState };

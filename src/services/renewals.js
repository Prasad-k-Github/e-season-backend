// Renewing a season ticket, and the reminder that goes out before one ends.
const db = require('../db');
const { todayLK, addDays, nowSql } = require('../utils/time');
const { notifyUser } = require('./notify');

const RENEW_WINDOW_DAYS = 7;   // "Renew" appears this many days before the end
const REMIND_DAYS_BEFORE = 3;  // the reminder is sent once, this many days before the end

const OPEN = ['draft', 'pending_institution_approval', 'approved_awaiting_payment', 'paid'];
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);

/** An open application that starts after this ticket ends means the passenger already renewed. */
async function renewalApplication(userId, validTo) {
  return db.one(
    `SELECT id, status FROM applications WHERE user_id = ? AND start_date > ? AND status IN (${OPEN.map(() => '?').join(',')}) ORDER BY start_date LIMIT 1`,
    [userId, validTo, ...OPEN]);
}

/** What the app needs to offer "Renew": the last ticket's route, class and period, and when the next one should start. */
async function renewalInfo(user, today = todayLK()) {
  const t = await db.one(
    `SELECT t.id, t.from_station_id, t.to_station_id, t.ticket_class, t.valid_to, t.status,
            fs.name AS from_name, ts.name AS to_name, a.period, a.duration_months
       FROM season_tickets t
       JOIN applications a ON a.id = t.application_id
       JOIN stations fs ON fs.id = t.from_station_id
       JOIN stations ts ON ts.id = t.to_station_id
      WHERE t.user_id = ? AND t.status <> 'revoked'
      ORDER BY t.valid_to DESC LIMIT 1`, [user.id]);
  if (!t) return null;

  const daysLeft = daysBetween(today, t.valid_to); // negative once it ended
  const expired = daysLeft < 0;
  const already = await renewalApplication(user.id, t.valid_to);
  const near = daysLeft <= RENEW_WINDOW_DAYS;
  return {
    ticketId: t.id,
    fromStationId: t.from_station_id, toStationId: t.to_station_id,
    fromStation: t.from_name, toStation: t.to_name,
    ticketClass: t.ticket_class, period: t.period, durationMonths: t.duration_months || null,
    validTo: t.valid_to,
    daysLeft: Math.max(daysLeft, 0),
    expired,
    canRenew: near && !already,
    alreadyRenewed: !!already,
    suggestedStartDate: expired ? today : addDays(t.valid_to, 1),
  };
}

/**
 * Sends the "ends soon" notification once per ticket (in-app, live, push, e-mail), to passengers who have not
 * already renewed. Run on a timer; also exported for tests.
 */
async function sendRenewalReminders({ today = todayLK(), daysBefore = REMIND_DAYS_BEFORE } = {}) {
  const rows = await db.query(
    `SELECT t.id, t.user_id, t.valid_to, fs.name AS from_name, ts.name AS to_name
       FROM season_tickets t
       JOIN users u ON u.id = t.user_id
       JOIN stations fs ON fs.id = t.from_station_id
       JOIN stations ts ON ts.id = t.to_station_id
      WHERE t.status = 'active' AND t.renewal_reminded_at IS NULL
        AND t.valid_to >= ? AND t.valid_to <= ?
        AND u.deleted_at IS NULL AND u.is_disabled = 0`,
    [today, addDays(today, daysBefore)]);
  let sent = 0;
  for (const t of rows) {
    // mark first, so an overlapping run can never send it twice
    const claimed = await db.execute(
      'UPDATE season_tickets SET renewal_reminded_at = ? WHERE id = ? AND renewal_reminded_at IS NULL', [nowSql(), t.id]);
    if (!claimed.affectedRows) continue;
    if (await renewalApplication(t.user_id, t.valid_to)) continue; // already renewed
    const left = daysBetween(today, t.valid_to);
    const when = left === 0 ? 'today' : left === 1 ? 'tomorrow' : `in ${left} days`;
    await notifyUser(t.user_id, 'Your season ticket ends soon', [
      `Your ${t.from_name} to ${t.to_name} season ticket ends ${when} (${t.valid_to}).`,
      'Open E-Season and tap Renew to carry on travelling without a break.',
    ]);
    sent++;
  }
  return sent;
}

/** Checks every few hours while the server runs. */
function startReminderSchedule({ everyMs = 6 * 3600 * 1000 } = {}) {
  const run = () => sendRenewalReminders().catch((err) => console.error('[renewals] reminder run failed:', err.message));
  setTimeout(run, 30000).unref();
  setInterval(run, everyMs).unref();
}

module.exports = { renewalInfo, sendRenewalReminders, startReminderSchedule, RENEW_WINDOW_DAYS, REMIND_DAYS_BEFORE };

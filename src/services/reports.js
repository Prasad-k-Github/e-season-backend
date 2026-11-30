// Sales reports for the admin: paid money, tickets and busiest routes, plus a CSV of every payment.
const db = require('../db');
const { bad } = require('../utils/httpError');

function range(q) {
  const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  if ((q.from && !ok(q.from)) || (q.to && !ok(q.to))) throw bad('Dates must look like 2026-01-31', 'bad_date');
  const where = ["p.status IN ('success','refunded')"]; const params = [];
  if (q.from) { where.push('p.paid_at >= ?'); params.push(`${q.from} 00:00:00`); }
  if (q.to) { where.push('p.paid_at <= ?'); params.push(`${q.to} 23:59:59`); }
  return { w: where.join(' AND '), params };
}

const FROM = `FROM payments p JOIN applications a ON a.id = p.application_id
  JOIN stations fs ON fs.id = a.from_station_id JOIN stations ts ON ts.id = a.to_station_id JOIN users u ON u.id = a.user_id`;

async function summary(q = {}) {
  const { w, params } = range(q);
  const [tot] = await db.query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN p.status = 'success' THEN p.amount_lkr ELSE 0 END), 0) AS paid,
            COALESCE(SUM(CASE WHEN p.status = 'refunded' THEN p.amount_lkr ELSE 0 END), 0) AS refunded ${FROM} WHERE ${w}`, params);
  const routes = await db.query(
    `SELECT fs.name AS from_name, ts.name AS to_name, COUNT(*) AS n, SUM(p.amount_lkr) AS amount ${FROM}
      WHERE ${w} AND p.status = 'success' GROUP BY fs.name, ts.name ORDER BY n DESC, amount DESC LIMIT 10`, params);
  const byClass = await db.query(
    `SELECT a.ticket_class AS cls, COUNT(*) AS n, SUM(p.amount_lkr) AS amount ${FROM}
      WHERE ${w} AND p.status = 'success' GROUP BY a.ticket_class ORDER BY n DESC`, params);
  const [failed] = await db.query("SELECT COUNT(*) AS n FROM payments WHERE status = 'failed'");
  return {
    payments: Number(tot.n), paidLkr: Number(tot.paid), refundedLkr: Number(tot.refunded),
    netLkr: Number(tot.paid) - Number(tot.refunded), failedPayments: Number(failed.n),
    topRoutes: routes.map((r) => ({ fromStation: r.from_name, toStation: r.to_name, tickets: Number(r.n), amountLkr: Number(r.amount) })),
    byClass: byClass.map((r) => ({ ticketClass: r.cls, tickets: Number(r.n), amountLkr: Number(r.amount) })),
  };
}

const cell = (v) => {
  let t = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@]/.test(t)) t = `'${t}`; // stop spreadsheets running a name as a formula
  return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};

async function salesCsv(q = {}) {
  const { w, params } = range(q);
  const rows = await db.query(
    `SELECT p.paid_at, u.full_name, fs.name AS from_name, ts.name AS to_name, a.ticket_class, a.period, p.amount_lkr, p.status ${FROM}
      WHERE ${w} ORDER BY p.paid_at DESC LIMIT 5000`, params);
  const head = ['Paid at', 'Passenger', 'From', 'To', 'Class', 'Period', 'Amount (LKR)', 'Status'];
  return [head, ...rows.map((r) => [r.paid_at, r.full_name, r.from_name, r.to_name, r.ticket_class, r.period, r.amount_lkr, r.status])]
    .map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

module.exports = { summary, salesCsv };

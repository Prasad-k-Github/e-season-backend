// Scan history: every time an inspector checks a ticket, one row is kept in ticket_scans.
// Passengers see when their own ticket was checked; admins see all checks.
const db = require('../db');
const { notFound, bad } = require('../utils/httpError');

const RESULTS = ['valid', 'expired', 'revoked', 'invalid'];
const page = (limit, offset, defLimit) => ({
  lim: Math.min(Math.max(parseInt(limit, 10) || defLimit, 1), 100),
  off: Math.max(parseInt(offset, 10) || 0, 0),
});

/** The passenger's own ticket: when and where it was checked (the inspector's name is not shown). */
async function listForPassenger(user, ticketId) {
  const t = await db.one('SELECT id FROM season_tickets WHERE id = ? AND user_id = ?', [ticketId, user.id]);
  if (!t) throw notFound('Ticket not found');
  const rows = await db.query(
    `SELECT s.id, s.result, s.scanned_at, st.name AS station_name
       FROM ticket_scans s
       LEFT JOIN staff_users u ON u.id = s.inspector_id
       LEFT JOIN stations st ON st.id = u.station_id
      WHERE s.ticket_id = ? ORDER BY s.scanned_at DESC, s.id DESC LIMIT 100`, [ticketId]);
  return { items: rows.map((r) => ({ id: r.id, result: r.result, scannedAt: r.scanned_at, station: r.station_name || null })) };
}

/** Admin: all checks, newest first; filter by result, ticket or holder name. */
async function listForAdmin({ ticketId, result, q, limit, offset } = {}) {
  const where = []; const params = [];
  if (result) {
    if (!RESULTS.includes(result)) throw bad(`Unknown result: ${result}`, 'bad_filter');
    where.push('s.result = ?'); params.push(result);
  }
  if (ticketId) { where.push('s.ticket_id = ?'); params.push(String(ticketId)); }
  const text = String(q || '').trim().slice(0, 100).toLowerCase().replace(/[%_]/g, '');
  if (text) { where.push('LOWER(h.full_name) LIKE ?'); params.push(`%${text}%`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { lim, off } = page(limit, offset, 30);
  const base = `FROM ticket_scans s
       JOIN season_tickets t ON t.id = s.ticket_id
       JOIN users h ON h.id = t.user_id
       JOIN stations fs ON fs.id = t.from_station_id
       JOIN stations ts ON ts.id = t.to_station_id
       LEFT JOIN staff_users u ON u.id = s.inspector_id
       LEFT JOIN stations st ON st.id = u.station_id ${w}`;
  const [{ n }] = await db.query(`SELECT COUNT(*) AS n ${base}`, params);
  const rows = await db.query(
    `SELECT s.id, s.result, s.scanned_at, s.ticket_id, h.full_name AS holder_name,
            fs.name AS from_name, ts.name AS to_name, u.full_name AS inspector_name, st.name AS station_name
       ${base} ORDER BY s.scanned_at DESC, s.id DESC LIMIT ${lim} OFFSET ${off}`, params);
  return {
    total: Number(n), limit: lim, offset: off,
    items: rows.map((r) => ({
      id: r.id, result: r.result, scannedAt: r.scanned_at, ticketId: r.ticket_id, holderName: r.holder_name,
      fromStation: r.from_name, toStation: r.to_name, inspector: r.inspector_name || null, station: r.station_name || null,
    })),
  };
}

module.exports = { listForPassenger, listForAdmin };

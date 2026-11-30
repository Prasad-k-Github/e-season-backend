// Fare schedule kept in the database: filtered listing, edit, delete and bulk import (CSV).
// Nothing here knows any fare amounts; they all come from the fares table or the file the admin uploads.
const { z } = require('zod');
const db = require('../db');
const { bad, notFound } = require('../utils/httpError');
const { isIsoDate } = require('../utils/validators');
const { newId } = require('../utils/crypto');
const { audit } = require('./audit');

const CLASSES = ['first', 'second', 'third'];
const PERIODS = ['weekly', 'monthly', 'quarterly'];
const TYPES = ['government', 'private'];
const MAX_ROWS = 5000;

/** Minimal CSV reader (quotes, commas, CRLF). Returns an array of string arrays. */
function parseCsv(text) {
  const rows = []; let row = []; let cur = ''; let q = false;
  const s = String(text || '').replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"' && s[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cur); cur = '';
      if (row.some((x) => x.trim() !== '')) rows.push(row);
      row = [];
    } else cur += c;
  }
  row.push(cur);
  if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows;
}

const HEADERS = { from: 'from', fromstation: 'from', to: 'to', tostation: 'to', class: 'ticketClass', ticketclass: 'ticketClass',
  period: 'period', season: 'period', seasontype: 'period', passengertype: 'passengerType', for: 'passengerType',
  amount: 'amountLkr', amountlkr: 'amountLkr', lkr: 'amountLkr', effectivefrom: 'effectiveFrom', from_date: 'effectiveFrom' };

/** CSV text with a header row -> row objects. Header names are forgiving (From, To, Class, Season, Passenger type, Amount LKR, Effective from). */
function csvToRows(text) {
  const table = parseCsv(text);
  if (table.length < 2) throw bad('The file needs a header row and at least one fare', 'empty_file');
  const keys = table[0].map((h) => HEADERS[h.trim().toLowerCase().replace(/[^a-z_]/g, '')]);
  for (const need of ['from', 'to', 'ticketClass', 'period', 'amountLkr']) {
    if (!keys.includes(need)) throw bad(`Missing column: ${need === 'amountLkr' ? 'Amount' : need}`, 'missing_column');
  }
  return table.slice(1).map((cells) => {
    const o = {};
    keys.forEach((k, i) => { if (k) o[k] = (cells[i] ?? '').trim(); });
    return o;
  });
}

const rowSchema = z.object({
  from: z.string().min(1), to: z.string().min(1),
  ticketClass: z.string().transform((v) => v.toLowerCase()).pipe(z.enum(CLASSES)),
  period: z.string().transform((v) => v.toLowerCase()).pipe(z.enum(PERIODS)),
  passengerType: z.string().optional().transform((v) => (v ? v.toLowerCase() : '')).transform((v) => (['', 'both', 'all'].includes(v) ? null : v))
    .pipe(z.enum(TYPES).nullable()),
  amountLkr: z.coerce.number().nonnegative().max(1000000),
  effectiveFrom: z.string().optional().transform((v) => v || undefined).refine((v) => v === undefined || isIsoDate(v), 'Use YYYY-MM-DD'),
});

/**
 * Insert or update many fares. A row that matches an existing fare (same route, class, season,
 * passenger type and effective date) updates its amount. Bad rows are reported, good rows still go in.
 */
async function importFares(admin, body) {
  const rows = Array.isArray(body?.rows) ? body.rows : (typeof body?.csv === 'string' ? csvToRows(body.csv) : null);
  if (!rows || rows.length === 0) throw bad('Send fares as CSV text or a list of rows', 'no_rows');
  if (rows.length > MAX_ROWS) throw bad(`At most ${MAX_ROWS} fares per import`, 'too_many_rows');

  const byName = new Map();
  for (const s of await db.query('SELECT id, name FROM stations')) byName.set(s.name.trim().toLowerCase(), s.id);
  const today = new Date().toISOString().slice(0, 10);
  const result = { added: 0, updated: 0, errors: [] };

  for (let i = 0; i < rows.length; i++) {
    const line = i + 2; // header is line 1
    const p = rowSchema.safeParse(rows[i]);
    if (!p.success) { result.errors.push({ line, message: p.error.issues[0].message === 'Invalid input' ? `Check ${p.error.issues[0].path.join('')}` : `${p.error.issues[0].path.join('')}: ${p.error.issues[0].message}` }); continue; }
    const d = p.data;
    const from = byName.get(d.from.toLowerCase()); const to = byName.get(d.to.toLowerCase());
    if (!from) { result.errors.push({ line, message: `Unknown station: ${d.from}` }); continue; }
    if (!to) { result.errors.push({ line, message: `Unknown station: ${d.to}` }); continue; }
    if (from === to) { result.errors.push({ line, message: 'From and To are the same station' }); continue; }
    const eff = d.effectiveFrom || today;
    const existing = await db.query(
      `SELECT id FROM fares WHERE from_station_id = ? AND to_station_id = ? AND ticket_class = ? AND period = ?
          AND effective_from = ? AND ${d.passengerType ? 'passenger_type = ?' : 'passenger_type IS NULL'}`,
      [from, to, d.ticketClass, d.period, eff, ...(d.passengerType ? [d.passengerType] : [])]);
    if (existing.length) {
      await db.execute('UPDATE fares SET amount_lkr = ? WHERE id = ?', [d.amountLkr, existing[0].id]);
      result.updated++;
    } else {
      await db.execute(
        `INSERT INTO fares (id, from_station_id, to_station_id, ticket_class, period, passenger_type, amount_lkr, effective_from)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [newId(), from, to, d.ticketClass, d.period, d.passengerType, d.amountLkr, eff]);
      result.added++;
    }
  }
  if (admin) await audit({ staffId: admin.id, action: 'fare.imported', entity: 'fare', entityId: null });
  return result;
}

/** Filtered, paged list plus counts per category (class, season, passenger type) for the same search. */
async function listFares(query = {}) {
  const where = []; const args = [];
  const q = String(query.q || '').trim().toLowerCase();
  if (q) { where.push('(LOWER(a.name) LIKE ? OR LOWER(b.name) LIKE ?)'); args.push(`%${q}%`, `%${q}%`); }
  const eq = (col, v, allowed) => {
    if (v === undefined || v === '') return;
    if (col === 'f.passenger_type' && v === 'both') { where.push('f.passenger_type IS NULL'); return; }
    if (!allowed.includes(v)) throw bad(`Unknown filter value: ${v}`, 'bad_filter');
    where.push(`${col} = ?`); args.push(v);
  };
  eq('f.ticket_class', query.ticketClass, CLASSES);
  eq('f.period', query.period, PERIODS);
  eq('f.passenger_type', query.passengerType, TYPES);
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const from = `FROM fares f JOIN stations a ON a.id = f.from_station_id JOIN stations b ON b.id = f.to_station_id ${w}`;

  const ORDER = {
    route: 'a.name, b.name, f.ticket_class, f.period, f.effective_from DESC',
    amount_asc: 'f.amount_lkr ASC, a.name, b.name',
    amount_desc: 'f.amount_lkr DESC, a.name, b.name',
  };
  if (query.sort && !ORDER[query.sort]) throw bad(`Unknown sort: ${query.sort}`, 'bad_sort');
  const orderBy = ORDER[query.sort || 'route'];
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 200);
  const offset = Math.max(parseInt(query.offset, 10) || 0, 0);
  const [{ n }] = await db.query(`SELECT COUNT(*) AS n ${from}`, args);
  const rows = await db.query(
    `SELECT f.id, f.ticket_class, f.period, f.passenger_type, f.amount_lkr, f.effective_from, a.name AS from_name, b.name AS to_name
       ${from} ORDER BY ${orderBy} LIMIT ${limit} OFFSET ${offset}`, args);

  const counts = async (col) => {
    const r = await db.query(`SELECT ${col} AS k, COUNT(*) AS n ${from} GROUP BY ${col}`, args);
    return Object.fromEntries(r.map((x) => [x.k === null ? 'both' : x.k, Number(x.n)]));
  };
  return {
    total: Number(n), limit, offset,
    items: rows.map((r) => ({
      id: r.id, fromStation: r.from_name, toStation: r.to_name, ticketClass: r.ticket_class, period: r.period,
      passengerType: r.passenger_type, amountLkr: Number(r.amount_lkr), effectiveFrom: r.effective_from,
    })),
    categories: { ticketClass: await counts('f.ticket_class'), period: await counts('f.period'), passengerType: await counts('f.passenger_type') },
  };
}

const amountSchema = z.object({ amountLkr: z.number().nonnegative().max(1000000) });

async function updateFare(admin, id, body) {
  const { amountLkr } = amountSchema.parse(body);
  const r = await db.execute('UPDATE fares SET amount_lkr = ? WHERE id = ?', [amountLkr, id]);
  if (!r.affectedRows) throw notFound('Fare not found');
  await audit({ staffId: admin.id, action: 'fare.updated', entity: 'fare', entityId: id });
  return { id, amountLkr };
}

async function deleteFare(admin, id) {
  const r = await db.execute('DELETE FROM fares WHERE id = ?', [id]);
  if (!r.affectedRows) throw notFound('Fare not found');
  await audit({ staffId: admin.id, action: 'fare.deleted', entity: 'fare', entityId: id });
  return { deleted: true };
}

module.exports = { parseCsv, csvToRows, importFares, listFares, updateFare, deleteFare };

// Train times kept in the database and loaded from a CSV, like fares. Nothing here knows any train;
// the rows come from the file the admin uploads. Rows with Source "sample" are invented demo data.
const db = require('../db');
const { bad } = require('../utils/httpError');
const { newId } = require('../utils/crypto');
const { audit } = require('./audit');
const { parseCsv } = require('./fares');

const MAX_ROWS = 20000;
const DAY_NAMES = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const HEADERS = { from: 'from', fromstation: 'from', to: 'to', tostation: 'to', trainno: 'no', trainnumber: 'no', no: 'no',
  trainname: 'name', name: 'name', type: 'type', traintype: 'type', departs: 'departs', departure: 'departs', depart: 'departs',
  arrives: 'arrives', arrival: 'arrives', arrive: 'arrives', runson: 'days', days: 'days', frequency: 'days', source: 'source' };

function csvToRows(text) {
  const table = parseCsv(text);
  if (table.length < 2) throw bad('The file needs a header row and at least one train', 'empty_file');
  const keys = table[0].map((h) => HEADERS[h.trim().toLowerCase().replace(/[^a-z]/g, '')]);
  for (const need of ['from', 'to', 'no', 'departs', 'arrives']) {
    if (!keys.includes(need)) throw bad(`Missing column: ${need === 'no' ? 'Train no' : need}`, 'missing_column');
  }
  return table.slice(1).map((cells) => {
    const o = {};
    keys.forEach((k, i) => { if (k) o[k] = (cells[i] ?? '').trim(); });
    return o;
  });
}

/** 'Daily', 'Weekdays', 'Weekends', 'Saturday', 'Mon;Wed;Fri' -> '1111111' style Mon..Sun mask, or null if not understood. */
function parseDays(text) {
  const t = String(text || '').trim().toLowerCase();
  if (!t || ['daily', 'all', 'every day', 'everyday'].includes(t)) return '1111111';
  if (['weekdays', 'weekday', 'mon-fri'].includes(t)) return '1111100';
  if (['weekends', 'weekend', 'sat-sun'].includes(t)) return '0000011';
  const mask = [0, 0, 0, 0, 0, 0, 0];
  for (const part of t.split(/[;/+&\s]+/).filter(Boolean)) {
    const i = DAY_NAMES.indexOf(part.slice(0, 3));
    if (i < 0) return null;
    mask[i] = 1;
  }
  return mask.some(Boolean) ? mask.join('') : null;
}

const validTime = (v) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(v);
const padTime = (v) => (v.length === 4 ? `0${v}` : v);
const minutes = (v) => Number(v.slice(0, 2)) * 60 + Number(v.slice(3, 5));

async function importTimetable(admin, body) {
  const rows = Array.isArray(body?.rows) ? body.rows : (typeof body?.csv === 'string' ? csvToRows(body.csv) : null);
  if (!rows || rows.length === 0) throw bad('Send the timetable as CSV text or a list of rows', 'no_rows');
  if (rows.length > MAX_ROWS) throw bad(`At most ${MAX_ROWS} rows per import`, 'too_many_rows');

  const byName = new Map();
  for (const s of await db.query('SELECT id, name FROM stations')) byName.set(s.name.trim().toLowerCase(), s.id);
  const result = { added: 0, updated: 0, errors: [] };

  for (let i = 0; i < rows.length; i++) {
    const line = i + 2;
    const r = rows[i];
    const err = (message) => { result.errors.push({ line, message }); };
    const from = byName.get(String(r.from || '').toLowerCase());
    const to = byName.get(String(r.to || '').toLowerCase());
    if (!from) { err(`Unknown station: ${r.from || ''}`); continue; }
    if (!to) { err(`Unknown station: ${r.to || ''}`); continue; }
    if (from === to) { err('From and To are the same station'); continue; }
    const no = String(r.no || '').trim();
    if (!no || no.length > 30) { err('Train no is missing or too long'); continue; }
    if (!validTime(r.departs || '') || !validTime(r.arrives || '')) { err('Times must look like 06:35'); continue; }
    const days = parseDays(r.days);
    if (!days) { err(`Runs on not understood: ${r.days}`); continue; }
    const d = { name: (r.name || '').slice(0, 150) || null, type: (r.type || '').slice(0, 40) || null,
      departs: padTime(r.departs), arrives: padTime(r.arrives), source: (r.source || 'official').toLowerCase().slice(0, 40) };
    const existing = await db.one('SELECT id FROM train_times WHERE train_no = ? AND from_station_id = ? AND to_station_id = ?', [no, from, to]);
    if (existing) {
      await db.execute('UPDATE train_times SET train_name = ?, train_type = ?, departs = ?, arrives = ?, days = ?, source = ? WHERE id = ?',
        [d.name, d.type, d.departs, d.arrives, days, d.source, existing.id]);
      result.updated++;
    } else {
      await db.execute(
        `INSERT INTO train_times (id, train_no, train_name, train_type, from_station_id, to_station_id, departs, arrives, days, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [newId(), no, d.name, d.type, from, to, d.departs, d.arrives, days, d.source]);
      result.added++;
    }
  }
  if (admin) await audit({ staffId: admin.id, action: 'timetable.imported', entity: 'timetable', entityId: null, details: { added: result.added, updated: result.updated } });
  return result;
}

/** Trains from one station to another that run on a date, leaving at or after a time (default: all day). */
async function search(query = {}) {
  const { from, to } = query;
  if (!from || !to) throw bad('Choose where you are leaving from and going to', 'missing_stations');
  if (from === to) throw bad('From and To must be different stations', 'same_station');
  const date = query.date || new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw bad('Date must look like 2026-12-31', 'bad_date');
  const after = query.after || '00:00';
  if (!validTime(after)) throw bad('Time must look like 06:35', 'bad_time');
  const dayIdx = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
  const rows = await db.query(
    `SELECT train_no, train_name, train_type, departs, arrives, days, source FROM train_times
      WHERE from_station_id = ? AND to_station_id = ? ORDER BY departs`, [from, to]);
  const items = rows
    .filter((r) => r.days[dayIdx] === '1' && minutes(r.departs) >= minutes(padTime(after)))
    .map((r) => {
      let dur = minutes(r.arrives) - minutes(r.departs);
      if (dur < 0) dur += 1440;
      return { trainNo: r.train_no, name: r.train_name, type: r.train_type, departs: r.departs, arrives: r.arrives,
        durationMinutes: dur, source: r.source };
    });
  return { date, items, isSample: items.some((x) => x.source === 'sample') };
}

async function summary() {
  const [t] = await db.query('SELECT COUNT(*) AS n, COUNT(DISTINCT train_no) AS trains FROM train_times');
  const sources = await db.query('SELECT source, COUNT(*) AS n FROM train_times GROUP BY source');
  return { rows: Number(t.n), trains: Number(t.trains), sources: sources.map((s) => ({ source: s.source, rows: Number(s.n) })) };
}

module.exports = { importTimetable, search, summary, parseDays, csvToRows };

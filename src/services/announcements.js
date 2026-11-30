// Notices written by admins (delays, timetable changes, holiday trains...) for the passenger app's home screen.
const { z } = require('zod');
const db = require('../db');
const { bad, notFound } = require('../utils/httpError');
const { isIsoDate } = require('../utils/validators');
const { newId } = require('../utils/crypto');
const { todayLK } = require('../utils/time');
const { audit } = require('./audit');

const schema = z.object({
  title: z.string().trim().min(3, 'Title is too short').max(150),
  body: z.string().trim().min(3, 'Write the notice').max(2000),
  pinned: z.boolean().optional().default(false),
  startsOn: z.string().refine(isIsoDate, 'Start date must look like 2026-12-31').optional(),
  endsOn: z.string().refine(isIsoDate, 'End date must look like 2026-12-31').nullable().optional(),
});

const row = (r) => ({ id: r.id, title: r.title, body: r.body, pinned: !!r.pinned,
  startsOn: String(r.starts_on).slice(0, 10), endsOn: r.ends_on ? String(r.ends_on).slice(0, 10) : null });

/** Passengers: notices that are running today, pinned first, newest first. */
async function listActive() {
  const today = todayLK();
  const rows = await db.query(
    `SELECT * FROM announcements WHERE starts_on <= ? AND (ends_on IS NULL OR ends_on >= ?)
      ORDER BY pinned DESC, starts_on DESC, created_at DESC LIMIT 20`, [today, today]);
  return { items: rows.map(row) };
}

async function listAll() {
  const rows = await db.query('SELECT * FROM announcements ORDER BY starts_on DESC, created_at DESC LIMIT 200');
  const today = todayLK();
  return { items: rows.map((r) => ({ ...row(r),
    state: String(r.starts_on).slice(0, 10) > today ? 'scheduled' : (r.ends_on && String(r.ends_on).slice(0, 10) < today ? 'ended' : 'live') })) };
}

function parse(body) {
  const d = schema.parse(body);
  const startsOn = d.startsOn || todayLK();
  if (d.endsOn && d.endsOn < startsOn) throw bad('The end date must be on or after the start date', 'bad_dates');
  return { ...d, startsOn, endsOn: d.endsOn || null };
}

async function create(admin, body) {
  const d = parse(body);
  const id = newId();
  await db.execute(
    'INSERT INTO announcements (id, title, body, pinned, starts_on, ends_on, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, d.title, d.body, d.pinned ? 1 : 0, d.startsOn, d.endsOn, admin.id]);
  await audit({ staffId: admin.id, action: 'announcement.created', entity: 'announcement', entityId: id, details: { title: d.title } });
  return { id };
}

async function update(admin, id, body) {
  const d = parse(body);
  const r = await db.execute('UPDATE announcements SET title = ?, body = ?, pinned = ?, starts_on = ?, ends_on = ? WHERE id = ?',
    [d.title, d.body, d.pinned ? 1 : 0, d.startsOn, d.endsOn, id]);
  if (!r.affectedRows) throw notFound('Announcement not found');
  await audit({ staffId: admin.id, action: 'announcement.updated', entity: 'announcement', entityId: id, details: { title: d.title } });
  return { id };
}

async function remove(admin, id) {
  const r = await db.execute('DELETE FROM announcements WHERE id = ?', [id]);
  if (!r.affectedRows) throw notFound('Announcement not found');
  await audit({ staffId: admin.id, action: 'announcement.deleted', entity: 'announcement', entityId: id });
  return { ok: true };
}

module.exports = { listActive, listAll, create, update, remove };

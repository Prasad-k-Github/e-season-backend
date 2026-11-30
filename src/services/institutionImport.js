// Bulk-load government institutions from a CSV, so the list lives in the database, not in code.
// Columns: Name, Official number (optional). A row whose name already exists updates its official number.
const db = require('../db');
const { bad } = require('../utils/httpError');
const { newId, randomToken } = require('../utils/crypto');
const { nowSql } = require('../utils/time');
const { audit } = require('./audit');
const { parseCsv } = require('./fares');

const MAX_ROWS = 2000;
const HEADERS = { name: 'name', institution: 'name', department: 'name', officialnumber: 'ref', officialref: 'ref', ref: 'ref', number: 'ref', regno: 'ref' };

function csvToRows(text) {
  const table = parseCsv(text);
  if (table.length < 2) throw bad('The file needs a header row and at least one institution', 'empty_file');
  const keys = table[0].map((h) => HEADERS[h.trim().toLowerCase().replace(/[^a-z]/g, '')]);
  if (!keys.includes('name')) throw bad('Missing column: Name', 'missing_column');
  return table.slice(1).map((cells) => {
    const o = {};
    keys.forEach((k, i) => { if (k) o[k] = (cells[i] ?? '').trim(); });
    return o;
  });
}

async function importInstitutions(admin, body) {
  const rows = Array.isArray(body?.rows) ? body.rows : (typeof body?.csv === 'string' ? csvToRows(body.csv) : null);
  if (!rows || rows.length === 0) throw bad('Send institutions as CSV text or a list of rows', 'no_rows');
  if (rows.length > MAX_ROWS) throw bad(`At most ${MAX_ROWS} institutions per import`, 'too_many_rows');

  const byName = new Map();
  for (const r of await db.query('SELECT id, name, official_ref FROM institutions')) byName.set(r.name.trim().toLowerCase(), r);
  const refsUsed = new Set((await db.query('SELECT official_ref FROM institutions WHERE official_ref IS NOT NULL')).map((r) => r.official_ref));
  const result = { added: 0, updated: 0, unchanged: 0, errors: [] };

  for (let i = 0; i < rows.length; i++) {
    const line = i + 2;
    const name = String(rows[i].name || '').trim();
    const ref = String(rows[i].ref || '').trim() || null;
    if (name.length < 3 || name.length > 255) { result.errors.push({ line, message: 'Name must be 3 to 255 characters' }); continue; }
    if (ref && ref.length > 100) { result.errors.push({ line, message: 'Official number is too long' }); continue; }
    const key = name.toLowerCase();
    const existing = byName.get(key);
    if (existing) {
      if (ref && ref !== existing.official_ref) {
        if (refsUsed.has(ref)) { result.errors.push({ line, message: `Official number ${ref} belongs to another institution` }); continue; }
        await db.execute('UPDATE institutions SET official_ref = ? WHERE id = ?', [ref, existing.id]);
        refsUsed.add(ref); existing.official_ref = ref; result.updated++;
      } else result.unchanged++;
      continue;
    }
    if (ref && refsUsed.has(ref)) { result.errors.push({ line, message: `Official number ${ref} belongs to another institution` }); continue; }
    const id = newId();
    await db.execute(
      'INSERT INTO institutions (id, name, org_auth_code, official_ref, is_active, registered_at) VALUES (?, ?, ?, ?, 1, ?)',
      [id, name, `ORG-${randomToken(4).toUpperCase()}`, ref, nowSql()]);
    byName.set(key, { id, name, official_ref: ref });
    if (ref) refsUsed.add(ref);
    result.added++;
  }
  if (admin) await audit({ staffId: admin.id, action: 'institution.imported', entity: 'institution', entityId: null, details: { added: result.added, updated: result.updated } });
  return result;
}

module.exports = { importInstitutions, csvToRows };

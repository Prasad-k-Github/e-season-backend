// Demo data for the prototype. EVERYTHING HERE IS SAMPLE DATA: the fares are invented and are not
// Sri Lanka Railways' real fares, the institutions are examples, and the passwords are demo passwords.
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { importInstitutions } = require('../src/services/institutionImport');
const { importTimetable } = require('../src/services/timetable');
const { importFares } = require('../src/services/fares');
const db = require('../src/db');
const { newId } = require('../src/utils/crypto');
const { nowSql } = require('../src/utils/time');

const LINES = {
  Coastal: ['Colombo Fort', 'Bambalapitiya', 'Wellawatte', 'Dehiwala', 'Mount Lavinia', 'Moratuwa',
    'Panadura', 'Kalutara South', 'Aluthgama', 'Hikkaduwa', 'Galle'],
  Main: ['Colombo Fort', 'Maradana', 'Ragama', 'Gampaha', 'Veyangoda', 'Polgahawela', 'Peradeniya', 'Kandy'],
};
const SEAT_RESERVATION = new Set(['Colombo Fort', 'Maradana', 'Ragama', 'Gampaha', 'Kandy', 'Galle', 'Panadura']);

const INSTITUTIONS = [
  ['Ministry of Education (demo)', 'DEMO-EDU-2026'],
  ['Ministry of Health (demo)', 'DEMO-HEALTH-2026'],
  ['Department of Railways (demo)', 'DEMO-RAIL-2026'],
  ['Provincial Council Western (demo)', 'DEMO-WPC-2026'],
];

const DEMO_PASSWORD = process.env.SEED_STAFF_PASSWORD || 'ChangeMe#2026';

async function main() {
  const now = nowSql();

  // stations
  const stationIds = {};
  for (const [line, names] of Object.entries(LINES)) {
    for (const [i, name] of names.entries()) {
      if (!stationIds[name]) {
        stationIds[name] = newId();
        await db.execute(
          'INSERT IGNORE INTO stations (id, name, line, line_order, has_seat_reservation) VALUES (?, ?, ?, ?, ?)',
          [stationIds[name], name, line, i + 1, SEAT_RESERVATION.has(name) ? 1 : 0]);
      }
    }
  }
  // IDs may already exist from an earlier run: read them back.
  for (const s of await db.query('SELECT id, name FROM stations')) stationIds[s.name] = s.id;

  // fares: loaded from db/sample-fares.csv (invented numbers). Use `npm run fares:import <file.csv>` for your own.
  const fares = await importFares(null, { csv: fs.readFileSync(path.join(__dirname, '..', 'db', 'sample-fares.csv'), 'utf8') });
  console.log(`Fares: ${fares.added} added, ${fares.updated} already there.`);
  if (fares.errors.length) console.warn('Fare rows skipped:', fares.errors.slice(0, 5));

  // train times: db/sample-timetable.csv is INVENTED demo data (Source = sample), not Sri Lanka Railways' timetable.
  const tt = await importTimetable(null, { csv: fs.readFileSync(path.join(__dirname, '..', 'db', 'sample-timetable.csv'), 'utf8') });
  console.log(`Sample train times: ${tt.added} added, ${tt.updated} already there.`);
  // institutions: the real list comes from db/sample-institutions.csv (official numbers left blank on purpose; add yours).
  const inst = await importInstitutions(null, { csv: fs.readFileSync(path.join(__dirname, '..', 'db', 'sample-institutions.csv'), 'utf8') });
  console.log(`Institutions from CSV: ${inst.added} added, ${inst.unchanged + inst.updated} already there.`);
  // institutions
  const institutionIds = {};
  for (const [name, code] of INSTITUTIONS) {
    await db.execute(
      'INSERT IGNORE INTO institutions (id, name, org_auth_code, is_active, registered_at) VALUES (?, ?, ?, 1, ?)',
      [newId(), name, code, now]);
  }
  for (const i of await db.query('SELECT id, name FROM institutions')) institutionIds[i.name] = i.id;

  // staff
  const hash = await bcrypt.hash(DEMO_PASSWORD, 10);
  const staff = [
    ['Demo Admin', 'admin@eseason.test', 'admin', null, null],
    ['Demo Station Staff (Colombo Fort)', 'station@eseason.test', 'station_staff', stationIds['Colombo Fort'], null],
    ['Demo Station Staff (Galle)', 'galle@eseason.test', 'station_staff', stationIds['Galle'], null],
    ['Demo Officer (Education)', 'officer.edu@eseason.test', 'institution_officer', null,
      institutionIds['Ministry of Education (demo)']],
    ['Demo Officer (Health)', 'officer.health@eseason.test', 'institution_officer', null,
      institutionIds['Ministry of Health (demo)']],
  ];
  for (const [fullName, email, role, stationId, institutionId] of staff) {
    await db.execute(
      `INSERT IGNORE INTO staff_users (id, full_name, email, password_hash, role, station_id, institution_id, is_active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [newId(), fullName, email, hash, role, stationId, institutionId, now]);
  }

  console.log('Seeded stations, sample fares, institutions and demo staff.');
  console.log(`Demo staff password: ${DEMO_PASSWORD}  (change it for anything beyond a demo)`);
  console.log('Demo org codes:', INSTITUTIONS.map(([n, c]) => `${n}: ${c}`).join(' | '));
}

main()
  .then(() => db.close())
  .catch(async (err) => {
    console.error('db:seed failed:', err.message);
    await db.close();
    process.exit(1);
  });

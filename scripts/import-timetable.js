// Usage: npm run timetable:import -- path/to/timetable.csv
// Columns: From, To, Train no, Train name, Type, Departs, Arrives, Runs on, Source (Source "sample" marks invented demo data).
// Station names must already exist. A row for the same train and stations updates its times.
const fs = require('fs');
const db = require('../src/db');
const { importTimetable } = require('../src/services/timetable');

const file = process.argv[2];
if (!file) { console.error('Give the CSV file: npm run timetable:import -- db/sample-timetable.csv'); process.exit(1); }

importTimetable(null, { csv: fs.readFileSync(file, 'utf8') })
  .then((r) => {
    console.log(`Timetable: ${r.added} added, ${r.updated} updated, ${r.errors.length} skipped.`);
    r.errors.slice(0, 20).forEach((e) => console.log(`  line ${e.line}: ${e.message}`));
  })
  .then(() => db.close())
  .catch(async (e) => { console.error('timetable:import failed:', e.message); await db.close(); process.exit(1); });

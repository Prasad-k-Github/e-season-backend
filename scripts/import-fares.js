// Usage: npm run fares:import -- path/to/fares.csv
// Columns: From, To, Class (first|second|third), Season (weekly|monthly|quarterly),
//          Passenger type (Both|Government|Private), Amount LKR, Effective from (YYYY-MM-DD, optional).
// Station names must already exist. Rows that match an existing fare update its amount.
const fs = require('fs');
const db = require('../src/db');
const { importFares } = require('../src/services/fares');

const file = process.argv[2];
if (!file) { console.error('Give the CSV file: npm run fares:import -- fares.csv'); process.exit(1); }

importFares(null, { csv: fs.readFileSync(file, 'utf8') })
  .then((r) => {
    console.log(`Fares: ${r.added} added, ${r.updated} updated, ${r.errors.length} skipped.`);
    r.errors.slice(0, 20).forEach((e) => console.log(`  line ${e.line}: ${e.message}`));
  })
  .then(() => db.close())
  .catch(async (e) => { console.error('fares:import failed:', e.message); await db.close(); process.exit(1); });

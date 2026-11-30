// Usage: npm run institutions:import -- path/to/institutions.csv
// Columns: Name, Official number (optional). Existing names are kept (their official number is updated if given).
const fs = require('fs');
const db = require('../src/db');
const { importInstitutions } = require('../src/services/institutionImport');

const file = process.argv[2];
if (!file) { console.error('Give the CSV file: npm run institutions:import -- db/sample-institutions.csv'); process.exit(1); }

importInstitutions(null, { csv: fs.readFileSync(file, 'utf8') })
  .then((r) => {
    console.log(`Institutions: ${r.added} added, ${r.updated} updated, ${r.unchanged} already there, ${r.errors.length} skipped.`);
    r.errors.slice(0, 20).forEach((e) => console.log(`  line ${e.line}: ${e.message}`));
  })
  .then(() => db.close())
  .catch(async (e) => { console.error('institutions:import failed:', e.message); await db.close(); process.exit(1); });

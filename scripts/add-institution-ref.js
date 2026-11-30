// Adds institutions.official_ref (official gazette / Treasury number) to an existing e_season database.
// Safe to run twice. A fresh `npm run db:init` / `npm run db:reset` already includes it.
const mysql = require('mysql2/promise');
const config = require('../src/config');

(async () => {
  const conn = await mysql.createConnection({
    host: config.db.host, port: config.db.port, user: config.db.user,
    password: config.db.password, database: config.db.database,
  });
  try {
    const [cols] = await conn.query("SHOW COLUMNS FROM institutions LIKE 'official_ref'");
    if (cols.length === 0) {
      await conn.query('ALTER TABLE institutions ADD COLUMN official_ref VARCHAR(100) NULL AFTER org_auth_code');
      await conn.query('ALTER TABLE institutions ADD UNIQUE KEY uq_institutions_ref (official_ref)');
    }
    console.log('institutions.official_ref is ready.');
  } finally {
    await conn.end();
  }
})().catch((err) => { console.error('migration failed:', err.message); process.exit(1); });

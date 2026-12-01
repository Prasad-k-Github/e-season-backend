// Adds season_tickets.renewal_reminded_at (expiry reminders) to an existing e_season database. Safe to run twice.
// A fresh `npm run db:init` / `npm run db:reset` already includes it.
const mysql = require('mysql2/promise');
const config = require('../src/config');

(async () => {
  const conn = await mysql.createConnection({
    host: config.db.host, port: config.db.port, user: config.db.user,
    password: config.db.password, database: config.db.database,
  });
  try {
    const [cols] = await conn.query("SHOW COLUMNS FROM season_tickets LIKE 'renewal_reminded_at'");
    if (cols.length === 0) {
      await conn.query('ALTER TABLE season_tickets ADD COLUMN renewal_reminded_at DATETIME NULL AFTER revoked_at');
      console.log('Added season_tickets.renewal_reminded_at.');
    } else {
      console.log('season_tickets.renewal_reminded_at already exists.');
    }
  } finally {
    await conn.end();
  }
})().catch((err) => { console.error('migration failed:', err.message); process.exit(1); });

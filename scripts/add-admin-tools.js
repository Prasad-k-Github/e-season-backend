// Adds the columns used by the admin passenger and ticket tools:
//   users.is_disabled / disabled_reason, season_tickets.revoked_reason / revoked_at.
// Safe to run twice. A fresh `npm run db:init` / `npm run db:reset` already includes them.
const mysql = require('mysql2/promise');
const config = require('../src/config');

(async () => {
  const conn = await mysql.createConnection({
    host: config.db.host, port: config.db.port, user: config.db.user,
    password: config.db.password, database: config.db.database,
  });
  try {
    const has = async (table, col) => (await conn.query(`SHOW COLUMNS FROM ${table} LIKE ?`, [col]))[0].length > 0;
    const add = [
      ['users', 'is_disabled', 'TINYINT(1) NOT NULL DEFAULT 0'], ['users', 'disabled_reason', 'TEXT NULL'],
      ['season_tickets', 'revoked_reason', 'TEXT NULL'], ['season_tickets', 'revoked_at', 'DATETIME NULL'],
    ];
    for (const [table, col, def] of add) if (!(await has(table, col))) await conn.query(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
    console.log('Admin tool columns are ready.');
  } finally {
    await conn.end();
  }
})().catch((err) => { console.error('migration failed:', err.message); process.exit(1); });

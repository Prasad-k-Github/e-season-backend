// Adds the password_resets table to an existing e_season database. Safe to run twice.
// A fresh `npm run db:init` / `npm run db:reset` already includes it.
const mysql = require('mysql2/promise');
const config = require('../src/config');

(async () => {
  const conn = await mysql.createConnection({
    host: config.db.host, port: config.db.port, user: config.db.user,
    password: config.db.password, database: config.db.database,
  });
  try {
    await conn.query(`CREATE TABLE IF NOT EXISTS password_resets (
      id          CHAR(36)     NOT NULL,
      audience    VARCHAR(10)  NOT NULL,
      account_id  CHAR(36)     NOT NULL,
      code_hash   VARCHAR(255) NOT NULL,
      expires_at  DATETIME     NOT NULL,
      attempts    TINYINT      NOT NULL DEFAULT 0,
      consumed_at DATETIME     NULL,
      created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_pwreset_account (audience, account_id, created_at)
    ) ENGINE=InnoDB`);
    console.log('password_resets table is ready.');
  } finally {
    await conn.end();
  }
})().catch((err) => { console.error('migration failed:', err.message); process.exit(1); });

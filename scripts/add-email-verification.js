// Upgrades an existing e_season database for e-mail verification:
//   - adds users.email_verified_at
//   - creates the email_verifications table
// Safe to run twice. A fresh `npm run db:init` already includes both.
const mysql = require('mysql2/promise');
const config = require('../src/config');

(async () => {
  const conn = await mysql.createConnection({
    host: config.db.host, port: config.db.port, user: config.db.user,
    password: config.db.password, database: config.db.database,
  });
  try {
    const [col] = await conn.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'email_verified_at'");
    if (col.length) {
      console.log('users.email_verified_at already exists.');
    } else {
      await conn.query('ALTER TABLE users ADD COLUMN email_verified_at DATETIME NULL AFTER email');
      console.log('Added users.email_verified_at (existing passengers show emailVerified: false).');
    }

    // An older/different email_verifications table (without these columns) would break the server.
    // It only holds short-lived one-time codes, so it is safe to rebuild.
    const [cols] = await conn.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'email_verifications'");
    const have = new Set(cols.map((c) => String(c.column_name || c.COLUMN_NAME).toLowerCase()));
    const need = ['id', 'email', 'phone', 'code_hash', 'expires_at', 'attempts', 'consumed_at', 'created_at'];
    if (have.size && need.some((n) => !have.has(n))) {
      await conn.query('DROP TABLE email_verifications');
      console.log('email_verifications had a different layout (columns: ' + [...have].join(', ') + '). Rebuilding it.');
    }

    await conn.query(`CREATE TABLE IF NOT EXISTS email_verifications (
      id          CHAR(36)     NOT NULL,
      email       VARCHAR(255) NOT NULL,
      phone       VARCHAR(15)  NOT NULL,
      code_hash   VARCHAR(255) NOT NULL,
      expires_at  DATETIME     NOT NULL,
      attempts    TINYINT      NOT NULL DEFAULT 0,
      consumed_at DATETIME     NULL,
      created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_email_ver (email, phone, created_at)
    ) ENGINE=InnoDB`);
    console.log('email_verifications table is ready.');
  } finally {
    await conn.end();
  }
})().catch((err) => { console.error('migration failed:', err.message); process.exit(1); });

// Adds the photo_changes table to an existing e_season database. Safe to run twice.
// A fresh `npm run db:init` / `npm run db:reset` already includes it.
const mysql = require('mysql2/promise');
const config = require('../src/config');

(async () => {
  const conn = await mysql.createConnection({
    host: config.db.host, port: config.db.port, user: config.db.user,
    password: config.db.password, database: config.db.database,
  });
  try {
    await conn.query(`CREATE TABLE IF NOT EXISTS photo_changes (
  id          CHAR(36)     NOT NULL,
  user_id     CHAR(36)     NOT NULL,
  file_url    VARCHAR(255) NOT NULL,
  status      VARCHAR(20)  NOT NULL DEFAULT 'pending',  -- pending | approved | rejected
  reason      VARCHAR(500) NULL,
  decided_by  CHAR(36)     NULL,
  decided_at  DATETIME     NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_photo_changes_status (status, created_at),
  KEY idx_photo_changes_user (user_id, status)
) ENGINE=InnoDB`);
    console.log('photo_changes table is ready.');
  } finally {
    await conn.end();
  }
})().catch((err) => { console.error('migration failed:', err.message); process.exit(1); });

// Adds the announcements table to an existing e_season database. Safe to run twice.
// A fresh `npm run db:init` / `npm run db:reset` already includes it.
const mysql = require('mysql2/promise');
const config = require('../src/config');

(async () => {
  const conn = await mysql.createConnection({
    host: config.db.host, port: config.db.port, user: config.db.user,
    password: config.db.password, database: config.db.database,
  });
  try {
    await conn.query(`CREATE TABLE IF NOT EXISTS announcements (
  id          CHAR(36)     NOT NULL,
  title       VARCHAR(150) NOT NULL,
  body        TEXT         NOT NULL,
  pinned      TINYINT(1)   NOT NULL DEFAULT 0,
  starts_on   DATE         NOT NULL,
  ends_on     DATE         NULL,          -- NULL = until removed
  created_by  CHAR(36)     NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_announcements_window (starts_on, ends_on)
) ENGINE=InnoDB`);
    console.log('announcements table is ready.');
  } finally {
    await conn.end();
  }
})().catch((err) => { console.error('migration failed:', err.message); process.exit(1); });

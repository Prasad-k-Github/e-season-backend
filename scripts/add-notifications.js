// Adds the notifications table to an existing e_season database. Safe to run twice.
// A fresh `npm run db:init` / `npm run db:reset` already includes it.
const mysql = require('mysql2/promise');
const config = require('../src/config');

(async () => {
  const conn = await mysql.createConnection({
    host: config.db.host, port: config.db.port, user: config.db.user,
    password: config.db.password, database: config.db.database,
  });
  try {
    await conn.query(`CREATE TABLE IF NOT EXISTS notifications (
      id          CHAR(36)     NOT NULL,
      user_id     CHAR(36)     NOT NULL,
      title       VARCHAR(255) NOT NULL,
      body        TEXT         NOT NULL,
      read_at     DATETIME     NULL,
      created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_notif_user (user_id, created_at)
    ) ENGINE=InnoDB`);
    console.log('notifications table is ready.');
  } finally {
    await conn.end();
  }
})().catch((err) => { console.error('migration failed:', err.message); process.exit(1); });

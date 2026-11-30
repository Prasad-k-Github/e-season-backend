// Adds the train_times table to an existing e_season database. Safe to run twice.
// A fresh `npm run db:init` / `npm run db:reset` already includes it.
const mysql = require('mysql2/promise');
const config = require('../src/config');

(async () => {
  const conn = await mysql.createConnection({
    host: config.db.host, port: config.db.port, user: config.db.user,
    password: config.db.password, database: config.db.database,
  });
  try {
    await conn.query(`CREATE TABLE IF NOT EXISTS train_times (
      id              CHAR(36)     NOT NULL,
      train_no        VARCHAR(30)  NOT NULL,
      train_name      VARCHAR(150) NULL,
      train_type      VARCHAR(40)  NULL,
      from_station_id CHAR(36)     NOT NULL,
      to_station_id   CHAR(36)     NOT NULL,
      departs         CHAR(5)      NOT NULL,
      arrives         CHAR(5)      NOT NULL,
      days            CHAR(7)      NOT NULL DEFAULT '1111111',
      source          VARCHAR(40)  NOT NULL DEFAULT 'official',
      PRIMARY KEY (id),
      UNIQUE KEY uq_train_times (train_no, from_station_id, to_station_id),
      KEY idx_train_times_route (from_station_id, to_station_id, departs)
    ) ENGINE=InnoDB`);
    console.log('train_times table is ready.');
  } finally {
    await conn.end();
  }
})().catch((err) => { console.error('migration failed:', err.message); process.exit(1); });

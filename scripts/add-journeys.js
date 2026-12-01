// Adds the ticket_journeys table (start/end check-ins by inspectors) to an existing e_season database. Safe to run twice.
// A fresh `npm run db:init` / `npm run db:reset` already includes it.
const mysql = require('mysql2/promise');
const config = require('../src/config');

(async () => {
  const conn = await mysql.createConnection({
    host: config.db.host, port: config.db.port, user: config.db.user,
    password: config.db.password, database: config.db.database,
  });
  try {
    await conn.query(`CREATE TABLE IF NOT EXISTS ticket_journeys (
  id            CHAR(36)    NOT NULL DEFAULT (UUID()),
  ticket_id     CHAR(36)    NOT NULL,
  journey_date  DATE        NOT NULL,
  trip_no       TINYINT     NOT NULL DEFAULT 1,
  kind          ENUM('start','end') NOT NULL,
  station_id    CHAR(36)    NULL,               -- the inspector's station when it was recorded
  inspector_id  CHAR(36)    NULL,
  created_at    DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_journey_trip (ticket_id, journey_date, trip_no, kind),
  CONSTRAINT fk_journey_ticket    FOREIGN KEY (ticket_id)    REFERENCES season_tickets(id),
  CONSTRAINT fk_journey_inspector FOREIGN KEY (inspector_id) REFERENCES staff_users(id)
) ENGINE=InnoDB`);
    // databases created by the first version have no trip_no (one journey a day): upgrade them
    const [cols] = await conn.query("SHOW COLUMNS FROM ticket_journeys LIKE 'trip_no'");
    if (cols.length === 0) {
      await conn.query('ALTER TABLE ticket_journeys ADD COLUMN trip_no TINYINT NOT NULL DEFAULT 1 AFTER journey_date');
      await conn.query('ALTER TABLE ticket_journeys ADD UNIQUE KEY uq_journey_trip (ticket_id, journey_date, trip_no, kind)');
      // the old key must go second: the foreign key on ticket_id leans on one of the two
      await conn.query('ALTER TABLE ticket_journeys DROP INDEX uq_journey');
    }
    const [st] = await conn.query("SHOW COLUMNS FROM ticket_journeys LIKE 'station_id'");
    if (st.length === 0) await conn.query('ALTER TABLE ticket_journeys ADD COLUMN station_id CHAR(36) NULL AFTER kind');
    console.log('ticket_journeys table is ready.');
  } finally {
    await conn.end();
  }
})().catch((err) => { console.error('migration failed:', err.message); process.exit(1); });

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
  kind          ENUM('start','end') NOT NULL,
  inspector_id  CHAR(36)    NULL,
  created_at    DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_journey (ticket_id, journey_date, kind),
  CONSTRAINT fk_journey_ticket    FOREIGN KEY (ticket_id)    REFERENCES season_tickets(id),
  CONSTRAINT fk_journey_inspector FOREIGN KEY (inspector_id) REFERENCES staff_users(id)
) ENGINE=InnoDB`);
    console.log('ticket_journeys table is ready.');
  } finally {
    await conn.end();
  }
})().catch((err) => { console.error('migration failed:', err.message); process.exit(1); });

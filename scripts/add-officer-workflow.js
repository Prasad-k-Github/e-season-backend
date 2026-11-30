// Upgrades an existing e_season database for the officer workflow:
//   - staff_users.approval_status / rejection_reason (officers register themselves, an admin approves)
//   - gov_profiles.employment_status / removed_* (officers can remove employees)
//   - employment_changes table (profile changes and institution transfers)
//   - government applications waiting for an officer are released for payment (officers no longer approve them)
// Safe to run twice. A fresh `npm run db:init` / `npm run db:reset` already includes all of it.
const mysql = require('mysql2/promise');
const config = require('../src/config');

(async () => {
  const conn = await mysql.createConnection({
    host: config.db.host, port: config.db.port, user: config.db.user,
    password: config.db.password, database: config.db.database,
  });
  const hasColumn = async (table, column) => {
    const [r] = await conn.query(
      'SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
      [table, column]);
    return r.length > 0;
  };
  const addColumn = async (table, column, ddl) => {
    if (await hasColumn(table, column)) return console.log(`${table}.${column} already exists.`);
    await conn.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    console.log(`Added ${table}.${column}.`);
  };
  try {
    await addColumn('staff_users', 'approval_status', "ENUM('approved','pending','rejected') NOT NULL DEFAULT 'approved'");
    await addColumn('staff_users', 'rejection_reason', 'TEXT NULL');
    await addColumn('gov_profiles', 'employment_status', "ENUM('active','removed') NOT NULL DEFAULT 'active'");
    await addColumn('gov_profiles', 'removed_reason', 'TEXT NULL');
    await addColumn('gov_profiles', 'removed_at', 'DATETIME NULL');
    await addColumn('gov_profiles', 'removed_by', 'CHAR(36) NULL');

    await conn.query(`CREATE TABLE IF NOT EXISTS employment_changes (
      id                  CHAR(36)     NOT NULL,
      user_id             CHAR(36)     NOT NULL,
      from_institution_id CHAR(36)     NOT NULL,
      to_institution_id   CHAR(36)     NOT NULL,
      new_designation     VARCHAR(150) NULL,
      new_employee_no     VARCHAR(100) NULL,
      status              ENUM('pending','approved','rejected','cancelled') NOT NULL DEFAULT 'pending',
      reason              TEXT,
      requested_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      decided_by          CHAR(36)     NULL,
      decided_at          DATETIME     NULL,
      PRIMARY KEY (id),
      KEY idx_empchg_target (to_institution_id, status),
      KEY idx_empchg_user (user_id, status),
      CONSTRAINT fk_empchg_user FOREIGN KEY (user_id)             REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_empchg_from FOREIGN KEY (from_institution_id) REFERENCES institutions(id),
      CONSTRAINT fk_empchg_to   FOREIGN KEY (to_institution_id)   REFERENCES institutions(id),
      CONSTRAINT fk_empchg_by   FOREIGN KEY (decided_by)          REFERENCES staff_users(id)
    ) ENGINE=InnoDB`);
    console.log('employment_changes table is ready.');

    const [r] = await conn.query(
      "UPDATE applications SET status = 'approved_awaiting_payment' WHERE status = 'pending_institution_approval'");
    console.log(`Released ${r.affectedRows} government application(s) that were waiting for an officer.`);
  } finally {
    await conn.end();
  }
})().catch((err) => { console.error('migration failed:', err.message); process.exit(1); });

// Adds designation, employee_no, phone and id_card_path to staff_users (institution officer sign-up details).
// Safe to run twice. A fresh `npm run db:init` / `npm run db:reset` already includes them.
const mysql = require('mysql2/promise');
const config = require('../src/config');

(async () => {
  const conn = await mysql.createConnection({
    host: config.db.host, port: config.db.port, user: config.db.user,
    password: config.db.password, database: config.db.database,
  });
  try {
    const has = async (col) => (await conn.query('SHOW COLUMNS FROM staff_users LIKE ?', [col]))[0].length > 0;
    const add = [['designation', 'VARCHAR(150) NULL'], ['employee_no', 'VARCHAR(100) NULL'], ['phone', 'VARCHAR(20) NULL'], ['id_card_path', 'VARCHAR(255) NULL']];
    for (const [col, def] of add) if (!(await has(col))) await conn.query(`ALTER TABLE staff_users ADD COLUMN ${col} ${def}`);
    const [idx] = await conn.query("SHOW INDEX FROM staff_users WHERE Key_name = 'uq_staff_inst_empno'");
    if (idx.length === 0) await conn.query('ALTER TABLE staff_users ADD UNIQUE KEY uq_staff_inst_empno (institution_id, employee_no)');
    console.log('staff_users officer detail columns are ready.');
  } finally {
    await conn.end();
  }
})().catch((err) => { console.error('migration failed:', err.message); process.exit(1); });

// Adds stations.line_order (position along the line) to an existing e_season database and fills it for the
// sample Coastal and Main lines. Safe to run twice. Other stations can be given an order in the admin web (Stations).
const mysql = require('mysql2/promise');
const config = require('../src/config');

const LINES = {
  Coastal: ['Colombo Fort', 'Bambalapitiya', 'Wellawatte', 'Dehiwala', 'Mount Lavinia', 'Moratuwa',
    'Panadura', 'Kalutara South', 'Aluthgama', 'Hikkaduwa', 'Galle'],
  Main: ['Colombo Fort', 'Maradana', 'Ragama', 'Gampaha', 'Veyangoda', 'Polgahawela', 'Peradeniya', 'Kandy'],
};

(async () => {
  const conn = await mysql.createConnection({
    host: config.db.host, port: config.db.port, user: config.db.user,
    password: config.db.password, database: config.db.database,
  });
  try {
    const [cols] = await conn.query("SHOW COLUMNS FROM stations LIKE 'line_order'");
    if (cols.length === 0) await conn.query('ALTER TABLE stations ADD COLUMN line_order SMALLINT NULL AFTER line');
    let filled = 0;
    for (const [line, names] of Object.entries(LINES)) {
      for (let i = 0; i < names.length; i++) {
        const [r] = await conn.query('UPDATE stations SET line_order = ? WHERE name = ? AND line = ? AND line_order IS NULL', [i + 1, names[i], line]);
        filled += r.affectedRows;
      }
    }
    console.log(`stations.line_order is ready (${filled} stations got an order).`);
  } finally {
    await conn.end();
  }
})().catch((err) => { console.error('migration failed:', err.message); process.exit(1); });

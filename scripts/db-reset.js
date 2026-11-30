// Drops the e_season database and rebuilds it: schema + demo data. ALL DATA IS DELETED.
// Usage: npm run db:reset      (or: npm run start:fresh  to reset and then start the server)
const { execFileSync } = require('child_process');
const path = require('path');
const mysql = require('mysql2/promise');
const config = require('../src/config');

const run = (script) =>
  execFileSync(process.execPath, [path.join(__dirname, script)], { stdio: 'inherit' });

(async () => {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to reset the database in production');
  }
  const conn = await mysql.createConnection({
    host: config.db.host, port: config.db.port,
    user: config.db.user, password: config.db.password,
  });
  try {
    await conn.query('DROP DATABASE IF EXISTS `e_season`');
    console.log('Old database dropped.');
  } finally {
    await conn.end();
  }
  run('db-init.js');
  run('seed.js');
  console.log('Database reset: empty passenger data, demo staff and fares loaded.');
})().catch((err) => {
  console.error('db:reset failed:', err.message);
  process.exit(1);
});

/**
 * First run: build the tables, then let the application build its own tabs.
 *
 *   npm run setup
 *
 * Safe to run again. Nothing is duplicated and nothing already there is
 * overwritten; a tab that has gained a column since last time gains it here.
 */
const { migrate } = require('../server/setup');
const sheets = require('../server/sheets');
const gas = require('../server/gas');
const { build } = require('../server/load');
const { pool } = require('../server/db');

(async function(){
  console.log('Creating the tables…');
  await migrate();

  await sheets.loadAll();
  await gas.loadProps();
  const app = build();
  console.log('Loaded ' + app.APP_VERSION + '.');

  sheets.beginRequest();
  const out = app.setupEverything();
  await sheets.flush();

  (out.steps || []).forEach(function(s){ console.log('  - ' + s); });

  // The owner's account is the one thing somebody has to be told, so it is
  // repeated here plainly rather than buried in the report above.
  console.log('\nSign in with:');
  console.log('   Login ID   ' + app.SUPER_ADMIN_LOGIN_ID);
  console.log('   Password   ' + app.SUPER_ADMIN_PASSWORD);
  console.log('\nChange that password the moment you are in.');

  await pool.end();
})().catch(function(e){
  console.error('\nSetup failed: ' + e.message);
  process.exit(1);
});

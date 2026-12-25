/** Creates the tables, then lets the application build its own tabs. */
const fs = require('fs');
const path = require('path');
const { query } = require('./db');
const sheets = require('./sheets');

async function migrate(){
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await query(sql);
}

/**
 * Runs the application's own setup, exactly as the spreadsheet menu did.
 *
 * It builds every tab with the right columns, creates the owner's login and
 * loads the sample records. It is safe to run again: nothing is duplicated
 * and nothing already there is overwritten.
 */
async function setupEverything(app){
  const out = app.setupEverything ? app.setupEverything() : app.setup();
  await sheets.flush();
  return out;
}

module.exports = { migrate, setupEverything };

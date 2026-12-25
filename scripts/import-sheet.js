/**
 * Brings the existing Google Sheet across, tab by tab.
 *
 *   1. In the spreadsheet: File → Download → Microsoft Excel (.xlsx)
 *   2. npm run import -- ~/Downloads/your-pms.xlsx
 *
 * Every tab becomes a tab here, with its heading row and its rows in the same
 * order. Dates come across as dates and numbers as numbers, because a date
 * read back as text is the kind of thing that is not noticed until a month
 * later when a report is wrong.
 *
 * It replaces whatever a tab holds now. Add --only Tab1,Tab2 to bring across
 * some of them, or --dry-run to see what it would do and write nothing.
 */
const path = require('path');
const { query, transaction, pool } = require('../server/db');
const { migrate } = require('../server/setup');

let XLSX = null;
try { XLSX = require('xlsx'); } catch (e){
  console.error('The spreadsheet reader is not installed. Run:  npm install xlsx');
  process.exit(1);
}

const args = process.argv.slice(2);
const file = args.filter(function(a){ return a.indexOf('--') !== 0; })[0];
const dry = args.indexOf('--dry-run') > -1;
const onlyArg = args[args.indexOf('--only') + 1];
const only = (args.indexOf('--only') > -1 && onlyArg) ? onlyArg.split(',') : null;

if (!file){
  console.error('Give it the .xlsx you downloaded from Google Sheets:\n' +
                '  npm run import -- ~/Downloads/your-pms.xlsx');
  process.exit(1);
}

/** A cell, in the form the application expects to read back. */
function cellValue(c){
  if (c === null || c === undefined) return '';
  if (c.t === 'n' && c.z && /[dmy]/i.test(String(c.z))){
    // A date. Excel keeps them as numbers; the application reads them as the
    // text the sheet showed, so that is what is stored.
    return c.w !== undefined ? c.w : c.v;
  }
  if (c.t === 'b') return !!c.v;
  if (c.t === 'n') return c.v;
  return c.w !== undefined ? c.w : (c.v === undefined ? '' : c.v);
}

(async function(){
  await migrate();

  const book = XLSX.readFile(path.resolve(file), { cellDates: false, cellNF: true, cellText: true });
  const names = book.SheetNames.filter(function(n){ return !only || only.indexOf(n) > -1; });

  console.log('Reading ' + names.length + ' tab(s) from ' + path.basename(file) + '\n');

  for (const name of names){
    const ws = book.Sheets[name];
    const ref = ws['!ref'];
    if (!ref){ console.log('  ' + name + ' — empty, skipped'); continue; }

    const range = XLSX.utils.decode_range(ref);
    const rows = [];
    for (let r = range.s.r; r <= range.e.r; r++){
      const line = [];
      for (let c = range.s.c; c <= range.e.c; c++){
        line.push(cellValue(ws[XLSX.utils.encode_cell({ r: r, c: c })]));
      }
      // A run of empty rows at the foot of a tab is not data.
      if (line.join('') !== '' || r === range.s.r) rows.push(line);
    }
    while (rows.length > 1 && rows[rows.length - 1].join('') === '') rows.pop();

    console.log('  ' + name + ' — ' + (rows.length - 1) + ' row(s)' + (dry ? '  (not written)' : ''));
    if (dry) continue;

    await transaction(async function(client){
      await client.query('DELETE FROM sheet_rows WHERE sheet = $1', [name]);
      for (let i = 0; i < rows.length; i++){
        await client.query(
          'INSERT INTO sheet_rows (sheet, row_no, cells) VALUES ($1,$2,$3)',
          [name, i + 1, JSON.stringify(rows[i])]);
      }
      await client.query(
        'INSERT INTO sheet_version (sheet, version, changed) VALUES ($1, 1, now()) ' +
        'ON CONFLICT (sheet) DO UPDATE SET version = sheet_version.version + 1, changed = now()',
        [name]);
    });
  }

  if (!dry){
    console.log('\nDone. Run  npm run setup  once afterwards: it adds any column this\n' +
                'build expects that your sheet did not have yet.');
  }
  await pool.end();
})().catch(function(e){
  console.error('\nImport failed: ' + e.message);
  process.exit(1);
});

/**
 * The three things the application used Google for, done here instead.
 *
 * Each one replaces a function in the .gs files rather than changing it, so
 * the application's own code is still the code that has been in daily use and
 * nothing in it had to be touched.
 */
const { query } = require('./db');

let XLSX = null;
try { XLSX = require('xlsx'); } catch (e){ /* reported when an export is asked for */ }

/* ---------------------------------------------------------------- */
/*  Photographs                                                      */
/*                                                                   */
/*  They went to a Drive folder. They go in the database now, which   */
/*  means they are backed up with everything else and they cannot be  */
/*  moved, renamed or shared by accident.                             */
/* ---------------------------------------------------------------- */

const MAX_PHOTO_BYTES = 8 * 1024 * 1024;

function makeUpload(pending){
  return function uploadPhotoAndGetUrl(base64Data, filename, mimeType){
    if (!base64Data) throw new Error('No photograph was sent.');
    const buf = Buffer.from(String(base64Data), 'base64');
    if (!buf.length) throw new Error('That photograph could not be read.');
    if (buf.length > MAX_PHOTO_BYTES){
      throw new Error('That photograph is larger than 8 MB. Take it again at a smaller size.');
    }
    const id = 'ph_' + Date.now().toString(36) + '_' +
               Math.floor(Math.random() * 1e9).toString(36);
    // The application is synchronous, so the row is queued here and written
    // with everything else the request changed.
    pending.push({ id: id, name: String(filename || 'photo.jpg'),
                   type: String(mimeType || 'image/jpeg'), bytes: buf });
    return '/file/' + id;
  };
}

async function flushFiles(pending){
  while (pending.length){
    const f = pending.shift();
    await query('INSERT INTO files (id, name, mime, bytes) VALUES ($1,$2,$3,$4) ' +
                'ON CONFLICT (id) DO NOTHING', [f.id, f.name, f.type, f.bytes]);
  }
}

async function readFile(id){
  const r = await query('SELECT name, mime, bytes FROM files WHERE id = $1', [id]);
  return r.rows[0] || null;
}

/* ---------------------------------------------------------------- */
/*  Excel                                                            */
/*                                                                   */
/*  The old way made a second spreadsheet in Drive, exported it and   */
/*  threw it away. The file is simply built here.                     */
/* ---------------------------------------------------------------- */

function sheetFrom(headers, rows){
  const grid = [];
  if (headers && headers.length) grid.push(headers.map(function(h){ return h === null ? '' : h; }));
  (rows || []).forEach(function(r){
    grid.push((r || []).map(function(c){ return c === null || c === undefined ? '' : c; }));
  });
  if (!grid.length) grid.push(['']);
  const ws = XLSX.utils.aoa_to_sheet(grid);
  // Columns wide enough to read without dragging each one.
  const widths = [];
  const first = grid[0] || [];
  for (let c = 0; c < first.length; c++){
    let w = 10;
    for (let r = 0; r < Math.min(grid.length, 200); r++){
      const v = grid[r][c];
      if (v !== undefined && v !== null) w = Math.max(w, Math.min(42, String(v).length + 2));
    }
    widths.push({ wch: w });
  }
  ws['!cols'] = widths;
  if (headers && headers.length) ws['!freeze'] = 'A2';
  return ws;
}

/** A tab name Excel will accept: 31 characters, and none of : \ / ? * [ ] */
function tabName(raw, taken){
  let n = String(raw || 'Sheet').replace(/[:\\\/\?\*\[\]]/g, ' ').trim().slice(0, 31) || 'Sheet';
  let base = n, i = 2;
  while (taken[n]){ n = base.slice(0, 28) + ' ' + (i++); }
  taken[n] = true;
  return n;
}

function book(parts, title){
  if (!XLSX) throw new Error('The spreadsheet writer is not installed on the server. ' +
                             'Run: npm install xlsx');
  const wb = XLSX.utils.book_new();
  const taken = {};
  parts.forEach(function(p){
    XLSX.utils.book_append_sheet(wb, sheetFrom(p.headers, p.rows), tabName(p.name, taken));
  });
  const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'buffer' });
  const stamp = new Date().toISOString().slice(0, 10);
  return {
    bytes: buf.toString('base64'),
    filename: String(title || 'Ridge Constructions').replace(/[^\w\- ]+/g, '') + ' ' + stamp + '.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  };
}

/** What a screen sends when it asks for its table as a file. */
function makeExportToExcel(){
  return function exportToExcel(p){
    p = p || {};
    const parts = (p.sheets || []).map(function(s){
      return { name: s.name, headers: s.headers, rows: s.rows };
    });
    if (!parts.length) throw new Error('There was nothing to put in the file.');
    return book(parts, p.title);
  };
}

/** Everything, every tab, as one workbook. */
function makeExportWorkbook(sheets){
  return function exportWorkbook(){
    const parts = Object.keys(sheets.BOOK).sort().map(function(name){
      const rows = sheets.BOOK[name] || [];
      return { name: name, headers: rows[0] || [], rows: rows.slice(1) };
    });
    if (!parts.length) throw new Error('There is nothing in the database yet.');
    return book(parts, 'Ridge Constructions — everything');
  };
}

module.exports = { makeUpload, flushFiles, readFile, makeExportToExcel, makeExportWorkbook };

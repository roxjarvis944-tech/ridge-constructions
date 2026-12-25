/**
 * The spreadsheet, as the application still believes it to be.
 *
 * The application was written against Google's SpreadsheetApp and has been in
 * daily use long enough that its behaviour is known and tested. So rather
 * than rewrite every line of it to speak SQL, this gives it the same shape of
 * object it always had, with Postgres underneath.
 *
 * Two things make that work:
 *
 *   Reads are synchronous, because the application is. The whole book is held
 *   in memory, which is also why this version is quick: a screen that used to
 *   wait on Google for every tab it touched now waits on nothing at all.
 *
 *   Writes are collected as they happen and sent to Postgres in one
 *   transaction when the request finishes. So a request either lands whole or
 *   not at all — which the spreadsheet could never promise.
 */
const { query, transaction } = require('./db');

const BOOK = Object.create(null);      // sheet name -> array of rows (arrays)
const VERSION = Object.create(null);   // sheet name -> version we last read
let dirty = Object.create(null);       // sheet -> Set of row numbers, or 'all'

/* ------------------------------------------------------------------ */
/*  Loading                                                            */
/* ------------------------------------------------------------------ */

async function loadSheet(name){
  const res = await query(
    'SELECT row_no, cells FROM sheet_rows WHERE sheet = $1 ORDER BY row_no', [name]);
  const rows = [];
  res.rows.forEach(function(r){ rows[r.row_no - 1] = r.cells; });
  // A gap in the numbering would otherwise leave a hole that reads as
  // undefined and breaks everything downstream.
  for (let i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = [];
  BOOK[name] = rows;
}

async function loadAll(){
  const names = await query('SELECT DISTINCT sheet FROM sheet_rows');
  for (const r of names.rows) await loadSheet(r.sheet);
  const vers = await query('SELECT sheet, version FROM sheet_version');
  vers.rows.forEach(function(v){ VERSION[v.sheet] = Number(v.version); });
  // A tab that has rows but no version row yet is at version zero.
  Object.keys(BOOK).forEach(function(n){ if (!VERSION[n]) VERSION[n] = 0; });
}

/**
 * Picks up anything changed since this process last looked.
 *
 * One small query per request. It costs almost nothing and it means a second
 * server instance, or somebody editing the data in Neon's own console, is
 * noticed rather than quietly ignored.
 */
async function refresh(){
  const res = await query('SELECT sheet, version FROM sheet_version');
  const changed = [];
  for (const r of res.rows){
    const v = Number(r.version);
    if (VERSION[r.sheet] !== v){ changed.push(r.sheet); VERSION[r.sheet] = v; }
  }
  for (const name of changed) await loadSheet(name);
  return changed;
}

/* ------------------------------------------------------------------ */
/*  Writing                                                            */
/* ------------------------------------------------------------------ */

/**
 * Told whenever a tab is written to, so the application's own row cache can
 * be dropped for it.
 *
 * The application keeps a cache of each tab it has read during a request, and
 * writing through a Sheet or a Range does not go near it. On Google that was
 * a real cost to put right — dropping the cache meant fetching the whole tab
 * again — so the code lives with it, and in one place it does not get away
 * with it: the owner's account is appended to Users and then looked up again
 * by the very next call, which reads the cache, does not find it, and leaves
 * the account with no password. A fresh installation has an owner who cannot
 * sign in, and nothing says so.
 *
 * Here the book is already in memory, so dropping that cache costs nothing
 * and re-reading it is free. Every write tells the application to forget what
 * it thinks the tab holds, which is simply true.
 */
let onMutate = null;
function setMutationListener(fn){ onMutate = fn; }
function touched(sheet){
  if (onMutate){
    try { onMutate(sheet); } catch (e){ /* never let a cache hint break a write */ }
  }
}

function markRow(sheet, rowNo){
  touched(sheet);
  if (dirty[sheet] === 'all') return;
  if (!dirty[sheet]) dirty[sheet] = new Set();
  dirty[sheet].add(rowNo);
}
function markSheet(sheet){ touched(sheet); dirty[sheet] = 'all'; }

function beginRequest(){ dirty = Object.create(null); }
function hasPendingWrites(){ return Object.keys(dirty).length > 0; }

/** Sends everything this request changed, in one transaction. */
async function flush(){
  const sheets = Object.keys(dirty);
  if (!sheets.length) return 0;
  const todo = dirty;
  dirty = Object.create(null);

  let written = 0;
  await transaction(async function(client){
    for (const name of sheets){
      const rows = BOOK[name] || [];
      if (todo[name] === 'all'){
        // The row numbering moved, so the tab is written out afresh.
        await client.query('DELETE FROM sheet_rows WHERE sheet = $1', [name]);
        for (let i = 0; i < rows.length; i += 500){
          const slice = rows.slice(i, i + 500);
          const values = [];
          const params = [];
          slice.forEach(function(cells, k){
            const base = k * 3;
            values.push('($' + (base+1) + ',$' + (base+2) + ',$' + (base+3) + ')');
            params.push(name, i + k + 1, JSON.stringify(cells || []));
          });
          if (values.length){
            await client.query(
              'INSERT INTO sheet_rows (sheet, row_no, cells) VALUES ' + values.join(','), params);
          }
        }
        written += rows.length;
      } else {
        for (const rowNo of todo[name]){
          const cells = rows[rowNo - 1];
          if (cells === undefined){
            await client.query('DELETE FROM sheet_rows WHERE sheet=$1 AND row_no=$2',
                               [name, rowNo]);
          } else {
            await client.query(
              'INSERT INTO sheet_rows (sheet, row_no, cells) VALUES ($1,$2,$3) ' +
              'ON CONFLICT (sheet, row_no) DO UPDATE SET cells = EXCLUDED.cells',
              [name, rowNo, JSON.stringify(cells)]);
          }
          written++;
        }
      }
      const v = await client.query(
        'INSERT INTO sheet_version (sheet, version) VALUES ($1, 1) ' +
        'ON CONFLICT (sheet) DO UPDATE SET version = sheet_version.version + 1, ' +
        'changed = now() RETURNING version', [name]);
      VERSION[name] = Number(v.rows[0].version);
    }
  });
  return written;
}

/* ------------------------------------------------------------------ */
/*  The objects the application already knows how to talk to           */
/* ------------------------------------------------------------------ */

/** A value as the spreadsheet would have given it back. */
function cell(v){ return v === null || v === undefined ? '' : v; }

function Range(sheet, row, col, numRows, numCols){
  this._s = sheet; this._r = row; this._c = col;
  this._nr = numRows; this._nc = numCols;
}
Range.prototype.getRow = function(){ return this._r; };
Range.prototype.getColumn = function(){ return this._c; };
Range.prototype.getNumRows = function(){ return this._nr; };
Range.prototype.getNumColumns = function(){ return this._nc; };
Range.prototype.getValues = function(){
  const rows = BOOK[this._s.getName()] || [];
  const out = [];
  for (let i = 0; i < this._nr; i++){
    const src = rows[this._r - 1 + i] || [];
    const line = [];
    for (let j = 0; j < this._nc; j++) line.push(cell(src[this._c - 1 + j]));
    out.push(line);
  }
  return out;
};
Range.prototype.getValue = function(){ return this.getValues()[0][0]; };
Range.prototype.setValues = function(grid){
  const name = this._s.getName();
  const rows = BOOK[name] || (BOOK[name] = []);
  for (let i = 0; i < this._nr; i++){
    const rowNo = this._r + i;
    if (!rows[rowNo - 1]) rows[rowNo - 1] = [];
    const dst = rows[rowNo - 1];
    for (let j = 0; j < this._nc; j++){
      dst[this._c - 1 + j] = (grid[i] && grid[i][j] !== undefined) ? grid[i][j] : '';
    }
    markRow(name, rowNo);
  }
  return this;
};
Range.prototype.setValue = function(v){
  const grid = [];
  for (let i = 0; i < this._nr; i++){
    const line = [];
    for (let j = 0; j < this._nc; j++) line.push(v);
    grid.push(line);
  }
  return this.setValues(grid);
};
Range.prototype.clearContent = function(){ return this.setValue(''); };
Range.prototype.getA1Notation = function(){
  return colLetter(this._c) + this._r + ':' + colLetter(this._c + this._nc - 1) +
         (this._r + this._nr - 1);
};
// Appearance is not stored. The spreadsheet was the interface once; it is a
// database now, and the application draws its own screens.
['setNumberFormat','setNumberFormats','setFontWeight','setFontColor','setFontColors',
 'setBackground','setBackgrounds','setNote','setNotes','setWrap','setWraps',
 'setHorizontalAlignment','setVerticalAlignment','setFontSize','setFontStyle',
 'setFontLine','setBorder','setFontFamily','setDataValidation','setDataValidations',
 'protect','clearDataValidations','clearFormat','merge','mergeAcross','activate',
 'activateAsCurrentCell','setShowHyperlink','insertCheckboxes','removeCheckboxes',
 'setTextStyle','applyRowBanding','createFilter','sort','copyTo','trimWhitespace'
].forEach(function(m){ Range.prototype[m] = function(){ return this; }; });
Range.prototype.getBackgrounds = function(){
  return this.getValues().map(function(r){ return r.map(function(){ return '#ffffff'; }); });
};
Range.prototype.getNotes = function(){
  return this.getValues().map(function(r){ return r.map(function(){ return ''; }); });
};
Range.prototype.getDisplayValues = function(){
  return this.getValues().map(function(r){ return r.map(function(v){ return String(v); }); });
};
Range.prototype.getDisplayValue = function(){ return String(this.getValue()); };
Range.prototype.getSheet = function(){ return this._s; };
Range.prototype.offset = function(dr, dc, nr, nc){
  return new Range(this._s, this._r + dr, this._c + dc,
                   nr === undefined ? this._nr : nr, nc === undefined ? this._nc : nc);
};
Range.prototype.getLastRow = function(){ return this._r + this._nr - 1; };
Range.prototype.getLastColumn = function(){ return this._c + this._nc - 1; };
Range.prototype.isBlank = function(){
  return this.getValues().every(function(r){
    return r.every(function(v){ return v === '' || v === null || v === undefined; }); });
};
Range.prototype.getNote = function(){ return ''; };

function colLetter(n){
  let s = '';
  while (n > 0){ const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = (n - 1 - r) / 26; }
  return s || 'A';
}
function parseA1(a1){
  const m = String(a1).toUpperCase().match(/^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/);
  if (!m) throw new Error('Range "' + a1 + '" could not be read.');
  const c1 = lettersToNum(m[1]), r1 = Number(m[2]);
  const c2 = m[3] ? lettersToNum(m[3]) : c1, r2 = m[4] ? Number(m[4]) : r1;
  return { row: Math.min(r1,r2), col: Math.min(c1,c2),
           numRows: Math.abs(r2-r1)+1, numCols: Math.abs(c2-c1)+1 };
}
function lettersToNum(s){
  let n = 0;
  for (let i = 0; i < s.length; i++) n = n * 26 + (s.charCodeAt(i) - 64);
  return n;
}

function Sheet(name){ this._name = name; if (!BOOK[name]) BOOK[name] = []; }
Sheet.prototype.getName = function(){ return this._name; };
Sheet.prototype.setName = function(n){
  BOOK[n] = BOOK[this._name]; delete BOOK[this._name];
  markSheet(this._name); markSheet(n); this._name = n; return this;
};
Sheet.prototype.getLastRow = function(){
  const rows = BOOK[this._name] || [];
  for (let i = rows.length - 1; i >= 0; i--){
    if ((rows[i] || []).some(function(v){ return v !== '' && v !== null && v !== undefined; })){
      return i + 1;
    }
  }
  return 0;
};
Sheet.prototype.getLastColumn = function(){
  const rows = BOOK[this._name] || [];
  let n = 0;
  rows.forEach(function(r){ if (r && r.length > n) n = r.length; });
  return n;
};
Sheet.prototype.getMaxRows = function(){ return Math.max(1, (BOOK[this._name] || []).length); };
Sheet.prototype.getMaxColumns = function(){ return Math.max(1, this.getLastColumn()); };
Sheet.prototype.getDataRange = function(){
  return new Range(this, 1, 1, Math.max(1, this.getLastRow()), Math.max(1, this.getLastColumn()));
};
Sheet.prototype.getRange = function(a, b, c, d){
  if (typeof a === 'string'){
    const p = parseA1(a);
    return new Range(this, p.row, p.col, p.numRows, p.numCols);
  }
  return new Range(this, a, b, c === undefined ? 1 : c, d === undefined ? 1 : d);
};
Sheet.prototype.appendRow = function(values){
  const rows = BOOK[this._name] || (BOOK[this._name] = []);
  const at = this.getLastRow() + 1;
  rows[at - 1] = values.map(function(v){ return v === undefined ? '' : v; });
  // Anything that was sitting below the last written row is now in the way.
  for (let i = at; i < rows.length; i++) if (!rows[i]) rows[i] = [];
  markRow(this._name, at);
  return this;
};
Sheet.prototype.deleteRow = function(n){ return this.deleteRows(n, 1); };
Sheet.prototype.deleteRows = function(n, howMany){
  const rows = BOOK[this._name] || [];
  rows.splice(n - 1, howMany || 1);
  markSheet(this._name);   // every row below moved up
  return this;
};
Sheet.prototype.insertRowAfter = function(n){
  const rows = BOOK[this._name] || [];
  rows.splice(n, 0, []);
  markSheet(this._name);
  return this;
};
Sheet.prototype.insertColumnAfter = function(){ return this; };
Sheet.prototype.clear = function(){ BOOK[this._name] = []; markSheet(this._name); return this; };
Sheet.prototype.clearContents = function(){ return this.clear(); };
// How a tab looked mattered when the spreadsheet was the interface. It is a
// database now and the application draws its own screens, so all of this is
// accepted and ignored rather than being an error.
['setFrozenRows','setFrozenColumns','autoResizeColumn','autoResizeColumns',
 'setColumnWidth','setColumnWidths','setRowHeight','setRowHeights',
 'hideColumns','showColumns','hideRows','showRows','hideSheet','showSheet',
 'activate','setTabColor','setConditionalFormatRules','clearConditionalFormatRules',
 'protect','sort','setName2','copyTo','clearFormats','clearNotes','setActiveRange'
].forEach(function(m){ Sheet.prototype[m] = function(){ return this; }; });
Sheet.prototype.getConditionalFormatRules = function(){ return []; };
Sheet.prototype.getFilter = function(){ return null; };
Sheet.prototype.getParent = function(){ return BOOK_HANDLE; };
Sheet.prototype.getSheetId = function(){ return this._name; };

function Spreadsheet(){}
Spreadsheet.prototype.getSheetByName = function(name){
  return BOOK[name] ? new Sheet(name) : null;
};
Spreadsheet.prototype.insertSheet = function(name){
  if (!BOOK[name]){ BOOK[name] = []; markSheet(name); }
  return new Sheet(name);
};
Spreadsheet.prototype.getSheets = function(){
  return Object.keys(BOOK).map(function(n){ return new Sheet(n); });
};
Spreadsheet.prototype.getId = function(){ return 'neon'; };
Spreadsheet.prototype.getName = function(){ return 'Ridge Constructions PMS'; };
Spreadsheet.prototype.getUrl = function(){ return process.env.PUBLIC_URL || ''; };
Spreadsheet.prototype.toast = function(){ };
Spreadsheet.prototype.getSpreadsheetTimeZone = function(){
  return process.env.TZ || 'Asia/Kolkata';
};
['setRecalculationInterval','setIterativeCalculationEnabled',
 'setMaxIterativeCalculationCycles','setIterativeCalculationConvergenceThreshold'
].forEach(function(m){ Spreadsheet.prototype[m] = function(){ return this; }; });

const BOOK_HANDLE = new Spreadsheet();

const SpreadsheetApp = {
  getActiveSpreadsheet: function(){ return BOOK_HANDLE; },
  getActive: function(){ return BOOK_HANDLE; },
  openById: function(id){ return require('./external').openById(id); },
  openByUrl: function(){ return BOOK_HANDLE; },
  flush: function(){ },
  getUi: function(){ throw new Error('There is no spreadsheet menu here.'); },
  newDataValidation: function(){
    const v = { requireValueInList: function(){ return v; }, setAllowInvalid: function(){ return v; },
                build: function(){ return {}; } };
    return v;
  },
  CopyPasteType: { PASTE_NORMAL: 'PASTE_NORMAL' },
  Direction: { DOWN: 'DOWN', UP: 'UP' },
  RecalculationInterval: { ON_CHANGE: 'ON_CHANGE' }
};

module.exports = {
  SpreadsheetApp, BOOK, loadAll, refresh, flush, beginRequest, hasPendingWrites,
  markSheet, setMutationListener, _versions: VERSION
};

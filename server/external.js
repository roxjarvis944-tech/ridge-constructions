/**
 * Reading a Google Sheet that is not ours — the FMS.
 *
 * The bridge opens the office's own FMS workbook and reads it. It never
 * writes to it, which is what makes this possible without a Google account on
 * the server: the whole workbook is downloaded in its Excel form, in one
 * request, and read here.
 *
 * The one thing it needs is that the FMS is shared so that anybody with the
 * link can view it — which is how it is already shared with the people who
 * use it. Nothing is installed in it and nothing in it is changed.
 *
 * A download is kept for a minute. The bridge asks for the sheet several
 * times in a row while a person works through the import screen, and fetching
 * fourteen thousand rows each time would be slow for no reason.
 */
let XLSX = null;
try { XLSX = require('xlsx'); } catch (e){ /* reported when the bridge is used */ }

const CACHE = new Map();      // id -> { at, workbook }
const KEEP_MS = 60 * 1000;
const TIMEOUT_MS = 45000;

function url(id){
  return 'https://docs.google.com/spreadsheets/d/' + encodeURIComponent(id) + '/export?format=xlsx';
}

async function download(id){
  const ctrl = new AbortController();
  const timer = setTimeout(function(){ ctrl.abort(); }, TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url(id), { redirect: 'follow', signal: ctrl.signal });
  } catch (e){
    throw new Error('The FMS could not be reached: ' + (e.name === 'AbortError'
      ? 'it took too long to answer.' : e.message));
  } finally { clearTimeout(timer); }

  if (res.status === 401 || res.status === 403){
    throw new Error('That sheet is private. Open it in Google Sheets, press Share, and set ' +
      '"Anyone with the link" to Viewer. Nothing in it is changed by this system — it is ' +
      'only read.');
  }
  if (res.status === 404){
    throw new Error('No sheet with that link exists. Check the address you pasted.');
  }
  if (!res.ok) throw new Error('The FMS answered with an error (' + res.status + ').');

  const type = res.headers.get('content-type') || '';
  if (/text\/html/.test(type)){
    // Google serves a sign-in page rather than a file when it is not shared.
    throw new Error('Google asked for a sign-in instead of sending the sheet. Set it to ' +
      '"Anyone with the link — Viewer" and try again.');
  }
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Fetches the workbook and keeps it briefly.
 *
 * Called before the application runs, because the application itself is
 * synchronous and cannot wait for a download in the middle of a call.
 */
async function prefetch(id){
  if (!id) return;
  if (!XLSX) throw new Error('The spreadsheet reader is not installed on the server. ' +
                             'Run: npm install xlsx');
  const held = CACHE.get(id);
  if (held && (Date.now() - held.at) < KEEP_MS) return;
  const buf = await download(id);
  CACHE.set(id, { at: Date.now(), workbook: XLSX.read(buf, { cellDates: false, cellNF: true, cellText: true }) });
}

function cell(c){
  if (c === null || c === undefined) return '';
  if (c.t === 'b') return !!c.v;
  if (c.t === 'n') return (c.z && /[dmy]/i.test(String(c.z)) && c.w !== undefined) ? c.w : c.v;
  return c.w !== undefined ? c.w : (c.v === undefined ? '' : c.v);
}

function gridOf(ws){
  if (!ws || !ws['!ref']) return [];
  const range = XLSX.utils.decode_range(ws['!ref']);
  const rows = [];
  for (let r = range.s.r; r <= range.e.r; r++){
    const line = [];
    for (let c = range.s.c; c <= range.e.c; c++){
      line.push(cell(ws[XLSX.utils.encode_cell({ r: r, c: c })]));
    }
    rows.push(line);
  }
  return rows;
}

/** The read-only shape the application expects back from openById. */
function openById(id){
  const held = CACHE.get(id);
  if (!held){
    throw new Error('That sheet has not been read yet. Press Refresh and try again.');
  }
  const wb = held.workbook;

  function sheetFacade(name){
    const grid = gridOf(wb.Sheets[name]);
    const range = {
      getValues: function(){ return grid.map(function(r){ return r.slice(); }); },
      getValue: function(){ return grid[0] ? grid[0][0] : ''; },
      getNumRows: function(){ return grid.length; },
      getNumColumns: function(){ return grid[0] ? grid[0].length : 0; }
    };
    const sh = {
      getName: function(){ return name; },
      getLastRow: function(){ return grid.length; },
      getLastColumn: function(){ return grid.reduce(function(m, r){ return Math.max(m, r.length); }, 0); },
      getMaxRows: function(){ return grid.length; },
      getMaxColumns: function(){ return sh.getLastColumn(); },
      getDataRange: function(){ return range; },
      getRange: function(row, col, numRows, numCols){
        const nr = numRows || 1, nc = numCols || 1;
        const out = [];
        for (let i = 0; i < nr; i++){
          const src = grid[row - 1 + i] || [];
          const line = [];
          for (let j = 0; j < nc; j++){
            const v = src[col - 1 + j];
            line.push(v === undefined ? '' : v);
          }
          out.push(line);
        }
        return {
          getValues: function(){ return out; },
          getValue: function(){ return out[0][0]; },
          getNumRows: function(){ return nr; },
          getNumColumns: function(){ return nc; }
        };
      }
    };
    return sh;
  }

  return {
    getId: function(){ return id; },
    getName: function(){ return (wb.Props && wb.Props.Title) || 'FMS'; },
    getUrl: function(){ return 'https://docs.google.com/spreadsheets/d/' + id + '/edit'; },
    getSheets: function(){ return wb.SheetNames.map(sheetFacade); },
    getSheetByName: function(n){
      return wb.SheetNames.indexOf(n) > -1 ? sheetFacade(n) : null;
    }
  };
}

/** Everything the application might be about to open, fetched before it runs. */
function idsIn(args){
  const found = [];
  const look = function(v){
    if (typeof v === 'string'){
      const m = v.match(/[-\w]{25,}/);
      if (m) found.push(m[0]);
    } else if (v && typeof v === 'object'){
      Object.keys(v).forEach(function(k){ look(v[k]); });
    }
  };
  look(args);
  return found;
}

module.exports = { prefetch, openById, idsIn, CACHE };

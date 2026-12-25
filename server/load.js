/**
 * Loads the application's own code and gives it the world it expects.
 *
 * The three .gs files are evaluated in one scope, as Apps Script evaluates
 * them, so a function in Accounts.gs can still call one in Code.gs without
 * either of them being changed. Nothing in them was rewritten for this
 * server; everything they reach for is provided here instead.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const gas = require('./gas');
const sheets = require('./sheets');
const extras = require('./extras');

/* Photographs queued by this request, written when it finishes. */
const pendingFiles = [];

const ROOT = path.join(__dirname, '..');
const FILES = ['Code.gs', 'Accounts.gs', 'Requests.gs'];

function build(){
  const sandbox = {
    console, JSON, Math, Date, String, Number, Boolean, Array, Object, RegExp,
    Error, TypeError, RangeError, isNaN, isFinite, parseInt, parseFloat,
    encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout,
    Intl, Map, Set, Promise, Symbol, Buffer, process,

    SpreadsheetApp: sheets.SpreadsheetApp,
    Utilities: gas.Utilities,
    CacheService: gas.CacheService,
    PropertiesService: gas.PropertiesService,
    LockService: gas.LockService,
    Session: gas.Session,
    ScriptApp: gas.ScriptApp,
    DriveApp: gas.DriveApp,
    UrlFetchApp: gas.UrlFetchApp,
    MailApp: gas.MailApp,
    GmailApp: gas.GmailApp,
    HtmlService: gas.HtmlService,
    ContentService: gas.ContentService,
    Logger: gas.Logger
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  // The three files are joined and run as one script, because that is how
  // Apps Script treats them. Run separately, a `const` in Code.gs would be
  // invisible to Accounts.gs — every status list, every sheet name — and the
  // first call across files would fail for a reason that looks like nothing.
  const parts = FILES.map(function(name){
    const file = path.join(ROOT, name);
    if (!fs.existsSync(file)){
      throw new Error('Missing ' + name + '. The three .gs files belong beside the server folder.');
    }
    return '/* ===== ' + name + ' ===== */\n' + fs.readFileSync(file, 'utf8');
  });

  // Declarations made with const or let stay inside the script's own scope
  // rather than becoming properties of it, so the handful the server itself
  // needs are handed out deliberately.
  const EXPORTS = ['APP_VERSION','SHEETS','ROLES','PO_STATUS','REQ_STATUS',
                   'PAYMENT_STATUS','API_MAP','API_ROLES','WRITE_ACTIONS',
                   'PURCHASE_TYPES','CLOCK_STAGES',
                   // Needed by the server itself, not by the application.
                   'dropSheetCache_','SUPER_ADMIN_LOGIN_ID','SUPER_ADMIN_PASSWORD',
                   'fmsGet_','fmsKey_','FMS_KEYS','sendDailyDigests','runEscalations','getEscalations','emailVendorPO','runEscalations','getEscalations'];
  const epilogue = '\n;(function(){ var out = ' + JSON.stringify(EXPORTS) + ';\n' +
    '  out.forEach(function(n){ try { globalThis[n] = eval(n); } catch(e){} });\n' +
    '})();\n';

  try {
    vm.runInContext(parts.join('\n\n') + epilogue, sandbox,
                    { filename: 'ridge-pms.js' });
  } catch (e){
    throw new Error('Could not load the application: ' + e.message);
  }

  // Any write through a Sheet or a Range now tells the application to forget
  // its cached copy of that tab. See setMutationListener in sheets.js for why.
  if (typeof sandbox.dropSheetCache_ === 'function'){
    sheets.setMutationListener(sandbox.dropSheetCache_);
  }

  // The three things that went to Google are replaced rather than rewritten,
  // so the application's own code is untouched and the browser sees exactly
  // the same answers it always did.
  sandbox.uploadPhotoAndGetUrl = extras.makeUpload(pendingFiles);
  sandbox.exportToExcel = extras.makeExportToExcel();
  sandbox.exportWorkbook = extras.makeExportWorkbook(sheets);

  // The gateway looks these up in its own table, which the replacements are
  // not part of until they are put there.
  if (sandbox.API_MAP){
    sandbox.API_MAP.uploadPhotoAndGetUrl = sandbox.uploadPhotoAndGetUrl;
    sandbox.API_MAP.exportToExcel = sandbox.exportToExcel;
    sandbox.API_MAP.exportWorkbook = sandbox.exportWorkbook;
  }

  return sandbox;
}

module.exports = { build, FILES, pendingFiles };

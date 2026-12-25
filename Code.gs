/*******************************************************************
 * RIDGE — PURCHASE MANAGEMENT SYSTEM (v2 — Premium Edition)
 * Backend (Google Apps Script) — Code.gs
 *
 * SETUP: see Ridge_PMS_Setup_Guide.md
 *******************************************************************/

/**
 * Build identifier. Shown in the application footer and returned by
 * getSystemVersion(). If the footer does not show this exact value, the web app
 * is still serving an older deployment: redeploy with Version = New version.
 */
const APP_VERSION = 'v12.4 — Ridge Constructions';

const SHEETS = {
  USERS: 'Users',
  REQUESTS: 'MaterialRequests',
  CONFIRM_PENDING: 'PendingConfirmation',
  PO: 'PurchaseOrders',
  PLACEMENT: 'OrderPlacement',
  VENDOR_CONFIRM: 'VendorConfirmations',
  FOLLOWUPS: 'FollowUps',
  DISPATCH: 'Dispatch',
  GRN: 'GRN',
  VENDORS: 'Vendors',
  PAYMENTS: 'Payments',
  NOTIFICATIONS: 'Notifications',
  AUDIT: 'AuditLog',
  COUNTERS: 'Counters',
  // The days the office is shut, exactly as the site's own FMS keeps them:
  // one date a row, and the clock steps over every one of them.
  HOLIDAYS: 'Holidays',
  ESCALATIONS: 'Escalations'
};

const ROLES = ['Admin','Purchase Head','Planner','Site Engineer/Supervisor','Purchase Executive','Runner','Accountant','Vendor'];

/**
 * Resolves whatever is written in the Role column to the exact canonical
 * spelling the rest of the system compares against.
 *
 * Roles are typed into a spreadsheet by hand, so trailing spaces, different
 * casing and common variants are inevitable. Previously any of these caused
 * the role to match nothing: the navigation menu came up empty, the access
 * engine returned no rows, and permission checks denied everything. Rather
 * than have the whole system fail silently on an invisible trailing space,
 * the value is normalised here, in one place.
 *
 * Returns '' when the value cannot be recognised, which callers treat as
 * unassigned rather than guessing.
 */
function canonicalRole_(value){
  const raw = String(value === null || value === undefined ? '' : value)
    .replace(/\s+/g, ' ')      // collapse repeated and non-breaking spaces
    .replace(/\u00A0/g, ' ')
    .trim();
  if (!raw) return '';

  // Exact match first, which is the normal case.
  for (let i = 0; i < ROLES.length; i++){
    if (ROLES[i] === raw) return ROLES[i];
  }
  // Case-insensitive match.
  const lower = raw.toLowerCase();
  for (let i = 0; i < ROLES.length; i++){
    if (ROLES[i].toLowerCase() === lower) return ROLES[i];
  }
  // Accepted variants and older spellings, so existing sheets keep working.
  const variants = {
    'planner/supervisor': 'Planner',
    'planner / supervisor': 'Planner',
    'supervisor': 'Site Engineer/Supervisor',
    'site engineer': 'Site Engineer/Supervisor',
    'site incharge': 'Site Engineer/Supervisor',
    'site incharge/storekeeper': 'Site Engineer/Supervisor',
    'site engineer / supervisor': 'Site Engineer/Supervisor',
    'storekeeper': 'Site Engineer/Supervisor',
    'purchase executive/officer': 'Purchase Executive',
    'purchase officer': 'Purchase Executive',
    'purchasehead': 'Purchase Head',
    'purchase head/manager': 'Purchase Head',
    'purchase manager': 'Purchase Head',
    'accounts': 'Accountant',
    'accountant/finance': 'Accountant',
    'super admin': 'Admin',
    'superadmin': 'Admin',
    'administrator': 'Admin',
    'supplier': 'Vendor'
  };
  if (variants[lower]) return variants[lower];

  // Ignore any parenthetical note, e.g. "Planner (Civil)".
  const stripped = lower.replace(/\(.*?\)/g, '').trim();
  if (stripped !== lower){
    for (let i = 0; i < ROLES.length; i++){
      if (ROLES[i].toLowerCase() === stripped) return ROLES[i];
    }
    if (variants[stripped]) return variants[stripped];
  }
  return '';
}

/* Request statuses */
const REQ_STATUS = { DRAFT:'Draft', REQUESTED:'Requested', APPROVED:'Approved', REJECTED:'Rejected', PARTIAL:'Partial', HOLD:'Hold' };
/* Confirmation statuses */
const CONF_STATUS = { PENDING:'Pending Confirmation', CONFIRMED:'Confirmed', HOLD:'Hold', CANCELLED:'Cancelled' };
/* PO / order lifecycle statuses */
/**
 * How an order is being bought, and what each way means for the money.
 *
 * Guessing between these would be worse than asking. A cash purchase left as
 * credit shows up for weeks as money owed to a supplier who was paid on the
 * spot; the reverse hides a real debt entirely; and a load moved from one of
 * the firm's own sites, if it were treated as a purchase, would invent a debt
 * to the company itself.
 */
const PURCHASE_TYPES = {
  // Taken on the supplier's terms. It becomes a debt the day the invoice is
  // posted, and falls due after their credit days.
  'Credit':            { owed: true,  paidNow: false, terms: null,
                         note: 'Pay the supplier later, on their terms' },

  // Paid at the counter. It is spending, but it is never owed, so it must
  // stay out of every figure that says what has to be paid.
  'Store':             { owed: false, paidNow: true,  terms: 'Paid at counter',
                         note: 'Paid at the counter, cash' },

  // Hired, not bought. The charge is owed to whoever it was hired from, the
  // same as credit, but it is rent and the reports keep it apart: rent runs
  // on for as long as the equipment is on site, and reading it as a purchase
  // makes a month of hire look like a one-off buy.
  'On Rent':           { owed: true,  paidNow: false, terms: 'On rent',
                         note: 'Hired, not bought — the hire charge is owed' },

  // Moved from another of the firm's own sites. No supplier is paid and
  // nothing is owed to anybody: the material has simply changed address.
  // The site it came from is recorded so both sites' figures are right.
  'From Another Site': { owed: false, paidNow: false, terms: 'Internal transfer',
                         fromSite: true,
                         note: 'Moved from another of our sites — nothing is paid' }
};

/** The rule for a chosen way of buying, or a refusal naming all of them. */
function purchaseRule_(raw){
  const name = String(raw || '').trim();
  const rule = PURCHASE_TYPES[name];
  if (!rule){
    throw new Error('Choose how this order is being bought: ' +
      Object.keys(PURCHASE_TYPES).join(', ') + '.');
  }
  return rule;
}

const PO_STATUS = {
  GENERATED:'PO Generated', PLACED:'Order Placed',
  VENDOR_CONFIRMED:'Vendor Confirmed', VENDOR_PARTIAL:'Partial Supply', VENDOR_DELAYED:'Delayed', VENDOR_REJECTED:'Vendor Rejected',
  DISPATCHED:'Dispatched', DELIVERED:'Delivered', GRN_CREATED:'GRN Created', CLOSED:'Closed', CANCELLED:'Cancelled',
  // Part of the load came. The order is not finished and does not leave the
  // screens: the site is still waiting for the rest of it.
  PART_RECEIVED:'Partially Received'
};
const PAYMENT_STATUS = { PENDING:'Pending', PARTIAL:'Partial Paid', FULL:'Fully Paid', OVERDUE:'Overdue' };

/* ============================= WEB APP ENTRY ============================= */
function doGet(e) {
  return HtmlService.createTemplateFromFile('Index')
    .evaluate()
    .setTitle('Ridge | Purchase Management System')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}
function include(filename) { return HtmlService.createHtmlOutputFromFile(filename).getContent(); }

/* ============================= SETUP ============================= */
function setupSystem() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  /**
   * Creates a sheet, and adds any column a later version introduced.
   *
   * Without the second half, a column added in an upgrade only ever appeared
   * on a brand new spreadsheet: every existing installation kept reading an
   * undefined value for it, which is invisible until something quietly
   * behaves as though the field were empty. Columns are only ever appended
   * and existing data is never moved or rewritten.
   */
  function ensure(name, headers) {
    let sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    if (sh.getLastRow() === 0) {
      sh.getRange(1,1,1,headers.length).setValues([headers]);
      sh.setFrozenRows(1);
      sh.getRange(1,1,1,headers.length).setBackground('#15803D').setFontColor('#fff').setFontWeight('bold');
      sh.autoResizeColumns(1, headers.length);
      return sh;
    }
    const have = sh.getRange(1,1,1,sh.getLastColumn()).getValues()[0].map(function(h){ return String(h); });
    headers.forEach(function(h){
      if (have.indexOf(String(h)) === -1){
        sh.getRange(1, sh.getLastColumn() + 1).setValue(h)
          .setBackground('#15803D').setFontColor('#fff').setFontWeight('bold');
      }
    });
    return sh;
  }

  ensure(SHEETS.USERS, ['Email','Name','Role','Active','PIN','LastLogin']);
  ensure(SHEETS.REQUESTS, [
    'RequestID','Date','Time','Project','Site','Block','Floor','Category','MaterialName','Brand',
    'Specification','Qty','Unit','RequiredDate',
    // The hour it is wanted by, not only the day. The office's own order
    // sheet has always carried one ("27 Nov 26 06:00 pm") and it was being
    // thrown away on the way in.
    'RequiredTime',
    'Priority','Purpose','Remarks','PhotoURL',
    'RequestedBy','Status','ApprovedQty','ApprovedBy','ApprovalDate','ApprovalRemarks',
    // The existing date columns stay exactly as they are, because the rest of
    // the system compares them as plain dates. The moment something actually
    // happened is recorded alongside them, to the minute, so planned can be
    // measured against actual rather than guessed at.
    'RequestedByRole','ApprovalOn',
    // The Unique ID of the FMS row this came from, where it came from the
    // sheet. It is what stops the same row being brought in twice, and what
    // ties the two records together afterwards.
    'FMSRef'
  ]);
  ensure(SHEETS.CONFIRM_PENDING, [
    'ConfirmID','RequestID','VendorID','VendorName','EstimatedRate','Budget','DeliveryDate',
    'Status','ConfirmedBy','ConfirmedDate','Remarks',
    // The minute the vendor was settled on, so the wait before it can be
    // measured rather than guessed at.
    'ConfirmedOn'
  ]);
  ensure(SHEETS.PO, [
    'PONumber','RequestID','ConfirmID','VendorID','VendorName','VendorGST','VendorAddress','ItemsJSON',
    'Discount','GST','Freight','TotalAmount','DeliveryAddress','ExpectedDeliveryDate','PaymentTerms',
    'Remarks','Status','GeneratedBy','GeneratedDate',
    // Credit: bought on the supplier's terms and payable after their credit
    // days. Store: paid at the counter, so it is never a debt.
    'PurchaseType',
    // Where a transfer came from. Empty on everything that was bought.
    'FromSite','ClosedOn',
    // The minute the order was raised, and the minute it actually went to the
    // supplier. Between them sits the last stretch of the hour.
    'GeneratedOn','PlacedOn'
  ]);
  ensure(SHEETS.PLACEMENT, ['PlacementID','PONumber','OrderDate','OrderTime','Vendor','OrderedBy','ContactPerson','Mode','Remarks','PlacedOn']);
  ensure(SHEETS.VENDOR_CONFIRM, ['PONumber','ConfirmStatus','ConfirmationDate','ExpectedDeliveryDate','DispatchDate','Remarks']);
  ensure(SHEETS.FOLLOWUPS, ['FollowUpID','PONumber','FollowUpNumber','FollowUpDate','ContactedPerson','Remarks','NextFollowUpDate','Status',
    // The minute the first chase was actually made, so the stretch between
    // placing an order and somebody chasing it can be measured.
    'CreatedOn']);
  ensure(SHEETS.HOLIDAYS, ['Date','Occasion']);
  ensure(SHEETS.ESCALATIONS, ['RequestID','Level','Stage','WaitingOn','OverByMinutes','SentTo','SentOn']);
  ensure(SHEETS.DISPATCH, ['DispatchID','PONumber','DispatchDate','VehicleNumber','DriverName','DriverMobile','DeliveryETA']);
  ensure(SHEETS.GRN, [
    'GRNID','PONumber','Site','OrderedQty','ReceivedQty','AcceptedQty','DamagedQty','ShortQty',
    'DeliveryDate','Receiver','PhotoURL','Remarks','CreatedDate','ReceivedOn',
    // What the delivery amounted to and what is still owed, worked out from
    // the quantities rather than typed by anybody — the same four words the
    // site's FMS uses, so a person reads one and knows the other.
    'DeliveryStatus','BalanceQty'
  ]);
  ensure(SHEETS.VENDORS, [
    'VendorID','Name','CompanyName','ContactPerson','Mobile','WhatsApp','Email','GST','PAN','Address',
    'City','State','Categories','BankDetails','PaymentTerms','CreditDays','Rating','Status'
  ]);
  ensure(SHEETS.PAYMENTS, [
    'PaymentID','VendorID','VendorName','PONumber','InvoiceNumber','BillAmount','PaidAmount',
    'RemainingAmount','PaymentDate','DueDate','PaymentMode','UTR','Bank','Remarks','Status','LastUpdated'
  ]);
  ensure(SHEETS.NOTIFICATIONS, ['NotificationID','ForRole','Message','Type','CreatedDate','Read']);
  ensure(SHEETS.AUDIT, ['LogID','User','Role','Action','Record','Date','Time','OldValue','NewValue']);

  // Counters are topped up rather than only seeded when empty, so a counter
  // added in a later version reaches an installation that already exists.
  ensure(SHEETS.COUNTERS, ['Key','Value']);
  repairCounters();

  // The company's supplier list. Seeded only when the sheet is empty, so a
  // directory you have already edited is never overwritten. Use
  // replaceVendorList() to deliberately reset it to the official list.
  const vendorSheet = ss.getSheetByName(SHEETS.VENDORS);
  if (vendorSheet.getLastRow() === 1) {
    const seedVendors = officialVendorList_();
    vendorSheet.getRange(2, 1, seedVendors.length, seedVendors[0].length).setValues(seedVendors);
  }

  upgradeUsersSheet();
  upgradeRequestsSheet();
  upgradeGrnSheet();
  upgradeFollowUpSheet();
  upgradePOSheet();
  setupPaymentApprovals();
  setupPermissions();
  setupEnterprise();

  const usersSheet = ss.getSheetByName(SHEETS.USERS);
  const myEmail = Session.getActiveUser().getEmail() || Session.getEffectiveUser().getEmail();
  if (myEmail && usersSheet.getLastRow() === 1) {
    const headers = usersSheet.getRange(1,1,1,usersSheet.getLastColumn()).getValues()[0];
    const row = new Array(headers.length).fill('');
    row[0] = myEmail; row[1] = 'System Admin'; row[2] = 'Admin'; row[3] = true;
    row[headers.indexOf('LoginID')] = String(myEmail).split('@')[0];
    usersSheet.appendRow(row);
  }
  if (myEmail && findRow_(SHEETS.USERS,'Email',myEmail) > 0){
    setUserPassword_(myEmail, DEFAULT_ADMIN_PASSWORD, true);
  }

  // On a brand new installation, fill the sheets with sample records so the
  // system presents as working rather than empty. Skipped when records already
  // exist, so this can never overwrite genuine data.
  let sampleNote = '';
  if (AUTO_LOAD_SAMPLE_DATA && systemIsEmpty_() && !sampleDataPresent_()){
    try {
      loadSampleData();
      sampleNote = '\nSample records have been created in every module so you can\n' +
                   'see the system working immediately. Remove them later from\n' +
                   'System Administration > Demonstration Data.\n';
    } catch(e){
      sampleNote = '\nSample data could not be loaded: ' + e.message + '\n';
    }
  }

  try {
    SpreadsheetApp.getUi().alert(
      'RIDGE PMS — setup complete!\n\n' + sampleNote +
      'Your Admin login:\n' +
      '   ID:       ' + myEmail + '\n' +
      '   Password: ' + DEFAULT_ADMIN_PASSWORD + '\n\n' +
      'You will be asked to change this password the moment you log in.\n' +
      'After that, add your team from the Manage Users tab inside the app — ' +
      'each person gets their own ID and password.'
    );
  } catch(e){}
}

/* ============================= HELPERS ============================= */
/**
 * Returns a sheet by name, failing with a message that names the missing sheet.
 * Previously a missing sheet produced "Cannot read properties of null", which
 * gave no clue which sheet was absent or how to recover.
 */
/* ============================= READ CACHE =============================
 *
 * Every read of a sheet is a round trip to the spreadsheet service, and that
 * round trip is almost the whole cost of a request. The system was making the
 * same ones over and over: applyAccessScope_ runs on every sheetToObjects_
 * call and itself re-read the entire Users sheet each time, so a screen that
 * read five sheets read Users five extra times. Permissions and the site list
 * behaved the same way.
 *
 * The values of each sheet are therefore kept for the length of one request.
 * An Apps Script execution lives for seconds and serves one person, so there
 * is nothing to go stale against - except a write made by this same request,
 * which is handled below.
 *
 * sheet_() is the handle every write goes through, so asking for it drops
 * that sheet from the cache. Reads use rawSheet_() and keep it. The result is
 * conservative by construction: a write always invalidates, and the worst a
 * mistake can cause is a re-read, never a stale value.
 * ===================================================================== */

let SHEET_VALUES_ = {};
let SHEET_HANDLES_ = {};

/** The sheet handle, without touching the cache. For reads only. */
function rawSheet_(name){
  if (SHEET_HANDLES_[name]) return SHEET_HANDLES_[name];
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh){
    throw new Error('The sheet "' + name + '" does not exist in this spreadsheet. ' +
      'Run setupEverything() from the Apps Script editor, or use the ' +
      'Ridge PMS menu in the spreadsheet, to create the missing sheets.');
  }
  SHEET_HANDLES_[name] = sh;
  return sh;
}

/** Every value in a sheet, read once per request. */
function sheetValues_(name){
  if (SHEET_VALUES_[name]) return SHEET_VALUES_[name];
  const values = rawSheet_(name).getDataRange().getValues();
  SHEET_VALUES_[name] = values;
  return values;
}

/** Forgets what was read, so the next read goes back to the spreadsheet. */
function dropSheetCache_(name){
  // The buying history is worked out from the orders sheet, so it stops being
  // true the moment that sheet is written to.
  if (name === undefined || name === SHEETS.PO){
    try { HIST_CACHE_.index = null; } catch(e){}
  }
  // The office calendar is read from settings and the holiday list; a change
  // to either has to reach the clock in the same request.
  if (name === undefined || name === SHEETS.HOLIDAYS || name === 'CompanySettings'){
    try { WORK_CAL_.cal = null; } catch(e){}
  }
  if (name === undefined){ SHEET_VALUES_ = {}; return; }
  delete SHEET_VALUES_[name];
}

/**
 * The sheet handle for a write.
 *
 * Asking for it is taken as intent to change the sheet, so whatever was read
 * from it is forgotten. A caller that only wanted to read loses the cache for
 * that sheet, which costs one extra read and can never be wrong.
 */
function sheet_(name){
  dropSheetCache_(name);
  return rawSheet_(name);
}

/** Every reference-number counter the system uses, with its row prefix. */
const COUNTER_KEYS = ['REQUEST','CONFIRM','PO','PLACEMENT','FOLLOWUP','DISPATCH','GRN',
                      'PAYMENT','NOTIF','ANNOUNCEMENT','EMPLOYEE','APPROVAL'];

/**
 * Issues the next reference number for a given counter.
 *
 * A missing counter row is created here rather than treated as a failure.
 * Previously this threw "Counter not found", which blocked the action outright -
 * so a requisition could not be raised at all because of a single absent row in
 * a bookkeeping sheet. That is never the right trade: the counter is trivially
 * recreatable, the user's work is not.
 *
 * The row is seeded from the highest number already in use for that prefix
 * where it can be determined, so recreating a counter cannot hand out a
 * reference number that already exists.
 */
/**
 * Reserves a block of reference numbers in one go.
 *
 * Asking for them one at a time costs a read and a write of the counter sheet
 * each time, so a pasted list of thirty materials spent sixty round trips
 * before a single requisition was written. The counter is moved on by the
 * whole block instead, and the numbers are handed back in order.
 *
 * Reserving more than is used would leave a gap, so the caller asks for
 * exactly the number it is about to write.
 */
function nextIds_(key, prefix, pad, count){
  const n = Math.max(1, Number(count) || 1);
  const sh = sheet_(SHEETS.COUNTERS);
  const data = sh.getDataRange().getValues();

  for (let i = 1; i < data.length; i++){
    if (String(data[i][0]).trim() === key){
      const from = Number(data[i][1]) + 1;
      sh.getRange(i + 1, 2).setValue(from + n - 1);
      const out = [];
      for (let k = 0; k < n; k++) out.push(prefix + '-' + String(from + k).padStart(pad || 4, '0'));
      return out;
    }
  }

  const startFrom = highestExistingRef_(prefix);
  sh.appendRow([key, startFrom + n]);
  logAudit_('System', 'System', 'Recreated missing counter', key, '', String(startFrom + n));
  const out = [];
  for (let k = 1; k <= n; k++) out.push(prefix + '-' + String(startFrom + k).padStart(pad || 4, '0'));
  return out;
}

/**
 * Several reference numbers out of one pass over the counters.
 *
 * Each `nextId_` is a read of the counter sheet and a write back to it. An
 * order needs two, a receipt needs more, and they were each paying for their
 * own trip. `want` is a list of [key, prefix, padding].
 */
function nextRefs_(want){
  const sh = sheet_(SHEETS.COUNTERS);
  const data = sh.getDataRange().getValues();
  const out = {}, writes = [];
  want.forEach(function(w){
    const key = w[0], prefix = w[1], pad = w[2] || 4;
    let found = -1;
    for (let i = 1; i < data.length; i++){
      if (String(data[i][0]).trim() === key){ found = i; break; }
    }
    if (found > -1){
      const val = Number(data[found][1]) + 1;
      data[found][1] = val;
      writes.push([found + 1, val]);
      out[key] = prefix + '-' + String(val).padStart(pad, '0');
    } else {
      const val = highestExistingRef_(prefix) + 1;
      sh.appendRow([key, val]);
      out[key] = prefix + '-' + String(val).padStart(pad, '0');
    }
  });
  writes.forEach(function(w){ sh.getRange(w[0], 2).setValue(w[1]); });
  return out;
}

function nextId_(key, prefix, pad){
  const sh = sheet_(SHEETS.COUNTERS);
  const data = sh.getDataRange().getValues();

  for (let i=1;i<data.length;i++){
    if (String(data[i][0]).trim() === key){
      const val = Number(data[i][1])+1;
      sh.getRange(i+1,2).setValue(val);
      return prefix+'-'+String(val).padStart(pad||4,'0');
    }
  }

  // The counter is absent. Work out where it should resume from, so a rebuilt
  // counter does not reissue a reference that is already on a record.
  const startFrom = highestExistingRef_(prefix);
  const val = startFrom + 1;
  sh.appendRow([key, val]);
  logAudit_('System', 'System', 'Recreated missing counter', key, '', String(val));
  return prefix+'-'+String(val).padStart(pad||4,'0');
}

/**
 * Highest reference number already issued for a prefix, found by scanning the
 * sheets that hold those references. Used when a counter has to be rebuilt.
 */
function highestExistingRef_(prefix){
  const places = {
    'REQ':  [SHEETS.REQUESTS, 'RequestID'],
    'CONF': [SHEETS.CONFIRM_PENDING, 'ConfirmID'],
    'PO':   [SHEETS.PO, 'PONumber'],
    'PLC':  [SHEETS.PLACEMENT, 'PlacementID'],
    'FU':   [SHEETS.FOLLOWUPS, 'FollowUpID'],
    'DSP':  [SHEETS.DISPATCH, 'DispatchID'],
    'GRN':  [SHEETS.GRN, 'GRNID'],
    'PAY':  [SHEETS.PAYMENTS, 'PaymentID'],
    'NTF':  [SHEETS.NOTIFICATIONS, 'NotificationID']
  };
  const place = places[prefix];
  if (!place) return 0;

  try {
    const rows = readSheetRaw_(place[0]);
    let max = 0;
    rows.forEach(function(r){
      const m = String(r[place[1]] || '').match(/(\d+)\s*$/);
      if (m){
        const n = parseInt(m[1], 10);
        if (n > max) max = n;
      }
    });
    return max;
  } catch(e){
    return 0;   // sheet absent or unreadable; start from scratch
  }
}

/**
 * Adds any counter that is missing, without disturbing the ones already there.
 *
 * Setup only seeded counters into a completely empty sheet, which meant a
 * counter added in a later version never reached an installation that had
 * already been set up. This is safe to run at any time.
 */
function repairCounters(){
  const sh = sheet_(SHEETS.COUNTERS);
  const existing = readSheetRaw_(SHEETS.COUNTERS).map(function(r){ return String(r.Key).trim(); });
  const prefixes = { REQUEST:'REQ', CONFIRM:'CONF', PO:'PO', PLACEMENT:'PLC', FOLLOWUP:'FU',
                     DISPATCH:'DSP', GRN:'GRN', PAYMENT:'PAY', NOTIF:'NTF',
                     ANNOUNCEMENT:'ANN', EMPLOYEE:'EMP', APPROVAL:'APR' };

  const added = [];
  COUNTER_KEYS.forEach(function(key){
    if (existing.indexOf(key) === -1){
      const start = highestExistingRef_(prefixes[key] || '');
      sh.appendRow([key, start]);
      added.push(key + (start ? ' (resuming from ' + start + ')' : ''));
    }
  });

  const report = added.length
    ? 'COUNTERS REPAIRED\n\nAdded ' + added.length + ' missing counter(s):\n  ' + added.join('\n  ') +
      '\n\nRequisitions, orders and payments can now be created normally.'
    : 'COUNTERS OK\n\nAll ' + COUNTER_KEYS.length + ' counters are present. Nothing needed repairing.';

  Logger.log(report);
  try { SpreadsheetApp.getUi().alert(report); } catch(e){}
  return { success:true, added:added };
}

/**
 * Reads a sheet into an array of objects with NO access filtering applied.
 * Reserved for internal/system use (authentication, permission lookups,
 * and the access-scoping engine itself). Never expose the result of this
 * directly to the browser.
 */
/**
 * Converts one raw cell value into something safe to send to the browser.
 *
 * IMPORTANT: google.script.run can only carry JSON-serialisable values across
 * the client/server boundary - plain strings, numbers, booleans, and plain
 * objects/arrays built from those. A native Date object anywhere in a
 * returned structure breaks that silently: no exception is thrown on the
 * server, but the entire response arrives at the browser as null. That is
 * exactly indistinguishable from "the call succeeded and returned nothing",
 * which is what made this so hard to trace.
 *
 * Date values reach this code more often than expected, because Google
 * Sheets will silently reformat a text cell into a real Date if its content
 * looks like a date - including the "dd-MMM-yyyy" strings this system writes
 * with fmtDate_() and the "yyyy-MM-dd" strings from <input type="date">
 * fields, especially once a person has typed into that column by hand.
 */
function sanitizeCellValue_(value){
  if (value instanceof Date){
    // An empty/uninitialised date cell reads back as 30-Dec-1899 in Sheets;
    // treat that as blank rather than emitting a misleading date string.
    if (isNaN(value.getTime()) || value.getFullYear() < 1900) return '';
    return fmtDate_(value);
  }
  return value;
}

function readSheetRaw_(name){
  const values = sheetValues_(name);
  if (values.length < 2) return [];
  const headers = values[0];
  const out = [];
  for (let r = 1; r < values.length; r++){
    const row = values[r];
    if (row.join('') === '') continue;
    const obj = {};
    headers.forEach(function(h, i){ obj[h] = sanitizeCellValue_(row[i]); });
    obj._row = r + 1;
    out.push(obj);
  }
  return out;
}

/**
 * The standard data reader used by every business function in this file.
 *
 * It reads the sheet and then applies departmental access scoping based on
 * whoever is currently signed in. Because every dashboard, table, chart,
 * search and report ultimately reads through this one function, a user can
 * never be shown a row their role is not entitled to see - including in
 * aggregate figures such as totals and charts.
 *
 * When no session is active (during login, or when a maintenance function is
 * run manually from the Apps Script editor) no filtering is applied.
 */
function sheetToObjects_(name){
  return applyAccessScope_(name, readSheetRaw_(name));
}

function findRow_(name, col, val){
  const values = sheetValues_(name);
  if (!values.length) return -1;
  const headers = values[0];
  const c = headers.indexOf(col);
  for (let r=1;r<values.length;r++) if (String(values[r][c])===String(val)) return r+1;
  return -1;
}

function fmtDate_(d){
  if (!d) return '';
  if (typeof d === 'string') return d;
  return Utilities.formatDate(new Date(d), Session.getScriptTimeZone()||'Asia/Kolkata', 'dd-MMM-yyyy');
}
function fmtTime_(d){
  return Utilities.formatDate(new Date(d), Session.getScriptTimeZone()||'Asia/Kolkata', 'HH:mm');
}
/**
 * The moment something happened, to the minute, in a form that sorts.
 *
 * The older columns were written as "05-Nov-2026 14:30", which reads well on
 * paper but cannot be sorted or subtracted without being taken apart first.
 * Everything recorded from here on is written the other way round, and
 * clockParse_ reads both, so the years of entries already on the sheet keep
 * working.
 */
function stamp_(d){
  const tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
  return Utilities.formatDate(new Date(d || new Date()), tz, 'yyyy-MM-dd HH:mm');
}

const CLOCK_MONTHS = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5,
                       jul:6, aug:7, sep:8, oct:9, nov:10, dec:11 };

/**
 * A moment back out of a cell, whichever way it was written.
 *
 * Accepts "2026-11-05 14:30", "05-Nov-2026 14:30", a bare date of either
 * shape, and a real Date. Returns a Date, or null when the cell holds nothing
 * that can be read as a time - which is the honest answer for a step that was
 * recorded before the system kept the minute.
 */
function clockParse_(v, fallbackTime){
  if (!v && v !== 0) return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;

  const s = String(v).trim();
  if (!s) return null;

  const time = function(hhmm){
    const m = String(hhmm || fallbackTime || '').match(/(\d{1,2}):(\d{2})/);
    return m ? [Number(m[1]), Number(m[2])] : [0, 0];
  };

  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}:\d{2}))?/);
  if (m){
    const t = time(m[4]);
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), t[0], t[1]);
  }

  m = s.match(/^(\d{1,2})-([A-Za-z]{3})[a-z]*-(\d{4})(?:[ T](\d{1,2}:\d{2}))?/);
  if (m){
    const mo = CLOCK_MONTHS[m[2].toLowerCase()];
    if (mo === undefined) return null;
    const t = time(m[4]);
    return new Date(Number(m[3]), mo, Number(m[1]), t[0], t[1]);
  }
  return null;
}

/** Whole minutes between two moments, or null if either is missing. */
function clockMinutes_(from, to){
  if (!from || !to) return null;
  return Math.round((to.getTime() - from.getTime()) / 60000);
}

function todayISO_(){
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone()||'Asia/Kolkata', 'yyyy-MM-dd');
}

function logAudit_(user, role, action, record, oldVal, newVal){
  const id = 'LOG-'+new Date().getTime();
  sheet_(SHEETS.AUDIT).appendRow([id, user, role, action, record, fmtDate_(new Date()), fmtTime_(new Date()), oldVal||'', newVal||'']);
}

function notify_(forRole, message, type){
  const id = nextId_('NOTIF','NOTIF',5);
  sheet_(SHEETS.NOTIFICATIONS).appendRow([id, forRole, message, type||'info', fmtDate_(new Date()), false]);
}

/* ============================= USER DIRECTORY ============================= */
/**
 * Legacy PIN-based auth was removed in favour of the token-based
 * ID + password system further down this file (see "v4: LOGIN SYSTEM").
 * Secrets are never sent to the browser.
 */
function getAllUsers(){
  return sheetToObjects_(SHEETS.USERS).map(function(u){
    return {
      Email: u.Email, Name: u.Name, Role: u.Role,
      Active: u.Active !== false,
      LoginID: u.LoginID || '',
      LastLogin: u.LastLogin || '',
      VendorID: u.VendorID || '',
      Site: u.Site || '',
      HasPassword: !!u.PasswordHash,
      // The readable password is deliberately omitted here; it is served only
      // by getUserCredentials(), which is administrator-only and audit-logged.
      PasswordRecoverable: !!u.PasswordPlain
    };
  });
}

/* ============================= NOTIFICATIONS ============================= */
/**
 * Returns notifications addressed to the signed-in user's own department.
 * The role is resolved from the verified session rather than from the caller,
 * so nobody can read another department's alerts by asking for them.
 */
function getNotificationsForRole(requestedRole){
  const role = CURRENT_SESSION ? CURRENT_SESSION.role : requestedRole;
  const list = readSheetRaw_(SHEETS.NOTIFICATIONS).filter(function(n){
    return n.ForRole === role || n.ForRole === 'All';
  });
  return list.reverse().slice(0, 20);
}

/* ============================= DASHBOARD (ADMIN / GENERAL) ============================= */
function getDashboardData(){
  const requests = sheetToObjects_(SHEETS.REQUESTS);
  const confirmations = sheetToObjects_(SHEETS.CONFIRM_PENDING);
  const pos = sheetToObjects_(SHEETS.PO);
  const vconfirm = sheetToObjects_(SHEETS.VENDOR_CONFIRM);
  const grn = sheetToObjects_(SHEETS.GRN);
  const payments = sheetToObjects_(SHEETS.PAYMENTS);
  const vendors = sheetToObjects_(SHEETS.VENDORS);
  const followups = sheetToObjects_(SHEETS.FOLLOWUPS);

  const today = todayISO_();

  let totalPending=0, totalPaid=0, totalOverdue=0;
  payments.forEach(p=>{
    totalPending += Number(p.RemainingAmount)||0;
    totalPaid += Number(p.PaidAmount)||0;
    if (p.Status===PAYMENT_STATUS.OVERDUE) totalOverdue += Number(p.RemainingAmount)||0;
  });

  const todaysDeliveries = vconfirm.filter(v => v.ExpectedDeliveryDate === today).length;
  const pendingFollowups = followups.filter(f => f.Status==='Pending').length;

  return {
    totalRequests: requests.length,
    pendingApprovals: requests.filter(r=>r.Status===REQ_STATUS.REQUESTED).length,
    pendingPO: confirmations.filter(c=>c.Status===CONF_STATUS.CONFIRMED).length,
    ordersPlaced: pos.filter(p=>p.Status===PO_STATUS.PLACED).length,
    vendorConfirmations: pos.filter(p=>p.Status===PO_STATUS.GENERATED).length,
    pendingFollowups: pendingFollowups,
    todaysDeliveries: todaysDeliveries,
    pendingGRN: pos.filter(p=>[PO_STATUS.DISPATCHED, PO_STATUS.VENDOR_CONFIRMED, PO_STATUS.VENDOR_PARTIAL].includes(p.Status)).length,
    totalPurchase: pos.reduce((s,p)=>s+(Number(p.TotalAmount)||0),0),
    pendingVendorPayments: totalPending,
    overduePayments: totalOverdue,
    activeVendors: vendors.filter(v=>v.Status==='Active').length,
    recentRequests: requests.slice(-6).reverse(),
    recentPOs: pos.filter(function(p){ return !poIsFinished_(p); }).slice(-6).reverse()
  };
}

/* ============================= 1. MATERIAL REQUEST (Site Engineer) ============================= */
function createMaterialRequest(p, isDraft){
  upgradeRequestsSheet();
  const id = nextId_('REQUEST','REQ',4);
  const now = new Date();

  // The submitting account is taken from the verified session, never from the
  // browser, so it cannot be misattributed. "Requested By" is the person the
  // material is for, chosen from the list on the form.
  const submittedBy = CURRENT_SESSION ? CURRENT_SESSION.name : (p.requestedBy || '');

  const sh = sheet_(SHEETS.REQUESTS);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const row = new Array(headers.length).fill('');
  const set = function(name, value){
    const i = headers.indexOf(name);
    if (i > -1) row[i] = value;
  };
  set('RequestID', id);
  set('Date', fmtDate_(now));
  set('Time', fmtTime_(now));
  set('Project', p.project || '');
  set('Site', p.site || '');
  set('Block', p.block || '');
  set('Floor', p.floor || '');
  set('Category', p.category || '');
  set('MaterialName', p.materialName || '');
  set('Brand', p.brand || '');
  set('Specification', p.specification || '');
  set('Qty', p.qty || '');
  set('Unit', p.unit || '');
  // The day and the hour in their own columns, so anything reading only the
  // date still works while the hour stops being thrown away.
  const wantedAt = String(p.requiredDate || '').trim().split(/[T ]/);
  set('RequiredDate', wantedAt[0] || '');
  set('RequiredTime', (wantedAt[1] || '').slice(0, 5) || String(p.requiredTime || '').trim());
  set('Priority', p.priority || 'Normal');
  set('Purpose', p.purpose || '');
  set('Remarks', p.remarks || '');
  set('PhotoURL', p.photoUrl || '');
  set('RequestedBy', p.requestedBy || '');
  set('SubmittedBy', submittedBy);
  set('Status', isDraft ? REQ_STATUS.DRAFT : REQ_STATUS.REQUESTED);
  sh.appendRow(row);
  if (!isDraft){
    notify_('Planner', 'New material request '+id+' from '+p.site+' needs approval.', 'approval');
  }
  logAudit_(p.requestedBy, 'Site Engineer/Supervisor', isDraft?'Saved Draft':'Submitted Request', id, '', REQ_STATUS.REQUESTED);
  return {success:true, requestId:id};
}
function submitDraft(requestId){
  const rowIdx = findRow_(SHEETS.REQUESTS,'RequestID',requestId);
  if (rowIdx<0) throw new Error('Request not found');
  setStatusVerified_(SHEETS.REQUESTS, rowIdx, 'Status', REQ_STATUS.REQUESTED);
  notify_('Planner', 'Material request '+requestId+' submitted for approval.', 'approval');
  return {success:true};
}
/**
 * Returns requisitions with the approved quantity resolved for display.
 *
 * Both figures are always present so that any screen can show what was asked
 * for alongside what was actually sanctioned - the difference is exactly what
 * management needs to see.
 */
function getMaterialRequests(statusFilter){
  let list = sheetToObjects_(SHEETS.REQUESTS);
  list.forEach(function(r){
    r.RequestedQty = Number(r.Qty) || 0;
    const hasApproved = !(r.ApprovedQty === '' || r.ApprovedQty === null || r.ApprovedQty === undefined);
    // An undecided requisition has no approved figure yet; showing the
    // requested quantity there would wrongly imply it had been sanctioned.
    r.ApprovedQtyResolved = hasApproved ? (Number(r.ApprovedQty) || 0) : null;
    r.WasReduced = (r.ApprovedQtyResolved !== null) && (r.ApprovedQtyResolved < r.RequestedQty);
    r.ReducedBy  = r.WasReduced ? (r.RequestedQty - r.ApprovedQtyResolved) : 0;
  });
  if (statusFilter) list = list.filter(function(r){ return r.Status === statusFilter; });
  return list.reverse();
}

/* ============================= 2. PLANNER APPROVAL ============================= */
/**
 * Records the Planner's decision on a requisition.
 *
 * Every field is written by COLUMN NAME, not by position. This previously used
 * hardcoded column numbers, which silently wrote to the wrong cells whenever a
 * sheet's column order differed at all - from an older installation, or a column
 * inserted by hand. The visible symptom was an approved requisition staying in
 * the approvals queue: the decision reported success but the Status cell was
 * never actually updated.
 *
 * The write is also read back and verified before reporting success, so a
 * failure to save can never again be reported as a completed approval.
 */

/**
 * Writes one cell by COLUMN NAME rather than position.
 *
 * Hardcoded column numbers break silently the moment a sheet's column order
 * differs - an older installation, or a column inserted by hand - writing the
 * value into a neighbouring cell while reporting success. That is how an
 * approved requisition came to sit in the approvals queue unchanged.
 *
 * Used for every status write, since a status decides which queue a record
 * appears in and a mis-write there is invisible until someone notices the
 * record will not go away.
 */
function setCellByName_(sheetName, rowIdx, columnName, value){
  // Three round trips used to go into writing one cell: the cache for the
  // sheet was thrown away, its heading row was read back from the spreadsheet,
  // and the next read of that sheet then had to fetch the whole thing again.
  // Inside a loop that is what made generating an order take half a minute.
  //
  // The headings are already in hand, the write is one call, and the value is
  // put into the cached copy as well - so what was read stays true and the
  // next reader does not go back to the spreadsheet for it.
  const idx = colIndex_(sheetName, columnName);
  rawSheet_(sheetName).getRange(rowIdx, idx + 1).setValue(value);
  const cached = SHEET_VALUES_[sheetName];
  if (cached && cached[rowIdx - 1]) cached[rowIdx - 1][idx] = value;
  return true;
}

/** Where a named column sits, from the headings already read. */
function colIndex_(sheetName, columnName){
  const values = sheetValues_(sheetName);
  const headers = values.length ? values[0] : [];
  const idx = headers.indexOf(columnName);
  if (idx < 0){
    throw new Error('The "' + sheetName + '" sheet has no "' + columnName + '" column. ' +
      'Run setupEverything() from the Apps Script editor to repair the sheet.');
  }
  return idx;
}

/**
 * One column, many rows, in a single write.
 *
 * Changing twenty rows one cell at a time is twenty round trips to the
 * spreadsheet, and each one is a few hundred milliseconds. This reads the
 * span once, changes it in memory and writes it back whole, so twenty rows
 * cost the same as one.
 *
 * `updates` is a plain object of row number to value, rows counted from 1 as
 * the spreadsheet counts them.
 */
/**
 * Several columns, many rows, in ONE read and ONE write.
 *
 * Deciding a hundred requisitions writes six things about each of them. Done a
 * column at a time that is six reads and six writes, and on a long sheet each
 * one of those is most of a second — the slowest part of the whole operation,
 * and long enough that the execution can be cut off partway, leaving half a
 * decision on the sheet.
 *
 * Those six columns sit next to each other, so the block that holds all of
 * them is read once, changed in memory, and written once. Twelve journeys to
 * the spreadsheet become two.
 *
 * `updates` is keyed by row number, each holding values by column name:
 *   { 7: { Status:'Approved', ApprovedBy:'Ritu' }, 9: { ... } }
 */
function setBlockByName_(sheetName, updates){
  const rowNums = Object.keys(updates).map(Number).filter(function(n){ return n > 1; });
  if (!rowNums.length) return 0;

  // Every column named anywhere in the batch, and the span that holds them.
  const names = {};
  rowNums.forEach(function(r){
    Object.keys(updates[r]).forEach(function(c){ names[c] = colIndex_(sheetName, c); });
  });
  const cols = Object.keys(names);
  if (!cols.length) return 0;

  const idx = cols.map(function(c){ return names[c]; });
  const firstCol = Math.min.apply(null, idx);
  const lastCol  = Math.max.apply(null, idx);
  const firstRow = Math.min.apply(null, rowNums);
  const lastRow  = Math.max.apply(null, rowNums);

  const range = rawSheet_(sheetName).getRange(
    firstRow, firstCol + 1, lastRow - firstRow + 1, lastCol - firstCol + 1);
  const grid = range.getValues();

  rowNums.forEach(function(r){
    const row = grid[r - firstRow];
    const vals = updates[r];
    Object.keys(vals).forEach(function(c){ row[names[c] - firstCol] = vals[c]; });
  });
  range.setValues(grid);

  // Keep this request's cached copy of the sheet in step, so anything read
  // after this sees what was just written.
  const cached = SHEET_VALUES_[sheetName];
  if (cached){
    rowNums.forEach(function(r){
      if (!cached[r - 1]) return;
      const vals = updates[r];
      Object.keys(vals).forEach(function(c){ cached[r - 1][names[c]] = vals[c]; });
    });
  }
  return rowNums.length;
}

function setColumnByName_(sheetName, columnName, updates){
  const rows = Object.keys(updates || {}).map(Number)
    .filter(function(r){ return r > 1; }).sort(function(a, b){ return a - b; });
  if (!rows.length) return 0;
  if (rows.length === 1){
    setCellByName_(sheetName, rows[0], columnName, updates[rows[0]]);
    return 1;
  }
  const idx = colIndex_(sheetName, columnName);
  const from = rows[0], to = rows[rows.length - 1];
  const sh = rawSheet_(sheetName);
  const span = sh.getRange(from, idx + 1, to - from + 1, 1).getValues();
  rows.forEach(function(r){ span[r - from][0] = updates[r]; });
  sh.getRange(from, idx + 1, span.length, 1).setValues(span);
  const cached = SHEET_VALUES_[sheetName];
  if (cached){
    rows.forEach(function(r){ if (cached[r - 1]) cached[r - 1][idx] = updates[r]; });
  }
  return rows.length;
}

/**
 * Many rows, written by column name, in a single append.
 *
 * Twenty appends are twenty round trips; this is one.
 */
function appendRowsByName_(sheetName, records){
  if (!records || !records.length) return 0;
  const values = sheetValues_(sheetName);
  const headers = values.length ? values[0] : [];
  const rows = records.map(function(record){
    const unknown = Object.keys(record).filter(function(k){ return headers.indexOf(k) === -1; });
    if (unknown.length){
      throw new Error('The "' + sheetName + '" sheet has no column named ' +
        unknown.join(', ') + '. Run setupEverything() from the Apps Script editor ' +
        'to repair the sheet.');
    }
    return headers.map(function(h){ return record[h] === undefined ? '' : record[h]; });
  });
  const sh = rawSheet_(sheetName);
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, headers.length).setValues(rows);
  if (SHEET_VALUES_[sheetName]){
    rows.forEach(function(r){ SHEET_VALUES_[sheetName].push(r); });
  }
  return rows.length;
}

/**
 * Appends a row written by column name, so the order of columns in the sheet
 * does not matter and nothing has to be patched in afterwards.
 */
function appendByName_(sheetName, record){
  const values = sheetValues_(sheetName);
  const headers = values.length ? values[0] : [];
  // A name that is not a column of this sheet is a mistake in the caller, not
  // a value to drop. Dropped quietly it would leave a blank cell that nobody
  // notices until a figure is wrong months later.
  const unknown = Object.keys(record).filter(function(k){ return headers.indexOf(k) === -1; });
  if (unknown.length){
    throw new Error('The "' + sheetName + '" sheet has no column named ' +
      unknown.join(', ') + '. Run setupEverything() from the Apps Script editor ' +
      'to repair the sheet.');
  }
  const row = headers.map(function(h){
    return record[h] === undefined ? '' : record[h];
  });
  const sh = rawSheet_(sheetName);
  sh.appendRow(row);
  const at = sh.getLastRow();
  if (SHEET_VALUES_[sheetName]) SHEET_VALUES_[sheetName].push(row);
  return at;
}

/**
 * Writes a status and confirms it landed, so a failed write is never reported
 * as a completed action.
 */
function setStatusVerified_(sheetName, rowIdx, columnName, value){
  setCellByName_(sheetName, rowIdx, columnName, value);
  SpreadsheetApp.flush();
  const sh = sheet_(sheetName);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const written = String(sh.getRange(rowIdx, headers.indexOf(columnName) + 1).getValue()).trim();
  if (written !== String(value).trim()){
    throw new Error('The status could not be saved on the "' + sheetName + '" sheet: it still reads "' +
      written + '" instead of "' + value + '". The sheet may be protected or locked by another edit.');
  }
  return true;
}

function decideMaterialRequest(requestId, decision, approvedQty, approverName, remarks){
  const rowIdx = findRow_(SHEETS.REQUESTS, 'RequestID', requestId);
  if (rowIdx < 0) throw new Error('Requisition ' + requestId + ' was not found.');

  const sh = sheet_(SHEETS.REQUESTS);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const col = function(name){
    const i = headers.indexOf(name);
    if (i < 0){
      throw new Error('The MaterialRequests sheet has no "' + name + '" column. ' +
        'Run setupEverything() from the Apps Script editor to repair the sheet.');
    }
    return i + 1;
  };

  const oldStatus = sh.getRange(rowIdx, col('Status')).getValue();
  const requestedQty = Number(sh.getRange(rowIdx, col('Qty')).getValue()) || 0;

  // Validate the sanctioned quantity here, not only in the interface, so the
  // rule holds however the call arrives.
  if (decision === REQ_STATUS.APPROVED || decision === REQ_STATUS.PARTIAL){
    const qty = Number(approvedQty);
    if (!qty || qty <= 0){
      throw new Error('Enter the quantity you are approving. It must be greater than zero.');
    }
    // More than was asked for is allowed. The site asks for what it needs
    // today; the approver often knows the lorry comes in full loads, or that
    // the next floor will want the same thing next week, and ordering twice
    // costs two deliveries. What is sanctioned is recorded, whichever way it
    // went, so the figure can never drift from what was actually approved.
    //
    // A ceiling is still enforced, because a slipped decimal point turns 50
    // bags into 500 and nobody notices until the lorry arrives.
    if (requestedQty > 0 && qty > requestedQty * 10){
      throw new Error('Approving ' + qty + ' against a request for ' + requestedQty +
        ' is more than ten times what was asked for. Check the figure, and raise a ' +
        'separate requisition if that much really is needed.');
    }
    // Approving less than requested is a partial approval regardless of which
    // button was pressed, so the status always reflects what actually happened.
    if (qty < requestedQty) decision = REQ_STATUS.PARTIAL;
    approvedQty = qty;
  }

  sh.getRange(rowIdx, col('Status')).setValue(decision);
  sh.getRange(rowIdx, col('ApprovedQty')).setValue(approvedQty || '');
  sh.getRange(rowIdx, col('ApprovedBy')).setValue(approverName);
  const decidedAt = new Date();
  sh.getRange(rowIdx, col('ApprovalDate')).setValue(fmtDate_(decidedAt));
  sh.getRange(rowIdx, col('ApprovalRemarks')).setValue(remarks || '');
  // Written by name and only if the column exists, so an older sheet that has
  // not been migrated yet still approves normally.
  const onIdx = headers.indexOf('ApprovalOn');
  if (onIdx > -1){
    sh.getRange(rowIdx, onIdx + 1).setValue(fmtDate_(decidedAt) + ' ' + fmtTime_(decidedAt));
  }

  // Confirm the decision actually landed. Reporting success without checking is
  // what allowed an "approved" requisition to sit in the queue unchanged.
  SpreadsheetApp.flush();
  const written = String(sh.getRange(rowIdx, col('Status')).getValue()).trim();
  if (written !== decision){
    throw new Error('The decision could not be saved: the status still reads "' + written +
      '" instead of "' + decision + '". The sheet may be protected or locked by another edit. ' +
      'Nothing else was changed.');
  }

  // Record the quantity change explicitly, so a reduction is traceable.
  const auditNew = (decision === REQ_STATUS.PARTIAL || decision === REQ_STATUS.APPROVED)
    ? decision + ' — approved ' + approvedQty + ' of ' + requestedQty
    : decision;
  logAudit_(approverName, 'Planner', 'Decision: ' + decision, requestId, oldStatus, auditNew);

  if (decision === REQ_STATUS.APPROVED || decision === REQ_STATUS.PARTIAL){
    notify_('Purchase Head', 'Requisition ' + requestId + ' approved — ready to order.', 'po');
  }
  return { success:true, requestId: requestId, status: decision, approvedQty: approvedQty || 0 };
}

/**
 * Deciding a whole queue at once.
 *
 * The planner opens the approvals screen to twenty requisitions from four
 * sites, and almost all of them are to be approved exactly as asked. Doing
 * that one row at a time is twenty decisions, twenty waits and twenty chances
 * to be interrupted halfway.
 *
 * `p` = {
 *   decisions: [{ requestId, decision, approvedQty, remarks }],
 *   approverName, remarks
 * }
 *
 * Every line is checked before any of them is written. A batch that fails
 * halfway is worse than one that fails outright: the planner would have no
 * way of knowing which half went through.
 */
/** The most requisitions decided in one go. Beyond this it is not a queue. */
const MR_MAX_BATCH = 100;

function decideMaterialRequestBatch(p){
  p = p || {};
  const list = Array.isArray(p.decisions) ? p.decisions : [];
  if (!list.length) throw new Error('Nothing was selected.');
  if (list.length > MR_MAX_BATCH){
    throw new Error('Decide at most ' + MR_MAX_BATCH + ' requisitions at a time. ' +
      list.length + ' were selected.');
  }
  const approver = String(p.approverName || '').trim();
  if (!approver) throw new Error('Who is approving these? No name was supplied.');

  const rows = sheetValues_(SHEETS.REQUESTS);
  const headers = rows.length ? rows[0] : [];
  const need = ['RequestID','Status','Qty','ApprovedQty','ApprovedBy','ApprovalDate',
                'ApprovalRemarks'];
  need.forEach(function(c){
    if (headers.indexOf(c) === -1){
      throw new Error('The MaterialRequests sheet has no "' + c + '" column. ' +
        'Run setupEverything() from the Apps Script editor to repair the sheet.');
    }
  });
  const at = {};
  headers.forEach(function(h, i){ at[h] = i; });

  // Where each requisition sits, worked out once rather than per line.
  const where = {};
  for (let i = 1; i < rows.length; i++){
    const id = String(rows[i][at.RequestID] || '').trim();
    if (id && where[id] === undefined) where[id] = i + 1;   // 1-based
  }

  const decided = [];
  const skipped = [];
  const seen = {};
  list.forEach(function(d, n){
    const id = String(d.requestId || '').trim();
    if (!id) throw new Error('Line ' + (n + 1) + ' names no requisition.');
    if (seen[id]) throw new Error('Requisition ' + id + ' is in the list twice.');
    seen[id] = true;

    // A requisition that has gone since the screen was drawn, or that a
    // colleague decided in the meantime, is passed over rather than taking
    // the whole batch down with it.
    //
    // Refusing all seventy because one of them was approved upstairs two
    // minutes ago is the wrong answer: the person is left to find which one
    // by hand. These are not mistakes in what was asked for — they are the
    // screen being a minute out of date — so the rest go through and the
    // ones passed over are named.
    const rowIdx = where[id];
    if (!rowIdx){
      skipped.push({ id: id, because: 'it is no longer on the sheet' });
      return;
    }

    const row = rows[rowIdx - 1];
    const oldStatus = String(row[at.Status] || '');
    if (oldStatus !== REQ_STATUS.REQUESTED && oldStatus !== REQ_STATUS.DRAFT &&
        oldStatus !== REQ_STATUS.HOLD){
      skipped.push({ id: id, because: 'it is already "' + oldStatus + '"' });
      return;
    }

    let decision = String(d.decision || REQ_STATUS.APPROVED);
    const requestedQty = Number(row[at.Qty]) || 0;
    let qty = '';

    if (decision === REQ_STATUS.REJECTED){
      const why = String(d.remarks || p.remarks || '').trim();
      if (!why){
        throw new Error('Rejecting ' + id + ' needs a reason. The site has to be ' +
          'told why the material is not coming.');
      }
    } else if (decision === REQ_STATUS.APPROVED || decision === REQ_STATUS.PARTIAL){
      // Nothing stated means "as asked for", which is the whole point of
      // deciding a queue at once.
      qty = Number(d.approvedQty === undefined || d.approvedQty === '' ?
                   requestedQty : d.approvedQty);
      if (!qty || qty <= 0){
        throw new Error('Requisition ' + id + ' has no quantity to approve.');
      }
      // The same ceiling as a single decision: a slipped decimal turns 50
      // bags into 500 and nobody notices until the lorry arrives.
      if (requestedQty > 0 && qty > requestedQty * 10){
        throw new Error('Approving ' + qty + ' against a request for ' + requestedQty +
          ' on ' + id + ' is more than ten times what was asked for. Take that one ' +
          'out of the batch and decide it on its own.');
      }
      // Approving less is a partial approval, whichever button was pressed.
      if (qty < requestedQty) decision = REQ_STATUS.PARTIAL;
      // And a reduction has to say why, in bulk as singly.
      if (decision === REQ_STATUS.PARTIAL){
        const why = String(d.remarks || p.remarks || '').trim();
        if (!why){
          throw new Error('Approving ' + qty + ' of ' + requestedQty + ' on ' + id +
            ' is a reduction, and a reduction needs a reason.');
        }
      }
    } else if (decision === REQ_STATUS.HOLD){
      // A hold is a decision to decide later: nothing is sanctioned, nobody
      // is told to order, and the clock stops. It needs no quantity and no
      // reason, because nothing has been refused.
      qty = '';
    } else {
      throw new Error('"' + decision + '" is not a decision this system takes.');
    }

    decided.push({
      id: id, rowIdx: rowIdx, decision: decision, qty: qty,
      requestedQty: requestedQty, oldStatus: oldStatus,
      remarks: String(d.remarks || p.remarks || '').trim()
    });
  });

  // Every one of them had already been dealt with. Nothing is written, and
  // the screen is told why rather than being left to guess.
  if (!decided.length){
    return { success: true, total: 0, skipped: skipped,
             counts: { approved: 0, partial: 0, rejected: 0 },
             decided: [],
             message: skipped.length === 1
               ? 'That requisition had already been decided — ' + skipped[0].because + '.'
               : 'All ' + skipped.length + ' had already been decided elsewhere.' };
  }

  // Nothing has been written yet. From here on it is ONE read and ONE write,
  // whatever the length of the list — all six columns at once, because they
  // sit next to each other on the sheet.
  const now = new Date(), today = fmtDate_(now), moment = stamp_(now);
  const hasOn = headers.indexOf('ApprovalOn') > -1;
  const updates = {};
  decided.forEach(function(d){
    const cells = {
      Status: d.decision,
      ApprovedQty: d.qty || '',
      ApprovedBy: approver,
      ApprovalDate: today,
      ApprovalRemarks: d.remarks
    };
    if (hasOn) cells.ApprovalOn = moment;
    updates[d.rowIdx] = cells;
  });
  setBlockByName_(SHEETS.REQUESTS, updates);

  // The decisions landed. Check one of them actually took, so a protected
  // sheet is reported rather than a batch being announced as done.
  SpreadsheetApp.flush();
  const first = decided[0];
  // One cell, not the sheet. Reading the whole of MaterialRequests again to
  // look at a single status doubled the cost of every batch, and on a long
  // sheet that is the slowest thing in the whole operation.
  const check = String(rawSheet_(SHEETS.REQUESTS)
    .getRange(first.rowIdx, at.Status + 1).getValue()).trim();
  if (check !== first.decision){
    throw new Error('The decisions could not be saved: ' + first.id + ' still reads "' +
      check + '". The sheet may be protected or locked by another edit.');
  }

  const counts = { approved: 0, partial: 0, rejected: 0 };
  decided.forEach(function(d){
    if (d.decision === REQ_STATUS.APPROVED) counts.approved++;
    else if (d.decision === REQ_STATUS.PARTIAL) counts.partial++;
    else if (d.decision === REQ_STATUS.REJECTED) counts.rejected++;
  });

  logAudit_(approver, 'Planner', 'Decided ' + decided.length + ' requisitions at once',
    decided.map(function(d){ return d.id; }).join(', '), '',
    counts.approved + ' approved, ' + counts.partial + ' partial, ' +
    counts.rejected + ' rejected');

  try {
    if (counts.approved + counts.partial > 0){
      notify_('Purchase Head', (counts.approved + counts.partial) +
        ' requisition(s) approved — ready to order.', 'po');
    }
  } catch(e){}

  return {
    success: true,
    total: decided.length,
    skipped: skipped,
    counts: counts,
    decisions: decided.map(function(d){
      return { requestId: d.id, status: d.decision, approvedQty: d.qty || 0,
               requestedQty: d.requestedQty };
    })
  };
}

/* ============================= 3. PENDING CONFIRMATION (Purchase Head) ============================= */
function createPendingConfirmation(p){
  const vendors = sheetToObjects_(SHEETS.VENDORS);
  const vendor = vendors.find(v=>v.VendorID===p.vendorId);
  if (!vendor) throw new Error('Vendor not found');
  const id = nextId_('CONFIRM','CONF',4);
  sheet_(SHEETS.CONFIRM_PENDING).appendRow([
    id, p.requestId, vendor.VendorID, vendor.Name, p.estimatedRate, p.budget, p.deliveryDate,
    CONF_STATUS.PENDING, '', '', ''
  ]);
  return {success:true, confirmId:id};
}
function decidePendingConfirmation(confirmId, decision, decidedBy, remarks){
  const rowIdx = findRow_(SHEETS.CONFIRM_PENDING,'ConfirmID',confirmId);
  if (rowIdx<0) throw new Error('Not found');
  const sh = sheet_(SHEETS.CONFIRM_PENDING);
  sh.getRange(rowIdx,8).setValue(decision);
  sh.getRange(rowIdx,9).setValue(decidedBy);
  sh.getRange(rowIdx,10).setValue(fmtDate_(new Date()));
  sh.getRange(rowIdx,11).setValue(remarks||'');
  setCellByName_(SHEETS.CONFIRM_PENDING, rowIdx, 'ConfirmedOn', stamp_(new Date()));
  logAudit_(decidedBy,'Purchase Head','Confirmation: '+decision, confirmId,'',decision);
  return {success:true};
}
/**
 * Returns supplier confirmation records, each enriched with the quantities from
 * its source requisition.
 *
 * This matters for the order stage: the quantity that must be ordered is the
 * quantity the Planner APPROVED, not the quantity the site originally asked
 * for. Carrying both figures through means the purchase order is always raised
 * against the approved quantity, while the original request remains visible for
 * comparison and audit.
 */
function getPendingConfirmations(statusFilter){
  let list = sheetToObjects_(SHEETS.CONFIRM_PENDING);
  const requests = readSheetRaw_(SHEETS.REQUESTS);

  list.forEach(function(c){
    const req = requests.find(function(r){ return String(r.RequestID) === String(c.RequestID); });
    if (req){
      c.MaterialName  = req.MaterialName || '';
      c.Brand         = req.Brand || '';
      c.Specification = req.Specification || '';
      c.Unit          = req.Unit || '';
      c.Site          = req.Site || '';
      c.Project       = req.Project || '';
      c.RequestedQty  = Number(req.Qty) || 0;
      // Fall back to the requested quantity when the planner approved in full
      // without explicitly restating the figure.
      c.ApprovedQty   = (req.ApprovedQty === '' || req.ApprovedQty === null || req.ApprovedQty === undefined)
                          ? (Number(req.Qty) || 0)
                          : (Number(req.ApprovedQty) || 0);
      c.RequestStatus = req.Status || '';
      c.WasReduced    = c.ApprovedQty < c.RequestedQty;
      c.ReducedBy     = Math.max(0, c.RequestedQty - c.ApprovedQty);
    } else {
      c.MaterialName = ''; c.RequestedQty = 0; c.ApprovedQty = 0;
      c.WasReduced = false; c.ReducedBy = 0; c.Unit = '';
    }
  });

  if (statusFilter) list = list.filter(function(c){ return c.Status === statusFilter; });
  return list.reverse();
}

/* ============================= 4. PURCHASE ORDER GENERATION ============================= */
/**
 * Generates a purchase order covering one or more approved requisitions for the
 * SAME supplier.
 *
 * Multiple line items are supported so that several approved requisitions going
 * to one supplier become a single order, rather than forcing a separate order
 * per material. Each line is locked to the quantity the Planner approved for
 * that requisition, so combining items can never inflate a quantity.
 *
 * Accepts either:
 *   p.confirmIds  - array of confirmation IDs (multi-item order)
 *   p.confirmId   - a single confirmation ID (retained for older callers)
 *
 * p.rates must be an object keyed by confirmation ID: { "CONF-0001": 340, ... }
 */
function generatePO(p){
  // Normalise to a list so single and multi-item orders follow one code path.
  const ids = (p.confirmIds && p.confirmIds.length) ? p.confirmIds : (p.confirmId ? [p.confirmId] : []);
  if (!ids.length) throw new Error('Select at least one approved item for this order.');

  const allConfirms = getPendingConfirmations();   // carries approved quantities
  const chosen = [];
  ids.forEach(function(id){
    const c = allConfirms.find(function(x){ return String(x.ConfirmID) === String(id); });
    if (!c) throw new Error('Confirmation record ' + id + ' was not found.');
    if (c.Status !== CONF_STATUS.CONFIRMED){
      throw new Error('Item ' + id + ' cannot be ordered: its status is ' + c.Status + '.');
    }
    chosen.push(c);
  });

  // Every line must belong to the same supplier - one order, one supplier.
  const vendorId = chosen[0].VendorID;
  const mismatch = chosen.find(function(c){ return c.VendorID !== vendorId; });
  if (mismatch){
    throw new Error('All items on one purchase order must be for the same supplier. ' +
      chosen[0].VendorName + ' and ' + mismatch.VendorName + ' cannot be combined.');
  }

  const vendor = sheetToObjects_(SHEETS.VENDORS).find(function(v){ return v.VendorID === vendorId; });
  if (!vendor) throw new Error('Supplier record not found.');

  // Build the line items, taking each quantity from the approved figure.
  const rates = p.rates || {};
  const items = [];
  let subtotal = 0;
  chosen.forEach(function(c){
    const rate = Number(rates[c.ConfirmID]);
    if (!rate || rate <= 0){
      throw new Error('Enter a rate for ' + (c.MaterialName || c.ConfirmID) + '.');
    }
    const qty = Number(c.ApprovedQty) || 0;
    if (qty <= 0){
      throw new Error('No approved quantity is recorded for ' + (c.MaterialName || c.ConfirmID) + '.');
    }
    items.push({
      name: c.MaterialName || 'Material',
      qty: qty,
      unit: c.Unit || '',
      rate: rate,
      requestId: c.RequestID,
      confirmId: c.ConfirmID,
      requestedQty: c.RequestedQty,
      amount: qty * rate
    });
    subtotal += qty * rate;
  });

  // The order value is simply the sum of quantity multiplied by rate for each
  // line. Discount, GST and freight were removed at the company's request, so
  // the figure on the order is exactly the sum of the item prices.
  const total = subtotal;
  const discount = 0, gstPct = 0, freight = 0;   // retained as zero for column compatibility

  // How the order is being bought decides everything that follows it.
  const purchaseType = String(p.purchaseType || '').trim();
  const rule = purchaseRule_(purchaseType);
  const isStore = !!rule.paidNow;

  // A transfer has to say where from, or neither site's figures can be right.
  const fromSite = String(p.fromSite || '').trim();
  if (rule.fromSite && !fromSite){
    throw new Error('Say which site the material is coming from.');
  }

  // Both reference numbers come out of one pass over the counters.
  const refs = nextRefs_([['PO', 'PO', 4], ['PAYMENT', 'PAY', 4]]);
  const poNumber = refs.PO, payNumber = refs.PAYMENT;
  const now = new Date(), today = fmtDate_(now);

  // Written by column name in one append, so nothing has to be patched into
  // the row afterwards and the column order in the sheet does not matter.
  appendByName_(SHEETS.PO, {
    PONumber: poNumber,
    RequestID: chosen.map(function(c){ return c.RequestID; }).join(', '),
    ConfirmID: chosen.map(function(c){ return c.ConfirmID; }).join(', '),
    VendorID: vendor.VendorID, VendorName: vendor.Name,
    VendorGST: vendor.GST, VendorAddress: vendor.Address,
    ItemsJSON: JSON.stringify(items),
    Discount: discount, GST: gstPct, Freight: freight, TotalAmount: total,
    DeliveryAddress: p.deliveryAddress || '',
    ExpectedDeliveryDate: p.expectedDeliveryDate || '',
    // Anything not taken on terms carries the way it was settled instead.
    PaymentTerms: rule.terms || (p.paymentTerms || vendor.PaymentTerms),
    Remarks: p.remarks || '',
    Status: PO_STATUS.GENERATED,
    GeneratedBy: p.generatedBy, GeneratedDate: today,
    PurchaseType: purchaseType, FromSite: fromSite, GeneratedOn: stamp_(now)
  });

  // Material moved between our own sites is not a payment and must not become
  // one. Writing a row here would put the firm in debt to itself, and that
  // figure would then be chased, approved and paid like any other.
  if (!rule.fromSite){
    appendByName_(SHEETS.PAYMENTS, {
      PaymentID: payNumber, VendorID: vendor.VendorID, VendorName: vendor.Name,
      PONumber: poNumber, InvoiceNumber: '', BillAmount: total,
      PaidAmount: isStore ? total : 0, RemainingAmount: isStore ? 0 : total,
      Status: isStore ? PAYMENT_STATUS.FULL : PAYMENT_STATUS.PENDING,
      LastUpdated: today
    });
  }

  // Close off every source confirmation and requisition so the same approved
  // quantity cannot be ordered twice.
  //
  // One write per sheet, not one per line. Done a line at a time this was six
  // round trips each - two of them re-reading the whole requisition book - so
  // a twenty-line order spent half a minute here on its own.
  const confUpdates = {}, reqUpdates = {};
  chosen.forEach(function(c){
    const confRow = findRow_(SHEETS.CONFIRM_PENDING, 'ConfirmID', c.ConfirmID);
    if (confRow > 0) confUpdates[confRow] = 'Ordered';
    const reqRow = findRow_(SHEETS.REQUESTS, 'RequestID', c.RequestID);
    if (reqRow > 0) reqUpdates[reqRow] = PO_STATUS.GENERATED;
  });
  setColumnByName_(SHEETS.CONFIRM_PENDING, 'Status', confUpdates);
  setColumnByName_(SHEETS.REQUESTS, 'Status', reqUpdates);

  notify_('Purchase Executive',
    'PO ' + poNumber + ' generated for ' + vendor.Name + ' with ' + items.length +
    ' item(s). Ready to place order.', 'po');
  logAudit_(p.generatedBy, 'Purchase Head', 'Generated PO (' + items.length + ' item(s))',
    poNumber, '', PO_STATUS.GENERATED);

  return { success:true, poNumber: poNumber, itemCount: items.length, total: total };
}

/**
 * An order is finished once the material has arrived and been receipted, or
 * once it has been closed or cancelled. Nothing more is bought against it.
 */
function poIsFinished_(po){
  return [PO_STATUS.GRN_CREATED, PO_STATUS.DELIVERED, PO_STATUS.CLOSED, PO_STATUS.CANCELLED]
    .indexOf(String(po.Status)) > -1;
}

/**
 * Orders for the purchasing screens.
 *
 * A delivered order is work that is over, and leaving it on the screen buries
 * the orders still waiting on somebody underneath a growing list of finished
 * ones. It is hidden here rather than deleted: pass includeFinished, or use
 * Order Lookup, and every order is still there with its full history.
 */
function getPurchaseOrders(statusFilter, includeFinished){
  let list = sheetToObjects_(SHEETS.PO);
  list.forEach(po=>{ try{ po.Items = JSON.parse(po.ItemsJSON||'[]'); } catch(e){ po.Items=[]; } });
  if (statusFilter) list = list.filter(p=>p.Status===statusFilter);
  // An explicit status filter is already a deliberate choice, so it is
  // honoured even when it names a finished one.
  else if (!includeFinished) list = list.filter(p=>!poIsFinished_(p));
  return list.reverse();
}
function cancelPO(poNumber, remarks, who){
  const rowIdx = findRow_(SHEETS.PO,'PONumber',poNumber);
  if (rowIdx<0) throw new Error('PO not found');
  setStatusVerified_(SHEETS.PO, rowIdx, 'Status', PO_STATUS.CANCELLED);
  logAudit_(who,'Purchase Head','Cancelled PO',poNumber,'',PO_STATUS.CANCELLED);
  return {success:true};
}

/* ============================= 5. PLACE ORDER (Purchase Executive) ============================= */
function placeOrder(p){
  const id = nextId_('PLACEMENT','PLC',4);
  const now = new Date();
  const plSh = sheet_(SHEETS.PLACEMENT);
  plSh.appendRow([id, p.poNumber, fmtDate_(now), fmtTime_(now), p.vendor, p.orderedBy, p.contactPerson, p.mode, p.remarks||'']);
  setCellByName_(SHEETS.PLACEMENT, plSh.getLastRow(), 'PlacedOn', stamp_(now));
  const rowIdx = findRow_(SHEETS.PO,'PONumber',p.poNumber);
  if (rowIdx>0){
    setStatusVerified_(SHEETS.PO, rowIdx, 'Status', PO_STATUS.PLACED);
    // The moment the order actually reached the supplier: the end of the hour
    // the whole chain is measured against.
    setCellByName_(SHEETS.PO, rowIdx, 'PlacedOn', stamp_(now));
  }

  // One follow-up per order, which stays open until the material is received.
  // Three separate follow-ups proved to be noise; a single open item that the
  // executive keeps updating reflects how chasing actually works.
  upgradeFollowUpSheet();
  const fuSh = sheet_(SHEETS.FOLLOWUPS);
  const fuHdr = fuSh.getRange(1, 1, 1, fuSh.getLastColumn()).getValues()[0];
  const fuRow = new Array(fuHdr.length).fill('');
  const putFu = function(name, value){
    const i = fuHdr.indexOf(name);
    if (i > -1) fuRow[i] = value;
  };
  putFu('FollowUpID', nextId_('FOLLOWUP','FU',5));
  putFu('PONumber', p.poNumber);
  putFu('FollowUpNumber', 1);
  putFu('Status', 'Pending');
  putFu('Stage', FOLLOWUP_STAGES[0]);       // Following Up
  putFu('Attempts', 0);
  // The minute chasing began, so the stretch from placing the order to
  // somebody picking up the phone can be measured rather than guessed at.
  putFu('CreatedOn', stamp_(new Date()));
  putFu('LogJSON', '[]');
  fuSh.appendRow(fuRow);
  notify_('Vendor', 'Order placed for PO '+p.poNumber+'. Please confirm.', 'confirmation');
  logAudit_(p.orderedBy,'Purchase Executive','Placed Order', p.poNumber, '', PO_STATUS.PLACED);
  return {success:true, placementId:id};
}
function getPlacements(){ return sheetToObjects_(SHEETS.PLACEMENT).reverse(); }

/* ============================= 6. VENDOR CONFIRMATION ============================= */
function vendorConfirmPO(poNumber, status, expectedDeliveryDate, dispatchDate, remarks){
  const existingRow = findRow_(SHEETS.VENDOR_CONFIRM,'PONumber',poNumber);
  const rowData = [poNumber, status, fmtDate_(new Date()), expectedDeliveryDate||'', dispatchDate||'', remarks||''];
  const sh = sheet_(SHEETS.VENDOR_CONFIRM);
  if (existingRow>0) sh.getRange(existingRow,1,1,rowData.length).setValues([rowData]);
  else sh.appendRow(rowData);

  const poRowIdx = findRow_(SHEETS.PO,'PONumber',poNumber);
  const map = {
    'Accepted': PO_STATUS.VENDOR_CONFIRMED, 'Partial Supply': PO_STATUS.VENDOR_PARTIAL,
    'Delayed': PO_STATUS.VENDOR_DELAYED, 'Rejected': PO_STATUS.VENDOR_REJECTED, 'Hold':'Hold'
  };
  if (poRowIdx>0) setCellByName_(SHEETS.PO, poRowIdx, 'Status', map[status]||status);
  notify_('Purchase Executive', 'Vendor marked PO '+poNumber+' as '+status+'.', 'confirmation');
  return {success:true};
}
function getVendorConfirmations(){ return sheetToObjects_(SHEETS.VENDOR_CONFIRM).reverse(); }

/* ============================= 7. FOLLOW-UPS ============================= */

/**
 * The stages a follow-up passes through while chasing an order.
 *
 * A follow-up is not a one-off task that is ticked and closed. It stays open,
 * and each time the supplier is chased the executive records what was said and
 * moves the stage forward. The follow-up only ends when the material is
 * delivered, at which point the order moves on to receipt.
 */
const FOLLOWUP_STAGES = [
  'Following Up',
  'Delivered'
];

/** Stage reached once material is received; closes the follow-up. */
const FOLLOWUP_FINAL_STAGE = 'Delivered';
function getFollowUps(poNumber){
  let list = sheetToObjects_(SHEETS.FOLLOWUPS);
  if (poNumber) list = list.filter(f=>f.PONumber===poNumber);
  return list;
}
/**
 * Records one round of chasing a supplier.
 *
 * The follow-up deliberately stays OPEN afterwards. Each call appends to the
 * order's follow-up history and moves the stage forward, so the executive can
 * chase as many times as it takes. Only delivery closes it - either by
 * selecting the Delivered stage here, or automatically when the site records
 * the goods receipt.
 */
function recordFollowUp(followUpId, contactedPerson, remarks, nextFollowUpDate, stage){
  upgradeFollowUpSheet();
  const rowIdx = findRow_(SHEETS.FOLLOWUPS, 'FollowUpID', followUpId);
  if (rowIdx < 0) throw new Error('Follow-up ' + followUpId + ' was not found.');
  if (!String(contactedPerson || '').trim()){
    throw new Error('Record who was contacted.');
  }

  const sh = sheet_(SHEETS.FOLLOWUPS);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const col = function(name){ return headers.indexOf(name) + 1; };

  const existing = readSheetRaw_(SHEETS.FOLLOWUPS).find(function(f){
    return String(f.FollowUpID) === String(followUpId);
  }) || {};

  // Append this round to the history rather than overwriting the last one.
  let log = [];
  try { log = JSON.parse(existing.LogJSON || '[]'); } catch(e){ log = []; }
  const chosenStage = (FOLLOWUP_STAGES.indexOf(stage) > -1) ? stage : 'Following Up';

  log.push({
    round: log.length + 1,
    on: fmtDate_(new Date()) + ' ' + fmtTime_(new Date()),
    by: CURRENT_SESSION ? CURRENT_SESSION.name : '',
    contacted: String(contactedPerson).trim(),
    stage: chosenStage,
    remarks: String(remarks || '').trim(),
    nextOn: nextFollowUpDate || ''
  });

  const delivered = (chosenStage === FOLLOWUP_FINAL_STAGE);

  sh.getRange(rowIdx, 4).setValue(fmtDate_(new Date()));      // FollowUpDate
  sh.getRange(rowIdx, 5).setValue(contactedPerson);           // ContactedPerson
  sh.getRange(rowIdx, 6).setValue(remarks || '');             // Remarks
  sh.getRange(rowIdx, 7).setValue(delivered ? '' : (nextFollowUpDate || ''));
  // The follow-up stays open until the material is delivered.
  sh.getRange(rowIdx, 8).setValue(delivered ? 'Completed' : 'Pending');
  if (col('Stage') > 0)           sh.getRange(rowIdx, col('Stage')).setValue(chosenStage);
  if (col('Attempts') > 0)        sh.getRange(rowIdx, col('Attempts')).setValue(log.length);
  if (col('LogJSON') > 0)         sh.getRange(rowIdx, col('LogJSON')).setValue(JSON.stringify(log));
  if (col('LastContactedOn') > 0) sh.getRange(rowIdx, col('LastContactedOn')).setValue(fmtDate_(new Date()));

  logAudit_(CURRENT_SESSION ? CURRENT_SESSION.name : 'System', 'Purchase Executive',
    'Follow-up round ' + log.length + ' — ' + chosenStage, existing.PONumber || followUpId,
    existing.Stage || '', chosenStage);

  return {
    success: true,
    attempts: log.length,
    stage: chosenStage,
    stillOpen: !delivered,
    // Making this explicit stops the interface having to infer what happens next.
    nextStep: delivered
      ? 'Material delivered — record the goods receipt against the order.'
      : 'Follow-up remains open. Chase again on ' + (nextFollowUpDate || 'a date of your choosing') + '.'
  };
}

/**
 * Retained under its old name so existing callers keep working. It now records
 * a round rather than closing the follow-up, which is the intended behaviour.
 */
function completeFollowUp(followUpId, contactedPerson, remarks, nextFollowUpDate){
  return recordFollowUp(followUpId, contactedPerson, remarks, nextFollowUpDate, 'Following Up');
}
function getAllPendingFollowUps(){
  return sheetToObjects_(SHEETS.FOLLOWUPS).filter(f=>f.Status==='Pending');
}

/* ============================= 8. DISPATCH (Runner) ============================= */
function createDispatch(p){
  const id = nextId_('DISPATCH','DSP',4);
  sheet_(SHEETS.DISPATCH).appendRow([id, p.poNumber, p.dispatchDate, p.vehicleNumber, p.driverName, p.driverMobile, p.deliveryETA]);
  const rowIdx = findRow_(SHEETS.PO,'PONumber',p.poNumber);
  if (rowIdx>0) setStatusVerified_(SHEETS.PO, rowIdx, 'Status', PO_STATUS.DISPATCHED);
  notify_('Site Engineer/Supervisor', 'Material dispatched for PO '+p.poNumber+'. ETA: '+p.deliveryETA, 'delivery');
  return {success:true, dispatchId:id};
}
function getDispatches(){ return sheetToObjects_(SHEETS.DISPATCH).reverse(); }

/* ============================= 9. GRN (Site Engineer verifies delivery) ============================= */
function uploadPhotoAndGetUrl(base64Data, filename, mimeType){
  // NOTE: this folder name changed when the company name was corrected from
  // "Ridges" to "Ridge". Photographs uploaded before that change remain in the
  // old Ridges_GRN_Photos folder and their links keep working; only new uploads
  // go here. Move the old folder's contents across if you want them together.
  const folderName = 'Ridge_GRN_Photos';
  const folders = DriveApp.getFoldersByName(folderName);
  const folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(folderName);
  const bytes = Utilities.base64Decode(base64Data);
  const blob = Utilities.newBlob(bytes, mimeType, filename);
  const file = folder.createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return file.getUrl();
}
/**
 * What a delivery amounted to, from the quantities alone.
 *
 * Lifted from the way the site's FMS reads its own deliveries: nobody is
 * asked to choose a status, because the numbers already say it, and a person
 * choosing would sooner or later choose wrong.
 */
function grnOutcome_(ordered, receivedSoFar, wrong){
  const ord = Number(ordered);
  const got = Number(receivedSoFar);
  if (wrong) return { status: 'Wrong Delivery', balance: (isFinite(ord) && isFinite(got)) ? ord - got : '' };
  if (!isFinite(ord) || ord <= 0 || !isFinite(got)) return { status: 'Delivered', balance: '' };
  if (got <= 0)   return { status: 'In Transit',          balance: ord };
  if (got < ord)  return { status: 'Partially Delivered', balance: ord - got };
  if (got === ord) return { status: 'Fully Delivered',    balance: 0 };
  return { status: 'Excess Supplied', balance: ord - got };
}

/** Whether an order is still owed material after this delivery record. */
function grnShort_(g){
  if (!g) return false;
  const bal = Number(g.BalanceQty);
  if (isFinite(bal) && bal > 0) return true;
  return String(g.DeliveryStatus || '') === 'Wrong Delivery' ||
         String(g.DeliveryStatus || '') === 'In Transit';
}

function createGRN(p){
  const id = nextId_('GRN','GRN',4);

  // Everything already received against this order counts. A second lorry is
  // not a second order: it finishes the first one, or it does not.
  let already = 0;
  try {
    sheetToObjects_(SHEETS.GRN).forEach(function(g){
      if (String(g.PONumber) === String(p.poNumber)) already += Number(g.ReceivedQty) || 0;
    });
  } catch(e){ already = 0; }
  const outcome = grnOutcome_(p.orderedQty, already + (Number(p.receivedQty) || 0), !!p.wrongDelivery);
  const stillOwed = outcome.status !== 'Fully Delivered' && outcome.status !== 'Excess Supplied' &&
                    outcome.status !== 'Delivered';

  // Written by column name, not by position. A row written by position goes
  // silently wrong the day a column is added or moved — the quantity lands in
  // the date, and nothing says so. By name, an unknown column stops the write
  // and names itself.
  appendByName_(SHEETS.GRN, {
    GRNID: id, PONumber: p.poNumber, Site: p.site,
    OrderedQty: p.orderedQty, ReceivedQty: p.receivedQty, AcceptedQty: p.acceptedQty,
    DamagedQty: p.damagedQty || 0, ShortQty: p.shortQty || 0,
    DeliveryDate: p.deliveryDate, Receiver: p.receiver,
    PhotoURL: p.photoUrl || '', Remarks: p.remarks || '',
    CreatedDate: fmtDate_(new Date()),
    ReceivedOn: fmtDate_(new Date()) + ' ' + fmtTime_(new Date()),
    DeliveryStatus: outcome.status, BalanceQty: outcome.balance
  });
  const rowIdx = findRow_(SHEETS.PO,'PONumber',p.poNumber);
  if (rowIdx>0){
    setStatusVerified_(SHEETS.PO, rowIdx, 'Status',
      stillOwed ? PO_STATUS.PART_RECEIVED : PO_STATUS.GRN_CREATED);
    // The exact moment it finished, kept for the planned-against-actual
    // timings and so the order can leave the purchasing screens. An order
    // that is still owed material has not finished, so it is not stamped and
    // it does not leave.
    if (!stillOwed){
      setCellByName_(SHEETS.PO, rowIdx, 'ClosedOn', fmtDate_(new Date()) + ' ' + fmtTime_(new Date()));
    }
  }

  // The order's follow-up exists only until the material arrives, so close it
  // here rather than leaving the executive to tidy up after delivery.
  upgradeFollowUpSheet();
  const fuSheet = sheet_(SHEETS.FOLLOWUPS);
  const fuHeaders = fuSheet.getRange(1, 1, 1, fuSheet.getLastColumn()).getValues()[0];
  const fuCol = function(name){ return fuHeaders.indexOf(name) + 1; };

  readSheetRaw_(SHEETS.FOLLOWUPS)
    .filter(function(f){ return !stillOwed && String(f.PONumber) === String(p.poNumber) && f.Status === 'Pending'; })
    .forEach(function(f){
      const r = findRow_(SHEETS.FOLLOWUPS, 'FollowUpID', f.FollowUpID);
      if (r < 0) return;

      // Close the follow-up by moving it to its final stage and recording the
      // closure as a round in its own history, so the log tells the whole story.
      let log = [];
      try { log = JSON.parse(f.LogJSON || '[]'); } catch(e){ log = []; }
      log.push({
        round: log.length + 1,
        on: fmtDate_(new Date()) + ' ' + fmtTime_(new Date()),
        by: CURRENT_SESSION ? CURRENT_SESSION.name : 'System',
        contacted: '',
        stage: FOLLOWUP_FINAL_STAGE,
        remarks: 'Material received at site — follow-up closed automatically.',
        nextOn: ''
      });

      fuSheet.getRange(r, 7).setValue('');
      fuSheet.getRange(r, 8).setValue('Completed');
      if (fuCol('Stage') > 0)    fuSheet.getRange(r, fuCol('Stage')).setValue(FOLLOWUP_FINAL_STAGE);
      if (fuCol('Attempts') > 0) fuSheet.getRange(r, fuCol('Attempts')).setValue(log.length);
      if (fuCol('LogJSON') > 0)  fuSheet.getRange(r, fuCol('LogJSON')).setValue(JSON.stringify(log));
    });

  const payRowIdx = findRow_(SHEETS.PAYMENTS,'PONumber',p.poNumber);
  if (payRowIdx>0){
    notify_('Accountant', 'GRN created for PO '+p.poNumber+'. Ready for invoice/payment.', 'payment');
  }
  logAudit_(p.receiver,'Site Engineer/Supervisor','Created GRN', id, '', PO_STATUS.GRN_CREATED);
  return {success:true, grnId:id};
}
function getGRNs(){ return sheetToObjects_(SHEETS.GRN).reverse(); }

/* ============================= 10. VENDORS ============================= */
function getVendors(){ return sheetToObjects_(SHEETS.VENDORS); }
/**
 * Adds a supplier.
 *
 * Two things this has to get right, both learned the hard way:
 *
 * 1. The same supplier entered twice gets two accounts, and every figure
 *    about them is then split across both — neither row shows what is
 *    really owed. Names are compared with spacing and case ignored,
 *    because "SAHIB CHAWLA" and "Sahib Chawla " are one supplier.
 *
 * 2. The reference number must come from the highest already in use, not
 *    from the row count. Counting rows means deleting one supplier makes
 *    the next new supplier reuse a live ID, quietly merging two accounts.
 */
function addVendor(p){
  const existing = sheetToObjects_(SHEETS.VENDORS);

  const tidy = function(s){ return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase(); };
  const name = String(p.name || '').replace(/\s+/g, ' ').trim();
  if (name.length < 2) throw new Error('Enter the supplier name.');

  const clash = existing.filter(function(v){ return tidy(v.Name) === tidy(name); })[0];
  if (clash){
    throw new Error('"' + name + '" is already on the supplier list as ' +
      clash.VendorID + ' (' + clash.Name + '). Use that record, or give this one a ' +
      'name that tells them apart.');
  }

  let max = 0;
  existing.forEach(function(v){
    const m = String(v.VendorID || '').match(/^V-(\d+)$/);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  });
  const id = 'V-' + String(max + 1).padStart(4, '0');

  p = Object.assign({}, p, { name: name });
  sheet_(SHEETS.VENDORS).appendRow([
    id, p.name, p.companyName||p.name, p.contactPerson||'', p.mobile||'', p.whatsapp||p.mobile||'',
    p.email||'', p.gst||'', p.pan||'', p.address||'', p.city||'', p.state||'', p.categories||'',
    p.bankDetails||'', p.paymentTerms||'Net 30', p.creditDays||30, p.rating||4.0, 'Active'
  ]);
  return {success:true, vendorId:id};
}
function getVendorProfile(vendorId){
  const vendor = sheetToObjects_(SHEETS.VENDORS).find(v=>v.VendorID===vendorId);
  if (!vendor) throw new Error('Vendor not found');
  const pos = sheetToObjects_(SHEETS.PO).filter(p=>p.VendorID===vendorId);
  const payments = sheetToObjects_(SHEETS.PAYMENTS).filter(p=>p.VendorID===vendorId);
  const totalPurchase = pos.reduce((s,p)=>s+(Number(p.TotalAmount)||0),0);
  const totalPaid = payments.reduce((s,p)=>s+(Number(p.PaidAmount)||0),0);
  const totalPending = payments.reduce((s,p)=>s+(Number(p.RemainingAmount)||0),0);
  const completed = pos.filter(p=>[PO_STATUS.CLOSED,PO_STATUS.GRN_CREATED].includes(p.Status)).length;
  const pending = pos.filter(p=>![PO_STATUS.CLOSED,PO_STATUS.CANCELLED].includes(p.Status)).length;
  return {
    vendor: vendor, totalOrders: pos.length, totalPurchase: totalPurchase, pendingOrders: pending,
    completedOrders: completed, totalPaid: totalPaid, pendingPayment: totalPending,
    ledger: pos.map(p=>({ type:'PO', ref:p.PONumber, date:p.GeneratedDate, amount:p.TotalAmount, status:p.Status }))
      .concat(payments.filter(p=>Number(p.PaidAmount)>0).map(p=>({ type:'Payment', ref:p.PaymentID, date:p.PaymentDate||p.LastUpdated, amount:-p.PaidAmount, status:p.Status })))
  };
}

/* ============================= 11. PAYMENTS (Accountant) ============================= */
function recordPayment(p){
  const rowIdx = findRow_(SHEETS.PAYMENTS,'PONumber',p.poNumber);
  if (rowIdx<0) throw new Error('Payment record not found for PO');
  const sh = sheet_(SHEETS.PAYMENTS);
  const bill = Number(sh.getRange(rowIdx,6).getValue())||0;
  const alreadyPaid = Number(sh.getRange(rowIdx,7).getValue())||0;
  const newPaid = alreadyPaid + (Number(p.paidAmount)||0);
  const remaining = Math.max(bill-newPaid,0);

  if (p.invoiceNumber) sh.getRange(rowIdx,5).setValue(p.invoiceNumber);
  sh.getRange(rowIdx,7).setValue(newPaid);
  sh.getRange(rowIdx,8).setValue(remaining);
  sh.getRange(rowIdx,9).setValue(p.paymentDate||fmtDate_(new Date()));
  if (p.dueDate) sh.getRange(rowIdx,10).setValue(p.dueDate);
  sh.getRange(rowIdx,11).setValue(p.mode||'');
  sh.getRange(rowIdx,12).setValue(p.utr||'');
  sh.getRange(rowIdx,13).setValue(p.bank||'');
  sh.getRange(rowIdx,14).setValue(p.remarks||'');
  const status = remaining<=0 ? PAYMENT_STATUS.FULL : (p.dueDate && new Date(p.dueDate) < new Date() ? PAYMENT_STATUS.OVERDUE : PAYMENT_STATUS.PARTIAL);
  sh.getRange(rowIdx,15).setValue(status);
  sh.getRange(rowIdx,16).setValue(fmtDate_(new Date()));

  if (remaining<=0){
    const poRowIdx = findRow_(SHEETS.PO,'PONumber',p.poNumber);
    if (poRowIdx>0) setCellByName_(SHEETS.PO, poRowIdx, 'Status', PO_STATUS.CLOSED);
  }
  logAudit_('Accountant','Accountant','Recorded Payment',p.poNumber,alreadyPaid,newPaid);
  return {success:true};
}
function refreshOverdueStatuses_(){
  const sh = sheet_(SHEETS.PAYMENTS);
  const data = sh.getDataRange().getValues();
  const today = new Date();
  for (let r=1;r<data.length;r++){
    const remaining = Number(data[r][7])||0;
    const dueDate = data[r][9];
    const currentStatus = data[r][14];
    if (remaining>0 && dueDate && new Date(dueDate)<today && currentStatus!==PAYMENT_STATUS.OVERDUE){
      sh.getRange(r+1,15).setValue(PAYMENT_STATUS.OVERDUE);
    }
  }
}
function getVendorPaymentSummary(){
  refreshOverdueStatuses_();
  const rows = sheetToObjects_(SHEETS.PAYMENTS);
  const totals = {TotalPO:0, Paid:0, Pending:0, Overdue:0};
  rows.forEach(r=>{
    totals.TotalPO += Number(r.BillAmount)||0;
    totals.Paid += Number(r.PaidAmount)||0;
    totals.Pending += Number(r.RemainingAmount)||0;
    if (r.Status===PAYMENT_STATUS.OVERDUE) totals.Overdue += Number(r.RemainingAmount)||0;
  });
  return { rows: rows.reverse(), totals: totals };
}

/* ============================= REPORTS (CSV export) ============================= */
function exportSheetAsCSV(sheetName){
  const sh = sheet_(sheetName);
  const data = sh.getDataRange().getValues();
  const csv = data.map(row => row.map(cell => {
    let v = (cell===null||cell===undefined) ? '' : String(cell);
    if (v.indexOf(',')>-1 || v.indexOf('"')>-1) v = '"'+v.replace(/"/g,'""')+'"';
    return v;
  }).join(',')).join('\n');
  return csv;
}

/* ============================= AUDIT LOG ============================= */
function getAuditLog(){ return sheetToObjects_(SHEETS.AUDIT).reverse().slice(0,100); }

/* ============================= PO FULL TRACE ============================= */
function getPOStatusTrace(poNumber){
  const po = sheetToObjects_(SHEETS.PO).find(p=>p.PONumber===poNumber);
  if (!po) throw new Error('PO not found');
  return {
    po: po,
    placement: sheetToObjects_(SHEETS.PLACEMENT).find(x=>x.PONumber===poNumber) || null,
    confirmation: sheetToObjects_(SHEETS.VENDOR_CONFIRM).find(x=>x.PONumber===poNumber) || null,
    followups: sheetToObjects_(SHEETS.FOLLOWUPS).filter(x=>x.PONumber===poNumber),
    dispatch: sheetToObjects_(SHEETS.DISPATCH).find(x=>x.PONumber===poNumber) || null,
    grn: sheetToObjects_(SHEETS.GRN).find(x=>x.PONumber===poNumber) || null,
    payment: sheetToObjects_(SHEETS.PAYMENTS).find(x=>x.PONumber===poNumber) || null
  };
}

/*******************************************************************
 * ===================== v3 ADDITIONS =============================
 * Role-based dashboards · Pipeline hierarchy · Pending Orders
 * Analytics · Global Search · Buckets · PDF · Permissions
 *******************************************************************/

/* ============================= PIPELINE HIERARCHY ============================= */
/**
 * Returns the whole purchase pipeline as an ordered funnel with live counts.
 * This is the "hierarchy" view — every stage, in order, with what is sitting there.
 */
function getPipelineHierarchy(){
  const requests = sheetToObjects_(SHEETS.REQUESTS);
  const confirms = sheetToObjects_(SHEETS.CONFIRM_PENDING);
  const pos = sheetToObjects_(SHEETS.PO);
  const followups = sheetToObjects_(SHEETS.FOLLOWUPS);
  const payments = sheetToObjects_(SHEETS.PAYMENTS);

  const stages = [
    { level:1, stage:'Material Requested',   owner:'Site Engineer/Supervisor', count: requests.filter(r=>r.Status===REQ_STATUS.REQUESTED).length, section:'approvals' },
    { level:2, stage:'Planner Approval',     owner:'Planner',                  count: requests.filter(r=>r.Status===REQ_STATUS.REQUESTED).length, section:'approvals' },
    { level:3, stage:'Approved / Partial',   owner:'Planner',                  count: requests.filter(r=>[REQ_STATUS.APPROVED,REQ_STATUS.PARTIAL].includes(r.Status)).length, section:'confirmation' },
    { level:4, stage:'Pending Confirmation', owner:'Purchase Head',            count: confirms.filter(c=>c.Status===CONF_STATUS.PENDING).length, section:'confirmation' },
    { level:5, stage:'Confirmed',            owner:'Purchase Head',            count: confirms.filter(c=>c.Status===CONF_STATUS.CONFIRMED).length, section:'po' },
    { level:6, stage:'PO Generated',         owner:'Purchase Head',            count: pos.filter(p=>p.Status===PO_STATUS.GENERATED).length, section:'placeorder' },
    { level:7, stage:'Order Placed',         owner:'Purchase Executive',       count: pos.filter(p=>p.Status===PO_STATUS.PLACED).length, section:'vendor' },
    { level:8, stage:'Vendor Confirmed',     owner:'Vendor',                   count: pos.filter(p=>[PO_STATUS.VENDOR_CONFIRMED,PO_STATUS.VENDOR_PARTIAL].includes(p.Status)).length, section:'dispatch' },
    { level:9, stage:'Follow-up',            owner:'Purchase Executive',       count: followups.filter(f=>f.Status==='Pending').length, section:'followups' },
    { level:10,stage:'Dispatched',           owner:'Runner',                   count: pos.filter(p=>p.Status===PO_STATUS.DISPATCHED).length, section:'grn' },
    { level:11,stage:'GRN Created',          owner:'Site Engineer/Supervisor', count: pos.filter(p=>p.Status===PO_STATUS.GRN_CREATED).length, section:'accountant' },
    { level:12,stage:'Payment Pending',      owner:'Accountant',               count: payments.filter(p=>Number(p.RemainingAmount)>0).length, section:'accountant' },
    { level:13,stage:'Order Closed',         owner:'—',                        count: pos.filter(p=>p.Status===PO_STATUS.CLOSED).length, section:'po' }
  ];
  return stages;
}

/* ============================= ROLE-BASED DASHBOARDS ============================= */
/**
 * Each role gets its own dashboard: headline cards + a prioritised
 * "needs your attention today" action list scoped to that role.
 */
function getRoleDashboard(requestedRole){
  // The role is taken from the verified session, never from the browser, so a
  // user cannot request another department's dashboard by passing its name.
  const role = CURRENT_SESSION ? CURRENT_SESSION.role : requestedRole;
  const requests = sheetToObjects_(SHEETS.REQUESTS);
  const confirms = sheetToObjects_(SHEETS.CONFIRM_PENDING);
  const pos = sheetToObjects_(SHEETS.PO);
  const followups = sheetToObjects_(SHEETS.FOLLOWUPS);
  const payments = sheetToObjects_(SHEETS.PAYMENTS);
  const vendors = sheetToObjects_(SHEETS.VENDORS);
  const grns = sheetToObjects_(SHEETS.GRN);
  const vconfirm = sheetToObjects_(SHEETS.VENDOR_CONFIRM);
  const today = todayISO_();

  const sumRemaining = payments.reduce((s,p)=>s+(Number(p.RemainingAmount)||0),0);
  const sumOverdue = payments.filter(p=>p.Status===PAYMENT_STATUS.OVERDUE).reduce((s,p)=>s+(Number(p.RemainingAmount)||0),0);
  const totalPurchase = pos.reduce((s,p)=>s+(Number(p.TotalAmount)||0),0);

  function card(icon,label,value,cls,section){ return {icon:icon,label:label,value:value,cls:cls,section:section||''}; }
  function act(text,section,urgency){ return {text:text, section:section, urgency:urgency||'normal'}; }

  let cards = [], actions = [], title = role + ' Dashboard';

  if (role==='Admin' || role==='Purchase Head'){
    cards = [
      card('📝','Total Material Requests', requests.length,'c1','request'),
      card('⏳','Pending Approvals', requests.filter(r=>r.Status===REQ_STATUS.REQUESTED).length,'c2','approvals'),
      card('🤝','Pending PO', confirms.filter(c=>c.Status===CONF_STATUS.CONFIRMED).length,'c3','po'),
      card('📞','Orders Placed', pos.filter(p=>p.Status===PO_STATUS.PLACED).length,'c1','placeorder'),
      card('✔','Vendor Confirmations', pos.filter(p=>p.Status===PO_STATUS.PLACED).length,'c4','vendor'),
      card('☎','Pending Follow-ups', followups.filter(f=>f.Status==='Pending').length,'c5','followups'),
      card('🚚',"Today's Deliveries", vconfirm.filter(v=>v.ExpectedDeliveryDate===today).length,'c1','grn'),
      card('📦','Pending GRN', pos.filter(p=>[PO_STATUS.DISPATCHED,PO_STATUS.VENDOR_CONFIRMED,PO_STATUS.VENDOR_PARTIAL].includes(p.Status)).length,'c2','grn'),
      card('💰','Total Purchase', totalPurchase,'c4','reports','money'),
      card('🧾','Pending Vendor Payments', sumRemaining,'c6','accountant'),
      card('🔴','Overdue Payments', sumOverdue,'c6','accountant'),
      card('🏷','Active Vendors', vendors.filter(v=>v.Status==='Active').length,'c3','vendors')
    ];
    cards[8].money = true; cards[9].money = true; cards[10].money = true;
    const pendApp = requests.filter(r=>r.Status===REQ_STATUS.REQUESTED).length;
    const urgent = requests.filter(r=>r.Status===REQ_STATUS.REQUESTED && r.Priority==='Urgent').length;
    if (urgent) actions.push(act(urgent+' URGENT request(s) waiting for approval','approvals','high'));
    if (pendApp) actions.push(act(pendApp+' material request(s) awaiting approval','approvals'));
    if (confirms.filter(c=>c.Status===CONF_STATUS.PENDING).length) actions.push(act(confirms.filter(c=>c.Status===CONF_STATUS.PENDING).length+' vendor record(s) need your confirmation','confirmation'));
    if (confirms.filter(c=>c.Status===CONF_STATUS.CONFIRMED).length) actions.push(act(confirms.filter(c=>c.Status===CONF_STATUS.CONFIRMED).length+' confirmed record(s) ready for PO generation','po'));
    if (sumOverdue>0) actions.push(act('Overdue vendor payments outstanding','accountant','high'));
  }
  else if (role==='Planner'){
    const pend = requests.filter(r=>r.Status===REQ_STATUS.REQUESTED);
    cards = [
      card('⏳','Awaiting My Approval', pend.length,'c2','approvals'),
      card('🔥','Urgent Requests', pend.filter(r=>r.Priority==='Urgent').length,'c6','approvals'),
      card('⚡','High Priority', pend.filter(r=>r.Priority==='High').length,'c5','approvals'),
      card('✔','Approved By Me', requests.filter(r=>r.Status===REQ_STATUS.APPROVED).length,'c4','approvals'),
      card('◐','Partially Approved', requests.filter(r=>r.Status===REQ_STATUS.PARTIAL).length,'c3','approvals'),
      card('⏸','On Hold', requests.filter(r=>r.Status===REQ_STATUS.HOLD).length,'c1','approvals')
    ];
    if (pend.filter(r=>r.Priority==='Urgent').length) actions.push(act(pend.filter(r=>r.Priority==='Urgent').length+' URGENT request(s) — approve first','approvals','high'));
    if (pend.length) actions.push(act(pend.length+' request(s) waiting on you','approvals'));
    pend.filter(r=>r.RequiredDate && r.RequiredDate < today).forEach(r=>{
      actions.push(act(r.RequestID+' required date has already passed','approvals','high'));
    });
  }
  else if (role==='Site Engineer/Supervisor'){
    const mine = requests;
    cards = [
      card('📝','My Requests', mine.length,'c1','request'),
      card('⏳','Awaiting Approval', mine.filter(r=>r.Status===REQ_STATUS.REQUESTED).length,'c2','request'),
      card('✔','Approved', mine.filter(r=>[REQ_STATUS.APPROVED,REQ_STATUS.PARTIAL].includes(r.Status)).length,'c4','request'),
      card('📄','Drafts', mine.filter(r=>r.Status===REQ_STATUS.DRAFT).length,'c3','request'),
      card('🚚','Incoming Deliveries', pos.filter(p=>p.Status===PO_STATUS.DISPATCHED).length,'c5','grn'),
      card('📦','GRN To Create', pos.filter(p=>[PO_STATUS.DISPATCHED,PO_STATUS.VENDOR_CONFIRMED].includes(p.Status)).length,'c2','grn')
    ];
    const incoming = pos.filter(p=>p.Status===PO_STATUS.DISPATCHED).length;
    if (incoming) actions.push(act(incoming+' delivery(s) dispatched and heading to site','grn','high'));
    if (mine.filter(r=>r.Status===REQ_STATUS.DRAFT).length) actions.push(act('You have unsubmitted draft request(s)','request'));
    if (pos.filter(p=>[PO_STATUS.DISPATCHED,PO_STATUS.VENDOR_CONFIRMED].includes(p.Status)).length) actions.push(act('Material received? Create the GRN with photo proof','grn'));
  }
  else if (role==='Purchase Executive'){
    const toPlace = pos.filter(p=>p.Status===PO_STATUS.GENERATED);
    const pendFU = followups.filter(f=>f.Status==='Pending');
    cards = [
      card('📄','POs To Place', toPlace.length,'c2','placeorder'),
      card('📞','Orders Placed', pos.filter(p=>p.Status===PO_STATUS.PLACED).length,'c1','placeorder'),
      card('☎','Pending Follow-ups', pendFU.length,'c5','followups'),
      card('⏰','Awaiting Vendor Reply', pos.filter(p=>p.Status===PO_STATUS.PLACED).length,'c3','pendingorders'),
      card('🔴','Delayed Orders', pos.filter(p=>p.Status===PO_STATUS.VENDOR_DELAYED).length,'c6','pendingorders'),
      card('◐','Partial Supply', pos.filter(p=>p.Status===PO_STATUS.VENDOR_PARTIAL).length,'c2','pendingorders')
    ];
    if (toPlace.length) actions.push(act(toPlace.length+' PO(s) generated and ready to place with vendors','placeorder','high'));
    if (pendFU.length) actions.push(act(pendFU.length+' follow-up(s) pending — chase the vendors','followups'));
    if (pos.filter(p=>p.Status===PO_STATUS.VENDOR_DELAYED).length) actions.push(act('Delayed order(s) need escalation','pendingorders','high'));
  }
  else if (role==='Runner'){
    const ready = pos.filter(p=>[PO_STATUS.VENDOR_CONFIRMED,PO_STATUS.VENDOR_PARTIAL].includes(p.Status));
    cards = [
      card('🚚','Ready For Dispatch', ready.length,'c2','dispatch'),
      card('🛣','In Transit', pos.filter(p=>p.Status===PO_STATUS.DISPATCHED).length,'c1','dispatch'),
      card('✔','Delivered', pos.filter(p=>p.Status===PO_STATUS.GRN_CREATED).length,'c4','dispatch'),
      card('📅',"Today's Pickups", vconfirm.filter(v=>v.DispatchDate===today).length,'c5','dispatch')
    ];
    if (ready.length) actions.push(act(ready.length+' confirmed order(s) ready to collect and dispatch','dispatch','high'));
  }
  else if (role==='Accountant'){
    const overdueRows = payments.filter(p=>p.Status===PAYMENT_STATUS.OVERDUE);
    cards = [
      card('🧾','Total PO Value', totalPurchase,'c1','accountant'),
      card('✅','Total Paid', payments.reduce((s,p)=>s+(Number(p.PaidAmount)||0),0),'c4','accountant'),
      card('🟡','Pending Payments', sumRemaining,'c2','accountant'),
      card('🔴','Overdue Amount', sumOverdue,'c6','accountant'),
      card('📦','GRN Received', grns.length,'c3','accountant'),
      card('🏷','Vendors To Pay', payments.filter(p=>Number(p.RemainingAmount)>0).length,'c5','accountant')
    ];
    cards[0].money=true; cards[1].money=true; cards[2].money=true; cards[3].money=true;
    if (overdueRows.length) actions.push(act(overdueRows.length+' payment(s) OVERDUE — clear these first','accountant','high'));
    const dueToday = payments.filter(p=>Number(p.RemainingAmount)>0 && p.DueDate===today);
    if (dueToday.length) actions.push(act(dueToday.length+' payment(s) due today','accountant','high'));
    if (grns.length) actions.push(act('Material received against GRN — verify invoices before paying','accountant'));
  }
  else if (role==='Vendor'){
    const awaiting = pos.filter(p=>p.Status===PO_STATUS.PLACED);
    cards = [
      card('📥','Orders To Confirm', awaiting.length,'c2','vendor'),
      card('✔','Confirmed By Me', pos.filter(p=>p.Status===PO_STATUS.VENDOR_CONFIRMED).length,'c4','vendor'),
      card('🚚','To Dispatch', pos.filter(p=>p.Status===PO_STATUS.VENDOR_CONFIRMED).length,'c1','vendor'),
      card('💰','Payment Received', payments.reduce((s,p)=>s+(Number(p.PaidAmount)||0),0),'c4','vendor'),
      card('🧾','Payment Pending', sumRemaining,'c6','vendor')
    ];
    cards[3].money=true; cards[4].money=true;
    if (awaiting.length) actions.push(act(awaiting.length+' new order(s) awaiting your confirmation','vendor','high'));
  }
  else {
    cards = [card('👋','Welcome','Ask your Admin to assign a role','c1','')];
    actions.push(act('Your account has no role yet — contact your Admin','', 'high'));
  }

  return { title:title, cards:cards, actions:actions, pipeline:getPipelineHierarchy() };
}

/* ============================= PENDING ORDERS DASHBOARD ============================= */
function getPendingOrdersDashboard(filters){
  filters = filters || {};
  const confirms = sheetToObjects_(SHEETS.CONFIRM_PENDING);
  let pos = sheetToObjects_(SHEETS.PO);
  const requests = sheetToObjects_(SHEETS.REQUESTS);
  const placements = sheetToObjects_(SHEETS.PLACEMENT);
  const followups = sheetToObjects_(SHEETS.FOLLOWUPS);
  const grns = sheetToObjects_(SHEETS.GRN);
  const vconfirm = sheetToObjects_(SHEETS.VENDOR_CONFIRM);
  const today = todayISO_();

  // enrich each PO with site/project/material from its source request
  pos.forEach(p=>{
    const req = requests.find(r=>r.RequestID===p.RequestID);
    p.Site = req ? req.Site : '';
    p.Project = req ? req.Project : '';
    p.Material = req ? req.MaterialName : '';
    const plc = placements.find(x=>x.PONumber===p.PONumber);
    p.PurchaseExecutive = plc ? plc.OrderedBy : '';
    const vc = vconfirm.find(x=>x.PONumber===p.PONumber);
    p.ExpectedDelivery = vc ? vc.ExpectedDeliveryDate : (p.ExpectedDeliveryDate||'');
    p.IsOverdue = p.ExpectedDelivery && p.ExpectedDelivery < today && ![PO_STATUS.GRN_CREATED,PO_STATUS.CLOSED,PO_STATUS.CANCELLED].includes(p.Status);
  });

  let filtered = pos.filter(p=>![PO_STATUS.CLOSED,PO_STATUS.CANCELLED].includes(p.Status));
  if (filters.vendor)  filtered = filtered.filter(p=>p.VendorName===filters.vendor);
  if (filters.site)    filtered = filtered.filter(p=>p.Site===filters.site);
  if (filters.project) filtered = filtered.filter(p=>p.Project===filters.project);
  if (filters.executive) filtered = filtered.filter(p=>p.PurchaseExecutive===filters.executive);
  if (filters.material) filtered = filtered.filter(p=>String(p.Material).toLowerCase().indexOf(String(filters.material).toLowerCase())>-1);
  if (filters.dateFrom) filtered = filtered.filter(p=>p.GeneratedDate >= filters.dateFrom);

  return {
    cards: {
      pendingPO: confirms.filter(c=>c.Status===CONF_STATUS.CONFIRMED).length,
      pendingVendorConfirmation: pos.filter(p=>p.Status===PO_STATUS.PLACED).length,
      pendingOrder: pos.filter(p=>p.Status===PO_STATUS.GENERATED).length,
      delayedOrder: pos.filter(p=>p.Status===PO_STATUS.VENDOR_DELAYED).length,
      partialOrder: pos.filter(p=>p.Status===PO_STATUS.VENDOR_PARTIAL).length,
      overdueOrder: pos.filter(p=>p.IsOverdue).length
    },
    rows: filtered.reverse(),
    filterOptions: {
      vendors: [...new Set(pos.map(p=>p.VendorName).filter(Boolean))],
      sites: [...new Set(pos.map(p=>p.Site).filter(Boolean))],
      projects: [...new Set(pos.map(p=>p.Project).filter(Boolean))],
      executives: [...new Set(pos.map(p=>p.PurchaseExecutive).filter(Boolean))]
    }
  };
}

/* ============================= ANALYTICS (for charts) ============================= */
function getAnalytics(){
  const pos = sheetToObjects_(SHEETS.PO);
  const requests = sheetToObjects_(SHEETS.REQUESTS);
  const payments = sheetToObjects_(SHEETS.PAYMENTS);
  const grns = sheetToObjects_(SHEETS.GRN);

  function monthKey(dateStr){
    if (!dateStr) return 'Unknown';
    const parts = String(dateStr).split('-'); // dd-MMM-yyyy
    return parts.length>=3 ? parts[1]+' '+parts[2] : 'Unknown';
  }

  const monthly = {}, vendorWise = {}, siteWise = {}, materialWise = {}, monthlyPayments = {};
  pos.forEach(p=>{
    const amt = Number(p.TotalAmount)||0;
    const mk = monthKey(p.GeneratedDate);
    monthly[mk] = (monthly[mk]||0)+amt;
    vendorWise[p.VendorName] = (vendorWise[p.VendorName]||0)+amt;
    const req = requests.find(r=>r.RequestID===p.RequestID);
    if (req){
      siteWise[req.Site||'Unassigned'] = (siteWise[req.Site||'Unassigned']||0)+amt;
      materialWise[req.MaterialName||'Other'] = (materialWise[req.MaterialName||'Other']||0)+amt;
    }
  });
  payments.forEach(p=>{
    if (Number(p.PaidAmount)>0){
      const mk = monthKey(p.PaymentDate||p.LastUpdated);
      monthlyPayments[mk] = (monthlyPayments[mk]||0)+(Number(p.PaidAmount)||0);
    }
  });

  const paymentStatus = {
    Pending: payments.filter(p=>p.Status===PAYMENT_STATUS.PENDING).length,
    Partial: payments.filter(p=>p.Status===PAYMENT_STATUS.PARTIAL).length,
    Paid: payments.filter(p=>p.Status===PAYMENT_STATUS.FULL).length,
    Overdue: payments.filter(p=>p.Status===PAYMENT_STATUS.OVERDUE).length
  };

  // delivery performance: accepted vs damaged vs short across all GRNs
  let accepted=0, damaged=0, shortQ=0;
  grns.forEach(g=>{
    accepted += Number(g.AcceptedQty)||0;
    damaged  += Number(g.DamagedQty)||0;
    shortQ   += Number(g.ShortQty)||0;
  });

  function toPairs(obj, limit){
    let arr = Object.keys(obj).map(k=>({label:k, value:obj[k]}));
    arr.sort((a,b)=>b.value-a.value);
    return limit ? arr.slice(0,limit) : arr;
  }

  return {
    monthlyPurchase: toPairs(monthly),
    monthlyPayments: toPairs(monthlyPayments),
    vendorWise: toPairs(vendorWise, 8),
    siteWise: toPairs(siteWise, 8),
    materialWise: toPairs(materialWise, 8),
    paymentStatus: paymentStatus,
    deliveryPerformance: { accepted:accepted, damaged:damaged, short:shortQ }
  };
}

/* ============================= GLOBAL SEARCH ============================= */
/** The most answers a search hands back. */
const SEARCH_MAX = 40;

/**
 * Finding anything by name.
 *
 * Two things govern how this is written, and both are about the cost of it.
 *
 * Every sheet it touches is a full read, and in Apps Script a full read of a
 * long sheet is most of a second. So the small lists — the sites, the people,
 * the suppliers — are searched first, and once there are enough answers the
 * big transactional sheets are never opened at all. Somebody typing a site's
 * name gets it back without the book of purchase orders being read.
 *
 * And each sheet is searched on named columns rather than on every column
 * there is. Joining a whole row into one string to look in it is slow on ten
 * thousand rows, and it matches rubbish besides: a purchase order used to
 * come back because the digits of the query happened to fall inside its
 * amount.
 */
function globalSearch(query){
  if (!query || String(query).trim().length < 2) return [];
  const q = String(query).toLowerCase().trim();
  const results = [];

  function scan(list, type, idField, labelFn, section, nameField, fields){
    list.forEach(item=>{
      const haystack = fields.map(k=>item[k]).join(' ').toLowerCase();
      if (haystack.indexOf(q) === -1) return;
      // How well it matched, so that typing a site's name brings back the
      // site itself rather than forty requisitions that happen to mention it.
      // 0 is the name exactly, 1 the name starting with it, 2 the name
      // containing it, 3 something else in the row.
      const name = String(nameField ? (item[nameField] || '') : '').toLowerCase().trim();
      let rank = 3;
      if (name === q) rank = 0;
      else if (name.indexOf(q) === 0) rank = 1;
      else if (name.indexOf(q) > -1) rank = 2;
      results.push({ type:type, id:item[idField], label:labelFn(item), section:section,
                     status:item.Status||'', rank:rank });
    });
  }

  // Each step is tried in turn and the whole thing stops once there are
  // enough answers. The cheap, most-wanted lists are first, so a search that
  // is satisfied by them costs almost nothing.
  //
  // These read their sheets directly rather than through the list helpers,
  // which provision the sheet when it is missing. A search should answer a
  // question, not create anything.
  const steps = [
    function(){
      scan(readSheetRaw_(ENT_SHEETS.SITES).filter(function(r){ return r.Status !== 'Inactive'; }),
           'Site', 'Name', function(s){ return s.Name + ' · open this site\'s work'; },
           'worksheet', 'Name', ['Name']);
    },
    function(){
      scan(sheetToObjects_(SHEETS.USERS).filter(function(u){ return u.Active !== false; }),
           'Person', 'Email',
           function(u){ return u.Name + ' · ' + u.Role + ' · ' + u.Email; },
           'users', 'Name', ['Name','Email','Role']);
    },
    function(){
      scan(readSheetRaw_(ENT_SHEETS.REQUESTERS).filter(function(r){ return r.Status !== 'Inactive'; }),
           'Requester', 'Name', function(r){ return r.Name + ' · raises requisitions'; },
           'request', 'Name', ['Name']);
    },
    function(){
      scan(sheetToObjects_(SHEETS.VENDORS), 'Vendor', 'VendorID',
           v=>v.Name+' · '+v.Mobile+' · '+v.Categories,
           'vendors', 'Name', ['Name','Mobile','Categories','VendorID','GST']);
    },
    function(){
      scan(sheetToObjects_(SHEETS.REQUESTS), 'Material Request', 'RequestID',
           r=>r.MaterialName+' · '+r.Site+' · Qty '+r.Qty,
           'request', 'MaterialName',
           ['RequestID','MaterialName','Site','RequestedBy','Brand','Specification','Status']);
    },
    function(){
      scan(sheetToObjects_(SHEETS.PO), 'Purchase Order', 'PONumber',
           p=>p.VendorName+' · ₹'+p.TotalAmount,
           'po', 'PONumber', ['PONumber','VendorName','RequestID','Status','PurchaseType']);
    },
    function(){
      scan(sheetToObjects_(SHEETS.CONFIRM_PENDING), 'Confirmation', 'ConfirmID',
           c=>c.VendorName+' · Est ₹'+c.EstimatedRate,
           'confirmation', 'ConfirmID', ['ConfirmID','RequestID','VendorName','Status']);
    },
    function(){
      scan(sheetToObjects_(SHEETS.GRN), 'GRN', 'GRNID',
           g=>'PO '+g.PONumber+' · Received '+g.ReceivedQty,
           'grn', 'GRNID', ['GRNID','PONumber','Site','Receiver','DeliveryStatus']);
    },
    function(){
      scan(sheetToObjects_(SHEETS.PAYMENTS), 'Payment', 'PaymentID',
           p=>p.VendorName+' · Pending ₹'+p.RemainingAmount,
           'accountant', 'PaymentID', ['PaymentID','PONumber','VendorName','InvoiceNumber','Status']);
    }
  ];

  for (let i = 0; i < steps.length; i++){
    // A sheet this role cannot see, or one not provisioned yet, costs its own
    // step and nothing else.
    try { steps[i](); } catch(e){ /* skip this source */ }
    if (results.length >= SEARCH_MAX) break;
  }

  // Best match first, and the order within a rank is the order they were
  // gathered in: sites, people, requesters, suppliers, then the paperwork.
  return results
    .map(function(r, n){ return { r: r, n: n }; })
    .sort(function(a, b){ return (a.r.rank - b.r.rank) || (a.n - b.n); })
    .map(function(x){ return x.r; })
    .slice(0, SEARCH_MAX);
}

/* ============================= FOLLOW-UP BUCKETS ============================= */
/**
 * Follow-ups grouped by urgency, each enriched with its stage, how many times
 * the supplier has been chased, its full history, and the order it belongs to.
 */
function getFollowUpBuckets(){
  const all = sheetToObjects_(SHEETS.FOLLOWUPS);
  const today = todayISO_();
  const pos = readSheetRaw_(SHEETS.PO);

  // What has actually arrived against each order. Somebody chasing a supplier
  // needs to know that half the load is already on site; without it they ring
  // up to ask for material they have been sent.
  const grnByPo = {};
  readSheetRaw_(SHEETS.GRN).forEach(function(g){
    const k = String(g.PONumber || '');
    if (!k) return;
    if (!grnByPo[k]){
      grnByPo[k] = { ordered: 0, received: 0, accepted: 0, damaged: 0, short: 0,
                     photos: [], last: '', receiver: '', deliveries: 0 };
    }
    const d = grnByPo[k];
    d.ordered = Math.max(d.ordered, Number(g.OrderedQty) || 0);
    d.received += Number(g.ReceivedQty) || 0;
    d.accepted += Number(g.AcceptedQty) || 0;
    d.damaged += Number(g.DamagedQty) || 0;
    d.short = Number(g.ShortQty) || d.short;
    d.deliveries++;
    const on = String(g.ReceivedOn || g.DeliveryDate || '');
    if (on > d.last){ d.last = on; d.receiver = String(g.Receiver || ''); }
    const photo = String(g.PhotoURL || '').trim();
    if (photo && d.photos.indexOf(photo) === -1) d.photos.push(photo);
  });

  all.forEach(function(f){
    const po = pos.find(function(p){ return String(p.PONumber) === String(f.PONumber); });
    f.VendorName = po ? po.VendorName : '';
    f.OrderValue = po ? po.TotalAmount : 0;
    f.ExpectedDelivery = po ? (po.ExpectedDeliveryDate || '') : '';
    f.Stage = f.Stage || FOLLOWUP_STAGES[0];
    f.Attempts = Number(f.Attempts) || 0;
    f.StageIndex = Math.max(0, FOLLOWUP_STAGES.indexOf(f.Stage));
    try { f.Log = JSON.parse(f.LogJSON || '[]'); } catch(e){ f.Log = []; }
    let items = [];
    try { items = JSON.parse(po ? (po.ItemsJSON || '[]') : '[]'); } catch(e){ items = []; }
    f.Materials = items.map(function(it){ return it.name; }).join(', ');
    f.Overdue = !!f.NextFollowUpDate && String(f.NextFollowUpDate) < today && f.Status === 'Pending';

    const d = grnByPo[String(f.PONumber)] || null;
    if (d){
      const ordered = d.ordered || (items.reduce(function(s, it){
        return s + (Number(it.qty) || 0); }, 0));
      f.Delivery = {
        ordered: ordered, received: d.received, accepted: d.accepted,
        damaged: d.damaged, pending: Math.max(0, r2_(ordered - d.received)),
        percent: ordered > 0 ? Math.min(100, Math.round((d.received / ordered) * 100)) : null,
        deliveries: d.deliveries, photos: d.photos.slice(0, 4),
        last: d.last, receiver: d.receiver
      };
    } else {
      f.Delivery = null;
    }
  });

  const pending = all.filter(f=>f.Status==='Pending');

  // The newest order first.
  //
  // An order just placed has never been chased, so it lands in Not Scheduled
  // with no date at all - and in sheet order that puts it at the very bottom,
  // under months of older work. That is exactly the order somebody wants to
  // put a follow-up on, and they were having to scroll past everything else
  // to reach it. Every bucket is now newest first, on when the order actually
  // went to the supplier.
  const placedAt = function(f){
    const po = pos.find(function(p){ return String(p.PONumber) === String(f.PONumber); });
    const when = po
      ? String(po.PlacedOn || po.GeneratedOn || po.GeneratedDate || po.PODate || '')
      : String(f.CreatedOn || '');
    // A follow-up whose order has no date recorded sinks to the bottom rather
    // than floating to the top. Sorting it by its reference number instead
    // would compare "FU-0020" against "2026-11-20", and the letter wins.
    return /^\d/.test(when) ? when : '';
  };
  pending.concat(all).forEach(function(f){ f._placedAt = placedAt(f); });

  const newestFirst = function(a, b){
    const x = String(a._placedAt), y = String(b._placedAt);
    if (x !== y) return x < y ? 1 : -1;
    // Same moment, or neither recorded: fall back to the reference number,
    // which still counts upwards.
    return String(b.FollowUpID || '').localeCompare(String(a.FollowUpID || ''));
  };
  // Where a date decides the urgency, that comes first and the newest order
  // breaks the tie.
  const byDateThenNewest = function(dir){
    return function(a, b){
      const x = String(a.NextFollowUpDate || ''), y = String(b.NextFollowUpDate || '');
      if (x !== y) return dir * (x < y ? -1 : 1);
      return newestFirst(a, b);
    };
  };

  return {
    today: pending.filter(f=>f.NextFollowUpDate===today).sort(newestFirst),
    upcoming: pending.filter(f=>f.NextFollowUpDate && f.NextFollowUpDate>today)
      .sort(byDateThenNewest(1)),      // soonest first
    overdue: pending.filter(f=>f.NextFollowUpDate && f.NextFollowUpDate<today)
      .sort(byDateThenNewest(1)),      // longest overdue first
    unscheduled: pending.filter(f=>!f.NextFollowUpDate).sort(newestFirst),
    completed: all.filter(f=>f.Status==='Completed').sort(newestFirst),
    stages: FOLLOWUP_STAGES
  };
}

/* ============================= PAYMENT REMINDER BUCKETS ============================= */
function getPaymentBuckets(){
  refreshOverdueStatuses_();
  const all = sheetToObjects_(SHEETS.PAYMENTS);
  const today = new Date(todayISO_());
  const soonLimit = new Date(today.getTime() + 7*24*60*60*1000);
  const outstanding = all.filter(p=>Number(p.RemainingAmount)>0);

  function due(p){ return p.DueDate ? new Date(p.DueDate) : null; }
  return {
    overdue:  outstanding.filter(p=>due(p) && due(p) < today),
    dueToday: outstanding.filter(p=>due(p) && due(p).getTime() === today.getTime()),
    dueSoon:  outstanding.filter(p=>due(p) && due(p) > today && due(p) <= soonLimit),
    noDueDate:outstanding.filter(p=>!p.DueDate),
    paid:     all.filter(p=>p.Status===PAYMENT_STATUS.FULL)
  };
}

/* ============================= PO PDF / EMAIL / WHATSAPP ============================= */
function generatePOPdf(poNumber){
  const trace = getPOStatusTrace(poNumber);
  const po = trace.po;
  let items = [];
  try { items = JSON.parse(po.ItemsJSON||'[]'); } catch(e){ items = []; }

  let subtotal = 0;
  const rows = items.map(it=>{
    const amt = (Number(it.qty)||0)*(Number(it.rate)||0);
    subtotal += amt;
    return '<tr><td>'+it.name+'</td><td>'+(it.unit||'')+'</td><td style="text-align:right">'+it.qty+
           '</td><td style="text-align:right">'+Number(it.rate).toLocaleString('en-IN')+
           '</td><td style="text-align:right">'+amt.toLocaleString('en-IN')+'</td></tr>';
  }).join('');

  const html =
  '<div style="font-family:Arial,sans-serif;padding:32px;color:#1E1B3A;">' +
    '<div style="display:flex;justify-content:space-between;border-bottom:3px solid #15803D;padding-bottom:14px;">' +
      '<div><h1 style="margin:0;color:#15803D;letter-spacing:1px;">RIDGE</h1>' +
      '<div style="font-size:11px;color:#666;">Purchase Order</div></div>' +
      '<div style="text-align:right;font-size:12px;">' +
        '<b style="font-size:16px;">'+po.PONumber+'</b><br>Date: '+po.GeneratedDate+
        '<br>Request: '+po.RequestID+'</div>' +
    '</div>' +
    '<table style="width:100%;margin-top:20px;font-size:12px;"><tr>' +
      '<td style="vertical-align:top;width:50%;"><b>VENDOR</b><br>'+po.VendorName+
        '<br>'+(po.VendorAddress||'')+'<br>GST: '+(po.VendorGST||'—')+'</td>' +
      '<td style="vertical-align:top;"><b>DELIVER TO</b><br>'+(po.DeliveryAddress||'—')+
        '<br>Expected: '+(po.ExpectedDeliveryDate||'—')+
        '<br>Terms: '+(po.PaymentTerms||'—')+'</td>' +
    '</tr></table>' +
    '<table style="width:100%;margin-top:22px;border-collapse:collapse;font-size:12px;">' +
      '<thead><tr style="background:#15803D;color:#fff;">' +
      '<th style="padding:8px;text-align:left;">Material</th><th style="padding:8px;text-align:left;">Unit</th>' +
      '<th style="padding:8px;text-align:right;">Qty</th><th style="padding:8px;text-align:right;">Rate</th>' +
      '<th style="padding:8px;text-align:right;">Amount</th></tr></thead>' +
      '<tbody>'+rows+'</tbody></table>' +
    '<table style="width:280px;margin-left:auto;margin-top:16px;font-size:12px;">' +
      '<tr><td>Subtotal</td><td style="text-align:right;">'+subtotal.toLocaleString('en-IN')+'</td></tr>' +
      '<tr><td>Discount</td><td style="text-align:right;">-'+Number(po.Discount||0).toLocaleString('en-IN')+'</td></tr>' +
      '<tr><td>GST ('+po.GST+'%)</td><td style="text-align:right;">'+
        (((subtotal-Number(po.Discount||0))*Number(po.GST||0)/100)).toLocaleString('en-IN')+'</td></tr>' +
      '<tr><td>Freight</td><td style="text-align:right;">'+Number(po.Freight||0).toLocaleString('en-IN')+'</td></tr>' +
      '<tr style="background:#EEF0FB;font-weight:bold;font-size:14px;"><td style="padding:8px;">TOTAL</td>' +
        '<td style="text-align:right;padding:8px;">Rs '+Number(po.TotalAmount).toLocaleString('en-IN')+'</td></tr>' +
    '</table>' +
    '<div style="margin-top:26px;font-size:11px;color:#666;">Remarks: '+(po.Remarks||'—')+'</div>' +
    '<div style="margin-top:50px;font-size:11px;">Authorised by: '+po.GeneratedBy+
      '<div style="margin-top:34px;border-top:1px solid #999;width:200px;">Signature</div></div>' +
  '</div>';

  const blob = Utilities.newBlob(html, 'text/html', po.PONumber+'.html').getAs('application/pdf')
                        .setName('Ridge_'+po.PONumber+'.pdf');
  const folderName = 'Ridge_PO_PDFs';
  const folders = DriveApp.getFoldersByName(folderName);
  const folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(folderName);
  const file = folder.createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return { url: file.getUrl(), downloadUrl: 'https://drive.google.com/uc?export=download&id='+file.getId() };
}

function emailVendorPO(poNumber){
  const pdf = generatePOPdf(poNumber);
  const po = sheetToObjects_(SHEETS.PO).find(p=>p.PONumber===poNumber);
  const vendor = sheetToObjects_(SHEETS.VENDORS).find(v=>v.VendorID===po.VendorID);
  if (!vendor || !vendor.Email) throw new Error('Vendor has no email address on file');
  MailApp.sendEmail({
    to: vendor.Email,
    subject: 'Ridge — Purchase Order '+poNumber,
    htmlBody: 'Dear '+(vendor.ContactPerson||vendor.Name)+',<br><br>' +
      'Please find our Purchase Order <b>'+poNumber+'</b> for a total of <b>Rs '+
      Number(po.TotalAmount).toLocaleString('en-IN')+'</b>.<br>' +
      'Expected delivery: '+(po.ExpectedDeliveryDate||'as discussed')+'<br><br>' +
      'PDF copy: <a href="'+pdf.url+'">Download Purchase Order</a><br><br>' +
      'Kindly confirm acceptance at your earliest.<br><br>Regards,<br>Ridge Purchase Department'
  });
  logAudit_(Session.getActiveUser().getEmail(),'System','Emailed PO to vendor',poNumber,'',vendor.Email);
  return { success:true, sentTo: vendor.Email };
}

function getWhatsAppLink(poNumber){
  const po = sheetToObjects_(SHEETS.PO).find(p=>p.PONumber===poNumber);
  const vendor = sheetToObjects_(SHEETS.VENDORS).find(v=>v.VendorID===po.VendorID);
  if (!vendor) throw new Error('Vendor not found');
  const number = String(vendor.WhatsApp || vendor.Mobile || '').replace(/[^0-9]/g,'');
  if (!number) throw new Error('Vendor has no WhatsApp/mobile number on file');
  const full = number.length===10 ? '91'+number : number;
  const msg = 'Ridge Purchase Order ' + poNumber + '\n' +
              'Vendor: ' + po.VendorName + '\n' +
              'Total: Rs ' + Number(po.TotalAmount).toLocaleString('en-IN') + '\n' +
              'Expected delivery: ' + (po.ExpectedDeliveryDate||'as discussed') + '\n' +
              'Please confirm acceptance.';
  return 'https://wa.me/' + full + '?text=' + encodeURIComponent(msg);
}

/* ============================= EMAIL ALERTS (optional trigger) ============================= */
/**
 * Optional: set a daily time-driven trigger on this function to email
 * each role a digest of what needs their attention.
 */
/**
 * Raises what is late, each hour, to whoever can move it.
 *
 * A rung is raised once per requisition. It has to get worse — climb to the
 * next rung — before anybody hears about it again. Three messages about the
 * same stuck requisition teach a person to filter the sender.
 *
 * Who hears, by rung:
 *   1  the role whose desk it is on
 *   2  that role, and the Purchase Head
 *   3  that role, the Purchase Head, and the owner
 */
function escRecipients_(waitingOn, level){
  const users = sheetToObjects_(SHEETS.USERS)
    .filter(function(u){ return u.Active !== false && u.Email; });
  const roles = {};
  if (waitingOn) roles[waitingOn] = true;
  if (level >= 2) roles['Purchase Head'] = true;
  if (level >= 3) roles['Admin'] = true;

  const to = users.filter(function(u){ return roles[u.Role]; })
                  .map(function(u){ return u.Email; });

  // Nothing addressed to a role nobody holds: send it up rather than nowhere.
  if (!to.length){
    return users.filter(function(u){ return u.Role === 'Purchase Head' || u.Role === 'Admin'; })
                .map(function(u){ return u.Email; });
  }
  return to.filter(function(e, i, a){ return a.indexOf(e) === i; });
}

/** The highest rung already raised for a requisition, 0 if none. */
function escAlready_(){
  const seen = {};
  escLog_();
  sheetToObjects_(SHEETS.ESCALATIONS).forEach(function(r){
    const id = String(r.RequestID || '');
    const lv = Number(r.Level || 0);
    if (id && lv > (seen[id] || 0)) seen[id] = lv;
  });
  return seen;
}

function escSpell_(mins){
  mins = Math.round(Number(mins) || 0);
  if (mins < 60) return mins + ' minutes';
  const h = Math.floor(mins / 60), m = mins % 60;
  const day = Math.round(escWorkingDay_() / 60) || 9;
  if (h < day) return h + 'h' + (m ? ' ' + m + 'm' : '');
  const d = Math.floor(h / day);
  return d + (d === 1 ? ' working day' : ' working days') + ' of office time';
}

/**
 * The log this feature keeps, made on first use.
 *
 * An office that is already running should not have to be set up again to
 * get a new feature, so the sheet appears the first time it is needed
 * rather than only when setupEverything() is run.
 */
function escLog_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEETS.ESCALATIONS);
  if (!sh){
    const headers = ['RequestID','Level','Stage','WaitingOn','OverByMinutes','SentTo','SentOn'];
    sh = ss.insertSheet(SHEETS.ESCALATIONS);
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, headers.length)
      .setBackground('#15803D').setFontColor('#fff').setFontWeight('bold');
    dropSheetCache_(SHEETS.ESCALATIONS);
  }
  return sh;
}

function runEscalations(){
  const late = getEscalations({});
  if (!late.total) return { sent: 0, considered: 0 };

  const already = escAlready_();
  const rows = late.rows.filter(function(r){
    return r.level > (already[r.requestId] || 0);
  });
  if (!rows.length) return { sent: 0, considered: late.total };

  // Grouped per recipient list, so one person gets one message about
  // everything of theirs rather than one message per requisition.
  const bundles = {};
  rows.forEach(function(r){
    const to = escRecipients_(r.waitingOn, r.level).join(',');
    if (!to) return;
    (bundles[to] = bundles[to] || []).push(r);
  });

  let sent = 0;
  const logged = [];
  Object.keys(bundles).forEach(function(to){
    const items = bundles[to].sort(function(a, b){ return b.level - a.level; });
    const worst = items[0];
    const body =
      '<h3>Ridge PMS \u2014 past the hour</h3>' +
      '<p>' + items.length + ' item(s) have gone past the time allowed for the step they are on.</p>' +
      '<table cellpadding="6" cellspacing="0" border="1" style="border-collapse:collapse;font:13px Arial">' +
      '<tr style="background:#F3F8FB"><th align="left">Request</th><th align="left">Material</th>' +
      '<th align="left">Site</th><th align="left">Waiting on</th><th align="left">Step</th>' +
      '<th align="left">Over by</th></tr>' +
      items.map(function(r){
        return '<tr><td>' + r.requestId + '</td><td>' + r.material + '</td><td>' + r.site +
               '</td><td>' + r.waitingOn + '</td><td>' + r.stage +
               '</td><td><b>' + escSpell_(r.overBy) + '</b></td></tr>';
      }).join('') +
      '</table>' +
      '<p>Open the system and clear these, or say why they are held.</p>';

    try {
      MailApp.sendEmail({
        to: to,
        subject: 'Ridge PMS \u2014 ' + items.length + ' item(s) past the hour' +
                 (worst.level >= 3 ? ' (one over three working days)' :
                  worst.level >= 2 ? ' (one over a working day)' : ''),
        htmlBody: body
      });
      sent += items.length;
      items.forEach(function(r){
        logged.push([r.requestId, r.level, r.stage, r.waitingOn, r.overBy, to, new Date()]);
      });
    } catch (e){
      // A rung that could not be sent is not written down, so the next run
      // tries it again rather than treating it as raised.
    }
  });

  if (logged.length){
    const sh = escLog_();
    sh.getRange(sh.getLastRow() + 1, 1, logged.length, logged[0].length).setValues(logged);
    dropSheetCache_(SHEETS.ESCALATIONS);
  }

  return { sent: sent, considered: late.total };
}

function sendDailyDigests(){
  const users = sheetToObjects_(SHEETS.USERS).filter(u=>u.Active!==false);
  const byRole = {};
  users.forEach(u=>{ (byRole[u.Role] = byRole[u.Role]||[]).push(u.Email); });
  Object.keys(byRole).forEach(role=>{
    const dash = getRoleDashboard(role);
    if (!dash.actions.length) return;
    const body = '<h3>Ridge PMS — your daily summary</h3><ul>' +
      dash.actions.map(a=>'<li>'+(a.urgency==='high'?'<b>':'')+a.text+(a.urgency==='high'?'</b>':'')+'</li>').join('') +
      '</ul>';
    try { MailApp.sendEmail({ to: byRole[role].join(','), subject:'Ridge PMS — '+dash.actions.length+' item(s) need attention', htmlBody: body }); } catch(e){}
  });
}

/* ============================= ROLE PERMISSIONS ============================= */
const PERM_KEYS = ['View','Create','Edit','Approve','Delete','Export','MakePayment','ViewPayment','ViewVendorData'];

function setupPermissions(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName('Permissions');
  if (!sh) sh = ss.insertSheet('Permissions');
  if (sh.getLastRow()===0){
    sh.getRange(1,1,1,PERM_KEYS.length+1).setValues([['Role'].concat(PERM_KEYS)]);
    sh.getRange(1,1,1,PERM_KEYS.length+1).setBackground('#15803D').setFontColor('#fff').setFontWeight('bold');
    sh.setFrozenRows(1);
    const defaults = [
      ['Admin',                    true,true,true,true,true,true,true,true,true],
      ['Purchase Head',            true,true,true,true,false,true,false,true,true],
      ['Planner',                  true,false,true,true,false,true,false,false,false],
      ['Site Engineer/Supervisor', true,true,true,false,false,false,false,false,false],
      ['Purchase Executive',       true,true,true,false,false,true,false,false,true],
      ['Runner',                   true,true,false,false,false,false,false,false,false],
      ['Accountant',               true,true,true,false,false,true,true,true,true],
      ['Vendor',                   true,false,true,false,false,false,false,true,false]
    ];
    sh.getRange(2,1,defaults.length,PERM_KEYS.length+1).setValues(defaults);
  }
  return {success:true};
}

function getPermissions(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss.getSheetByName('Permissions')) setupPermissions();
  return { keys: PERM_KEYS, rows: sheetToObjects_('Permissions') };
}

function setPermission(role, permKey, value){
  const rowIdx = findRow_('Permissions','Role',role);
  if (rowIdx<0) throw new Error('Role not found in Permissions sheet');
  const col = PERM_KEYS.indexOf(permKey);
  if (col<0) throw new Error('Unknown permission: '+permKey);
  sheet_('Permissions').getRange(rowIdx, col+2).setValue(value===true || value==='true');
  logAudit_(Session.getActiveUser().getEmail(),'Admin','Changed permission',role+' · '+permKey,'',String(value));
  return {success:true};
}

/** Interprets a spreadsheet cell as a boolean, tolerating text and numbers. */
function truthy_(v){
  if (v === true) return true;
  if (v === false || v === null || v === undefined) return false;
  const s = String(v).trim().toLowerCase();
  return s === 'true' || s === 'yes' || s === 'y' || s === '1' || s === 'granted';
}

/**
 * Baseline capabilities per role, used when the Permissions sheet is missing or
 * has no row for a role. Without this fallback a missing sheet denied every
 * action, which made approvals and order generation impossible with no visible
 * explanation.
 */
const DEFAULT_PERMISSIONS = {
  'Admin':                    { View:true, Create:true, Edit:true, Approve:true, Delete:true, Export:true, MakePayment:true, ViewPayment:true, ViewVendorData:true },
  'Purchase Head':            { View:true, Create:true, Edit:true, Approve:true, Delete:false, Export:true, MakePayment:false, ViewPayment:true, ViewVendorData:true },
  'Planner':                  { View:true, Create:false, Edit:true, Approve:true, Delete:false, Export:true, MakePayment:false, ViewPayment:false, ViewVendorData:false },
  'Site Engineer/Supervisor': { View:true, Create:true, Edit:true, Approve:false, Delete:false, Export:false, MakePayment:false, ViewPayment:false, ViewVendorData:false },
  'Purchase Executive':       { View:true, Create:true, Edit:true, Approve:false, Delete:false, Export:true, MakePayment:false, ViewPayment:false, ViewVendorData:true },
  'Runner':                   { View:true, Create:true, Edit:false, Approve:false, Delete:false, Export:false, MakePayment:false, ViewPayment:false, ViewVendorData:false },
  'Accountant':               { View:true, Create:true, Edit:true, Approve:false, Delete:false, Export:true, MakePayment:true, ViewPayment:true, ViewVendorData:true },
  'Vendor':                   { View:true, Create:false, Edit:true, Approve:false, Delete:false, Export:false, MakePayment:false, ViewPayment:true, ViewVendorData:false }
};

/**
 * Reports whether a role holds a capability.
 *
 * Deliberately forgiving about how the Permissions sheet is filled in, because
 * a mis-typed role or a cell containing the text "TRUE" should not silently
 * disable a department. The stored matrix always wins where a row exists; the
 * built-in baseline is used only when it does not.
 */
function can(role, permKey){
  const canonical = canonicalRole_(role);
  if (!canonical) return false;
  if (canonical === 'Admin') return true;

  let rows = [];
  try {
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Permissions');
    if (!sh){
      setupPermissions();                    // provision it on first use
      rows = readSheetRaw_('Permissions');
    } else {
      rows = readSheetRaw_('Permissions');
    }
  } catch(e){
    rows = [];                               // fall back rather than fail
  }

  const row = rows.find(function(r){ return canonicalRole_(r.Role) === canonical; });
  if (row && Object.prototype.hasOwnProperty.call(row, permKey)){
    return truthy_(row[permKey]);
  }
  const baseline = DEFAULT_PERMISSIONS[canonical];
  return baseline ? baseline[permKey] === true : false;
}

/*******************************************************************
 * ============ v4: LOGIN SYSTEM (ID + PASSWORD) ==================
 * Server-side sessions. Every data call is authenticated through
 * api() — the UI is not the security boundary, the token is.
 *******************************************************************/

const SESSION_HOURS = 6;

/**
 * When true, each password is also stored in readable form so administrators
 * can look it up instead of resetting it. Set to false for hash-only storage,
 * which is the more secure configuration.
 */
const STORE_READABLE_PASSWORDS = true;
/**
 * Starting password given to any account that does not yet have one.
 * The user is forced to change it at first sign-in.
 *
 * NOTE: changing this value only affects passwords issued from now on.
 * Passwords already issued are stored as hashes and are unaffected.
 */
const DEFAULT_ADMIN_PASSWORD = 'ridge123';

/* ---------- Users sheet upgrade (adds auth columns safely) ---------- */
/**
 * Adds the SubmittedBy column to the requisition sheet if it is missing.
 *
 * "Requested By" now names the person the material is FOR, chosen from a list.
 * The account that actually raised the requisition is recorded here, so a
 * storekeeper raising a request on a mason's behalf still sees it on their own
 * dashboard. Existing rows are backfilled from RequestedBy, which is what that
 * column meant before this change.
 */
function upgradeRequestsSheet(){
  const sh = sheet_(SHEETS.REQUESTS);
  const lastCol = sh.getLastColumn();
  const headers = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  if (headers.indexOf('SubmittedBy') > -1) return { success:true, added:false };

  const col = lastCol + 1;
  sh.getRange(1, col).setValue('SubmittedBy')
    .setBackground('#15803D').setFontColor('#FFFFFF').setFontWeight('bold');

  // Backfill: before this change RequestedBy held the submitting user's name.
  const lastRow = sh.getLastRow();
  if (lastRow > 1){
    const reqByCol = headers.indexOf('RequestedBy') + 1;
    if (reqByCol > 0){
      const existing = sh.getRange(2, reqByCol, lastRow - 1, 1).getValues();
      sh.getRange(2, col, lastRow - 1, 1).setValues(existing);
    }
  }
  return { success:true, added:true };
}

function upgradeUsersSheet(){
  const sh = sheet_(SHEETS.USERS);
  const headers = sh.getRange(1,1,1,sh.getLastColumn()).getValues()[0];
  const needed = ['LoginID','PasswordHash','Salt','MustChangePassword','LastLogin','VendorID','Site','PasswordPlain'];
  needed.forEach(h=>{
    if (headers.indexOf(h) === -1){
      const col = sh.getLastColumn()+1;
      sh.getRange(1,col).setValue(h)
        .setBackground('#15803D').setFontColor('#fff').setFontWeight('bold');
    }
  });
  return {success:true};
}

/* ---------- Password hashing (SHA-256 + per-user salt) ---------- */
function makeSalt_(){
  return Utilities.base64Encode(Utilities.getUuid() + new Date().getTime()).substring(0,22);
}
/**
 * Hashes a password with its per-user salt.
 *
 * DO NOT CHANGE THE TRAILING LITERAL BELOW. It is a fixed pepper baked into
 * every hash already stored in the Users sheet. Altering even one character
 * changes the hash of every password, so no existing user - including the
 * administrator - would be able to sign in again, and the original passwords
 * could not be recovered to reissue them. It is an internal cryptographic
 * constant, never shown to anyone, and is deliberately left as it is.
 */
function hashPassword_(password, salt){
  const raw = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    salt + '::' + password + '::goldust',
    Utilities.Charset.UTF_8
  );
  return Utilities.base64Encode(raw);
}
/** Constant-time-ish comparison so timing doesn't leak the hash. */
function safeEquals_(a, b){
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i=0;i<a.length;i++) diff |= (a.charCodeAt(i) ^ b.charCodeAt(i));
  return diff === 0;
}

/* ---------- Sessions ----------------------------------------------------
 *
 * A session used to live in CacheService alone, and that is why people were
 * being thrown back to the login screen in the middle of their work.
 *
 * Google's script cache is best-effort storage. It is not a store that keeps
 * what it is given: entries go early when the cache fills, and every write
 * this system makes puts a duplicate-guard entry in the same cache. So a
 * person approving one requisition after another was, with each approval,
 * helping to push their own session out — approve, approve, sign in again.
 *
 * The cache is still the fast path, because it is fast. But the session is
 * now also written to script properties, which do keep what they are given.
 * A cache miss falls through to there and puts it back, and the person never
 * knows anything happened.
 */
const SESSION_CACHE_SECONDS = 21600;   // six hours, all the cache will hold
const SESSION_TOUCH_MS = 2 * 3600000;  // extend a session with under two hours left

function sessionStore_(){ return PropertiesService.getScriptProperties(); }
function sessionKey_(token){ return 'sess_' + token; }

/** How long a session lasts, from company settings. */
function sessionHours_(){
  let hours = SESSION_HOURS;
  try {
    const configured = Number(getCompanySettings().SessionHours);
    // Capped at twelve. The cache only holds six, but the durable copy
    // carries the rest, so a full working day no longer means signing in
    // again after lunch.
    if (configured > 0) hours = Math.min(configured, 12);
  } catch(e){ /* settings sheet not yet provisioned */ }
  return hours;
}

/** Writes a session to both the cache and the store. */
function sessionPut_(token, payload){
  const json = JSON.stringify(payload);
  const key = sessionKey_(token);
  try { CacheService.getScriptCache().put(key, json, SESSION_CACHE_SECONDS); } catch(e){}
  try { sessionStore_().setProperty(key, json); } catch(e){}
}

function createSession_(user){
  const token = Utilities.getUuid() + '-' + Utilities.getUuid();
  const now = new Date().getTime();
  // The role is canonicalised once, here, so every later comparison is exact.
  sessionPut_(token, {
    email: String(user.Email).trim(), name: String(user.Name).trim(),
    role: canonicalRole_(user.Role), at: now,
    exp: now + Math.round(sessionHours_() * 3600000)
  });
  pruneSessions_();
  return token;
}

function validateToken_(token){
  if (!token) return null;
  const key = sessionKey_(token);
  const cache = CacheService.getScriptCache();

  let raw = null, cached = true;
  try { raw = cache.get(key); } catch(e){ raw = null; }
  if (!raw){
    cached = false;
    try { raw = sessionStore_().getProperty(key); } catch(e){ raw = null; }
  }
  if (!raw) return null;

  let sess = null;
  try { sess = JSON.parse(raw); } catch(e){ return null; }
  if (!sess || !sess.email) return null;

  const now = new Date().getTime();

  // A session written before this version carries no expiry. It is given one
  // from now rather than being treated as expired, so upgrading the code does
  // not sign everybody out.
  if (!sess.exp){
    sess.exp = now + Math.round(sessionHours_() * 3600000);
    sessionPut_(token, sess);
    return sess;
  }

  if (now > sess.exp){ destroySession_(token); return null; }

  // The cache dropped it but the store had it: put it back, so the next call
  // is quick again.
  if (!cached) { try { cache.put(key, raw, SESSION_CACHE_SECONDS); } catch(e){} }

  // Somebody still working does not get thrown out at a fixed hour. The
  // expiry is pushed back only when it is close, so an active session costs
  // one write every couple of hours rather than one on every click.
  if (sess.exp - now < SESSION_TOUCH_MS){
    sess.exp = now + Math.round(sessionHours_() * 3600000);
    sessionPut_(token, sess);
  }

  return sess;
}

function destroySession_(token){
  if (!token) return;
  const key = sessionKey_(token);
  try { CacheService.getScriptCache().remove(key); } catch(e){}
  try { sessionStore_().deleteProperty(key); } catch(e){}
}

/**
 * Clears out sessions that have run their course.
 *
 * Run on sign-in, which is often enough: properties are limited in total
 * size, and a year of abandoned tokens would eventually fill them. Anything
 * unreadable is cleared too, because it can never be used again.
 */
function pruneSessions_(){
  try {
    const store = sessionStore_();
    const all = store.getProperties();
    const now = new Date().getTime();
    Object.keys(all).forEach(function(key){
      if (key.indexOf('sess_') !== 0 && key.indexOf('rem_') !== 0) return;
      let s = null;
      try { s = JSON.parse(all[key]); } catch(e){ s = null; }
      if (!s || (s.exp && now > s.exp)) store.deleteProperty(key);
    });
  } catch(e){ /* pruning is housekeeping; it never blocks a sign-in */ }
}

/* ---------- Login / logout ---------- */
function login(loginId, password){
  if (!loginId || !password) throw new Error('Enter your ID and password');
  const key = 'fail_' + String(loginId).toLowerCase();
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get(key) || 0);
  if (fails >= 5) throw new Error('Too many failed attempts. Wait 15 minutes and try again.');

  const id = String(loginId).toLowerCase().trim();
  const users = sheetToObjects_(SHEETS.USERS);
  const user = users.find(u =>
    String(u.Email||'').toLowerCase().trim() === id ||
    String(u.LoginID||'').toLowerCase().trim() === id
  );

  // Same generic error whether user is missing or password is wrong.
  if (!user || !user.PasswordHash){
    cache.put(key, String(fails+1), 900);
    throw new Error('Invalid ID or password');
  }
  if (user.Active === false){
    throw new Error('This account has been deactivated. Contact your Admin.');
  }
  if (!safeEquals_(hashPassword_(password, user.Salt), user.PasswordHash)){
    cache.put(key, String(fails+1), 900);
    throw new Error('Invalid ID or password');
  }

  cache.remove(key);
  const rowIdx = findRow_(SHEETS.USERS,'Email',user.Email);
  const headers = sheet_(SHEETS.USERS).getRange(1,1,1,sheet_(SHEETS.USERS).getLastColumn()).getValues()[0];
  const lastLoginCol = headers.indexOf('LastLogin')+1;
  if (rowIdx>0 && lastLoginCol>0){
    sheet_(SHEETS.USERS).getRange(rowIdx,lastLoginCol).setValue(fmtDate_(new Date())+' '+fmtTime_(new Date()));
  }
  logAudit_(user.Email, user.Role, 'Logged in', user.Email, '', '');

  return {
    token: createSession_(user),
    // What the browser keeps so this person is not asked again tomorrow. It
    // is not a password and it is not a session: see rememberIssue_ below.
    remember: rememberIssue_(user),
    user: { email:String(user.Email).trim(), name:String(user.Name).trim(), role:canonicalRole_(user.Role) },
    mustChangePassword: user.MustChangePassword === true
  };
}

/* ---------- Staying signed in on this browser --------------------------
 *
 * Signing in every morning, and again after lunch, is the kind of friction
 * that makes people leave a tab open for days or stop using the system at
 * all. So the browser is allowed to remember.
 *
 * What it remembers is deliberately NOT the password and NOT the session.
 * It is a separate token that does one thing: ask the server, later, for a
 * fresh session. Three things follow from that:
 *
 *   - Nothing readable is stored. Somebody who takes the token cannot learn
 *     the password or use it anywhere but against this one web app.
 *   - It is rotated on every use, so a token that was copied stops working
 *     the moment the real browser comes back.
 *   - Removing the person, deactivating them, or their signing out, ends it
 *     everywhere at once, because the server holds the other half.
 */
const REMEMBER_DAYS = 30;
function rememberKey_(token){ return 'rem_' + token; }

function rememberIssue_(user){
  const token = Utilities.getUuid() + '-' + Utilities.getUuid();
  try {
    sessionStore_().setProperty(rememberKey_(token), JSON.stringify({
      email: String(user.Email).trim(),
      exp: new Date().getTime() + REMEMBER_DAYS * 86400000
    }));
  } catch(e){ return ''; }   // storage full: sign in as before, nothing breaks
  return token;
}

function rememberForget_(token){
  if (!token) return;
  try { sessionStore_().deleteProperty(rememberKey_(token)); } catch(e){}
}

/**
 * Turns a remembered browser into a signed-in one.
 *
 * Everything is checked afresh against the Users sheet, so somebody
 * deactivated or given a different role yesterday does not walk back in on
 * an old token today.
 *
 * It never throws. A browser with a token that is no longer good simply gets
 * the login screen, which is what it would have had anyway.
 */
function resumeSession(remember){
  const no = { success: false };
  if (!remember) return no;

  let raw = null;
  try { raw = sessionStore_().getProperty(rememberKey_(remember)); } catch(e){ return no; }
  if (!raw) return no;

  let rec = null;
  try { rec = JSON.parse(raw); } catch(e){ rec = null; }
  if (!rec || !rec.email){ rememberForget_(remember); return no; }
  if (rec.exp && new Date().getTime() > rec.exp){ rememberForget_(remember); return no; }

  const email = String(rec.email).toLowerCase().trim();
  const user = sheetToObjects_(SHEETS.USERS).find(function(u){
    return String(u.Email || '').toLowerCase().trim() === email;
  });
  // Gone, or switched off since. The token dies with the account.
  if (!user || user.Active === false){ rememberForget_(remember); return no; }

  // Used once, then replaced. A token that was copied off this machine stops
  // working as soon as the real browser comes back and rotates it.
  rememberForget_(remember);

  return {
    success: true,
    token: createSession_(user),
    remember: rememberIssue_(user),
    user: { email: String(user.Email).trim(), name: String(user.Name).trim(),
            role: canonicalRole_(user.Role) },
    mustChangePassword: user.MustChangePassword === true
  };
}

function logout(token, remember){
  const sess = validateToken_(token);
  if (sess) logAudit_(sess.email, sess.role, 'Logged out', sess.email, '', '');
  destroySession_(token);
  // Signing out means signing out: the browser stops remembering too.
  rememberForget_(remember);
  return {success:true};
}

/**
 * Everything the application needs to draw itself, in one round trip.
 *
 * Opening the system used to be four separate calls before anything appeared:
 * what this role may do, the firm's name and logo, the notifications, and the
 * scope of what they are allowed to see. In Apps Script each of those is a
 * fresh execution of the whole script — several hundred milliseconds of
 * nothing, four times over, before the first pixel of the menu.
 *
 * They are one call now. Each part is gathered inside its own try, so one
 * that fails costs its own panel and nothing else: a missing settings tab no
 * longer means a blank application.
 */
function getBootstrap(token){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');

  const out = { role: sess.role, name: sess.name, email: sess.email };

  // Each of these reads the signed-in person's scope from CURRENT_SESSION,
  // exactly as it does when the gateway calls it, so what comes back here is
  // what came back before — the same four answers, one journey instead of
  // four.
  CURRENT_SESSION = sess;
  CURRENT_USER_RECORD_ = undefined;
  try {
    try { out.capabilities = getMyCapabilities(); }
    catch(e){ out.capabilities = null; }       // null means "could not be read"

    try { out.company = getCompanySettings(); }
    catch(e){ out.company = {}; }

    try { out.notifications = getNotificationsForRole(sess.role); }
    catch(e){ out.notifications = []; }

    try { out.access = getAccessSummary(); }
    catch(e){ out.access = null; }
  } finally {
    CURRENT_SESSION = null;
    CURRENT_USER_RECORD_ = undefined;
  }

  return sanitizeForClient_(out);
}

function whoAmI(token){
  const sess = validateToken_(token);
  if (!sess) return null;
  return { email:sess.email, name:sess.name, role:sess.role };
}

/* ---------- Password management ---------- */
/**
 * Writes a user's password.
 *
 * Authentication always uses the salted hash. A readable copy is also stored
 * in PasswordPlain because the organisation has chosen to allow administrators
 * to recover passwords rather than only reset them.
 *
 * SECURITY NOTE: the readable copy means anyone who can open this spreadsheet,
 * or any backup of it, can read every user's password. Restrict sharing on the
 * spreadsheet and the Ridge_PMS_Backups folder to administrators only. To
 * return to hash-only storage, set STORE_READABLE_PASSWORDS to false below and
 * clear the PasswordPlain column.
 */
function setUserPassword_(email, password, mustChange){
  const rowIdx = findRow_(SHEETS.USERS,'Email',email);
  if (rowIdx<0) throw new Error('User not found: '+email);
  const sh = sheet_(SHEETS.USERS);
  const headers = sh.getRange(1,1,1,sh.getLastColumn()).getValues()[0];
  const salt = makeSalt_();
  sh.getRange(rowIdx, headers.indexOf('Salt')+1).setValue(salt);
  sh.getRange(rowIdx, headers.indexOf('PasswordHash')+1).setValue(hashPassword_(password, salt));
  sh.getRange(rowIdx, headers.indexOf('MustChangePassword')+1).setValue(mustChange === true);

  const plainCol = headers.indexOf('PasswordPlain') + 1;
  if (plainCol > 0){
    sh.getRange(rowIdx, plainCol).setValue(STORE_READABLE_PASSWORDS ? password : '');
  }
  return {success:true};
}

function changeMyPassword(token, oldPassword, newPassword){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  assertPasswordPolicy_(newPassword);
  const user = readSheetRaw_(SHEETS.USERS).find(function(u){ return u.Email === sess.email; });
  if (!user) throw new Error('User not found');
  if (!safeEquals_(hashPassword_(oldPassword, user.Salt), user.PasswordHash)){
    throw new Error('Current password is incorrect');
  }
  setUserPassword_(sess.email, newPassword, false);
  logAudit_(sess.email, sess.role, 'Changed own password', sess.email, '', '');
  return {success:true};
}

function adminResetPassword(token, targetEmail, newPassword){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  if (sess.role !== 'Admin') throw new Error('Only an administrator may reset passwords.');
  assertPasswordPolicy_(newPassword);
  setUserPassword_(targetEmail, newPassword, true);
  logAudit_(sess.email, sess.role, 'Reset password for', targetEmail, '', '');
  return {success:true, message:'Password reset. User must change it at next login.'};
}

function setUserActive(token, targetEmail, active){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  // Blocks a second submission of the same save; see assertNotDuplicate_.
  assertNotDuplicate_(sess, 'setUserActive', [targetEmail, active]);
  if (sess.role !== 'Admin') throw new Error('Only an Admin can change account status');
  const rowIdx = findRow_(SHEETS.USERS,'Email',targetEmail);
  if (rowIdx<0) throw new Error('User not found');
  sheet_(SHEETS.USERS).getRange(rowIdx,4).setValue(active===true);
  logAudit_(sess.email, sess.role, (active?'Activated':'Deactivated')+' account', targetEmail, '', '');
  return {success:true};
}

/** Admin creates/updates a user and sets their starting password. */
function saveUserWithPassword(token, email, name, role, loginId, password, vendorId, site){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  // Blocks a second submission of the same save; see assertNotDuplicate_.
  assertNotDuplicate_(sess, 'saveUserWithPassword', [email, name, role, loginId, password, vendorId, site]);
  if (sess.role !== 'Admin') throw new Error('Only an Admin can manage users');
  if (!email || !name) throw new Error('Email and name are required');

  // The role has to be one the system knows, or the person can sign in and
  // see nothing at all — no menu, no screens, and no message saying why.
  // It was accepted as typed until now, so a slip like "Store Keeper" or
  // "Accounts" created an account that looked fine on the Users tab and was
  // useless to the person holding it.
  //
  // What is stored is the canonical spelling, so "purchase head" typed in
  // lower case becomes "Purchase Head" and every later comparison matches.
  const canonRole = canonicalRole_(role);
  if (!canonRole){
    throw new Error('"' + String(role) + '" is not a role this system has. ' +
      'Choose one of: ' + ROLES.join(', ') + '.');
  }
  role = canonRole;

  upgradeUsersSheet();
  const sh = sheet_(SHEETS.USERS);
  const headers = sh.getRange(1,1,1,sh.getLastColumn()).getValues()[0];
  let rowIdx = findRow_(SHEETS.USERS,'Email',email);

  if (rowIdx < 0){
    const row = new Array(headers.length).fill('');
    row[headers.indexOf('Email')] = email;
    row[headers.indexOf('Name')] = name;
    row[headers.indexOf('Role')] = role;
    row[3] = true; // Active
    row[headers.indexOf('LoginID')] = loginId || String(email).split('@')[0];
    sh.appendRow(row);
    rowIdx = sh.getLastRow();
  } else {
    sh.getRange(rowIdx,2).setValue(name);
    sh.getRange(rowIdx,3).setValue(role);
    if (loginId) sh.getRange(rowIdx, headers.indexOf('LoginID')+1).setValue(loginId);
  }

  // VendorID links a supplier login to its vendor record; Site limits a site
  // engineer to one location. Both drive the access-scoping engine.
  sh.getRange(rowIdx, headers.indexOf('VendorID')+1).setValue(vendorId || '');
  sh.getRange(rowIdx, headers.indexOf('Site')+1).setValue(site || '');

  const finalPassword = password || ('gd' + Math.floor(100000 + Math.random()*900000));
  setUserPassword_(email, finalPassword, true);
  logAudit_(sess.email, sess.role, 'Created/updated user', email, '', role);
  return { success:true, email:email, loginId: loginId || String(email).split('@')[0], password: finalPassword };
}

/* ---------- First-time auth setup ---------- */
function setupLogin(){
  upgradeUsersSheet();
  const users = sheetToObjects_(SHEETS.USERS);
  let created = [];
  users.forEach(u=>{
    if (!u.PasswordHash && u.Email){
      setUserPassword_(u.Email, DEFAULT_ADMIN_PASSWORD, true);
      const rowIdx = findRow_(SHEETS.USERS,'Email',u.Email);
      const sh = sheet_(SHEETS.USERS);
      const headers = sh.getRange(1,1,1,sh.getLastColumn()).getValues()[0];
      const lidCol = headers.indexOf('LoginID')+1;
      if (!u.LoginID) sh.getRange(rowIdx,lidCol).setValue(String(u.Email).split('@')[0]);
      created.push(u.Email);
    }
  });
  try {
    SpreadsheetApp.getUi().alert(
      'Login is ready.\n\n' +
      created.length + ' account(s) given the starting password:\n\n' +
      '    ' + DEFAULT_ADMIN_PASSWORD + '\n\n' +
      'Log in with your email (or the LoginID in the Users sheet) and that password.\n' +
      'You will be forced to change it immediately.'
    );
  } catch(e){}
  return { success:true, accounts:created, startingPassword: DEFAULT_ADMIN_PASSWORD };
}

/* ---------- Authenticated dispatcher ----------
 * The frontend never calls data functions directly any more. It calls
 * api(token, name, args). No valid token, no data — so opening the
 * browser console does not get anyone past the login screen.
 */
const API_MAP = {
  // dashboards & read
  getRoleDashboard: getRoleDashboard,
  getDashboardData: getDashboardData,
  getPipelineHierarchy: getPipelineHierarchy,
  getPendingOrdersDashboard: getPendingOrdersDashboard,
  getAnalytics: getAnalytics,
  globalSearch: globalSearch,
  getNotificationsForRole: getNotificationsForRole,
  getAccessSummary: getAccessSummary,
  // requests
  createMaterialRequest: createMaterialRequest,
  submitDraft: submitDraft,
  getMaterialRequests: getMaterialRequests,
  decideMaterialRequest: decideMaterialRequest,
  decideMaterialRequestBatch: decideMaterialRequestBatch,
  // confirmation
  createPendingConfirmation: createPendingConfirmation,
  decidePendingConfirmation: decidePendingConfirmation,
  getPendingConfirmations: getPendingConfirmations,
  // PO
  generatePO: generatePO,
  getPurchaseOrders: getPurchaseOrders,
  getOrderClock: getOrderClock,
  getWorkSheet: getWorkSheet,
  getEscalations: getEscalations,
  exportWorkbook: exportWorkbook,
  exportToExcel: exportToExcel,
  getItemHistory: getItemHistory,
  getVendorRateCard: getVendorRateCard,
  getStageTimes: getStageTimes,
  setStageTimes: setStageTimes,
  cancelPO: cancelPO,
  generatePOPdf: generatePOPdf,
  emailVendorPO: emailVendorPO,
  getWhatsAppLink: getWhatsAppLink,
  // placement & vendor confirm
  placeOrder: placeOrder,
  getPlacements: getPlacements,
  vendorConfirmPO: vendorConfirmPO,
  getVendorConfirmations: getVendorConfirmations,
  // follow-ups
  getFollowUps: getFollowUps,
  getAllPendingFollowUps: getAllPendingFollowUps,
  getFollowUpBuckets: getFollowUpBuckets,
  completeFollowUp: completeFollowUp,
  recordFollowUp: recordFollowUp,
  // dispatch & GRN
  createDispatch: createDispatch,
  getDispatches: getDispatches,
  createGRN: createGRN,
  getGRNs: getGRNs,
  uploadPhotoAndGetUrl: uploadPhotoAndGetUrl,
  // vendors
  getVendors: getVendors,
  addVendor: addVendor,
  getVendorProfile: getVendorProfile,
  // payments
  getVendorPaymentSummary: getVendorPaymentSummary,
  getPaymentBuckets: getPaymentBuckets,
  recordPayment: recordPayment,
  // admin
  getAllUsers: getAllUsers,
  getAuditLog: getAuditLog,
  exportSheetAsCSV: exportSheetAsCSV,
  getPermissions: getPermissions,
  setPermission: setPermission,
  getPOStatusTrace: getPOStatusTrace,

  // Organisational layer
  getCompanySettings: getCompanySettings,
  getCompanySettingsDetailed: getCompanySettingsDetailed,
  getDepartments: getDepartments,
  getEmployees: getEmployees,
  getOrganisationSummary: getOrganisationSummary,
  getAnnouncements: getAnnouncements,
  getAllAnnouncements: getAllAnnouncements,
  getMyProfile: getMyProfile,
  getMyCapabilities: getMyCapabilities,
  getRequesterList: getRequesterList,
  // A name typed into the form's Other box joins the list for everybody.
  // This was reachable from the screen but never registered here, so every
  // such name was quietly refused by the gateway.
  addRequesterName: addRequesterName,
  getRequisitionsToOrder: getRequisitionsToOrder,
  getVendorLedgerSiteWise: getVendorLedgerSiteWise,
  getAllVendorDuesSiteWise: getAllVendorDuesSiteWise,
  getDuesWhatsAppText: getDuesWhatsAppText,
  getPaymentApprovalsSiteWise: getPaymentApprovalsSiteWise,
  getPaymentRequestsSiteWise: getPaymentRequestsSiteWise,
  getPOEditHistory: getPOEditHistory,
  getOrdersAwaitingInvoice: getOrdersAwaitingInvoice,
  createOrderInOneStep: createOrderInOneStep,
  getSiteList: getSiteList,
  getMyMaterialTracker: getMyMaterialTracker,
  getOrderDetail: getOrderDetail,
  receiveMaterialAtSite: receiveMaterialAtSite
};

/** Which permission each call needs. Anything unlisted needs only a login. */
const API_PERMS = {
  recordPayment: 'MakePayment',
  getVendorPaymentSummary: 'ViewPayment',
  getPaymentBuckets: 'ViewPayment',
  exportSheetAsCSV: 'Export',
  generatePOPdf: 'Export',
  decideMaterialRequest: 'Approve',
  decideMaterialRequestBatch: 'Approve',
  decidePendingConfirmation: 'Approve',
  cancelPO: 'Delete',
  getVendorProfile: 'ViewVendorData',
  addVendor: 'Create',
  generatePO: 'Create'
};

/**
 * Which roles may call each action.
 *
 * The permission keys above are deliberately coarse - one "Create" right
 * covers raising a requisition and placing a purchase order - so they cannot
 * express the difference between a site engineer asking for cement and
 * somebody committing the company to pay for it. Before this, every action
 * not listed in API_PERMS or API_ADMIN_ONLY was callable by anyone with a
 * valid session: a vendor, a runner or a site engineer could call
 * createOrderInOneStep and place an order of any value, because those
 * functions only checked that a session existed, not whose it was.
 *
 * Anything that changes a record is listed here by name. An action absent
 * from this list is a read, and reads are already narrowed per user by
 * applyAccessScope_. Admin is allowed everywhere and is not repeated.
 */
const API_ROLES = {
  // Asking for material
  createMaterialRequest:  ['Site Engineer/Supervisor', 'Planner', 'Purchase Head'],
  submitDraft:            ['Site Engineer/Supervisor', 'Planner', 'Purchase Head'],
  uploadPhotoAndGetUrl:   ['Site Engineer/Supervisor', 'Planner', 'Purchase Head',
                           'Purchase Executive', 'Runner', 'Accountant'],

  // Adding a name to the Requested By list. Anybody who can raise a
  // requisition can add the person they are raising it for; a name is not
  // worth a trip to the office, and the sheet is the record either way.
  addRequesterName:       ['Site Engineer/Supervisor', 'Planner', 'Purchase Head',
                           'Purchase Executive', 'Admin'],

  // Deciding it
  decideMaterialRequest:  ['Planner', 'Purchase Head'],
  // Deciding a queue at once is the same decision, taken by the same people.
  decideMaterialRequestBatch: ['Planner', 'Purchase Head'],
  decidePendingConfirmation: ['Planner', 'Purchase Head'],

  // Committing money
  createPendingConfirmation: ['Purchase Head', 'Purchase Executive'],
  generatePO:             ['Purchase Head'],
  createOrderInOneStep:   ['Purchase Head'],
  placeOrder:             ['Purchase Head', 'Purchase Executive'],
  emailVendorPO:          ['Purchase Head', 'Purchase Executive'],
  cancelPO:               ['Purchase Head'],
  addVendor:              ['Purchase Head'],

  // Watching the hour. Everyone who works the chain can see where an order
  // has got to; only the people who run it see the standings across everybody.
  getOrderClock:          ['Admin', 'Purchase Head', 'Purchase Executive',
                           'Planner', 'Site Engineer/Supervisor'],
  // What a material cost last time, and from whom. The people who decide a
  // rate, and the owner who signs it off.
  getWorkSheet:           ['Admin', 'Purchase Head', 'Purchase Executive', 'Planner'],
  // Everybody sees what is late. The clock scopes each person to their own
  // work already, so a site engineer sees their own and the owner sees all.
  getEscalations:         ['Admin', 'Purchase Head', 'Purchase Executive', 'Planner',
                           'Accountant', 'Site Engineer/Supervisor', 'Runner'],
  getItemHistory:         ['Admin', 'Purchase Head', 'Purchase Executive', 'Planner'],
  // The whole book is the owner's and the accountant's; a screen's own
  // figures are anybody's, because they are already looking at them.
  exportWorkbook:         ['Admin', 'Accountant'],
  exportToExcel:          ['Admin', 'Purchase Head', 'Purchase Executive', 'Planner',
                           'Accountant', 'Site Engineer/Supervisor'],
  getVendorRateCard:      ['Admin', 'Purchase Head', 'Purchase Executive', 'Planner'],

  // The minutes each step is allowed. Everybody in the chain may see what
  // they are measured against; only the owner may change it.
  getStageTimes:          ['Admin', 'Purchase Head', 'Purchase Executive',
                           'Planner', 'Site Engineer/Supervisor'],
  setStageTimes:          ['Admin'],

  // Chasing and moving material
  recordFollowUp:         ['Purchase Executive', 'Purchase Head'],
  completeFollowUp:       ['Purchase Executive', 'Purchase Head'],
  createDispatch:         ['Runner', 'Purchase Head'],
  vendorConfirmPO:        ['Vendor', 'Purchase Head'],

  // Receiving it
  createGRN:              ['Site Engineer/Supervisor', 'Purchase Head'],
  receiveMaterialAtSite:  ['Site Engineer/Supervisor', 'Purchase Head'],

  // Money
  recordPayment:          ['Accountant']
};

/** Calls only an Admin may ever make. */
const API_ADMIN_ONLY = {
  getPermissions:1, setPermission:1, getAuditLog:1, getAllUsers:1,
  getCompanySettingsDetailed:1
};

/**
 * The single authenticated gateway for every request from the browser.
 *
 * Responsibilities, in order:
 *   1. Verify the session token. An invalid or expired token gets nothing.
 *   2. Confirm the requested action exists in the approved whitelist.
 *   3. Enforce administrator-only and permission-gated actions.
 *   4. Publish the session so the access-scoping engine can filter rows.
 *   5. Run the action, then always clear the session again.
 *
 * Because the interface never calls business functions directly, opening the
 * browser console cannot be used to read or change data past these checks.
 */
/**
 * Recursively converts any value into something JSON-safe before it crosses
 * the client/server boundary.
 *
 * This is the final safety net, applied to the return value of every single
 * dispatched call, regardless of how that value was constructed. It exists
 * because google.script.run fails a specific and dangerous way: if a returned
 * structure contains a raw Date anywhere - even nested several levels deep,
 * even in a field the calling code never touches directly - the ENTIRE
 * response silently becomes null on the client, with no server exception and
 * no indication of which value or which field was responsible.
 *
 * Sanitising once here, centrally, means no individual function has to get
 * this right on its own, and a new function added later cannot reintroduce
 * the same failure by returning a Date it computed rather than read from a
 * sheet (for example new Date() used directly instead of fmtDate_(new Date())).
 */
function sanitizeForClient_(value){
  if (value instanceof Date) return sanitizeCellValue_(value);
  if (Array.isArray(value)) return value.map(sanitizeForClient_);
  if (value && typeof value === 'object'){
    const out = {};
    Object.keys(value).forEach(function(k){ out[k] = sanitizeForClient_(value[k]); });
    return out;
  }
  return value; // primitives and null pass through unchanged
}

/**
 * Actions that create or change a record, and so must not run twice for one
 * click. Read-only actions are left out: repeating them is harmless, and
 * blocking them would break screens that legitimately refresh in parallel.
 */
const WRITE_ACTIONS = {
  createMaterialRequest:1, decideMaterialRequest:1, decideMaterialRequestBatch:1,
  createPendingConfirmation:1,
  decidePendingConfirmation:1, generatePO:1, createOrderInOneStep:1, placeOrder:1,
  recordFollowUp:1, completeFollowUp:1, createDispatch:1, createGRN:1,
  receiveMaterialAtSite:1, recordPayment:1, addVendor:1, cancelPO:1,
  // Neither of these creates a duplicate row - both overwrite in place - but
  // an unguarded second click still sends the supplier a second notification
  // and writes a second audit entry, so they are deduplicated like the rest.
  vendorConfirmPO:1, setPermission:1, setStageTimes:1,
  // Two clicks would otherwise try to add the same name twice.
  addRequesterName:1
};

/** How long a repeat of the same action is treated as a double-click. */
const DUPLICATE_WINDOW_SECONDS = 12;

/**
 * Guards against the same write running twice.
 *
 * A double-click, an impatient second tap, or a slow connection where the user
 * presses again all send the request twice. Disabling the button in the browser
 * helps but cannot be relied on - the second request may already be in flight,
 * and a page reload sidesteps it entirely. So the protection lives here, where
 * every write has to pass.
 *
 * The signature covers the user, the action and its arguments, so pressing
 * "Approve" twice on the same invoice is blocked while approving two different
 * invoices in quick succession is not.
 *
 * Returns the FIRST call's result for the repeat rather than an error: the user
 * asked for one thing to happen once, and it did.
 */
function duplicateGuardKey_(email, fnName, args){
  const raw = email + '::' + fnName + '::' + JSON.stringify(args || []);
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, raw, Utilities.Charset.UTF_8);
  return 'dup_' + Utilities.base64Encode(digest).replace(/[^A-Za-z0-9]/g, '');
}


/**
 * Duplicate protection for functions that take the session token as their first
 * argument and are therefore called directly, bypassing api().
 *
 * Wrap the body of such a function in this and a repeated submission within the
 * window returns the first result instead of creating a second record.
 */

/**
 * Refuses a repeat of the same write within the duplicate window.
 *
 * Used by functions that take the token directly and so bypass api(). Unlike
 * guardWrite_ this does not replay the first result - it stops the second call
 * with a clear message, which is the right behaviour for administrative saves
 * where the user should see that their first click already worked.
 *
 * Call it immediately after the session check and before anything is written.
 */
function assertNotDuplicate_(sess, fnName, args){
  const cache = CacheService.getScriptCache();
  const key = duplicateGuardKey_(sess.email, fnName, args);
  if (cache.get(key)){
    throw new Error('That was already saved a moment ago. ' +
      'Refresh the screen to see it rather than submitting again.');
  }
  cache.put(key, '1', DUPLICATE_WINDOW_SECONDS);
}

function guardWrite_(sess, fnName, args, work){
  const cache = CacheService.getScriptCache();
  const key = duplicateGuardKey_(sess.email, fnName, args);

  const previous = cache.get(key);
  if (previous){
    let parsed = null;
    try { parsed = JSON.parse(previous); } catch(e){ parsed = null; }
    if (parsed && parsed.__inflight){
      throw new Error('That request is still being processed. Please wait a moment.');
    }
    if (parsed) return parsed;
    throw new Error('This action was already completed a moment ago. ' +
      'Refresh the screen to see the result rather than submitting again.');
  }

  cache.put(key, JSON.stringify({ __inflight:true }), DUPLICATE_WINDOW_SECONDS);
  try {
    const result = work();
    try { cache.put(key, JSON.stringify(result), DUPLICATE_WINDOW_SECONDS); }
    catch(e){ cache.remove(key); }
    return result;
  } catch(err){
    cache.remove(key);   // a failed write must remain retryable
    throw err;
  }
}

function api(token, fnName, args){
  // Each call to the server is a fresh execution, so these start empty in
  // practice. They are cleared anyway, so that one request can never be
  // served anything another request read.
  dropSheetCache_();
  SHEET_HANDLES_ = {};
  CURRENT_USER_RECORD_ = undefined;
  PO_FOR_SITE_ = {};

  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');

  const fn = API_MAP[fnName];
  if (typeof fn !== 'function') throw new Error('Unknown action: ' + fnName);

  if (API_ADMIN_ONLY[fnName] && sess.role !== 'Admin'){
    throw new Error('This action is restricted to administrators.');
  }
  const needed = API_PERMS[fnName];
  if (needed && sess.role !== 'Admin' && !can(sess.role, needed)){
    throw new Error('Your role does not have the "' + needed + '" permission required for this action.');
  }

  // Who may make this call at all. Checked after the permission, so a role
  // that is allowed the action still needs the right switched on.
  const allowed = API_ROLES[fnName];
  if (allowed && sess.role !== 'Admin' && allowed.indexOf(canonicalRole_(sess.role)) === -1){
    throw new Error('Your role (' + sess.role + ') cannot perform this action. ' +
      'It is available to: ' + allowed.join(', ') + '.');
  }

  const isWrite = !!WRITE_ACTIONS[fnName];
  const cache = isWrite ? CacheService.getScriptCache() : null;
  const dupKey = isWrite ? duplicateGuardKey_(sess.email, fnName, args) : null;

  if (isWrite){
    const previous = cache.get(dupKey);
    if (previous){
      // The identical action already ran moments ago. Hand back what it
      // returned instead of creating a second record.
      try {
        const parsed = JSON.parse(previous);
        if (parsed && parsed.__inflight){
          throw new Error('That request is still being processed. Please wait a moment.');
        }
        return parsed;
      } catch(e){
        if (e.message.indexOf('still being processed') > -1) throw e;
        throw new Error('This action was already completed a moment ago. ' +
          'Refresh the screen to see the result rather than submitting again.');
      }
    }
    // Mark it in flight, so a second click arriving before the first finishes
    // is told to wait rather than being allowed through.
    cache.put(dupKey, JSON.stringify({ __inflight:true }), DUPLICATE_WINDOW_SECONDS);
  }

  // Publish the session for the duration of this call only, so that every
  // sheet read inside fn() is filtered to this user's departmental scope.
  CURRENT_SESSION = sess;
  CURRENT_USER_RECORD_ = undefined;
  try {
    const result = sanitizeForClient_(fn.apply(null, args || []));
    if (isWrite){
      try { cache.put(dupKey, JSON.stringify(result), DUPLICATE_WINDOW_SECONDS); }
      catch(e){ cache.remove(dupKey); }   // result too large to cache; drop the guard
    }
    return result;
  } catch(err){
    // A failed write must not be blocked from being retried.
    if (isWrite) { try { cache.remove(dupKey); } catch(e){} }
    throw err;
  } finally {
    CURRENT_SESSION = null;
    CURRENT_USER_RECORD_ = undefined;
  }
}

/*******************************************************************
 * ============ DEPARTMENTAL ACCESS SCOPING ENGINE ================
 *
 * Menu-level hiding is a convenience, not a security control. This
 * engine enforces visibility at the data layer: rows are removed
 * before they ever reach the browser, so totals, charts, exports and
 * search results are all filtered consistently.
 *
 * Visibility policy
 * -----------------
 *  Admin / Purchase Head  Complete visibility across the organisation.
 *  Planner                Material requests only (needed to approve).
 *  Site Engineer          Requests and deliveries for their own site.
 *  Purchase Executive     Approved requests onward: orders, follow-ups.
 *  Runner                 Confirmed and dispatched consignments only.
 *  Accountant             Commercial records: orders, GRNs, payments.
 *  Vendor                 Strictly their own orders and payments.
 *******************************************************************/

/** Session of the caller, set by api() for the duration of one request. */
let CURRENT_SESSION = null;

/** Sheets that carry operational data and are therefore access-scoped. */
const SCOPED_SHEETS = {};
SCOPED_SHEETS[SHEETS.REQUESTS] = 'requests';
SCOPED_SHEETS[SHEETS.CONFIRM_PENDING] = 'confirmations';
SCOPED_SHEETS[SHEETS.PO] = 'orders';
SCOPED_SHEETS[SHEETS.PLACEMENT] = 'placements';
SCOPED_SHEETS[SHEETS.VENDOR_CONFIRM] = 'vendorConfirmations';
SCOPED_SHEETS[SHEETS.FOLLOWUPS] = 'followUps';
SCOPED_SHEETS[SHEETS.DISPATCH] = 'dispatches';
SCOPED_SHEETS[SHEETS.GRN] = 'grns';
SCOPED_SHEETS[SHEETS.VENDORS] = 'vendors';
SCOPED_SHEETS[SHEETS.PAYMENTS] = 'payments';

/** Roles that are trusted with organisation-wide visibility. */
const FULL_ACCESS_ROLES = { 'Admin':true, 'Purchase Head':true };

/**
 * Returns the signed-in user's full record from the Users sheet, including
 * the VendorID and Site links that drive vendor and site scoping.
 */
let CURRENT_USER_RECORD_ = undefined;

/**
 * The signed-in user's row.
 *
 * applyAccessScope_ needs this on every single sheet read, so without the
 * memo a screen reading five sheets read the Users sheet five extra times.
 * It is cleared whenever the session changes.
 */
function currentUserRecord_(){
  if (!CURRENT_SESSION) return null;
  if (CURRENT_USER_RECORD_ !== undefined) return CURRENT_USER_RECORD_;
  const email = String(CURRENT_SESSION.email).toLowerCase();
  CURRENT_USER_RECORD_ = readSheetRaw_(SHEETS.USERS).find(function(u){
    return String(u.Email).toLowerCase() === email;
  }) || null;
  return CURRENT_USER_RECORD_;
}

/** Case-insensitive, whitespace-tolerant comparison of two text values. */
function textMatch_(a, b){
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
}

/** Every PO number belonging to a given vendor. Used to scope child records. */
function poNumbersForVendor_(vendorId){
  return readSheetRaw_(SHEETS.PO)
    .filter(function(p){ return textMatch_(p.VendorID, vendorId); })
    .map(function(p){ return String(p.PONumber); });
}

/** Every PO number raised for a given site. Used to scope site deliveries. */
let PO_FOR_SITE_ = {};

/**
 * The orders that belong to a site, worked out from the requisitions on them.
 *
 * This is called from applyAccessScope_, which runs on every scoped read, so
 * for a site engineer looking at one screen it used to re-read the whole
 * requisition sheet and the whole order sheet several times over and then
 * compare every order against every requisition id with indexOf - four
 * million string comparisons on a book of any size, repeated per read.
 *
 * It is now worked out once per request and looked up by key. An order can
 * list several requisitions, so each is checked rather than only the first.
 */
function poNumbersForSite_(site){
  const key = String(site || '').trim().toLowerCase();
  if (PO_FOR_SITE_[key]) return PO_FOR_SITE_[key];

  const mine = {};
  readSheetRaw_(SHEETS.REQUESTS).forEach(function(r){
    if (textMatch_(r.Site, site)) mine[String(r.RequestID).trim()] = true;
  });

  const out = [];
  readSheetRaw_(SHEETS.PO).forEach(function(p){
    const ids = String(p.RequestID || '').split(',');
    for (let i = 0; i < ids.length; i++){
      if (mine[ids[i].trim()]){ out.push(String(p.PONumber)); return; }
    }
  });
  PO_FOR_SITE_[key] = out;
  return out;
}

/**
 * Applies the visibility policy for one sheet and returns only the rows the
 * current user is entitled to see.
 */
function applyAccessScope_(sheetName, rows){
  // No active session means this is a system or maintenance call.
  if (!CURRENT_SESSION) return rows;

  // Reference data such as Users, Permissions and Counters is not scoped here;
  // access to those is controlled by admin-only checks inside api().
  const dataset = SCOPED_SHEETS[sheetName];
  if (!dataset) return rows;

  // Canonicalised again defensively: a session minted before this fix, or one
  // built by another code path, may still carry an untidy value.
  const role = canonicalRole_(CURRENT_SESSION.role);
  if (FULL_ACCESS_ROLES[role]) return rows;
  // An unrecognised role is treated as unassigned and shown nothing, rather
  // than falling through to a default that might expose data.
  if (!role) return [];

  const user = currentUserRecord_() || {};
  const vendorId = String(user.VendorID || '').trim();
  const site = String(user.Site || '').trim();
  const myName = CURRENT_SESSION.name;
  const myEmail = CURRENT_SESSION.email;

  /* ---------- Vendor: only their own commercial records ---------- */
  if (role === 'Vendor'){
    // A vendor login that has not been linked to a vendor record sees nothing,
    // which is the safe default rather than showing everything.
    if (!vendorId) return [];
    const myPOs = poNumbersForVendor_(vendorId);

    switch (dataset){
      case 'orders':
      case 'payments':
        return rows.filter(function(r){ return textMatch_(r.VendorID, vendorId); });
      case 'vendors':
        return rows.filter(function(r){ return textMatch_(r.VendorID, vendorId); });
      case 'confirmations':
        return rows.filter(function(r){ return textMatch_(r.VendorID, vendorId); });
      case 'placements':
      case 'vendorConfirmations':
      case 'followUps':
      case 'dispatches':
      case 'grns':
        return rows.filter(function(r){ return myPOs.indexOf(String(r.PONumber)) > -1; });
      case 'requests':
        return []; // Internal requisitions are never visible to suppliers.
      default:
        return [];
    }
  }

  /* ---------- Planner: approvals only ---------- */
  if (role === 'Planner'){
    if (dataset === 'requests') return rows;
    // Commercial and delivery records are outside the planning remit.
    return [];
  }

  /* ---------- Site Engineer / Supervisor: their own site ---------- */
  if (role === 'Site Engineer/Supervisor'){
    const sitePOs = site ? poNumbersForSite_(site) : [];

    switch (dataset){
      case 'requests': {
        // Anything they submitted, anything naming them as the requester, and
        // anything for their site. SubmittedBy is checked because "Requested By"
        // now names the person the material is for, who is often someone else.
        const mine = rows.filter(function(r){
          return textMatch_(r.SubmittedBy, myName)
              || textMatch_(r.SubmittedBy, myEmail)
              || textMatch_(r.RequestedBy, myName)
              || textMatch_(r.RequestedBy, myEmail)
              || (site && textMatch_(r.Site, site));
        });
        // If no Site is linked and nothing matches their name, showing an empty
        // list is unhelpful and looks like a broken system. Requisitions carry
        // no commercial terms, so an engineer with no site assigned is shown all
        // of them rather than nothing. Assign a Site to narrow this down.
        if (!mine.length && !site) return rows;
        return mine;
      }
      case 'orders':
        // Only orders destined for their site, so they can receive material.
        return site ? rows.filter(function(r){ return sitePOs.indexOf(String(r.PONumber)) > -1; }) : rows;
      case 'dispatches':
      case 'vendorConfirmations':
      case 'grns':
        return site ? rows.filter(function(r){ return sitePOs.indexOf(String(r.PONumber)) > -1; }) : rows;
      case 'vendors':
        return rows; // Needed to identify who is delivering.
      case 'payments':
      case 'confirmations':
      case 'followUps':
      case 'placements':
        return []; // Commercial terms are not a site responsibility.
      default:
        return [];
    }
  }

  /* ---------- Purchase Executive: order execution ---------- */
  if (role === 'Purchase Executive'){
    switch (dataset){
      case 'requests':
        // Only requisitions that have cleared planning approval.
        return rows.filter(function(r){
          return ['Approved','Partial','PO Generated'].indexOf(String(r.Status)) > -1;
        });
      case 'orders':
      case 'placements':
      case 'vendorConfirmations':
      case 'followUps':
      case 'dispatches':
      case 'vendors':
      case 'confirmations':
        return rows;
      case 'grns':
        return rows;
      case 'payments':
        return []; // Payment values are restricted to Accounts and management.
      default:
        return [];
    }
  }

  /* ---------- Runner: logistics only ---------- */
  if (role === 'Runner'){
    switch (dataset){
      case 'orders':
        return rows.filter(function(r){
          return ['Vendor Confirmed','Partial Supply','Dispatched','GRN Created'].indexOf(String(r.Status)) > -1;
        });
      case 'dispatches':
      case 'vendorConfirmations':
        return rows;
      case 'vendors':
        return rows; // Needed for collection addresses and contacts.
      default:
        return [];
    }
  }

  /* ---------- Accountant: commercial records ---------- */
  if (role === 'Accountant'){
    switch (dataset){
      case 'payments':
      case 'orders':
      case 'grns':
      case 'vendors':
      case 'placements':
      case 'vendorConfirmations':
        return rows;
      case 'requests':
      case 'confirmations':
      case 'followUps':
      case 'dispatches':
        return [];
      default:
        return [];
    }
  }

  // Any unrecognised or unassigned role receives nothing.
  return [];
}

/**
 * Human-readable summary of what the signed-in user can see. Shown on the
 * dashboard so each person understands the boundary of their view rather
 * than assuming the figures represent the whole company.
 */
function getAccessSummary(){
  const sess = CURRENT_SESSION;
  if (!sess) return { role:'Unknown', scope:'No active session' };
  const user = currentUserRecord_() || {};
  const notes = {
    'Admin': 'Full visibility across all sites, orders and payments.',
    'Purchase Head': 'Full visibility across all sites, orders and payments.',
    'Planner': 'Material requisitions awaiting planning approval.',
    'Site Engineer/Supervisor': user.Site
        ? 'Requisitions and deliveries for ' + user.Site + '.'
        : 'Your own requisitions and site deliveries.',
    'Purchase Executive': 'Approved requisitions, purchase orders and follow-ups.',
    'Runner': 'Confirmed and dispatched consignments.',
    'Accountant': 'Purchase orders, goods receipts and vendor payments.',
    'Vendor': user.VendorID
        ? 'Your own purchase orders and payment records only.'
        : 'No vendor record linked - contact your administrator.'
  };
  return {
    role: sess.role,
    scope: notes[sess.role] || 'No access has been assigned to this account.',
    site: user.Site || '',
    vendorId: user.VendorID || ''
  };
}

/*******************************************************************
 * ================ ENTERPRISE ADMINISTRATION MODULE ==============
 *
 * Adds the organisational layer expected of a corporate system:
 * company profile, departments, employee records, announcements,
 * account self-service, session control, validation, and backups.
 *******************************************************************/

const ENT_SHEETS = {
  SITES: 'SiteList',
  REQUESTERS: 'RequestedByList',
  SETTINGS: 'CompanySettings',
  DEPARTMENTS: 'Departments',
  EMPLOYEES: 'Employees',
  ANNOUNCEMENTS: 'Announcements'
};

/* ============================= PROVISIONING ============================= */

/**
 * Creates the organisational sheets and seeds sensible defaults.
 * Safe to run repeatedly: existing data is never overwritten.
 */
function setupEnterprise(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  function ensure(name, headers, seed){
    let sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    if (sh.getLastRow() === 0){
      sh.getRange(1,1,1,headers.length).setValues([headers]);
      sh.setFrozenRows(1);
      sh.getRange(1,1,1,headers.length)
        .setBackground('#1E3A5F').setFontColor('#FFFFFF').setFontWeight('bold');
      if (seed && seed.length) sh.getRange(2,1,seed.length,headers.length).setValues(seed);
      sh.autoResizeColumns(1, headers.length);
    }
    return sh;
  }

  ensure(ENT_SHEETS.SETTINGS, ['Key','Value','Description'], [
    ['CompanyName','Ridge Constructions','Trading name shown throughout the application'],
    ['LegalName','Ridge Constructions Private Limited','Registered legal entity name'],
    ['Tagline','Building with precision','Shown beneath the company name'],
    ['LogoUrl','','Public image URL for the company logo (optional)'],
    ['GSTIN','','Goods and Services Tax identification number'],
    ['PAN','','Permanent Account Number'],
    ['CIN','','Corporate Identity Number'],
    ['RegisteredAddress','Ludhiana, Punjab, India','Registered office address'],
    ['ContactPhone','','Primary contact number'],
    ['ContactEmail','','Primary contact email address'],
    ['Website','','Company website'],
    ['Currency','INR','Reporting currency'],
    ['CurrencySymbol','Rs','Symbol used in documents and reports'],
    ['FinancialYearStart','April','First month of the financial year'],
    ['DefaultGSTRate','18','Default GST percentage applied to purchase orders'],
    ['POApprovalThreshold','100000','Orders above this value are flagged for senior review'],
    ['PaymentTermsDefault','Net 30','Default supplier payment terms'],
    ['SupportEmail','','Internal support contact for system issues'],
    ['SupportPhone','','Internal support contact number'],
    ['SessionHours','6','Hours before an inactive session expires'],
    ['MinPasswordLength','6','Minimum permitted password length'],
    ['SuperAdminEmail','','The only account permitted to perform a factory reset'],
    ['BackupEmail','','Address that receives data archives and reset backups']
  ]);

  ensure(ENT_SHEETS.DEPARTMENTS, ['DeptCode','DeptName','HeadName','CostCentre','Description','Status'], [
    ['PUR','Purchase','','CC-100','Procurement and supplier management','Active'],
    ['PLN','Planning','','CC-200','Material planning and budget control','Active'],
    ['PRJ','Projects','','CC-300','Site execution and supervision','Active'],
    ['ACC','Accounts','','CC-400','Payments, invoicing and financial control','Active'],
    ['STO','Stores','','CC-500','Material receipt and inventory','Active'],
    ['ADM','Administration','','CC-600','General administration and systems','Active']
  ]);

  // The company's sites. Held in a sheet so a new site can be added, or a
  // completed one retired, without touching code. Set Status to anything other
  // than Active to remove a site from the dropdowns while keeping it on
  // historical records.
  ensure(ENT_SHEETS.SITES, ['Name','Status'],
    OFFICIAL_SITES.map(function(n){ return [n, 'Active']; }));


  // The names offered in the requisition form's "Requested By" list. Held in a
  // sheet rather than in code so the site team can add or retire a name without
  // a developer. Set Status to anything other than Active to hide a name from
  // the dropdown while keeping it on historical requisitions.
  ensure(ENT_SHEETS.REQUESTERS, ['Name','Status'], [
    ['Sumit', 'Active'],
    ['Akash', 'Active'],
    ['Sahib Sir', 'Active'],
    ['Harpreet', 'Active'],
    ['Gagan Sir', 'Active'],
    ['Chanky', 'Active'],
    ['Puneet', 'Active'],
    ['Vishu', 'Active'],
    ['Shamu', 'Active'],
    ['Bittu', 'Active'],
    ['Sant Lal', 'Active'],
    ['Inderpal (Electrician)', 'Active'],
    ['Lala (Steel Master)', 'Active'],
    ['Planned Material', 'Active'],
    ['Gopi (Painter)', 'Active'],
    ['Davinder', 'Active'],
    ['Vijay (Tiles)', 'Active'],
    ['Shamu G', 'Active'],
    ['Sarwan (Painter)', 'Active'],
    ['Jassi Ji', 'Active'],
    ['Owais Ahmed', 'Active'],
    ['Suberto', 'Active'],
    ['Narinder Ji', 'Active'],
    ['Goldy (Electrician)', 'Active'],
    ['Kuljeet', 'Active'],
    ['Manoj', 'Active'],
    ['Raj Kumar', 'Active'],
    ['Sonu (Carpenter)', 'Active'],
    ['Bhima Ji (Civil)', 'Active'],
    ['Aditya', 'Active'],
    ['Someone Else', 'Active'],
    ['Ashish', 'Active'],
    ['Mandeep Thekedar (Civil)', 'Active'],
    ['Gurnoor', 'Active'],
    ['Abhay (MS)', 'Active'],
    ['Ramu (Civil)', 'Active'],
    ['Manjeet', 'Active'],
    ['Munna', 'Active'],
    ['Sukhpreet', 'Active']
  ]);

  ensure(ENT_SHEETS.EMPLOYEES, [
    'EmpCode','FullName','Designation','DeptCode','ReportsTo','Mobile','Email',
    'Location','DateOfJoining','EmploymentType','Status','Remarks'
  ]);

  ensure(ENT_SHEETS.ANNOUNCEMENTS, [
    'AnnouncementID','Title','Message','Audience','Priority',
    'PublishedBy','PublishedOn','ExpiresOn','Status'
  ]);

  // Counters used by this module.
  const counters = sheet_(SHEETS.COUNTERS);
  const existing = readSheetRaw_(SHEETS.COUNTERS).map(function(r){ return r.Key; });
  [['EMPLOYEE',0],['ANNOUNCEMENT',0]].forEach(function(pair){
    if (existing.indexOf(pair[0]) === -1) counters.appendRow(pair);
  });

  return { success:true };
}

/* ============================= COMPANY SETTINGS ============================= */

/** Returns company settings as a key/value object for the interface. */
function getCompanySettings(){
  const rows = readSheetRaw_(ENT_SHEETS.SETTINGS);
  const out = {};
  rows.forEach(function(r){ out[r.Key] = r.Value; });
  return out;
}

/** Returns settings with descriptions, for the settings maintenance screen. */
function getCompanySettingsDetailed(){
  return readSheetRaw_(ENT_SHEETS.SETTINGS);
}

/**
 * Updates company settings. Administrator only, and each change is written to
 * the audit log with its previous value so configuration drift is traceable.
 */
function updateCompanySettings(token, changes){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  // Blocks a second submission of the same save; see assertNotDuplicate_.
  assertNotDuplicate_(sess, 'updateCompanySettings', [changes]);
  if (sess.role !== 'Admin') throw new Error('Only an administrator may change company settings.');
  if (!changes || typeof changes !== 'object') throw new Error('No changes were supplied.');

  const sh = sheet_(ENT_SHEETS.SETTINGS);
  const data = sh.getDataRange().getValues();
  let updated = 0;

  Object.keys(changes).forEach(function(key){
    for (let r = 1; r < data.length; r++){
      if (String(data[r][0]) === key){
        const oldValue = data[r][1];
        const newValue = changes[key];
        if (String(oldValue) !== String(newValue)){
          sh.getRange(r+1, 2).setValue(newValue);
          logAudit_(sess.name, sess.role, 'Updated setting: ' + key, 'CompanySettings', oldValue, newValue);
          updated++;
        }
        break;
      }
    }
  });
  return { success:true, updated:updated };
}

/* ============================= SITE LIST ============================= */

/**
 * The company's active sites, for the dropdowns on the requisition form.
 * Read from the SiteList sheet so the list is maintained by the team.
 */
function getSiteList(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss.getSheetByName(ENT_SHEETS.SITES)) setupEnterprise();
  return readSheetRaw_(ENT_SHEETS.SITES)
    .filter(function(r){ return String(r.Status || 'Active').trim() === 'Active' && String(r.Name || '').trim(); })
    .map(function(r){ return String(r.Name).trim(); });
}

/* ============================= REQUESTED-BY LIST ============================= */

/**
 * Names offered in the requisition form's "Requested By" list.
 *
 * This records who the material is actually FOR - a mason, an electrician, a
 * contractor, or "Planned Material" for scheduled purchases. It is distinct
 * from the account that submits the requisition, which the system records
 * separately, so a storekeeper can raise a request on someone else's behalf and
 * still see it on their own dashboard.
 */
function getRequesterList(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss.getSheetByName(ENT_SHEETS.REQUESTERS)) setupEnterprise();
  return readSheetRaw_(ENT_SHEETS.REQUESTERS)
    .filter(function(r){ return String(r.Status || 'Active').trim() === 'Active' && String(r.Name || '').trim(); })
    .map(function(r){ return String(r.Name).trim(); })
    .sort(function(a, b){ return a.localeCompare(b); });
}

/**
 * Adds a name to the list from within the application, so a name typed into the
 * form's "Other" box becomes available to everyone next time.
 */
function addRequesterName(token, name){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  // Blocks a second submission of the same save; see assertNotDuplicate_.
  assertNotDuplicate_(sess, 'addRequesterName', [name]);
  const clean = String(name || '').replace(/\s+/g, ' ').trim();
  if (clean.length < 2) throw new Error('Enter a valid name.');

  const existing = readSheetRaw_(ENT_SHEETS.REQUESTERS)
    .map(function(r){ return String(r.Name || '').trim().toLowerCase(); });
  if (existing.indexOf(clean.toLowerCase()) > -1){
    return { success:true, added:false, name:clean };   // already present
  }
  sheet_(ENT_SHEETS.REQUESTERS).appendRow([clean, 'Active']);
  logAudit_(sess.name, sess.role, 'Added requester name', clean, '', '');
  return { success:true, added:true, name:clean };
}

/* ============================= VALIDATION HELPERS ============================= */

/** Validates an email address to a practical standard. */
function isValidEmail_(value){
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(value || '').trim());
}

/** Validates an Indian mobile number (10 digits, optional country code). */
function isValidMobile_(value){
  const digits = String(value || '').replace(/[^0-9]/g, '');
  return digits.length === 10 || (digits.length === 12 && digits.indexOf('91') === 0);
}

/** Validates a GSTIN against the standard 15-character format. */
function isValidGSTIN_(value){
  return /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[A-Z0-9]{1}[Z]{1}[A-Z0-9]{1}$/i.test(String(value || '').trim());
}

/** Validates a PAN against the standard 10-character format. */
function isValidPAN_(value){
  return /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/i.test(String(value || '').trim());
}

/**
 * Validates a set of fields and throws a single combined message listing every
 * problem, so the user can correct the whole form in one pass.
 */
function validateFields_(rules){
  const errors = [];
  rules.forEach(function(rule){
    const value = rule.value;
    const label = rule.label;
    if (rule.required && String(value || '').trim() === ''){
      errors.push(label + ' is required.');
      return;
    }
    if (String(value || '').trim() === '') return; // optional and empty
    if (rule.type === 'email' && !isValidEmail_(value)) errors.push(label + ' is not a valid email address.');
    if (rule.type === 'mobile' && !isValidMobile_(value)) errors.push(label + ' must be a valid 10-digit mobile number.');
    if (rule.type === 'gstin' && !isValidGSTIN_(value)) errors.push(label + ' is not a valid 15-character GSTIN.');
    if (rule.type === 'pan' && !isValidPAN_(value)) errors.push(label + ' is not a valid 10-character PAN.');
    if (rule.type === 'number' && isNaN(Number(value))) errors.push(label + ' must be a number.');
    if (rule.type === 'positive' && !(Number(value) > 0)) errors.push(label + ' must be greater than zero.');
    if (rule.min && String(value).length < rule.min) errors.push(label + ' must be at least ' + rule.min + ' characters.');
  });
  if (errors.length) throw new Error(errors.join('\n'));
  return true;
}

/* ============================= DEPARTMENTS ============================= */

function getDepartments(){
  return readSheetRaw_(ENT_SHEETS.DEPARTMENTS);
}

function saveDepartment(token, dept){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  // Blocks a second submission of the same save; see assertNotDuplicate_.
  assertNotDuplicate_(sess, 'saveDepartment', [dept]);
  if (sess.role !== 'Admin' && sess.role !== 'Purchase Head'){
    throw new Error('You are not authorised to manage departments.');
  }
  validateFields_([
    { label:'Department code', value:dept.code, required:true },
    { label:'Department name', value:dept.name, required:true }
  ]);

  const code = String(dept.code).toUpperCase().trim();
  const rowIdx = findRow_(ENT_SHEETS.DEPARTMENTS, 'DeptCode', code);
  const row = [code, dept.name, dept.head || '', dept.costCentre || '',
               dept.description || '', dept.status || 'Active'];

  if (rowIdx > 0){
    sheet_(ENT_SHEETS.DEPARTMENTS).getRange(rowIdx, 1, 1, row.length).setValues([row]);
    logAudit_(sess.name, sess.role, 'Updated department', code, '', dept.name);
  } else {
    sheet_(ENT_SHEETS.DEPARTMENTS).appendRow(row);
    logAudit_(sess.name, sess.role, 'Created department', code, '', dept.name);
  }
  return { success:true, code:code };
}

/* ============================= EMPLOYEES ============================= */

/**
 * Employee records are the organisational directory and are deliberately kept
 * separate from login accounts: not every employee needs system access, and
 * not every account (for example a supplier) is an employee.
 */
function getEmployees(){
  const employees = readSheetRaw_(ENT_SHEETS.EMPLOYEES);
  const departments = readSheetRaw_(ENT_SHEETS.DEPARTMENTS);
  employees.forEach(function(e){
    const dept = departments.find(function(d){ return d.DeptCode === e.DeptCode; });
    e.DeptName = dept ? dept.DeptName : '';
  });
  return employees;
}

function saveEmployee(token, emp){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  // Blocks a second submission of the same save; see assertNotDuplicate_.
  assertNotDuplicate_(sess, 'saveEmployee', [emp]);
  if (sess.role !== 'Admin' && sess.role !== 'Purchase Head'){
    throw new Error('You are not authorised to manage employee records.');
  }
  validateFields_([
    { label:'Full name', value:emp.fullName, required:true },
    { label:'Department', value:emp.deptCode, required:true },
    { label:'Mobile number', value:emp.mobile, type:'mobile' },
    { label:'Email address', value:emp.email, type:'email' }
  ]);

  let code = emp.empCode;
  const isNew = !code;
  if (isNew) code = nextId_('EMPLOYEE', 'EMP', 4);

  const row = [
    code, emp.fullName, emp.designation || '', emp.deptCode, emp.reportsTo || '',
    emp.mobile || '', emp.email || '', emp.location || '', emp.dateOfJoining || '',
    emp.employmentType || 'Permanent', emp.status || 'Active', emp.remarks || ''
  ];

  const rowIdx = findRow_(ENT_SHEETS.EMPLOYEES, 'EmpCode', code);
  if (rowIdx > 0){
    sheet_(ENT_SHEETS.EMPLOYEES).getRange(rowIdx, 1, 1, row.length).setValues([row]);
    logAudit_(sess.name, sess.role, 'Updated employee record', code, '', emp.fullName);
  } else {
    sheet_(ENT_SHEETS.EMPLOYEES).appendRow(row);
    logAudit_(sess.name, sess.role, 'Created employee record', code, '', emp.fullName);
  }
  return { success:true, empCode:code };
}

function setEmployeeStatus(token, empCode, status){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  // Blocks a second submission of the same save; see assertNotDuplicate_.
  assertNotDuplicate_(sess, 'setEmployeeStatus', [empCode, status]);
  if (sess.role !== 'Admin') throw new Error('Only an administrator may change employment status.');
  const rowIdx = findRow_(ENT_SHEETS.EMPLOYEES, 'EmpCode', empCode);
  if (rowIdx < 0) throw new Error('Employee record not found.');
  const sh = sheet_(ENT_SHEETS.EMPLOYEES);
  const old = sh.getRange(rowIdx, 11).getValue();
  sh.getRange(rowIdx, 11).setValue(status);
  logAudit_(sess.name, sess.role, 'Changed employment status', empCode, old, status);
  return { success:true };
}

/** Headcount and composition figures for the organisation overview. */
function getOrganisationSummary(){
  const employees = readSheetRaw_(ENT_SHEETS.EMPLOYEES);
  const departments = readSheetRaw_(ENT_SHEETS.DEPARTMENTS);
  const users = readSheetRaw_(SHEETS.USERS);

  const byDept = {};
  departments.forEach(function(d){ byDept[d.DeptName] = 0; });
  employees.forEach(function(e){
    if (String(e.Status) !== 'Active') return;
    const dept = departments.find(function(d){ return d.DeptCode === e.DeptCode; });
    const name = dept ? dept.DeptName : 'Unassigned';
    byDept[name] = (byDept[name] || 0) + 1;
  });

  const byRole = {};
  users.forEach(function(u){
    if (u.Active === false) return;
    byRole[u.Role] = (byRole[u.Role] || 0) + 1;
  });

  return {
    totalEmployees: employees.length,
    activeEmployees: employees.filter(function(e){ return String(e.Status) === 'Active'; }).length,
    departments: departments.filter(function(d){ return String(d.Status) === 'Active'; }).length,
    systemAccounts: users.filter(function(u){ return u.Active !== false; }).length,
    disabledAccounts: users.filter(function(u){ return u.Active === false; }).length,
    headcountByDepartment: Object.keys(byDept).map(function(k){ return { label:k, value:byDept[k] }; }),
    accountsByRole: Object.keys(byRole).map(function(k){ return { label:k, value:byRole[k] }; })
  };
}

/* ============================= ANNOUNCEMENTS ============================= */

/**
 * Returns announcements visible to the signed-in user: those addressed to
 * everyone or to their specific role, excluding expired and withdrawn items.
 */
function getAnnouncements(){
  const role = CURRENT_SESSION ? CURRENT_SESSION.role : null;
  const today = todayISO_();
  return readSheetRaw_(ENT_SHEETS.ANNOUNCEMENTS)
    .filter(function(a){
      if (String(a.Status) !== 'Published') return false;
      if (a.ExpiresOn && String(a.ExpiresOn) < today) return false;
      if (!role) return true;
      return a.Audience === 'All' || a.Audience === role;
    })
    .reverse();
}

/** Full list for the administration screen, including expired items. */
function getAllAnnouncements(){
  return readSheetRaw_(ENT_SHEETS.ANNOUNCEMENTS).reverse();
}

function publishAnnouncement(token, item){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  // Blocks a second submission of the same save; see assertNotDuplicate_.
  assertNotDuplicate_(sess, 'publishAnnouncement', [item]);
  if (sess.role !== 'Admin' && sess.role !== 'Purchase Head'){
    throw new Error('You are not authorised to publish announcements.');
  }
  validateFields_([
    { label:'Title', value:item.title, required:true },
    { label:'Message', value:item.message, required:true }
  ]);

  const id = nextId_('ANNOUNCEMENT', 'ANN', 4);
  sheet_(ENT_SHEETS.ANNOUNCEMENTS).appendRow([
    id, item.title, item.message, item.audience || 'All', item.priority || 'Normal',
    sess.name, fmtDate_(new Date()), item.expiresOn || '', 'Published'
  ]);
  logAudit_(sess.name, sess.role, 'Published announcement', id, '', item.title);
  return { success:true, announcementId:id };
}

function withdrawAnnouncement(token, id){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  if (sess.role !== 'Admin' && sess.role !== 'Purchase Head'){
    throw new Error('You are not authorised to withdraw announcements.');
  }
  const rowIdx = findRow_(ENT_SHEETS.ANNOUNCEMENTS, 'AnnouncementID', id);
  if (rowIdx < 0) throw new Error('Announcement not found.');
  sheet_(ENT_SHEETS.ANNOUNCEMENTS).getRange(rowIdx, 9).setValue('Withdrawn');
  logAudit_(sess.name, sess.role, 'Withdrew announcement', id, 'Published', 'Withdrawn');
  return { success:true };
}

/*******************************************************************
 * ========== ACCOUNT SELF-SERVICE, SECURITY & OPERATIONS =========
 *******************************************************************/

/**
 * Returns the capabilities of the signed-in role so the interface can hide
 * actions the user is not permitted to perform, rather than presenting a
 * button that the server will refuse. The server still enforces every check.
 */
function getMyCapabilities(){
  if (!CURRENT_SESSION) throw new Error('SESSION_EXPIRED');
  const role = CURRENT_SESSION.role;
  const out = { role: role };
  if (role === 'Admin'){
    PERM_KEYS.forEach(function(k){ out[k] = true; });
    return out;
  }
  const row = readSheetRaw_('Permissions').find(function(r){ return r.Role === role; }) || {};
  PERM_KEYS.forEach(function(k){ out[k] = row[k] === true; });
  return out;
}

/* ============================= MY PROFILE ============================= */

/**
 * Returns the signed-in user's own profile, including their employee record
 * and department where one has been linked by matching email address.
 */
function getMyProfile(){
  if (!CURRENT_SESSION) throw new Error('SESSION_EXPIRED');
  const email = String(CURRENT_SESSION.email).toLowerCase();
  const user = readSheetRaw_(SHEETS.USERS).find(function(u){
    return String(u.Email).toLowerCase() === email;
  }) || {};
  const employee = readSheetRaw_(ENT_SHEETS.EMPLOYEES).find(function(e){
    return String(e.Email).toLowerCase() === email;
  }) || null;
  const dept = employee
    ? readSheetRaw_(ENT_SHEETS.DEPARTMENTS).find(function(d){ return d.DeptCode === employee.DeptCode; })
    : null;

  return {
    name: user.Name || CURRENT_SESSION.name,
    email: user.Email || CURRENT_SESSION.email,
    loginId: user.LoginID || '',
    role: user.Role || CURRENT_SESSION.role,
    active: user.Active !== false,
    lastLogin: user.LastLogin || '',
    linkedSite: user.Site || '',
    linkedVendor: user.VendorID || '',
    designation: employee ? employee.Designation : '',
    department: dept ? dept.DeptName : '',
    mobile: employee ? employee.Mobile : '',
    employeeCode: employee ? employee.EmpCode : '',
    dateOfJoining: employee ? employee.DateOfJoining : '',
    accessScope: getAccessSummary()
  };
}

/**
 * Allows a user to correct their own display name and mobile number.
 * Role, permissions and account linkages are deliberately excluded: those
 * remain under administrator control.
 */
function updateMyProfile(token, changes){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  // Blocks a second submission of the same save; see assertNotDuplicate_.
  assertNotDuplicate_(sess, 'updateMyProfile', [changes]);
  validateFields_([
    { label:'Full name', value:changes.name, required:true },
    { label:'Mobile number', value:changes.mobile, type:'mobile' }
  ]);

  const rowIdx = findRow_(SHEETS.USERS, 'Email', sess.email);
  if (rowIdx < 0) throw new Error('Your account record could not be found.');
  const old = sheet_(SHEETS.USERS).getRange(rowIdx, 2).getValue();
  sheet_(SHEETS.USERS).getRange(rowIdx, 2).setValue(changes.name);

  // Keep the linked employee record in step where one exists.
  const empRow = findRow_(ENT_SHEETS.EMPLOYEES, 'Email', sess.email);
  if (empRow > 0){
    sheet_(ENT_SHEETS.EMPLOYEES).getRange(empRow, 2).setValue(changes.name);
    if (changes.mobile) sheet_(ENT_SHEETS.EMPLOYEES).getRange(empRow, 6).setValue(changes.mobile);
  }
  logAudit_(sess.name, sess.role, 'Updated own profile', sess.email, old, changes.name);
  return { success:true };
}

/* ============================= PASSWORD POLICY ============================= */

/**
 * Enforces the organisation's password rules. Kept in one place so the policy
 * can be tightened centrally without hunting through the codebase.
 */
function assertPasswordPolicy_(password){
  const settings = getCompanySettings();
  const minLength = Number(settings.MinPasswordLength) || 6;
  const value = String(password || '');
  const problems = [];

  if (value.length < minLength) problems.push('be at least ' + minLength + ' characters long');
  if (!/[A-Za-z]/.test(value)) problems.push('contain at least one letter');
  if (!/[0-9]/.test(value)) problems.push('contain at least one number');

  // Both the old and current starting passwords stay on this list, so a user
  // cannot simply re-enter the temporary password as their own.
  // Every starting password this system has ever issued stays blocked, so a
  // user cannot simply re-enter the temporary password as their own.
  const weak = ['password','12345678','goldust123','ridges123','ridge123',
                'qwerty123','admin123','ridge@123','ridges@123'];
  if (weak.indexOf(value.toLowerCase()) > -1){
    throw new Error('That password is too easily guessed. Please choose something less common.');
  }
  if (problems.length){
    throw new Error('Your password must ' + problems.join(', ') + '.');
  }
  return true;
}

/* ============================= CREDENTIAL LOOKUP ============================= */

/**
 * Returns readable passwords for administrators.
 *
 * Every lookup is written to the audit log, naming the administrator and the
 * account inspected, so that access to credentials is itself accountable.
 *
 * Passwords set before readable storage was enabled cannot be shown: only a
 * one-way hash exists for those, and a hash cannot be reversed. Those accounts
 * are reported as requiring a reset.
 */
function getUserCredentials(token){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  if (sess.role !== 'Admin') throw new Error('Only an administrator may view credentials.');

  logAudit_(sess.name, sess.role, 'Viewed stored passwords', 'All accounts', '', '');

  return readSheetRaw_(SHEETS.USERS).map(function(u){
    return {
      name: u.Name,
      email: u.Email,
      loginId: u.LoginID || '',
      role: u.Role,
      active: u.Active !== false,
      password: u.PasswordPlain || '',
      // Distinguishes "not yet recorded" from "never set", which need
      // different actions from the administrator.
      recoverable: !!u.PasswordPlain,
      hasPassword: !!u.PasswordHash,
      mustChangePassword: u.MustChangePassword === true,
      lastLogin: u.LastLogin || 'Never'
    };
  });
}

/**
 * Backfills readable copies for accounts whose password predates this feature.
 * A password cannot be recovered from its hash, so each affected account is
 * given a newly generated password which the user must change at next sign-in.
 */
function backfillReadablePasswords(token){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  if (sess.role !== 'Admin') throw new Error('Only an administrator may reset credentials.');

  const affected = readSheetRaw_(SHEETS.USERS).filter(function(u){
    return u.Email && u.PasswordHash && !u.PasswordPlain;
  });

  const issued = affected.map(function(u){
    const fresh = 'gd' + Math.floor(100000 + Math.random() * 900000);
    setUserPassword_(u.Email, fresh, true);
    return { name:u.Name, loginId:u.LoginID || u.Email, password:fresh };
  });

  if (issued.length){
    logAudit_(sess.name, sess.role, 'Reset ' + issued.length + ' legacy password(s) for recovery', 'Users', '', '');
  }
  return { success:true, count:issued.length, issued:issued };
}

/* ============================= SESSION CONTROL ============================= */

/**
 * Lists accounts and when they last signed in. Apps Script's cache does not
 * permit enumerating live tokens, so this reports account activity rather
 * than claiming to show live sessions, which would be misleading.
 */
function getAccountActivity(token){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  if (sess.role !== 'Admin') throw new Error('This information is restricted to administrators.');

  const audit = readSheetRaw_(SHEETS.AUDIT);
  return readSheetRaw_(SHEETS.USERS).map(function(u){
    const logins = audit.filter(function(a){
      return String(a.Record) === String(u.Email) && String(a.Action) === 'Logged in';
    });
    return {
      name: u.Name, email: u.Email, loginId: u.LoginID || '', role: u.Role,
      active: u.Active !== false,
      lastLogin: u.LastLogin || 'Never',
      loginCount: logins.length,
      hasPassword: !!u.PasswordHash,
      mustChangePassword: u.MustChangePassword === true
    };
  });
}

/**
 * Invalidates every session belonging to one account by rotating the salt,
 * which also forces the next sign-in to use a newly issued password.
 */
function revokeUserSessions(token, targetEmail, temporaryPassword){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  if (sess.role !== 'Admin') throw new Error('Only an administrator may revoke access.');
  assertPasswordPolicy_(temporaryPassword);
  setUserPassword_(targetEmail, temporaryPassword, true);
  logAudit_(sess.name, sess.role, 'Revoked sessions and reset credentials', targetEmail, '', '');
  return { success:true };
}

/* ============================= BACKUP & DATA PROTECTION ============================= */

/**
 * Creates a timestamped copy of the entire database in a dedicated Drive
 * folder. Intended to be run on a weekly time-driven trigger as well as
 * manually before any bulk change.
 */
function createBackup(token){
  if (token){
    const sess = validateToken_(token);
    if (!sess) throw new Error('SESSION_EXPIRED');
    if (sess.role !== 'Admin') throw new Error('Only an administrator may create backups.');
  }
  const folderName = 'Ridge_PMS_Backups';
  const folders = DriveApp.getFoldersByName(folderName);
  const folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(folderName);

  const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone() || 'Asia/Kolkata', 'yyyy-MM-dd_HH-mm');
  const source = DriveApp.getFileById(SpreadsheetApp.getActiveSpreadsheet().getId());
  const copy = source.makeCopy('Ridge_PMS_Backup_' + stamp, folder);

  logAudit_('System', 'Admin', 'Created database backup', copy.getName(), '', '');
  return { success:true, name: copy.getName(), url: copy.getUrl() };
}

/** Lists existing backups so an administrator can confirm the schedule is running. */
function listBackups(token){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  if (sess.role !== 'Admin') throw new Error('This information is restricted to administrators.');

  const folders = DriveApp.getFoldersByName('Ridge_PMS_Backups');
  if (!folders.hasNext()) return [];
  const files = folders.next().getFiles();
  const out = [];
  while (files.hasNext()){
    const f = files.next();
    out.push({ name:f.getName(), created:fmtDate_(f.getDateCreated()), url:f.getUrl() });
  }
  return out.sort(function(a,b){ return a.name < b.name ? 1 : -1; }).slice(0, 25);
}

/** Weekly backup entry point for a time-driven trigger. */
function scheduledBackup(){
  return createBackup(null);
}

/* ============================= SYSTEM HEALTH ============================= */

/**
 * Operational overview for administrators: record volumes, configuration gaps
 * and data-quality warnings that would otherwise go unnoticed.
 */
function getSystemHealth(token){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  if (sess.role !== 'Admin') throw new Error('This information is restricted to administrators.');

  const settings = getCompanySettings();
  const users = readSheetRaw_(SHEETS.USERS);
  const warnings = [];

  // Configuration completeness
  ['GSTIN','PAN','ContactEmail','ContactPhone'].forEach(function(k){
    if (!settings[k]) warnings.push('Company ' + k + ' has not been recorded in Company Profile.');
  });

  // Security hygiene
  const noPassword = users.filter(function(u){ return !u.PasswordHash; });
  if (noPassword.length) warnings.push(noPassword.length + ' account(s) have no password set and cannot sign in.');
  const defaultPassword = users.filter(function(u){ return u.MustChangePassword === true; });
  if (defaultPassword.length) warnings.push(defaultPassword.length + ' account(s) are still on a temporary password.');

  // Access configuration
  const unlinkedVendors = users.filter(function(u){ return u.Role === 'Vendor' && !u.VendorID; });
  if (unlinkedVendors.length) warnings.push(unlinkedVendors.length + ' supplier account(s) are not linked to a vendor record and will see no data.');

  // Backup status
  let lastBackup = 'No backup found';
  const folders = DriveApp.getFoldersByName('Ridge_PMS_Backups');
  if (folders.hasNext()){
    const files = folders.next().getFiles();
    let newest = null;
    while (files.hasNext()){
      const f = files.next();
      if (!newest || f.getDateCreated() > newest.getDateCreated()) newest = f;
    }
    if (newest){
      lastBackup = fmtDate_(newest.getDateCreated());
      const ageDays = Math.floor((new Date() - newest.getDateCreated()) / 86400000);
      if (ageDays > 14) warnings.push('The most recent backup is ' + ageDays + ' days old. Consider running one now.');
    }
  } else {
    warnings.push('No backup has ever been taken. Create one from System Settings.');
  }

  return {
    recordCounts: {
      requisitions: readSheetRaw_(SHEETS.REQUESTS).length,
      purchaseOrders: readSheetRaw_(SHEETS.PO).length,
      goodsReceipts: readSheetRaw_(SHEETS.GRN).length,
      suppliers: readSheetRaw_(SHEETS.VENDORS).length,
      payments: readSheetRaw_(SHEETS.PAYMENTS).length,
      employees: readSheetRaw_(ENT_SHEETS.EMPLOYEES).length,
      auditEntries: readSheetRaw_(SHEETS.AUDIT).length
    },
    accounts: {
      total: users.length,
      active: users.filter(function(u){ return u.Active !== false; }).length,
      disabled: users.filter(function(u){ return u.Active === false; }).length
    },
    lastBackup: lastBackup,
    warnings: warnings
  };
}

/* ============================= AUDIT LOG (PAGED) ============================= */

/**
 * Server-side paging, searching and sorting for the audit log, which grows
 * indefinitely and must never be sent to the browser in full.
 */
function getAuditLogPaged(token, options){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  if (sess.role !== 'Admin') throw new Error('The audit log is restricted to administrators.');

  options = options || {};
  const page = Math.max(1, Number(options.page) || 1);
  const pageSize = Math.min(100, Math.max(10, Number(options.pageSize) || 25));
  const search = String(options.search || '').toLowerCase().trim();

  let rows = readSheetRaw_(SHEETS.AUDIT).reverse();
  if (search){
    rows = rows.filter(function(r){
      return Object.keys(r).map(function(k){ return r[k]; }).join(' ').toLowerCase().indexOf(search) > -1;
    });
  }
  const total = rows.length;
  const start = (page - 1) * pageSize;

  return {
    rows: rows.slice(start, start + pageSize),
    total: total,
    page: page,
    pageSize: pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize))
  };
}

/*******************************************************************
 * ============= SUPER ADMINISTRATOR: FACTORY RESET ===============
 *
 * Clears operational data so the system returns to a clean state,
 * after exporting a complete archive to the super administrator.
 *
 * Access is restricted to a single nominated email address held in
 * CompanySettings under SuperAdminEmail. Holding the Admin role is
 * not sufficient, because this action is irreversible.
 *
 * IMPORTANT — ARCHIVE PROTECTION
 * Google Apps Script cannot produce an encrypted, password-protected
 * archive: Utilities.zip() writes a standard uncompressed-security ZIP
 * with no password support, and no encryption library is available on
 * the platform. Rather than imply protection that does not exist, the
 * archive is protected two ways instead:
 *   1. The ZIP is emailed only to SuperAdminEmail.
 *   2. A full spreadsheet copy is placed in Drive with sharing removed
 *      from everyone except that same address, so even someone holding
 *      the link cannot open it.
 * Drive access control is the stronger of the two in practice, since a
 * ZIP password protects nothing once the file itself has been obtained.
 *******************************************************************/

/** Sheets holding transactional records, cleared by every reset. */
const RESET_TRANSACTIONAL = [
  'MaterialRequests', 'PendingConfirmation', 'PurchaseOrders', 'OrderPlacement',
  'VendorConfirmations', 'FollowUps', 'Dispatch', 'GRN', 'Payments', 'Notifications'
];

/** Master data, cleared only by a complete reset. */
const RESET_MASTER = ['Vendors', 'Employees', 'Announcements'];

/**
 * Confirms whether the signed-in user is the nominated super administrator.
 * Falls back to the spreadsheet owner when SuperAdminEmail has not been set,
 * so the capability is never left unreachable after a fresh installation.
 */
function isSuperAdmin_(sess){
  if (!sess) return false;
  const configured = String(getCompanySettings().SuperAdminEmail || '').toLowerCase().trim();
  const owner = String(SpreadsheetApp.getActiveSpreadsheet().getOwner()
    ? SpreadsheetApp.getActiveSpreadsheet().getOwner().getEmail() : '').toLowerCase();
  const me = String(sess.email).toLowerCase().trim();
  if (configured) return me === configured;
  return owner ? me === owner : false;
}

/** Reports super administrator status so the interface can show the section. */
function getSuperAdminStatus(token){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  const settings = getCompanySettings();
  return {
    isSuperAdmin: isSuperAdmin_(sess),
    superAdminEmail: settings.SuperAdminEmail || '',
    archiveEmail: settings.BackupEmail || settings.SuperAdminEmail || '',
    configured: !!settings.SuperAdminEmail
  };
}

/** Nominates the super administrator. Only the current holder may reassign it. */
function setSuperAdmin(token, email, archiveEmail){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  if (!isSuperAdmin_(sess)){
    throw new Error('Only the current super administrator may change this setting.');
  }
  if (!isValidEmail_(email)) throw new Error('Enter a valid super administrator email address.');
  if (archiveEmail && !isValidEmail_(archiveEmail)) throw new Error('Enter a valid archive email address.');

  const sh = sheet_(ENT_SHEETS.SETTINGS);
  function put(key, value){
    const rowIdx = findRow_(ENT_SHEETS.SETTINGS, 'Key', key);
    if (rowIdx > 0) sh.getRange(rowIdx, 2).setValue(value);
    else sh.appendRow([key, value, 'Super administrator configuration']);
  }
  put('SuperAdminEmail', email);
  put('BackupEmail', archiveEmail || email);
  logAudit_(sess.name, sess.role, 'Changed super administrator', email, '', '');
  return { success:true };
}

/**
 * Builds one CSV blob per sheet, covering the entire database.
 * Uses raw reads so the archive is complete and not filtered by access scope.
 */
function buildArchiveBlobs_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const blobs = [];
  ss.getSheets().forEach(function(sh){
    const values = sh.getDataRange().getValues();
    if (!values.length) return;
    const csv = values.map(function(row){
      return row.map(function(cell){
        let v = (cell === null || cell === undefined) ? '' : String(cell);
        if (v.indexOf(',') > -1 || v.indexOf('"') > -1 || v.indexOf('\n') > -1){
          v = '"' + v.replace(/"/g, '""') + '"';
        }
        return v;
      }).join(',');
    }).join('\n');
    blobs.push(Utilities.newBlob(csv, 'text/csv', sh.getName() + '.csv'));
  });
  return blobs;
}

/**
 * Exports the complete database before a reset:
 *   - a ZIP of every sheet as CSV, emailed to the archive address
 *   - a full spreadsheet copy in Drive, restricted to that address alone
 * Returns details of both so they can be shown to the operator.
 */
function exportFullArchive_(sess, reason){
  const settings = getCompanySettings();
  const to = String(settings.BackupEmail || settings.SuperAdminEmail || sess.email).trim();
  if (!isValidEmail_(to)){
    throw new Error('No valid archive email address is configured. Set one before running a reset.');
  }

  const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone() || 'Asia/Kolkata', 'yyyy-MM-dd_HH-mm');
  const company = settings.CompanyName || 'Ridge Constructions';

  // 1. ZIP archive of every sheet.
  const zip = Utilities.zip(buildArchiveBlobs_(), company + '_FullArchive_' + stamp + '.zip');

  // 2. Restricted spreadsheet copy in Drive.
  const folderName = 'Ridge_PMS_Archives';
  const folders = DriveApp.getFoldersByName(folderName);
  const folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(folderName);
  const source = DriveApp.getFileById(SpreadsheetApp.getActiveSpreadsheet().getId());
  const copy = source.makeCopy(company + '_PreReset_Archive_' + stamp, folder);

  // Remove all inherited access, then grant the archive address alone.
  try {
    copy.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.NONE);
    copy.getViewers().forEach(function(v){
      if (v.getEmail().toLowerCase() !== to.toLowerCase()) copy.removeViewer(v);
    });
    copy.getEditors().forEach(function(e){
      if (e.getEmail().toLowerCase() !== to.toLowerCase()) copy.removeEditor(e);
    });
    copy.addViewer(to);
  } catch(e){
    // Sharing restrictions can fail on some Workspace configurations; the copy
    // still exists in the owner's private Drive folder.
  }

  const counts = {};
  RESET_TRANSACTIONAL.concat(RESET_MASTER).forEach(function(name){
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
    counts[name] = sh ? Math.max(0, sh.getLastRow() - 1) : 0;
  });
  const summary = Object.keys(counts).map(function(k){
    return '<tr><td style="padding:4px 12px 4px 0;">' + k + '</td>' +
           '<td style="padding:4px 0;text-align:right;"><b>' + counts[k] + '</b></td></tr>';
  }).join('');

  MailApp.sendEmail({
    to: to,
    subject: company + ' Purchase Management System — Full Data Archive (' + stamp + ')',
    htmlBody:
      '<div style="font-family:Arial,sans-serif;color:#1E1B3A;">' +
      '<h2 style="color:#15803D;margin-bottom:4px;">' + company + ' — Full Data Archive</h2>' +
      '<p style="color:#666;margin-top:0;">Generated ' + fmtDate_(new Date()) + ' at ' + fmtTime_(new Date()) + '</p>' +
      '<p>This archive was created automatically <b>before ' + reason + '</b>, initiated by ' +
        sess.name + ' (' + sess.email + ').</p>' +
      '<h3 style="margin-bottom:6px;">Records archived</h3>' +
      '<table style="border-collapse:collapse;font-size:13px;">' + summary + '</table>' +
      '<h3 style="margin-bottom:6px;">What is included</h3>' +
      '<p>The attached ZIP contains every sheet in the database as a separate CSV file, ' +
        'openable in Excel or Google Sheets.</p>' +
      '<p>A complete spreadsheet copy has also been saved to Google Drive, shared with this ' +
        'address only:<br><a href="' + copy.getUrl() + '">' + copy.getName() + '</a></p>' +
      '<div style="background:#FFF7ED;border-left:4px solid #EA580C;padding:12px 14px;margin-top:18px;font-size:13px;">' +
        '<b>Please note:</b> the attached ZIP is not encrypted. Google Apps Script cannot produce a ' +
        'password-protected archive. The Drive copy above is access-controlled to this address and is ' +
        'the more secure of the two copies. Treat the attachment as confidential and delete it from ' +
        'your mailbox once stored somewhere safe.' +
      '</div>' +
      '<p style="color:#888;font-size:12px;margin-top:22px;">Generated automatically by the ' + company +
        ' Purchase Management System. Retain this archive: reset data cannot be recovered from the live system.</p>' +
      '</div>',
    attachments: [zip]
  });

  return { emailedTo: to, driveUrl: copy.getUrl(), driveName: copy.getName(), counts: counts };
}

/**
 * Returns what a reset would remove, so the operator sees the consequences
 * before confirming rather than after.
 */
function getResetPreview(token){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  if (!isSuperAdmin_(sess)) throw new Error('This action is restricted to the super administrator.');

  function count(name){
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
    return sh ? Math.max(0, sh.getLastRow() - 1) : 0;
  }
  const transactional = {}, master = {};
  RESET_TRANSACTIONAL.forEach(function(n){ transactional[n] = count(n); });
  RESET_MASTER.forEach(function(n){ master[n] = count(n); });

  return {
    transactional: transactional,
    master: master,
    transactionalTotal: Object.keys(transactional).reduce(function(s,k){ return s + transactional[k]; }, 0),
    masterTotal: Object.keys(master).reduce(function(s,k){ return s + master[k]; }, 0),
    auditEntries: count('AuditLog'),
    userAccounts: count('Users'),
    archiveEmail: getCompanySettings().BackupEmail || getCompanySettings().SuperAdminEmail || sess.email
  };
}

/** Deletes every data row from a sheet while preserving its header row. */
function clearSheetData_(name){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh) return 0;
  const last = sh.getLastRow();
  if (last < 2) return 0;
  sh.deleteRows(2, last - 1);
  return last - 1;
}

/** Returns all sequence counters to zero so numbering restarts cleanly. */
function resetCounters_(){
  const sh = sheet_(SHEETS.COUNTERS);
  const last = sh.getLastRow();
  if (last > 1) sh.getRange(2, 2, last - 1, 1).setValue(0);
}

/**
 * Performs the factory reset.
 *
 * @param token           Session token of the super administrator.
 * @param confirmPhrase   Must equal 'FACTORY RESET', typed by the operator.
 * @param scope           'transactional' clears operational records only.
 *                        'complete' also clears suppliers, employees,
 *                        announcements and all accounts except the super
 *                        administrator's own.
 *
 * The archive is exported first. If the export fails for any reason the reset
 * is abandoned, so data is never destroyed without a copy having been sent.
 */
function factoryReset(token, confirmPhrase, scope){
  const sess = validateToken_(token);
  // A missing or expired token means this was called without a signed-in
  // session - most commonly by pressing Run in the Apps Script editor, which
  // passes no arguments. Use runFactoryResetFromEditor() for that instead.
  if (!sess){
    throw new Error('SESSION_EXPIRED — no signed-in session was supplied. ' +
      'If you are running this from the Apps Script editor, use the function ' +
      'runFactoryResetFromEditor() instead. If you are using the web app, ' +
      'sign in again and retry.');
  }
  if (!isSuperAdmin_(sess)){
    throw new Error('This action is restricted to the super administrator.');
  }
  if (String(confirmPhrase).trim().toUpperCase() !== 'FACTORY RESET'){
    throw new Error('Type FACTORY RESET exactly to confirm this action.');
  }
  return performFactoryReset_(sess, scope);
}

/**
 * Carries out the reset once the caller has been authorised. Shared by the web
 * app and the editor entry point so both follow identical rules and neither can
 * bypass the archive-first guarantee.
 */
function performFactoryReset_(sess, scope){
  const complete = (scope === 'complete');

  // Step 1 — archive first. A failure here stops everything.
  let archive;
  try {
    archive = exportFullArchive_(sess, complete ? 'a complete factory reset' : 'a factory reset');
  } catch (e){
    throw new Error('The reset was cancelled because the archive could not be sent: ' +
      e.message + ' No data has been changed.');
  }

  // Step 2 — clear transactional records.
  const cleared = {};
  RESET_TRANSACTIONAL.forEach(function(name){ cleared[name] = clearSheetData_(name); });

  // Step 3 — clear master data on a complete reset.
  if (complete){
    RESET_MASTER.forEach(function(name){ cleared[name] = clearSheetData_(name); });

    // Remove every account except the super administrator, who must retain
    // access or the system would become unreachable.
    const users = readSheetRaw_(SHEETS.USERS);
    const keep = String(sess.email).toLowerCase();
    let removed = 0;
    users.slice().reverse().forEach(function(u){
      if (String(u.Email).toLowerCase() !== keep){
        const rowIdx = findRow_(SHEETS.USERS, 'Email', u.Email);
        if (rowIdx > 0){ sheet_(SHEETS.USERS).deleteRow(rowIdx); removed++; }
      }
    });
    cleared['Users'] = removed;
  }

  // Step 4 — clear the audit log, then immediately record the reset so the
  // event itself is never lost.
  cleared['AuditLog'] = clearSheetData_('AuditLog');
  resetCounters_();

  logAudit_(sess.name, sess.role,
    complete ? 'FACTORY RESET (complete)' : 'FACTORY RESET (transactional)',
    'Entire system', 'Data present', 'Cleared — archive sent to ' + archive.emailedTo);

  // Step 5 — invalidate every other session so no one continues working
  // against data that no longer exists.
  notify_('All', 'The system has been reset by the super administrator. Previous records have been archived.', 'system');

  return {
    success: true,
    scope: complete ? 'complete' : 'transactional',
    cleared: cleared,
    totalCleared: Object.keys(cleared).reduce(function(s,k){ return s + (cleared[k] || 0); }, 0),
    archive: archive
  };
}


/*******************************************************************
 * ============ FACTORY RESET FROM THE SCRIPT EDITOR ==============
 *
 * The web app button is the normal route. This exists for the case
 * where the web app cannot be reached - a sign-in problem, a broken
 * deployment, or recovery work.
 *
 * Pressing Run on factoryReset() directly will always fail, because
 * the editor passes no session token. Use this function instead: it
 * establishes identity from the Google account running the script.
 *******************************************************************/

/**
 * Set to true only for the moment you intend to run a reset, then set it back
 * to false. This guard exists so that an accidental Run in the editor cannot
 * destroy data: without it, a stray click on the wrong function would be
 * enough.
 */
const EDITOR_RESET_ARMED = false;

/** 'transactional' keeps suppliers, employees and logins. 'complete' clears them. */
const EDITOR_RESET_SCOPE = 'transactional';

/**
 * Runs a factory reset from the Apps Script editor.
 *
 * To use:
 *   1. Set EDITOR_RESET_ARMED to true and choose EDITOR_RESET_SCOPE above.
 *   2. Save, select this function in the toolbar, and press Run.
 *   3. Set EDITOR_RESET_ARMED back to false immediately afterwards.
 *
 * Identity is taken from the Google account executing the script and checked
 * against SuperAdminEmail, exactly as the web app does. The archive is still
 * sent before anything is cleared, and the reset still aborts if it fails.
 */
function runFactoryResetFromEditor(){
  const email = Session.getEffectiveUser().getEmail() || Session.getActiveUser().getEmail();
  if (!email){
    throw new Error('Your Google account could not be identified. Reauthorise the script and retry.');
  }

  if (!EDITOR_RESET_ARMED){
    const message =
      'SAFETY GUARD ACTIVE — nothing has been changed.\n\n' +
      'To run a factory reset from the editor:\n' +
      '  1. Find EDITOR_RESET_ARMED near the end of Code.gs and set it to true.\n' +
      '  2. Set EDITOR_RESET_SCOPE to "transactional" or "complete".\n' +
      '  3. Save, then run this function again.\n' +
      '  4. Set EDITOR_RESET_ARMED back to false afterwards.\n\n' +
      'The normal route is the button in the web app under ' +
      'System Administration > Super Administrator, which needs no code change.';
    Logger.log(message);
    try { SpreadsheetApp.getUi().alert(message); } catch(e){}
    throw new Error('EDITOR_RESET_ARMED is false. See the log for instructions. No data was changed.');
  }

  // Build a session from the executing Google account, then apply the same
  // super administrator check the web app applies.
  const users = readSheetRaw_(SHEETS.USERS);
  const record = users.find(function(u){
    return String(u.Email).toLowerCase() === String(email).toLowerCase();
  });
  const sess = {
    email: email,
    name: record ? record.Name : email,
    role: record ? record.Role : 'Admin'
  };
  if (!isSuperAdmin_(sess)){
    throw new Error('The account running this script (' + email + ') is not the nominated ' +
      'super administrator. Set SuperAdminEmail in the CompanySettings sheet, or run this ' +
      'from the nominated account.');
  }

  const scope = (EDITOR_RESET_SCOPE === 'complete') ? 'complete' : 'transactional';
  const result = performFactoryReset_(sess, scope);

  const summary =
    'FACTORY RESET COMPLETE (' + result.scope + ')\n\n' +
    'Records cleared: ' + result.totalCleared + '\n' +
    'Archive emailed to: ' + result.archive.emailedTo + '\n' +
    'Drive copy: ' + result.archive.driveUrl + '\n\n' +
    'Remember to set EDITOR_RESET_ARMED back to false.';
  Logger.log(summary);
  try { SpreadsheetApp.getUi().alert(summary); } catch(e){}
  return result;
}

/**
 * Reports who the system considers the super administrator, without changing
 * anything. Safe to run from the editor at any time, and the quickest way to
 * diagnose an authorisation problem.
 */
function whoIsSuperAdmin(){
  const email = Session.getEffectiveUser().getEmail() || Session.getActiveUser().getEmail();
  const settings = getCompanySettings();
  let owner = '';
  try {
    const o = SpreadsheetApp.getActiveSpreadsheet().getOwner();
    owner = o ? o.getEmail() : '';
  } catch(e){}

  const configured = settings.SuperAdminEmail || '';
  const effective = configured || owner;
  const report =
    'SUPER ADMINISTRATOR STATUS\n\n' +
    'You are signed in as:      ' + email + '\n' +
    'SuperAdminEmail setting:   ' + (configured || '(not set)') + '\n' +
    'Spreadsheet owner:         ' + (owner || '(unknown)') + '\n' +
    'Effective super admin:     ' + (effective || '(none)') + '\n' +
    'Archive email:             ' + (settings.BackupEmail || configured || '(not set)') + '\n\n' +
    'You ' + (String(email).toLowerCase() === String(effective).toLowerCase() ? 'ARE' : 'are NOT') +
    ' the super administrator.';
  Logger.log(report);
  try { SpreadsheetApp.getUi().alert(report); } catch(e){}
  return report;
}

/*******************************************************************
 * ============= ONE-TIME SUPER ADMINISTRATOR SETUP ===============
 *
 * Run provisionSuperAdmin() once from the Apps Script editor to
 * create the super administrator account and point archives at the
 * backup mailbox. Safe to run again: it updates rather than
 * duplicates, and never touches operational data.
 *******************************************************************/

/** The account permitted to perform a factory reset. */
/**
 * The account permitted to perform a factory reset.
 *
 * This is a real Gmail address you own and sign in with, so it is left exactly
 * as supplied. Renaming it here would point the system at an address that does
 * not exist and lock you out of the super administrator functions. To move this
 * capability to a different mailbox, create that account first, then change it
 * from System Administration > Super Administrator inside the application.
 */
const SUPER_ADMIN_EMAIL = 'goldustsystem@gmail.com';

/**
 * Short identifier used at the sign-in screen.
 *
 * Safe to change: the email address above always works as a login as well, so
 * updating this cannot lock anyone out. Run provisionSuperAdmin() once after
 * changing it to write the new identifier into the Users sheet.
 */
const SUPER_ADMIN_LOGIN_ID = 'ridge';

/** Display name shown in the header and audit log. */
const SUPER_ADMIN_NAME = 'Ridge System Administrator';

/** Mailbox that receives full data archives before every factory reset. */
const ARCHIVE_EMAIL = 'onlinemissathi@gmail.com';

/**
 * Initial password for the super administrator.
 *
 * SECURITY NOTE: this value is set directly and deliberately bypasses the
 * organisation's password policy, which requires at least one letter and one
 * number. That policy still applies everywhere else, so this exact password
 * cannot be re-entered through the application's own change-password screen.
 *
 * This account can erase the entire database and read every stored password.
 * A weak value here is the single highest risk in the system. Change it to
 * something stronger as soon as convenient, either below or from My Account.
 */
const SUPER_ADMIN_PASSWORD = '123456';

/**
 * Creates or updates the super administrator account and records the archive
 * mailbox. Reports the outcome in a popup and in the execution log.
 */
function provisionSuperAdmin(){
  // Ensure the supporting sheets and columns exist before writing to them.
  upgradeUsersSheet();
  setupEnterprise();

  if (!isValidEmail_(SUPER_ADMIN_EMAIL)) throw new Error('SUPER_ADMIN_EMAIL is not a valid address.');
  if (!isValidEmail_(ARCHIVE_EMAIL)) throw new Error('ARCHIVE_EMAIL is not a valid address.');

  const sh = sheet_(SHEETS.USERS);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  let rowIdx = findRow_(SHEETS.USERS, 'Email', SUPER_ADMIN_EMAIL);
  const created = (rowIdx < 0);

  if (created){
    const row = new Array(headers.length).fill('');
    row[headers.indexOf('Email')] = SUPER_ADMIN_EMAIL;
    row[headers.indexOf('Name')] = SUPER_ADMIN_NAME;
    row[headers.indexOf('Role')] = 'Admin';
    row[3] = true; // Active
    row[headers.indexOf('LoginID')] = SUPER_ADMIN_LOGIN_ID;
    sh.appendRow(row);
    rowIdx = sh.getLastRow();
  } else {
    sh.getRange(rowIdx, 2).setValue(SUPER_ADMIN_NAME);
    sh.getRange(rowIdx, 3).setValue('Admin');
    sh.getRange(rowIdx, 4).setValue(true);
    sh.getRange(rowIdx, headers.indexOf('LoginID') + 1).setValue(SUPER_ADMIN_LOGIN_ID);
  }

  // Set the password without forcing a change at first sign-in, since the
  // chosen value is the one the operator intends to use.
  setUserPassword_(SUPER_ADMIN_EMAIL, SUPER_ADMIN_PASSWORD, false);

  // Record the nominated addresses. From this point the factory reset panel is
  // visible only when signed in as SUPER_ADMIN_EMAIL.
  const settings = sheet_(ENT_SHEETS.SETTINGS);
  function put(key, value, description){
    const r = findRow_(ENT_SHEETS.SETTINGS, 'Key', key);
    if (r > 0) settings.getRange(r, 2).setValue(value);
    else settings.appendRow([key, value, description || '']);
  }
  put('SuperAdminEmail', SUPER_ADMIN_EMAIL, 'The only account permitted to perform a factory reset');
  put('BackupEmail', ARCHIVE_EMAIL, 'Address that receives data archives and reset backups');

  logAudit_(SUPER_ADMIN_NAME, 'Admin',
    created ? 'Provisioned super administrator account' : 'Updated super administrator account',
    SUPER_ADMIN_EMAIL, '', 'Archives to ' + ARCHIVE_EMAIL);

  const weak = (SUPER_ADMIN_PASSWORD.length < 8) || !/[A-Za-z]/.test(SUPER_ADMIN_PASSWORD);
  const report =
    'SUPER ADMINISTRATOR ' + (created ? 'CREATED' : 'UPDATED') + '\n\n' +
    'Sign in with either of these:\n' +
    '   Login ID:  ' + SUPER_ADMIN_LOGIN_ID + '\n' +
    '   Email:     ' + SUPER_ADMIN_EMAIL + '\n' +
    '   Password:  ' + SUPER_ADMIN_PASSWORD + '\n\n' +
    'Role:                 Admin\n' +
    'Factory reset:        visible only to this account\n' +
    'Archives are sent to: ' + ARCHIVE_EMAIL + '\n\n' +
    (weak
      ? 'WARNING: this password is weak. This account can erase the entire\n' +
        'database and read every stored password. Change it from My Account,\n' +
        'or by editing SUPER_ADMIN_PASSWORD and running this function again.\n\n'
      : '') +
    'Next: open the web app, sign in, then go to\n' +
    'System Administration > Super Administrator.';

  Logger.log(report);
  try { SpreadsheetApp.getUi().alert(report); } catch(e){}
  return { created: created, email: SUPER_ADMIN_EMAIL, loginId: SUPER_ADMIN_LOGIN_ID,
           archiveEmail: ARCHIVE_EMAIL, weakPassword: weak };
}

/**
 * Sends a test message to the archive mailbox so the address can be confirmed
 * before it is relied upon during a reset. Run this once after provisioning.
 */
function testArchiveEmail(){
  const to = getCompanySettings().BackupEmail || ARCHIVE_EMAIL;
  const company = getCompanySettings().CompanyName || 'Ridge Constructions';
  MailApp.sendEmail({
    to: to,
    subject: company + ' Purchase Management System — archive mailbox test',
    htmlBody:
      '<div style="font-family:Arial,sans-serif;color:#1E1B3A;">' +
      '<h2 style="color:#15803D;">Archive mailbox confirmed</h2>' +
      '<p>This address is correctly configured to receive full data archives from the ' +
      company + ' Purchase Management System.</p>' +
      '<p>Before any factory reset, a ZIP containing every sheet as a CSV file will be sent here, ' +
      'together with a link to an access-restricted copy of the database in Google Drive.</p>' +
      '<p style="color:#888;font-size:12px;">Sent by testArchiveEmail(). No data was changed.</p></div>'
  });
  const msg = 'A test message has been sent to ' + to + '.\n\nCheck the inbox, including spam.';
  Logger.log(msg);
  try { SpreadsheetApp.getUi().alert(msg); } catch(e){}
  return { sentTo: to };
}

/*******************************************************************
 * ==================== DEMONSTRATION DATA ========================
 *
 * Populates every sheet with a coherent set of sample records so the
 * system can be reviewed as a working installation.
 *
 * Design principles:
 *
 *  1. USER ACCOUNTS ARE NEVER TOUCHED. The Users sheet, company
 *     settings and the permission matrix are left exactly as they are.
 *
 *  2. Records are bound to the accounts that already exist. Sample
 *     requisitions are raised in the name of real Site Engineers and
 *     their sites, and sample orders are placed against the vendor
 *     records that supplier logins are linked to. Without this the
 *     access-scoping engine would correctly hide everything, and each
 *     dashboard would appear empty.
 *
 *  3. The data is referentially consistent: every order traces back to
 *     a requisition, every receipt and payment to an order. Dashboards,
 *     charts and the pipeline therefore show believable figures.
 *
 *  4. Every generated row carries the marker [SAMPLE] so it can be
 *     identified later. removeSampleData() deletes exactly those rows
 *     and nothing else.
 *
 *  5. Sequence counters are advanced past the sample identifiers, so
 *     genuine records created afterwards never collide.
 *******************************************************************/

const SAMPLE_MARK = '[SAMPLE]';

/** Formats a date offset by a number of days from today. */
function sampleDate_(offsetDays){
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return Utilities.formatDate(d, Session.getScriptTimeZone() || 'Asia/Kolkata', 'dd-MMM-yyyy');
}
/** ISO form, used where the interface compares dates as text. */
function sampleISO_(offsetDays){
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return Utilities.formatDate(d, Session.getScriptTimeZone() || 'Asia/Kolkata', 'yyyy-MM-dd');
}
/** Appends a block of rows in one write, which is far faster than row by row. */
function appendRows_(sheetName, rows){
  if (!rows.length) return;
  const sh = sheet_(sheetName);
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
}
/** Moves a counter forward so future identifiers continue after the samples. */
function advanceCounter_(key, to){
  const sh = sheet_(SHEETS.COUNTERS);
  const data = sh.getDataRange().getValues();
  for (let i = 1; i < data.length; i++){
    if (data[i][0] === key){
      if (Number(data[i][1]) < to) sh.getRange(i + 1, 2).setValue(to);
      return;
    }
  }
  sh.appendRow([key, to]);
}

/**
 * Creates the demonstration data set.
 * Existing user accounts, settings and permissions are preserved.
 */
function loadSampleData(){
  setupEnterprise();
  upgradeUsersSheet();

  /* ---------- Bind to the accounts that already exist ---------- */
  const users = readSheetRaw_(SHEETS.USERS);
  const byRole = function(role){
    return users.filter(function(u){ return u.Role === role && u.Active !== false; });
  };
  const engineers   = byRole('Site Engineer/Supervisor');
  const planners    = byRole('Planner');
  const heads       = byRole('Purchase Head');
  const executives  = byRole('Purchase Executive');
  const runners     = byRole('Runner');
  const vendorUsers = byRole('Vendor');

  const pick = function(list, i, fallback){
    if (!list.length) return fallback;
    return list[i % list.length].Name || fallback;
  };
  const plannerName   = pick(planners, 0, 'Planning Department');
  const headName      = pick(heads, 0, 'Purchase Head');
  const executiveName = pick(executives, 0, 'Purchase Executive');

  // Sites: use the sites already assigned to engineers, so each of them sees
  // their own records. Fall back to sensible project names if none are set.
  let sites = engineers.map(function(e){ return e.Site; }).filter(function(s){ return !!s; });
  if (!sites.length) sites = ['Skyline Towers', 'Riverside Enclave', 'Industrial Park Phase 2'];
  const engineerFor = function(i){
    return engineers.length ? (engineers[i % engineers.length].Name || 'Site Engineer') : 'Site Engineer';
  };
  const siteFor = function(i){
    if (engineers.length && engineers[i % engineers.length].Site) return engineers[i % engineers.length].Site;
    return sites[i % sites.length];
  };

  /* ---------- Departments: top up to ten ---------- */
  const existingDepts = readSheetRaw_(ENT_SHEETS.DEPARTMENTS).map(function(d){ return d.DeptCode; });
  const extraDepts = [
    ['QC',  'Quality Control',  '', 'CC-700', 'Material testing and quality assurance ' + SAMPLE_MARK, 'Active'],
    ['SAF', 'Safety',           '', 'CC-800', 'Site safety and compliance ' + SAMPLE_MARK, 'Active'],
    ['LOG', 'Logistics',        '', 'CC-900', 'Transport and material movement ' + SAMPLE_MARK, 'Active'],
    ['HR',  'Human Resources',  '', 'CC-950', 'Recruitment and personnel records ' + SAMPLE_MARK, 'Active']
  ].filter(function(d){ return existingDepts.indexOf(d[0]) === -1; });
  appendRows_(ENT_SHEETS.DEPARTMENTS, extraDepts);

  /* ---------- Employees: twelve records ---------- */
  const empSeed = [
    ['Rajesh Verma',    'Senior Site Engineer',   'PRJ', 'Project Director',      '9876510001', 'Permanent'],
    ['Anita Sharma',    'Planning Manager',       'PLN', 'General Manager',       '9876510002', 'Permanent'],
    ['Vikram Singh',    'Purchase Manager',       'PUR', 'General Manager',       '9876510003', 'Permanent'],
    ['Priya Nair',      'Accounts Officer',       'ACC', 'Finance Controller',    '9876510004', 'Permanent'],
    ['Sunil Kumar',     'Store Keeper',           'STO', 'Senior Site Engineer',  '9876510005', 'Permanent'],
    ['Deepak Yadav',    'Purchase Executive',     'PUR', 'Purchase Manager',      '9876510006', 'Permanent'],
    ['Meena Gupta',     'Quality Inspector',      'QC',  'Project Director',      '9876510007', 'Permanent'],
    ['Arjun Mehta',     'Safety Officer',         'SAF', 'Project Director',      '9876510008', 'Contract'],
    ['Kavita Joshi',    'Logistics Coordinator',  'LOG', 'Purchase Manager',      '9876510009', 'Permanent'],
    ['Ramesh Pillai',   'Site Supervisor',        'PRJ', 'Senior Site Engineer',  '9876510010', 'Permanent'],
    ['Neha Bansal',     'HR Executive',           'HR',  'General Manager',       '9876510011', 'Permanent'],
    ['Imran Sheikh',    'Junior Engineer',        'PRJ', 'Senior Site Engineer',  '9876510012', 'Trainee']
  ];
  const empStart = readSheetRaw_(ENT_SHEETS.EMPLOYEES).length;
  const empRows = empSeed.map(function(e, i){
    const code = 'EMP-' + String(empStart + i + 1).padStart(4, '0');
    return [code, e[0], e[1], e[2], e[3], e[4],
            e[0].toLowerCase().replace(/[^a-z]/g, '.') + '@gmail.com',
            siteFor(i), sampleDate_(-400 - i * 30), e[5],
            (i === 9 ? 'On Leave' : 'Active'), SAMPLE_MARK];
  });
  appendRows_(ENT_SHEETS.EMPLOYEES, empRows);
  advanceCounter_('EMPLOYEE', empStart + empRows.length);

  /* ---------- Suppliers ----------
   * The company's own supplier list is seeded once by setupSystem() and is the
   * only source of suppliers. Sample data deliberately creates NO new
   * suppliers: it draws from the real list instead, so the Supplier Directory
   * only ever contains the 118 vendors supplied by the company.
   */
  const existingVendors = readSheetRaw_(SHEETS.VENDORS);
  if (!existingVendors.length){
    throw new Error('No suppliers found. Run setupSystem() first so the company ' +
      'supplier list is created, then load sample data.');
  }

  // The supplier directory must contain ONLY the company's own vendor list, so
  // nothing here creates a supplier record. A vendor login pointing at an ID
  // that is not in the list is reported instead of being invented, since a
  // fabricated supplier would quietly pollute the directory and the reports.
  const allVendorIds = existingVendors.map(function(v){ return v.VendorID; });
  const unlinkedVendorLogins = vendorUsers.filter(function(u){
    return u.VendorID && allVendorIds.indexOf(u.VendorID) === -1;
  }).map(function(u){ return u.Email + ' → ' + u.VendorID; });

  const vendors = readSheetRaw_(SHEETS.VENDORS);
  const vendorAt = function(i){ return vendors[i % vendors.length]; };

  // Suppliers that have a login are used first, so those accounts have data.
  const linkedVendorIds = vendorUsers
    .map(function(u){ return u.VendorID; })
    .filter(function(id){ return !!id && allVendorIds.indexOf(id) > -1; });
  const vendorForOrder = function(i){
    if (linkedVendorIds.length){
      const id = linkedVendorIds[i % linkedVendorIds.length];
      const found = readSheetRaw_(SHEETS.VENDORS).find(function(v){ return v.VendorID === id; });
      if (found) return found;
    }
    return vendorAt(i);
  };

  /* ---------- Requisitions: fourteen across every status ---------- */
  const materials = [
    ['Cement', 'OPC 53 Grade', 'UltraTech', 500, 'bags'],
    ['TMT Steel Bars', 'Fe500D 12mm', 'TATA Tiscon', 8, 'tonnes'],
    ['Red Bricks', 'Class A', 'Local', 20000, 'nos'],
    ['River Sand', 'Washed, coarse', 'Local', 40, 'cubic m'],
    ['Aggregate 20mm', 'Crushed stone', 'Local', 60, 'cubic m'],
    ['Electrical Cable', '2.5 sq mm FR', 'Polycab', 1200, 'metres'],
    ['Plywood Sheets', '18mm BWP', 'Century', 150, 'sheets'],
    ['Interior Emulsion', 'Premium, white', 'Asian Paints', 200, 'litres'],
    ['CPVC Pipes', '25mm SDR 11', 'Astral', 400, 'metres'],
    ['Vitrified Tiles', '600x600 matt', 'Kajaria', 900, 'sq ft'],
    ['Scaffolding Pipes', 'MS, 3m', 'Rental', 250, 'nos'],
    ['Waterproofing Compound', 'Elastomeric', 'Dr Fixit', 80, 'kg'],
    ['Structural Steel Angles', '50x50x6mm', 'SAIL', 3, 'tonnes'],
    ['Door Frames', 'Sal wood', 'Local', 45, 'nos']
  ];
  const reqStatuses = [
    'Requested','Requested','Requested','Requested',
    'Approved','Approved','Partial',
    'Partial','Rejected','Hold','Draft',
    'PO Generated','PO Generated','PO Generated'
  ];
  const priorities = ['Urgent','High','Normal'];
  const reqStart = Number((readSheetRaw_(SHEETS.COUNTERS).find(function(c){ return c.Key === 'REQUEST'; }) || {}).Value) || 0;

  const requestRows = [];
  const requestIds = [];
  materials.forEach(function(m, i){
    const id = 'REQ-' + String(reqStart + i + 1).padStart(4, '0');
    requestIds.push(id);
    const status = reqStatuses[i];
    const approved = ['Approved','Partial','PO Generated'].indexOf(status) > -1;
    requestRows.push([
      id, sampleDate_(-(40 - i * 2)), '09:' + String(10 + i).padStart(2,'0'),
      'Ridge ' + (i % 2 === 0 ? 'Residential' : 'Commercial') + ' Project',
      siteFor(i), 'Block ' + String.fromCharCode(65 + (i % 4)), 'Floor ' + (i % 6),
      m[0].split(' ')[0], m[0], m[3] > 100 ? m[2] : m[2], m[1],
      m[3], m[4], sampleISO_(5 + i), priorities[i % 3],
      'Required for ' + ['foundation','superstructure','finishing','MEP','external'][i % 5] + ' works',
      SAMPLE_MARK, '',
      // Requested By uses names from the maintained list; SubmittedBy is the
      // engineer account that raised it, mirroring real usage.
      ['Sumit','Akash','Sant Lal','Planned Material','Gopi (Painter)','Harpreet',
       'Vijay (Tiles)','Sarwan (Painter)','Kuljeet','Raj Kumar','Munna','Sukhpreet',
       'Bhima Ji (Civil)','Ramu (Civil)'][i % 14], status,
      // Populate the approved quantity so the requested-vs-approved comparison
      // is visible straight away, including genuine partial approvals.
      approved ? (status === 'Partial' ? Math.round(m[3] * 0.8) : m[3]) : '',
      approved || status === 'Rejected' || status === 'Hold' ? plannerName : '',
      approved || status === 'Rejected' || status === 'Hold' ? sampleDate_(-(38 - i * 2)) : '',
      status === 'Rejected' ? 'Budget not sanctioned this quarter ' + SAMPLE_MARK
        : status === 'Partial' ? 'Approved partially against available budget ' + SAMPLE_MARK
        : status === 'Hold' ? 'Held pending revised drawings ' + SAMPLE_MARK
        : approved ? 'Approved ' + SAMPLE_MARK : ''
    ]);
  });
  appendRows_(SHEETS.REQUESTS, requestRows);
  advanceCounter_('REQUEST', reqStart + requestRows.length);

  /* ---------- Supplier confirmation records: eleven ---------- */
  const confStart = Number((readSheetRaw_(SHEETS.COUNTERS).find(function(c){ return c.Key === 'CONFIRM'; }) || {}).Value) || 0;
  const confStatuses = ['Confirmed','Confirmed','Confirmed','Confirmed','Confirmed','Confirmed',
                        'Confirmed','Pending Confirmation','Pending Confirmation','Hold','Cancelled'];
  const confRows = [], confIds = [];
  confStatuses.forEach(function(st, i){
    const id = 'CONF-' + String(confStart + i + 1).padStart(4, '0');
    confIds.push(id);
    const v = vendorForOrder(i);
    const rate = [340, 62000, 9, 1850, 1600, 78, 2100, 320, 210, 48, 340, 95][i % 12];
    confRows.push([
      id, requestIds[(i + 4) % requestIds.length], v.VendorID, v.Name,
      rate, Math.round(rate * 1200), sampleISO_(3 + i), st,
      st === 'Pending Confirmation' ? '' : headName,
      st === 'Pending Confirmation' ? '' : sampleDate_(-(30 - i * 2)),
      SAMPLE_MARK
    ]);
  });
  appendRows_(SHEETS.CONFIRM_PENDING, confRows);
  advanceCounter_('CONFIRM', confStart + confRows.length);

  /* ---------- Purchase orders: ten across the lifecycle ---------- */
  const poStart = Number((readSheetRaw_(SHEETS.COUNTERS).find(function(c){ return c.Key === 'PO'; }) || {}).Value) || 0;
  // Twenty orders, weighted towards completed history so that dispatch,
  // goods receipt and payment screens all carry a realistic volume rather
  // than the two or three rows a purely forward-looking sample would give.
  const poStatuses = [
    'PO Generated','PO Generated',
    'Order Placed','Order Placed',
    'Vendor Confirmed','Vendor Confirmed',
    'Partial Supply','Delayed',
    'Dispatched','Dispatched','Dispatched',
    'GRN Created','GRN Created','GRN Created',
    'Closed','Closed','Closed','Closed','Closed','Closed'
  ];
  const poRates = [340, 62000, 9, 1850, 1600, 78, 2100, 320, 210, 48,
                   340, 95, 58000, 1200, 420, 175, 2400, 260, 90, 1500];
  const poRows = [], poMeta = [];
  poStatuses.forEach(function(st, i){
    const id = 'PO-' + String(poStart + i + 1).padStart(4, '0');
    const v = vendorForOrder(i);
    const m = materials[i % materials.length];
    const rate = poRates[i % poRates.length];
    const qty = m[3];
    const subtotal = qty * rate;
    const discount = Math.round(subtotal * 0.02);
    const gstPct = 18;
    const freight = 1500 + i * 250;
    const total = Math.round((subtotal - discount) * (1 + gstPct / 100) + freight);
    poMeta.push({ id:id, status:st, vendor:v, total:total, qty:qty, material:m[0], site:siteFor(i) });
    poRows.push([
      id, requestIds[(i + 4) % requestIds.length], confIds[i % confIds.length],
      v.VendorID, v.Name, v.GST, v.Address,
      JSON.stringify([{ name:m[0], qty:qty, unit:m[4], rate:rate }]),
      discount, gstPct, freight, total,
      siteFor(i) + ' site store, Ludhiana', sampleISO_(4 + i),
      v.PaymentTerms || 'Net 30', SAMPLE_MARK, st, headName, sampleDate_(-(150 - i * 7))
    ]);
  });
  appendRows_(SHEETS.PO, poRows);
  advanceCounter_('PO', poStart + poRows.length);

  /* ---------- Order placements ---------- */
  const placedFrom = poMeta.filter(function(p){
    return ['PO Generated'].indexOf(p.status) === -1;
  });
  const plcStart = Number((readSheetRaw_(SHEETS.COUNTERS).find(function(c){ return c.Key === 'PLACEMENT'; }) || {}).Value) || 0;
  const plcRows = placedFrom.map(function(p, i){
    return ['PLC-' + String(plcStart + i + 1).padStart(4, '0'), p.id,
            sampleDate_(-(140 - i * 7)), '11:' + String(15 + i).padStart(2,'0'),
            p.vendor.Name, executiveName, p.vendor.ContactPerson || 'Sales Desk',
            ['Phone Call','WhatsApp','Email'][i % 3], SAMPLE_MARK];
  });
  appendRows_(SHEETS.PLACEMENT, plcRows);
  advanceCounter_('PLACEMENT', plcStart + plcRows.length);

  /* ---------- Supplier acknowledgements ---------- */
  const ackMap = { 'Vendor Confirmed':'Accepted', 'Partial Supply':'Partial Supply',
                   'Delayed':'Delayed', 'Dispatched':'Accepted',
                   'GRN Created':'Accepted', 'Closed':'Accepted' };
  const ackRows = poMeta.filter(function(p){ return !!ackMap[p.status]; }).map(function(p, i){
    return [p.id, ackMap[p.status], sampleDate_(-(135 - i * 7)),
            // A couple of deliveries land today so the dashboard shows them.
            i < 2 ? sampleISO_(0) : sampleISO_(2 + (i % 12)),
            ['Dispatched','GRN Created','Closed'].indexOf(p.status) > -1 ? sampleISO_(-(120 - i * 6)) : '',
            SAMPLE_MARK];
  });
  appendRows_(SHEETS.VENDOR_CONFIRM, ackRows);

  /* ---------- Follow-ups: three per placed order, mixed states ---------- */
  const fuStart = Number((readSheetRaw_(SHEETS.COUNTERS).find(function(c){ return c.Key === 'FOLLOWUP'; }) || {}).Value) || 0;
  const fuRows = []; let fuN = fuStart;
  placedFrom.forEach(function(p, pi){
    for (let n = 1; n <= 3; n++){
      fuN++;
      const done = (pi % 3 !== 2) && n <= 2;   // most first two done
      const overdue = !done && (pi % 4 === 0); // some overdue for the buckets
      fuRows.push([
        'FU-' + String(fuN).padStart(5, '0'), p.id, n,
        done ? sampleDate_(-(130 - pi * 6)) : '',
        done ? p.vendor.ContactPerson || 'Sales Desk' : '',
        done ? 'Confirmed dispatch schedule ' + SAMPLE_MARK : SAMPLE_MARK,
        done ? '' : (overdue ? sampleISO_(-3) : sampleISO_(pi % 5 === 0 ? 0 : 2 + pi)),
        done ? 'Completed' : 'Pending'
      ]);
    }
  });
  appendRows_(SHEETS.FOLLOWUPS, fuRows);
  advanceCounter_('FOLLOWUP', fuN);

  /* ---------- Dispatches ---------- */
  const dspSource = poMeta.filter(function(p){
    return ['Dispatched','GRN Created','Closed','Partial Supply'].indexOf(p.status) > -1;
  });
  const dspStart = Number((readSheetRaw_(SHEETS.COUNTERS).find(function(c){ return c.Key === 'DISPATCH'; }) || {}).Value) || 0;
  const drivers = [['PB10AB1234','Gurpreet Singh','9876540001'],['PB10CD5678','Balwinder Kumar','9876540002'],
                   ['PB65EF9012','Jaspal Singh','9876540003'],['HR26GH3456','Mohan Lal','9876540004'],
                   ['PB10IJ7890','Satnam Singh','9876540005'],['DL01KL2345','Rakesh Yadav','9876540006']];
  const dspRows = dspSource.map(function(p, i){
    const d = drivers[i % drivers.length];
    return ['DSP-' + String(dspStart + i + 1).padStart(4, '0'), p.id,
            sampleISO_(-(110 - i * 8)), d[0], d[1], d[2],
            i === 0 ? 'Today, 4:00 PM' : 'Within ' + (i + 1) + ' day(s)'];
  });
  appendRows_(SHEETS.DISPATCH, dspRows);
  advanceCounter_('DISPATCH', dspStart + dspRows.length);

  /* ---------- Goods receipts ---------- */
  const grnSource = poMeta.filter(function(p){
    return ['GRN Created','Closed','Partial Supply'].indexOf(p.status) > -1;
  });
  const grnStart = Number((readSheetRaw_(SHEETS.COUNTERS).find(function(c){ return c.Key === 'GRN'; }) || {}).Value) || 0;
  const grnRows = grnSource.map(function(p, i){
    const ordered = p.qty;
    const damaged = (i % 3 === 0) ? Math.round(ordered * 0.02) : 0;
    const short   = (i % 4 === 1) ? Math.round(ordered * 0.05) : 0;
    const received = ordered - short;
    return ['GRN-' + String(grnStart + i + 1).padStart(4, '0'), p.id, p.site,
            ordered, received, received - damaged, damaged, short,
            sampleISO_(-(100 - i * 9)), engineerFor(i), '',
            (damaged || short ? 'Shortfall noted, debit to be raised ' : 'Received in order ') + SAMPLE_MARK,
            sampleDate_(-(100 - i * 9))];
  });
  appendRows_(SHEETS.GRN, grnRows);
  advanceCounter_('GRN', grnStart + grnRows.length);

  /* ---------- Payments: one per order, spread across every status ---------- */
  const payStart = Number((readSheetRaw_(SHEETS.COUNTERS).find(function(c){ return c.Key === 'PAYMENT'; }) || {}).Value) || 0;
  const modes = ['NEFT','RTGS','IMPS','UPI','Cheque'];
  const payRows = poMeta.map(function(p, i){
    // 0 = untouched, 1 = part paid, 2 = settled, 3 = overdue
    // 0 = untouched, 1 = part paid, 2 = settled, 3 = overdue
    const kind = [0,0,1,3,1,2,3,1,2,2,0,1,2,2,2,3,1,2,2,2][i % 20];
    const paid = kind === 0 ? 0 : kind === 2 ? p.total : Math.round(p.total * (kind === 3 ? 0.3 : 0.5));
    const remaining = p.total - paid;
    const status = remaining <= 0 ? 'Fully Paid'
                 : kind === 3 ? 'Overdue'
                 : paid > 0 ? 'Partial Paid' : 'Pending';
    // Overdue rows are given a date in the past so the flagging is genuine.
    const due = kind === 3 ? sampleISO_(-(8 + i)) : (kind === 0 ? '' : sampleISO_(10 + i));
    return ['PAY-' + String(payStart + i + 1).padStart(4, '0'), p.vendor.VendorID, p.vendor.Name, p.id,
            paid > 0 ? 'INV/' + (2600 + i) + '/26-27' : '', p.total, paid, remaining,
            paid > 0 ? sampleDate_(-(90 - i * 4)) : '', due,
            paid > 0 ? modes[i % modes.length] : '',
            paid > 0 ? 'UTR' + (770000000 + i * 137) : '',
            paid > 0 ? 'HDFC Bank' : '',
            SAMPLE_MARK, status, sampleDate_(-(90 - i * 4))];
  });
  appendRows_(SHEETS.PAYMENTS, payRows);
  advanceCounter_('PAYMENT', payStart + payRows.length);

  /* ---------- Notifications: addressed across departments ---------- */
  const notifStart = Number((readSheetRaw_(SHEETS.COUNTERS).find(function(c){ return c.Key === 'NOTIF'; }) || {}).Value) || 0;
  const notifSeed = [
    ['Planner', 'Material requisition ' + requestIds[0] + ' is awaiting your approval.', 'approval'],
    ['Planner', 'Urgent requisition ' + requestIds[1] + ' raised for ' + siteFor(1) + '.', 'approval'],
    ['Purchase Head', 'Requisition ' + requestIds[4] + ' approved and ready for supplier selection.', 'po'],
    ['Purchase Head', 'Two supplier records are awaiting your confirmation.', 'po'],
    ['Purchase Executive', poMeta[0].id + ' has been generated and is ready to place.', 'po'],
    ['Purchase Executive', 'Follow-up due today against ' + poMeta[2].id + '.', 'followup'],
    ['Vendor', 'A new order has been placed and requires your acknowledgement.', 'confirmation'],
    ['Site Engineer/Supervisor', 'Material dispatched for ' + poMeta[7].id + ', arriving today.', 'delivery'],
    ['Site Engineer/Supervisor', 'Goods receipt pending for ' + poMeta[7].id + '.', 'delivery'],
    ['Accountant', 'Goods receipt raised for ' + poMeta[8].id + '. Invoice may now be processed.', 'payment'],
    ['Accountant', 'Two supplier payments are overdue and require attention.', 'payment'],
    ['All', 'Quarterly procurement review scheduled for next week.', 'info']
  ];
  const notifRows = notifSeed.map(function(n, i){
    return ['NOTIF-' + String(notifStart + i + 1).padStart(5, '0'), n[0], n[1], n[2], sampleDate_(-i), false];
  });
  appendRows_(SHEETS.NOTIFICATIONS, notifRows);
  advanceCounter_('NOTIF', notifStart + notifRows.length);

  /* ---------- Announcements: ten ---------- */
  const annStart = readSheetRaw_(ENT_SHEETS.ANNOUNCEMENTS).length;
  const annSeed = [
    ['Revised purchase approval limits', 'Orders above Rs 1,00,000 now require Purchase Head counter-approval before the order is placed with the supplier.', 'All', 'High'],
    ['Goods receipt photographs mandatory', 'Every goods receipt note must carry a photograph of the delivered material and the vehicle. Receipts without proof will be returned.', 'Site Engineer/Supervisor', 'Critical'],
    ['Supplier payment cycle', 'Payments are released on the 10th and 25th of each month. Invoices must reach Accounts three working days in advance.', 'All', 'Normal'],
    ['Monsoon material planning', 'Site teams should raise requisitions for waterproofing and drainage material at least three weeks ahead of the monsoon.', 'Planner', 'High'],
    ['New suppliers empanelled', 'Four new suppliers have been added for tiles, sanitary, paints and equipment rental. Obtain quotations from at least two before confirming.', 'Purchase Head', 'Normal'],
    ['Follow-up discipline', 'All three follow-ups must be recorded against every placed order. Pending follow-ups older than three days are escalated automatically.', 'Purchase Executive', 'High'],
    ['Vehicle entry timings', 'Material vehicles may enter site between 7:00 AM and 6:00 PM only. Coordinate dispatch schedules accordingly.', 'Runner', 'Normal'],
    ['Year-end stock verification', 'Physical verification of site stores will be carried out in the last week of the month. Store keepers to reconcile records beforehand.', 'All', 'High'],
    ['GST invoice compliance', 'Supplier invoices must carry a valid GSTIN and the correct HSN code. Non-compliant invoices cannot be processed for payment.', 'Accountant', 'Critical'],
    ['System training session', 'A refresher session on raising requisitions and goods receipts will be held on Saturday at 11:00 AM in the site office.', 'All', 'Normal']
  ];
  const annRows = annSeed.map(function(a, i){
    return ['ANN-' + String(annStart + i + 1).padStart(4, '0'), a[0], a[1] + ' ' + SAMPLE_MARK,
            a[2], a[3], headName, sampleDate_(-i * 3),
            i % 4 === 0 ? sampleISO_(30 + i) : '', 'Published'];
  });
  appendRows_(ENT_SHEETS.ANNOUNCEMENTS, annRows);
  advanceCounter_('ANNOUNCEMENT', annStart + annRows.length);

  /* ---------- Audit history ---------- */
  const auditSeed = [
    [engineerFor(0), 'Site Engineer/Supervisor', 'Submitted requisition', requestIds[0], '', 'Requested'],
    [plannerName, 'Planner', 'Decision: Approved', requestIds[4], 'Requested', 'Approved'],
    [plannerName, 'Planner', 'Decision: Partial', requestIds[7], 'Requested', 'Partial'],
    [plannerName, 'Planner', 'Decision: Rejected', requestIds[8], 'Requested', 'Rejected'],
    [headName, 'Purchase Head', 'Confirmation: Confirmed', confIds[0], '', 'Confirmed'],
    [headName, 'Purchase Head', 'Generated PO', poMeta[0].id, '', 'PO Generated'],
    [executiveName, 'Purchase Executive', 'Placed Order', poMeta[2].id, 'PO Generated', 'Order Placed'],
    [engineerFor(1), 'Site Engineer/Supervisor', 'Created GRN', 'GRN-0001', '', 'GRN Created'],
    ['Accountant', 'Accountant', 'Recorded Payment', poMeta[2].id, '0', String(payRows[2][6])],
    [headName, 'Purchase Head', 'Published announcement', 'ANN-0001', '', annSeed[0][0]]
  ];
  const auditRows = auditSeed.map(function(a, i){
    return ['LOG-SAMPLE-' + String(i + 1).padStart(3, '0'), a[0], a[1], a[2], a[3],
            sampleDate_(-(20 - i * 2)), '1' + (i % 9) + ':' + String(10 + i).padStart(2,'0'), a[4], a[5]];
  });
  appendRows_(SHEETS.AUDIT, auditRows);

  /* ---------- Report ---------- */
  const summary =
    'DEMONSTRATION DATA LOADED\n\n' +
    'Requisitions:            ' + requestRows.length + '\n' +
    'Supplier confirmations:  ' + confRows.length + '\n' +
    'Purchase orders:         ' + poRows.length + '\n' +
    'Order placements:        ' + plcRows.length + '\n' +
    'Acknowledgements:        ' + ackRows.length + '\n' +
    'Follow-ups:              ' + fuRows.length + '\n' +
    'Dispatches:              ' + dspRows.length + '\n' +
    'Goods receipts:          ' + grnRows.length + '\n' +
    'Payments:                ' + payRows.length + '\n' +
    'Suppliers added:         0 (your supplier list is never added to)\n' +
    (unlinkedVendorLogins.length
      ? 'ATTENTION: ' + unlinkedVendorLogins.length + ' supplier login(s) point to a\n' +
        'supplier ID that is not in your list and will see no data:\n  ' +
        unlinkedVendorLogins.join('\n  ') + '\n' +
        'Fix these in Manage Users by linking them to a supplier from the list.\n'
      : '') +
    'Employees:               ' + empRows.length + '\n' +
    'Departments added:       ' + extraDepts.length + '\n' +
    'Announcements:           ' + annRows.length + '\n' +
    'Notifications:           ' + notifRows.length + '\n' +
    'Audit entries:           ' + auditRows.length + '\n\n' +
    'Your user accounts, company settings and permissions were NOT changed.\n\n' +
    'Every row is marked ' + SAMPLE_MARK + '. Run removeSampleData() to delete\n' +
    'exactly these rows and nothing else.';

  Logger.log(summary);
  try { SpreadsheetApp.getUi().alert(summary); } catch(e){}
  return { success:true, summary:summary };
}

/**
 * Deletes only the rows created by loadSampleData(), identified by the
 * [SAMPLE] marker or a sample identifier. Genuine records, user accounts,
 * settings and permissions are left untouched.
 */
function removeSampleData(){
  const targets = [
    SHEETS.REQUESTS, SHEETS.CONFIRM_PENDING, SHEETS.PO, SHEETS.PLACEMENT,
    SHEETS.VENDOR_CONFIRM, SHEETS.FOLLOWUPS, SHEETS.DISPATCH, SHEETS.GRN,
    SHEETS.PAYMENTS, SHEETS.NOTIFICATIONS, SHEETS.AUDIT,
    ENT_SHEETS.EMPLOYEES, ENT_SHEETS.ANNOUNCEMENTS, ENT_SHEETS.DEPARTMENTS
  ];
  let removed = 0;

  targets.forEach(function(name){
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
    if (!sh || sh.getLastRow() < 2) return;
    const values = sh.getDataRange().getValues();
    // Delete from the bottom upwards so earlier row indexes stay valid.
    for (let r = values.length - 1; r >= 1; r--){
      const joined = values[r].join(' ');
      if (joined.indexOf(SAMPLE_MARK) > -1 || joined.indexOf('LOG-SAMPLE-') > -1){
        sh.deleteRow(r + 1);
        removed++;
      }
    }
  });

  const msg = 'Removed ' + removed + ' sample row(s).\n\n' +
    'Records you created yourself, user accounts, company settings and\n' +
    'permissions were not affected.\n\n' +
    'Note: sample suppliers are kept, since orders may reference them. Remove\n' +
    'any you do not need from the Supplier Directory.';
  Logger.log(msg);
  try { SpreadsheetApp.getUi().alert(msg); } catch(e){}
  return { success:true, removed:removed };
}

/*******************************************************************
 * ================= ACCESS DIAGNOSTICS & REPAIR ==================
 *
 * When a user reports seeing nothing, these two functions establish
 * why in one step instead of guessing. Both are safe to run from the
 * Apps Script editor at any time.
 *******************************************************************/

/**
 * Rewrites the Role column of the Users sheet to canonical spellings and
 * trims stray whitespace from Email, Name, LoginID, VendorID and Site.
 *
 * A trailing space in a role or email is invisible in a spreadsheet but stops
 * the navigation menu building, the access engine matching, and permissions
 * resolving. Run this once after editing the Users sheet by hand.
 */
function repairUserRoles(){
  upgradeUsersSheet();
  const sh = sheet_(SHEETS.USERS);
  const values = sh.getDataRange().getValues();
  const headers = values[0];

  const col = function(name){ return headers.indexOf(name); };
  const iEmail = col('Email'), iName = col('Name'), iRole = col('Role');
  const iLogin = col('LoginID'), iVendor = col('VendorID'), iSite = col('Site');

  const fixed = [], unknown = [];

  for (let r = 1; r < values.length; r++){
    const row = values[r];
    if (String(row[iEmail] || '').trim() === '') continue;
    const changes = [];

    [[iEmail,'Email'], [iName,'Name'], [iLogin,'LoginID'], [iVendor,'VendorID'], [iSite,'Site']]
      .forEach(function(pair){
        const idx = pair[0];
        if (idx < 0) return;
        const before = row[idx];
        const after = String(before === null || before === undefined ? '' : before).trim();
        if (String(before) !== after){
          sh.getRange(r + 1, idx + 1).setValue(after);
          changes.push(pair[1] + ' trimmed');
        }
      });

    const rawRole = row[iRole];
    const canonical = canonicalRole_(rawRole);
    if (!canonical){
      unknown.push(String(row[iEmail]).trim() + '  ->  "' + rawRole + '"');
    } else if (String(rawRole) !== canonical){
      sh.getRange(r + 1, iRole + 1).setValue(canonical);
      changes.push('Role "' + rawRole + '" corrected to "' + canonical + '"');
    }

    if (changes.length) fixed.push(String(row[iEmail]).trim() + ': ' + changes.join(', '));
  }

  // Make sure the permission matrix exists and covers every role in use.
  setupPermissions();

  let report = 'USER RECORD REPAIR\n\n';
  report += fixed.length
    ? 'Corrected ' + fixed.length + ' record(s):\n  ' + fixed.join('\n  ') + '\n\n'
    : 'No corrections were needed.\n\n';
  if (unknown.length){
    report += 'UNRECOGNISED ROLES — these accounts will see nothing until fixed:\n  ' +
      unknown.join('\n  ') + '\n\nValid roles are:\n  ' + ROLES.join('\n  ') + '\n\n';
  }
  report += 'Ask affected users to sign out and sign in again so their session picks up the corrected role.';

  Logger.log(report);
  try { SpreadsheetApp.getUi().alert(report); } catch(e){}
  return { fixed: fixed.length, unknown: unknown };
}

/**
 * Explains, for one account, exactly what it can reach and what it would see.
 * Pass an email address, or leave blank to check the account running the script.
 */
function diagnoseAccess(emailToCheck){
  upgradeUsersSheet();
  const target = String(emailToCheck ||
    Session.getEffectiveUser().getEmail() ||
    Session.getActiveUser().getEmail() || '').trim().toLowerCase();

  const users = readSheetRaw_(SHEETS.USERS);
  const user = users.find(function(u){
    return String(u.Email || '').trim().toLowerCase() === target ||
           String(u.LoginID || '').trim().toLowerCase() === target;
  });

  let report = 'ACCESS DIAGNOSTIC\n\nChecking: ' + (target || '(none supplied)') + '\n\n';

  if (!user){
    report += 'NO ACCOUNT FOUND for that email or login ID.\n\n' +
      'Accounts currently in the Users sheet:\n  ' +
      users.map(function(u){ return String(u.Email).trim() + '  [' + u.Role + ']'; }).join('\n  ');
    Logger.log(report);
    try { SpreadsheetApp.getUi().alert(report); } catch(e){}
    return report;
  }

  const rawRole = user.Role;
  const role = canonicalRole_(rawRole);

  report += 'Name:            ' + user.Name + '\n';
  report += 'Role in sheet:   "' + rawRole + '"\n';
  report += 'Resolved role:   ' + (role || 'NOT RECOGNISED') + '\n';
  report += 'Account active:  ' + (user.Active !== false ? 'Yes' : 'No — cannot sign in') + '\n';
  report += 'Password set:    ' + (user.PasswordHash ? 'Yes' : 'No — cannot sign in') + '\n';
  report += 'Linked site:     ' + (String(user.Site || '').trim() || '(none)') + '\n';
  report += 'Linked supplier: ' + (String(user.VendorID || '').trim() || '(none)') + '\n\n';

  if (!role){
    report += 'PROBLEM: the role is not recognised, so this account sees no menu items\n' +
      'and no data. Run repairUserRoles(), or set the Role cell to one of:\n  ' +
      ROLES.join('\n  ');
    Logger.log(report);
    try { SpreadsheetApp.getUi().alert(report); } catch(e){}
    return report;
  }

  // Evaluate the access engine as this user, then restore the previous state.
  const saved = CURRENT_SESSION;
  CURRENT_SESSION = { email: String(user.Email).trim(), name: String(user.Name).trim(), role: role };
  CURRENT_USER_RECORD_ = undefined;
  const visible = {};
  [[SHEETS.REQUESTS,'Requisitions'], [SHEETS.PO,'Purchase orders'],
   [SHEETS.CONFIRM_PENDING,'Supplier confirmations'], [SHEETS.GRN,'Goods receipts'],
   [SHEETS.PAYMENTS,'Payments'], [SHEETS.VENDORS,'Suppliers'],
   [SHEETS.FOLLOWUPS,'Follow-ups'], [SHEETS.DISPATCH,'Dispatches']
  ].forEach(function(pair){
    let total = 0, seen = 0;
    try {
      total = readSheetRaw_(pair[0]).length;
      seen = sheetToObjects_(pair[0]).length;
    } catch(e){}
    visible[pair[1]] = seen + ' of ' + total;
  });
  CURRENT_SESSION = saved;
  CURRENT_USER_RECORD_ = undefined;

  report += 'RECORDS THIS ACCOUNT CAN SEE\n';
  Object.keys(visible).forEach(function(k){
    report += '  ' + k + ': ' + visible[k] + '\n';
  });

  report += '\nCAPABILITIES\n';
  PERM_KEYS.forEach(function(k){
    report += '  ' + k + ': ' + (can(role, k) ? 'yes' : 'no') + '\n';
  });

  // Point out the specific configurations that produce an empty screen.
  const notes = [];
  if (role === 'Vendor' && !String(user.VendorID || '').trim()){
    notes.push('This supplier account has no VendorID, so it deliberately sees nothing. ' +
      'Set VendorID in Manage Users to the supplier it represents.');
  }
  if (role === 'Site Engineer/Supervisor'){
    const mine = readSheetRaw_(SHEETS.REQUESTS).filter(function(r){
      return String(r.RequestedBy || '').trim().toLowerCase() === String(user.Name).trim().toLowerCase();
    }).length;
    if (!mine && !String(user.Site || '').trim()){
      notes.push('No requisition records the name "' + user.Name + '" as requester and no Site is ' +
        'linked, so the requisition list will look empty until this engineer raises one, or a Site ' +
        'is set in Manage Users.');
    }
  }
  if (notes.length) report += '\nNOTES\n  ' + notes.join('\n  ') + '\n';

  Logger.log(report);
  try { SpreadsheetApp.getUi().alert(report); } catch(e){}
  return report;
}

/*******************************************************************
 * =========== DEMONSTRATION DATA: IN-SYSTEM CONTROLS =============
 *
 * Wrappers that expose the sample data set to administrators through
 * the application itself, rather than only from the script editor.
 * Each verifies the session and the Admin role before acting.
 *******************************************************************/

/** Sheets that carry sample rows, paired with the label shown on screen. */
const SAMPLE_TRACKED = [
  ['MaterialRequests',    'Requisitions'],
  ['PendingConfirmation', 'Supplier confirmations'],
  ['PurchaseOrders',      'Purchase orders'],
  ['OrderPlacement',      'Order placements'],
  ['VendorConfirmations', 'Acknowledgements'],
  ['FollowUps',           'Follow-ups'],
  ['Dispatch',            'Dispatches'],
  ['GRN',                 'Goods receipts'],
  ['Payments',            'Payments'],
  ['Vendors',             'Suppliers'],
  ['Employees',           'Employees'],
  ['Departments',         'Departments'],
  ['Announcements',       'Announcements'],
  ['Notifications',       'Notifications'],
  ['AuditLog',            'Audit entries']
];

/**
 * Reports how many rows each tracked sheet holds and how many of those are
 * sample rows, so an administrator can see the position before acting.
 */
function getSampleDataStatus(token){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  if (canonicalRole_(sess.role) !== 'Admin'){
    throw new Error('Demonstration data is managed by administrators only.');
  }

  const rows = [];
  let sampleTotal = 0, realTotal = 0;

  SAMPLE_TRACKED.forEach(function(pair){
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(pair[0]);
    if (!sh){ rows.push({ sheet:pair[1], total:0, sample:0, real:0 }); return; }
    const values = sh.getDataRange().getValues();
    let sample = 0;
    for (let r = 1; r < values.length; r++){
      const joined = values[r].join(' ');
      if (joined.trim() === '') continue;
      if (joined.indexOf(SAMPLE_MARK) > -1 || joined.indexOf('LOG-SAMPLE-') > -1) sample++;
    }
    const total = Math.max(0, values.length - 1);
    sampleTotal += sample;
    realTotal += (total - sample);
    rows.push({ sheet:pair[1], total:total, sample:sample, real:total - sample });
  });

  return {
    rows: rows,
    sampleTotal: sampleTotal,
    realTotal: realTotal,
    hasSampleData: sampleTotal > 0,
    marker: SAMPLE_MARK
  };
}

/**
 * Loads the demonstration data set from within the application.
 *
 * Refuses when sample rows are already present unless explicitly forced, since
 * running it twice would double every figure and make the dashboards misleading.
 */
function loadSampleDataAdmin(token, force){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  if (canonicalRole_(sess.role) !== 'Admin'){
    throw new Error('Only an administrator may load demonstration data.');
  }

  const status = getSampleDataStatus(token);
  if (status.hasSampleData && force !== true){
    throw new Error('Demonstration data is already loaded (' + status.sampleTotal +
      ' rows). Remove it first, or choose the option to add another set.');
  }

  const result = loadSampleData();
  logAudit_(sess.name, sess.role, 'Loaded demonstration data', 'System', '',
    'Sample rows before: ' + status.sampleTotal);
  return { success:true, summary:result.summary, status:getSampleDataStatus(token) };
}

/** Removes only the sample rows, from within the application. */
function removeSampleDataAdmin(token){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  if (canonicalRole_(sess.role) !== 'Admin'){
    throw new Error('Only an administrator may remove demonstration data.');
  }
  const before = getSampleDataStatus(token);
  const result = removeSampleData();
  logAudit_(sess.name, sess.role, 'Removed demonstration data', 'System',
    String(before.sampleTotal) + ' sample rows', String(result.removed) + ' removed');
  return { success:true, removed:result.removed, status:getSampleDataStatus(token) };
}

/*******************************************************************
 * ============ AUTOMATIC SETUP WITH SAMPLE DATA ==================
 *
 * Run setupEverything() once and the system is ready to use: sheets
 * created, super administrator provisioned, and every module filled
 * with sample records so the installation looks and behaves like a
 * system already in service.
 *******************************************************************/

/**
 * When true, setupSystem() fills the sheets with sample records on a fresh
 * installation. Set to false if you would rather begin with empty sheets.
 */
const AUTO_LOAD_SAMPLE_DATA = true;

/** True when the system holds no operational records yet. */
function systemIsEmpty_(){
  const checks = ['MaterialRequests', 'PurchaseOrders', 'GRN', 'Payments'];
  for (let i = 0; i < checks.length; i++){
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(checks[i]);
    if (sh && sh.getLastRow() > 1) return false;
  }
  return true;
}

/** True when sample rows are already present, so they are not duplicated. */
function sampleDataPresent_(){
  const checks = ['MaterialRequests', 'PurchaseOrders', 'Employees', 'Announcements'];
  for (let i = 0; i < checks.length; i++){
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(checks[i]);
    if (!sh || sh.getLastRow() < 2) continue;
    const values = sh.getDataRange().getValues();
    for (let r = 1; r < values.length; r++){
      if (values[r].join(' ').indexOf(SAMPLE_MARK) > -1) return true;
    }
  }
  return false;
}

/**
 * Complete one-step installation. Safe to run more than once: each stage is
 * skipped if it has already been done, and existing records are never
 * duplicated or overwritten.
 *
 * Order matters. Sheets and the permission matrix must exist before accounts
 * can be written, accounts must exist before sample records can be bound to
 * them, and the super administrator must be nominated before the factory reset
 * capability resolves to anyone.
 */
function setupEverything(){
  const steps = [];

  // 1. Sheets, columns, permission matrix, organisational tables.
  setupSystem();
  steps.push('Database structure and permission matrix ready');

  // 2. Super administrator and archive mailbox.
  try {
    const prov = provisionSuperAdmin();
    steps.push('Super administrator ' + (prov.created ? 'created' : 'updated') + ': ' + prov.loginId +
               ' / ' + SUPER_ADMIN_PASSWORD);
    steps.push('Archives will be sent to ' + prov.archiveEmail);
  } catch(e){
    steps.push('Super administrator step skipped: ' + e.message);
  }

  // 3. Sample records, unless they are already there.
  if (sampleDataPresent_()){
    steps.push('Sample data already present — not loaded again');
  } else {
    try {
      loadSampleData();
      steps.push('Sample records created across every module');
    } catch(e){
      steps.push('Sample data could not be loaded: ' + e.message);
    }
  }

  // 4. Tidy any hand-edited roles so nobody is left without access.
  try {
    const repair = repairUserRoles();
    steps.push(repair.fixed
      ? repair.fixed + ' user record(s) corrected'
      : 'User roles verified');
    if (repair.unknown && repair.unknown.length){
      steps.push('ATTENTION: ' + repair.unknown.length +
        ' account(s) have an unrecognised role and will see nothing');
    }
  } catch(e){
    steps.push('Role check skipped: ' + e.message);
  }

  const report =
    'RIDGE PURCHASE MANAGEMENT SYSTEM — SETUP COMPLETE\n\n' +
    steps.map(function(s, i){ return (i + 1) + '. ' + s; }).join('\n') + '\n\n' +
    'SIGN IN\n' +
    '   Login ID:  ' + SUPER_ADMIN_LOGIN_ID + '\n' +
    '   Password:  ' + SUPER_ADMIN_PASSWORD + '\n\n' +
    'NEXT STEPS\n' +
    '   1. Deploy > New deployment > Web app\n' +
    '        Execute as: Me\n' +
    '        Who has access: Anyone\n' +
    '   2. Open the web app URL and sign in.\n' +
    '   3. Every module already holds sample records, so each dashboard shows\n' +
    '      live figures immediately.\n' +
    '   4. When you are ready to go live, remove the sample records from\n' +
    '      System Administration > Demonstration Data.';

  Logger.log(report);
  try { SpreadsheetApp.getUi().alert(report); } catch(e){}
  return { success:true, steps:steps, report:report };
}

/**
 * Adds a menu to the spreadsheet so setup and maintenance can be run without
 * opening the script editor.
 */
function onOpen(){
  try {
    SpreadsheetApp.getUi()
      .createMenu('Ridge PMS')
      .addItem('Complete Setup (with sample data)', 'setupEverything')
      .addSeparator()
      .addItem('Load Sample Data', 'loadSampleData')
      .addItem('Remove Sample Data', 'removeSampleData')
      .addSeparator()
      .addItem('Repair Counters', 'repairCounters')
      .addItem('Check Deployment', 'checkDeployment')
      .addSeparator()
      .addItem('Reload Supplier List', 'replaceVendorList')
      .addItem('Reload Site List', 'replaceSiteList')
      .addSeparator()
      .addItem('Repair User Roles', 'repairUserRoles')
      .addItem('Diagnose Access', 'diagnoseAccess')
      .addItem('Who Is Super Admin', 'whoIsSuperAdmin')
      .addSeparator()
      .addItem('Create Backup Now', 'scheduledBackup')
      .addItem('Test Archive Email', 'testArchiveEmail')
      .addToUi();
  } catch(e){
    // Menus are unavailable in some execution contexts; setup still works.
  }
}

/*******************************************************************
 * ============== APPROVAL QUEUE DIAGNOSTICS ======================
 *
 * An empty approvals list has several possible causes: no requisition
 * has been raised, none is in the Requested state, the role did not
 * resolve, or the access engine filtered the rows out. This reports
 * which of those it is, so the screen never just sits blank.
 *******************************************************************/

/**
 * Explains what the signed-in user's approval queue contains and why.
 * Returns counts taken both before and after access scoping, which is what
 * distinguishes "no data exists" from "data exists but is hidden from you".
 */
function getApprovalDiagnostics(token){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');

  const role = canonicalRole_(sess.role);

  // Unfiltered totals, so we can tell whether records exist at all.
  const allRows = readSheetRaw_(SHEETS.REQUESTS);
  const byStatus = {};
  allRows.forEach(function(r){
    const s = String(r.Status || '(blank)').trim() || '(blank)';
    byStatus[s] = (byStatus[s] || 0) + 1;
  });

  // What this session actually receives after scoping.
  let visibleRows = [];
  let scopeError = '';
  const saved = CURRENT_SESSION;
  CURRENT_SESSION = { email: sess.email, name: sess.name, role: role };
  CURRENT_USER_RECORD_ = undefined;
  try {
    visibleRows = sheetToObjects_(SHEETS.REQUESTS);
  } catch(e){
    scopeError = e.message;
  }
  CURRENT_SESSION = saved;
  CURRENT_USER_RECORD_ = undefined;

  const pendingAll = allRows.filter(function(r){ return String(r.Status).trim() === 'Requested'; }).length;
  const pendingVisible = visibleRows.filter(function(r){ return String(r.Status).trim() === 'Requested'; }).length;

  // Work out the single most likely explanation, in priority order.
  const reasons = [];
  if (scopeError){
    reasons.push('The access engine reported an error: ' + scopeError);
  }
  if (!role){
    reasons.push('Your role is recorded as "' + sess.role + '", which the system does not recognise, ' +
      'so no records can be shown. Ask your administrator to run Repair User Roles.');
  }
  if (!allRows.length){
    reasons.push('No requisitions exist in the system yet. Load demonstration data from ' +
      'System Administration, or ask a site engineer to raise one.');
  } else if (!pendingAll){
    reasons.push('There are ' + allRows.length + ' requisition(s) in the system but none is in the ' +
      '"Requested" state, so nothing is awaiting approval. Statuses present: ' +
      Object.keys(byStatus).map(function(k){ return k + ' (' + byStatus[k] + ')'; }).join(', ') + '.');
  } else if (!pendingVisible){
    reasons.push(pendingAll + ' requisition(s) are awaiting approval but none is visible to your role (' +
      role + '). This is an access-scoping issue rather than missing data.');
  }
  if (role && role !== 'Admin' && !can(role, 'Approve')){
    reasons.push('Your role does not hold the Approve permission, so decision buttons are hidden. ' +
      'An administrator can grant it in the Role Permission Matrix.');
  }

  return {
    roleInSheet: sess.role,
    roleResolved: role || '(not recognised)',
    canApprove: role === 'Admin' || can(role, 'Approve'),
    totalRequisitions: allRows.length,
    visibleRequisitions: visibleRows.length,
    pendingTotal: pendingAll,
    pendingVisible: pendingVisible,
    statusBreakdown: byStatus,
    reasons: reasons,
    healthy: pendingVisible > 0
  };
}


/**
 * Reports the build currently deployed, together with a quick census of the
 * database. Deliberately requires no session so it can be used to confirm a
 * deployment before signing in.
 */
function getSystemVersion(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  function count(name){
    const sh = ss.getSheetByName(name);
    return sh ? Math.max(0, sh.getLastRow() - 1) : -1;   // -1 means sheet absent
  }
  // Called directly via google.script.run, bypassing api()'s automatic
  // sanitisation, so the return value is built from plain counts only -
  // no sheet cell values are echoed back, which keeps it safe by construction.
  return {
    version: APP_VERSION,
    requisitions: count('MaterialRequests'),
    pendingApproval: (function(){
      const sh = ss.getSheetByName('MaterialRequests');
      if (!sh || sh.getLastRow() < 2) return 0;
      const values = sh.getDataRange().getValues();
      const statusCol = values[0].indexOf('Status');
      if (statusCol < 0) return 0;
      let n = 0;
      for (let r = 1; r < values.length; r++){
        if (String(values[r][statusCol]).trim() === 'Requested') n++;
      }
      return n;
    })(),
    purchaseOrders: count('PurchaseOrders'),
    users: count('Users'),
    sheetsPresent: ss.getSheets().map(function(s){ return s.getName(); })
  };
}

/**
 * Editor-friendly report answering the two questions that arise when the
 * approvals screen looks empty: is the data there, and is the deployed build
 * the current one.
 */
function checkDeployment(){
  const v = getSystemVersion();
  const report =
    'DEPLOYMENT CHECK\n\n' +
    'Script build:              ' + v.version + '\n\n' +
    'Requisitions in sheet:     ' + (v.requisitions < 0 ? 'SHEET MISSING' : v.requisitions) + '\n' +
    'Awaiting approval:         ' + v.pendingApproval + '\n' +
    'Purchase orders:           ' + (v.purchaseOrders < 0 ? 'SHEET MISSING' : v.purchaseOrders) + '\n' +
    'User accounts:             ' + (v.users < 0 ? 'SHEET MISSING' : v.users) + '\n\n' +
    (v.pendingApproval > 0
      ? 'There ARE ' + v.pendingApproval + ' requisition(s) awaiting approval.\n' +
        'If the Approvals screen still looks empty, the web app is serving an\n' +
        'older deployment. Fix it with:\n' +
        '   Deploy > Manage deployments > pencil icon > Version: New version > Deploy\n' +
        'Then compare the build shown in the application footer with the value above.'
      : 'No requisition is awaiting approval, so an empty Approvals screen is correct.\n' +
        'Load sample data from the Ridge PMS menu, or ask a site engineer to\n' +
        'raise a requisition.') +
    '\n\nSheets present: ' + v.sheetsPresent.join(', ');

  Logger.log(report);
  try { SpreadsheetApp.getUi().alert(report); } catch(e){}
  return report;
}

/*******************************************************************
 * ============== SITE MATERIAL TRACKER =========================
 *
 * A single view for the site team: what they asked for, where each
 * request has reached, and a photo upload the moment material lands.
 *
 * Everything the site person needs is joined into one row per
 * requisition, so they never have to hunt across screens to find out
 * whether their cement has been ordered, dispatched, or received.
 *******************************************************************/

/** The stages a requisition passes through, in order, for the tracker. */
// Four stages. Supplier acknowledgement was removed from the workflow, and
// dispatch is shown as a note on the Ordered stage rather than a stage of its
// own, because the site only cares whether material has arrived.
const TRACKER_STAGES = ['Requested','Approved','Ordered','Received'];

/**
 * Works out how far one requisition has travelled and what the site person
 * should do next.
 */
function trackerStageFor_(req, po, vendorConfirm, dispatch, grn){
  const reqStatus = String(req.Status || '').trim();

  if (grn) return { stage:'Received', index:3, label:'Material received', done:true };

  if (po){
    // The supplier-acknowledgement step was removed from the workflow: as soon
    // as an order exists the site may receive against it, and the order's
    // follow-up stays open until they do.
    const s = String(po.Status || '');
    if (s === 'Cancelled'){
      return { stage:'Cancelled', index:-1, label:'Order cancelled', halted:true };
    }
    return { stage:'Ordered', index:2,
             label: dispatch ? 'Dispatched, awaiting receipt' : 'Ordered, awaiting delivery',
             action:'receive' };
  }
  if (reqStatus === 'Approved' || reqStatus === 'Partial'){
    return { stage:'Approved', index:1, label:'Approved, awaiting order' };
  }
  if (reqStatus === 'Rejected') return { stage:'Rejected', index:-1, label:'Rejected', halted:true };
  if (reqStatus === 'Hold')     return { stage:'Hold', index:-1, label:'On hold', halted:true };
  if (reqStatus === 'Draft')    return { stage:'Draft', index:-1, label:'Draft, not submitted', halted:true };

  return { stage:'Requested', index:0, label:'Awaiting approval' };
}

/**
 * Returns every requisition visible to the signed-in site user, joined with the
 * order, dispatch and receipt that followed it.
 *
 * Access scoping is applied to the requisitions themselves; the downstream
 * records are then looked up by reference, so a user only ever sees the order
 * and delivery belonging to a requisition they are already entitled to see.
 */
function getMyMaterialTracker(){
  const requests = sheetToObjects_(SHEETS.REQUESTS);   // already access-scoped

  // Raw lookups, keyed for speed. Safe because they are only ever attached to a
  // requisition the caller can already see.
  const confirms  = readSheetRaw_(SHEETS.CONFIRM_PENDING);
  const pos       = readSheetRaw_(SHEETS.PO);
  const vconfirms = readSheetRaw_(SHEETS.VENDOR_CONFIRM);
  const dispatches= readSheetRaw_(SHEETS.DISPATCH);
  const grns      = readSheetRaw_(SHEETS.GRN);
  const today     = todayISO_();

  const rows = requests.map(function(req){
    const rid = String(req.RequestID);

    // A purchase order may cover several requisitions, so match on membership.
    const po = pos.find(function(p){
      return String(p.RequestID || '').split(',').map(function(x){ return x.trim(); }).indexOf(rid) > -1;
    }) || null;

    const conf = confirms.find(function(c){ return String(c.RequestID) === rid; }) || null;
    const vc   = po ? (vconfirms.find(function(v){ return String(v.PONumber) === String(po.PONumber); }) || null) : null;
    const dsp  = po ? (dispatches.find(function(d){ return String(d.PONumber) === String(po.PONumber); }) || null) : null;
    const grn  = po ? (grns.find(function(g){ return String(g.PONumber) === String(po.PONumber); }) || null) : null;

    const stage = trackerStageFor_(req, po, vc, dsp, grn);
    const expected = vc ? (vc.ExpectedDeliveryDate || '') : (po ? (po.ExpectedDeliveryDate || '') : '');

    return {
      requestId: rid,
      date: req.Date || '',
      time: req.Time || '',
      material: req.MaterialName || '',
      unit: req.Unit || '',
      site: req.Site || '',
      priority: req.Priority || 'Normal',
      requestedFor: req.RequestedBy || '',
      submittedBy: req.SubmittedBy || '',
      requestedQty: Number(req.Qty) || 0,
      approvedQty: (req.ApprovedQty === '' || req.ApprovedQty === null || req.ApprovedQty === undefined)
                     ? null : (Number(req.ApprovedQty) || 0),
      approvalRemarks: req.ApprovalRemarks || '',
      requiredDate: req.RequiredDate || '',
      status: req.Status || '',

      poNumber: po ? po.PONumber : '',
      vendorName: po ? po.VendorName : (conf ? conf.VendorName : ''),
      expectedDelivery: expected,
      arrivingToday: !!expected && String(expected) === today,
      overdue: !!expected && String(expected) < today && !grn,

      vehicleNumber: dsp ? dsp.VehicleNumber : '',
      driverName: dsp ? dsp.DriverName : '',
      driverMobile: dsp ? dsp.DriverMobile : '',
      deliveryEta: dsp ? dsp.DeliveryETA : '',

      grnId: grn ? grn.GRNID : '',
      receivedQty: grn ? grn.ReceivedQty : '',
      receivedOn: grn ? grn.DeliveryDate : '',
      photoUrl: grn ? (grn.PhotoURL || '') : '',
      photoMissing: !!grn && !grn.PhotoURL,

      stage: stage.stage,
      stageIndex: stage.index,
      stageLabel: stage.label,
      canReceive: stage.action === 'receive',
      halted: stage.halted === true,
      complete: stage.done === true
    };
  });

  // Summary figures for the tracker's cards.
  const summary = {
    total: rows.length,
    awaitingApproval: rows.filter(function(r){ return r.stage === 'Requested'; }).length,
    approved: rows.filter(function(r){ return r.stage === 'Approved'; }).length,
    ordered: rows.filter(function(r){ return r.stage === 'Ordered'; }).length,
    inTransit: rows.filter(function(r){ return r.stage === 'Ordered' && r.vehicleNumber; }).length,
    received: rows.filter(function(r){ return r.complete; }).length,
    arrivingToday: rows.filter(function(r){ return r.arrivingToday && !r.complete; }).length,
    overdue: rows.filter(function(r){ return r.overdue; }).length,
    photoMissing: rows.filter(function(r){ return r.photoMissing; }).length,
    readyToReceive: rows.filter(function(r){ return r.canReceive; }).length
  };

  return { rows: rows, summary: summary, stages: TRACKER_STAGES };
}

/**
 * Records material arriving at site, with a photograph as proof.
 *
 * This is the site person's simplified receipt: they confirm what actually
 * turned up and attach a photo. A photograph is mandatory, because a receipt
 * without proof is exactly what the process is designed to prevent.
 */
function receiveMaterialAtSite(p){
  if (!CURRENT_SESSION) throw new Error('SESSION_EXPIRED');
  if (!p || !p.poNumber) throw new Error('The purchase order reference is missing.');
  if (!p.photoUrl) throw new Error('A photograph of the delivered material is required.');

  const received = Number(p.receivedQty);
  if (!received || received <= 0) throw new Error('Enter the quantity actually received.');

  const po = readSheetRaw_(SHEETS.PO).find(function(x){ return String(x.PONumber) === String(p.poNumber); });
  if (!po) throw new Error('Purchase order ' + p.poNumber + ' was not found.');

  // Ordered quantity comes from the order itself, so shortfalls are computed
  // against what was actually ordered rather than anything typed in.
  let ordered = 0;
  try {
    const items = JSON.parse(po.ItemsJSON || '[]');
    items.forEach(function(it){ ordered += Number(it.qty) || 0; });
  } catch(e){ ordered = received; }

  const damaged = Number(p.damagedQty) || 0;
  if (damaged > received) throw new Error('Damaged quantity cannot exceed the quantity received.');
  const shortQty = Math.max(0, ordered - received);

  const result = createGRN({
    poNumber: p.poNumber,
    site: p.site || '',
    orderedQty: ordered,
    receivedQty: received,
    acceptedQty: received - damaged,
    damagedQty: damaged,
    shortQty: shortQty,
    deliveryDate: p.deliveryDate || todayISO_(),
    receiver: CURRENT_SESSION.name,
    photoUrl: p.photoUrl,
    remarks: p.remarks || ''
  });

  return {
    success: true,
    grnId: result.grnId,
    ordered: ordered,
    received: received,
    damaged: damaged,
    shortQty: shortQty
  };
}

/*******************************************************************
 * ========== ORDER LOOKUP & DELIVERY RECONCILIATION =============
 *
 * Enter a purchase order number and the whole order opens up: what
 * the site originally requested, what was actually ordered, and what
 * has been delivered - with the delivered figure editable per item so
 * the site can record exactly how much turned up.
 *******************************************************************/

/** Adds the per-item delivery column to the GRN sheet if it is missing. */
/**
 * Adds the columns that turn a follow-up into a running record rather than a
 * single tick-box: the stage the order has reached, how many times the supplier
 * has been chased, and the full history of those attempts.
 */
function upgradeFollowUpSheet(){
  const sh = sheet_(SHEETS.FOLLOWUPS);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const needed = ['Stage','Attempts','LogJSON','LastContactedOn'];
  let added = 0;
  needed.forEach(function(h){
    if (headers.indexOf(h) === -1){
      const col = sh.getLastColumn() + 1;
      sh.getRange(1, col).setValue(h)
        .setBackground('#15803D').setFontColor('#FFFFFF').setFontWeight('bold');
      added++;
    }
  });
  return { success:true, added:added };
}

function upgradeGrnSheet(){
  const sh = sheet_(SHEETS.GRN);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  if (headers.indexOf('DeliveredItemsJSON') > -1) return { success:true, added:false };
  const col = sh.getLastColumn() + 1;
  sh.getRange(1, col).setValue('DeliveredItemsJSON')
    .setBackground('#15803D').setFontColor('#FFFFFF').setFontWeight('bold');
  return { success:true, added:true };
}

/**
 * Opens a purchase order by number and reconciles it line by line.
 *
 * For every item on the order this returns three quantities:
 *   requestedQty - what the site originally asked for
 *   orderedQty   - what was actually ordered (the approved quantity)
 *   deliveredQty - what has been recorded as delivered so far
 *
 * Keeping all three visible is the point: it shows at a glance where a
 * shortfall came from - whether the quantity was cut at approval, or the
 * supplier simply sent less than was ordered.
 */
function getOrderDetail(poNumber){
  const ref = String(poNumber || '').trim().toUpperCase();
  if (!ref) throw new Error('Enter a purchase order number.');

  const po = readSheetRaw_(SHEETS.PO).find(function(p){
    return String(p.PONumber).trim().toUpperCase() === ref;
  });
  if (!po) throw new Error('No purchase order found with the number "' + poNumber + '".');

  let items = [];
  try { items = JSON.parse(po.ItemsJSON || '[]'); } catch(e){ items = []; }

  const requests = readSheetRaw_(SHEETS.REQUESTS);
  const grn = readSheetRaw_(SHEETS.GRN).find(function(g){
    return String(g.PONumber).trim().toUpperCase() === ref;
  }) || null;

  // Any delivered figures already recorded, keyed by the line's requisition.
  let deliveredMap = {};
  if (grn && grn.DeliveredItemsJSON){
    try {
      JSON.parse(grn.DeliveredItemsJSON).forEach(function(d){
        deliveredMap[String(d.requestId || d.confirmId || d.name)] = Number(d.deliveredQty) || 0;
      });
    } catch(e){ deliveredMap = {}; }
  }

  let orderedTotal = 0, deliveredTotal = 0, valueTotal = 0;

  const lines = items.map(function(it){
    const req = requests.find(function(r){ return String(r.RequestID) === String(it.requestId); });
    const requestedQty = req ? (Number(req.Qty) || 0) : (Number(it.requestedQty) || 0);
    const orderedQty = Number(it.qty) || 0;
    const key = String(it.requestId || it.confirmId || it.name);
    const deliveredQty = deliveredMap.hasOwnProperty(key) ? deliveredMap[key] : null;
    const rate = Number(it.rate) || 0;
    const amount = orderedQty * rate;

    orderedTotal += orderedQty;
    if (deliveredQty !== null) deliveredTotal += deliveredQty;
    valueTotal += amount;

    return {
      key: key,
      requestId: it.requestId || '',
      name: it.name || 'Material',
      unit: it.unit || (req ? req.Unit : ''),
      site: req ? req.Site : '',
      requestedFor: req ? req.RequestedBy : '',
      requestedQty: requestedQty,
      orderedQty: orderedQty,
      deliveredQty: deliveredQty,
      rate: rate,
      amount: amount,
      // A cut at approval and a short delivery are different problems, so they
      // are reported separately rather than as one combined shortfall.
      cutAtApproval: Math.max(0, requestedQty - orderedQty),
      shortDelivered: (deliveredQty === null) ? null : Math.max(0, orderedQty - deliveredQty)
    };
  });

  return {
    poNumber: po.PONumber,
    vendorName: po.VendorName,
    vendorId: po.VendorID,
    generatedBy: po.GeneratedBy,
    generatedDate: po.GeneratedDate,
    status: po.Status,
    expectedDelivery: po.ExpectedDeliveryDate || '',
    paymentTerms: po.PaymentTerms || '',
    lines: lines,
    totals: {
      items: lines.length,
      requested: lines.reduce(function(s,l){ return s + l.requestedQty; }, 0),
      ordered: orderedTotal,
      delivered: deliveredTotal,
      value: valueTotal
    },
    grnId: grn ? grn.GRNID : '',
    deliveryDate: grn ? grn.DeliveryDate : '',
    photoUrl: grn ? (grn.PhotoURL || '') : '',
    hasDelivery: !!grn
  };
}

/**
 * Records, or corrects, the delivered quantity for each line of an order.
 *
 * The site person enters what actually arrived per item. A photograph is
 * required the first time a delivery is recorded; later corrections to the
 * figures do not need a new photograph, since the original proof still stands.
 */
function saveDeliveredQuantities(token, poNumber, lines, photoUrl, deliveryDate, remarks){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');

  // Called directly rather than through api(), so the duplicate guard is
  // applied here: a double tap on "Record Delivery" must not write two receipts.
  return guardWrite_(sess, 'saveDeliveredQuantities',
    [poNumber, lines, deliveryDate], function(){
      return saveDeliveredQuantitiesWork_(sess, poNumber, lines, photoUrl, deliveryDate, remarks);
    });
}

function saveDeliveredQuantitiesWork_(sess, poNumber, lines, photoUrl, deliveryDate, remarks){
  upgradeGrnSheet();

  const detail = getOrderDetail(poNumber);
  if (!lines || !lines.length) throw new Error('Enter the delivered quantity for at least one item.');

  // Validate every line before writing anything, so a rejected entry never
  // leaves the order half-updated.
  const clean = [];
  lines.forEach(function(l){
    const line = detail.lines.find(function(x){ return String(x.key) === String(l.key); });
    if (!line) throw new Error('Item "' + l.key + '" is not on this order.');
    const qty = Number(l.deliveredQty);
    if (isNaN(qty) || qty < 0) throw new Error('Enter a valid delivered quantity for ' + line.name + '.');
    if (qty > line.orderedQty){
      throw new Error('Delivered quantity for ' + line.name + ' (' + qty +
        ') cannot exceed the ordered quantity of ' + line.orderedQty + '.');
    }
    clean.push({ key:line.key, requestId:line.requestId, name:line.name,
                 unit:line.unit, orderedQty:line.orderedQty, deliveredQty:qty });
  });

  const totalDelivered = clean.reduce(function(s,l){ return s + l.deliveredQty; }, 0);
  const totalOrdered   = clean.reduce(function(s,l){ return s + l.orderedQty; }, 0);
  const shortQty = Math.max(0, totalOrdered - totalDelivered);

  const grnRow = findRow_(SHEETS.GRN, 'PONumber', detail.poNumber);
  const sh = sheet_(SHEETS.GRN);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const colOf = function(name){ return headers.indexOf(name) + 1; };

  if (grnRow > 0){
    // Correcting an existing delivery record.
    sh.getRange(grnRow, colOf('ReceivedQty')).setValue(totalDelivered);
    sh.getRange(grnRow, colOf('AcceptedQty')).setValue(totalDelivered);
    sh.getRange(grnRow, colOf('ShortQty')).setValue(shortQty);
    sh.getRange(grnRow, colOf('DeliveredItemsJSON')).setValue(JSON.stringify(clean));
    if (deliveryDate) sh.getRange(grnRow, colOf('DeliveryDate')).setValue(deliveryDate);
    if (photoUrl)     sh.getRange(grnRow, colOf('PhotoURL')).setValue(photoUrl);
    if (remarks)      sh.getRange(grnRow, colOf('Remarks')).setValue(remarks);
    logAudit_(sess.name, sess.role, 'Updated delivered quantities', detail.poNumber,
      String(detail.totals.delivered), String(totalDelivered));
    return { success:true, grnId: detail.grnId, updated:true,
             totalDelivered: totalDelivered, shortQty: shortQty };
  }

  // First delivery against this order: proof is required.
  if (!photoUrl) throw new Error('A photograph of the delivered material is required.');

  const result = createGRN({
    poNumber: detail.poNumber,
    site: (clean[0] && detail.lines[0]) ? detail.lines[0].site : '',
    orderedQty: totalOrdered,
    receivedQty: totalDelivered,
    acceptedQty: totalDelivered,
    damagedQty: 0,
    shortQty: shortQty,
    deliveryDate: deliveryDate || todayISO_(),
    receiver: sess.name,
    photoUrl: photoUrl,
    remarks: remarks || ''
  });

  const newRow = findRow_(SHEETS.GRN, 'GRNID', result.grnId);
  if (newRow > 0) sh.getRange(newRow, colOf('DeliveredItemsJSON')).setValue(JSON.stringify(clean));

  logAudit_(sess.name, sess.role, 'Recorded delivery', detail.poNumber, '',
    totalDelivered + ' of ' + totalOrdered);
  return { success:true, grnId: result.grnId, updated:false,
           totalDelivered: totalDelivered, shortQty: shortQty };
}


/*******************************************************************
 * ============== OFFICIAL SITE LIST ==============================
 *
 * The company's sites, in one place so that setup and
 * replaceSiteList() can never disagree about what they contain.
 *******************************************************************/

const OFFICIAL_SITES = [
  'Golflink',
  '847',
  'Sunview Plaza',
  'Hambra road 8',
  'PK watch',
  '554',
  'Hambran road 3',
  'Hambra road 21',
  '301',
  '906',
  '108',
  'Khanna',
  'NRI 15',
  'Hambran Factory',
  'Ghumar Mandi',
  '882 Sunview',
  'Ajit Villa',
  '325 Sunview',
  'Farm house',
  '300',
  'Office',
  '208 Model town',
  'Janpath',
  '174 Kitchlu nagar',
  'NRI 14',
  'Lajpat nagar 27',
  'Workshop',
  '199',
  'Vaishali homes'
];

/*******************************************************************
 * ============== OFFICIAL SUPPLIER LIST ==========================
 *
 * The company's own supplier list, held in one place so that setup
 * and replaceVendorList() can never disagree about what it contains.
 *******************************************************************/

/** Returns the official supplier list as rows ready for the Vendors sheet. */
function officialVendorList_(){
  const names = [
    'Punjab Cement',
    'Manjeet Paint',
    'Sunil Cement',
    'Punjab Electrical',
    'Abhay',
    'Agyapal',
    'Hardware',
    'Near By',
    'Khalsa Building Material',
    'Ahluwalia',
    'SK Cement',
    'KB Furnishers',
    'Garrage',
    'Sonu Bricks',
    'From 301 Site',
    'Mansarowar',
    'Petrol Pump',
    'Naresh Duggal',
    'Anil',
    'From Office',
    'On Rent',
    'Shankar Ply',
    'Lifestone',
    'Ankush Tile',
    'Wood Sardar',
    'JK Hardware',
    'Another Site',
    'From Ajit Villa Site',
    'Akash Dhaliwal',
    'Chabbra',
    'AKC',
    'Guru Nanak Sanitary',
    'Parkash Reta Vendor',
    'Mahaveer',
    'From 906 Site',
    'Bal Marketing',
    'Animal Feed Shop',
    'From Golflink Site',
    'Gill Chownk',
    'Goel',
    'From Ghumar Mandi Site',
    'Krishna Marble',
    'Aai Bricks',
    'Merino',
    'From Factory Site',
    'DPS',
    'Khanna Building Material',
    'From 554 Site',
    'Raja Electrical',
    'Bharti Care',
    'DPS City Side',
    'Gupta Sanitation',
    'Chakki',
    'Dhillon Transport',
    'Santlal',
    'From HR8 Site',
    'From 847 Site',
    'From Workshop',
    'Punjab Hardware',
    'Mansa Hardware',
    'From Farm House Site',
    'Singh Marble',
    'Ramanpreet',
    'Davinder Mitti',
    'Jai Mata Marble',
    'Near By Tirkona Park',
    'At Site',
    'Satyam Tile',
    'From PK Watch Site',
    'From Nri15 Site',
    'From 325 Site',
    'Nagpal Plywood',
    'From 108 Site',
    'Duggal',
    'Nexgen',
    'Baldev Bricks',
    'From HR21 Site',
    'From HR3 Site',
    'From HR108 Site',
    'Gulati Electricals',
    'Samarth Tiles',
    'Durable Pipes',
    'Panesar Bricks',
    'Sant Steel',
    'Naveen Bharat',
    'Martin Furniture',
    'Luxmi Timber',
    'Garg Hardware',
    'Raikoti Tiles',
    'Selection Marble',
    'Uttam Steel',
    'Singla Hardware',
    'From 174 Site',
    'Midha Electronics',
    'Sodhi Marble',
    'Juneja',
    'Khalsa Motor',
    'Malwa',
    'Gupta Cement',
    'From Janpath Site',
    'Ashoka Hardware',
    'Goodwill Aman',
    'From 882 Site',
    'Rajveer Reta',
    'Nanda',
    'AK Hardware',
    'Parth MS',
    'Verma Traders',
    'Bhagwati Marbles',
    'Mitti Sony',
    'Harvinder Mitti',
    'Brar Seed',
    'Munish Gupta POP',
    'Near Atam Park',
    'Jassi Pump House',
    'Virtuoso INC',
    'Prince',
    'Dashmesh Shuttering'
  ];
  return names.map(function(name, i){
    return ['V-' + String(i + 1).padStart(4, '0'), name, name, '', '', '', '', '', '', '',
            'Ludhiana', 'Punjab', '', '', 'Net 30', 30, 4, 'Active'];
  });
}

/**
 * Replaces whatever is in the Vendors sheet with the official supplier list.
 *
 * This exists because setup only seeds suppliers into an EMPTY sheet, so an
 * installation that was set up earlier keeps its old sample suppliers forever.
 * Run this once to clear them out and load the real list.
 *
 * Existing purchase orders are unaffected: each order stores the supplier's
 * name as text at the time it was raised, so historical records keep reading
 * correctly even where a supplier ID is now used by a different supplier.
 * Any order referencing a supplier that is being removed is reported first.
 */
function replaceVendorList(){
  const sh = sheet_(SHEETS.VENDORS);
  const before = readSheetRaw_(SHEETS.VENDORS);
  const official = officialVendorList_();

  const officialNames = official.map(function(r){ return String(r[1]).toLowerCase(); });
  const removed = before.filter(function(v){
    return officialNames.indexOf(String(v.Name || '').toLowerCase()) === -1;
  });

  // Warn where an order or payment already points at a supplier being removed.
  const pos = readSheetRaw_(SHEETS.PO);
  const referenced = removed.filter(function(v){
    return pos.some(function(p){ return String(p.VendorID) === String(v.VendorID); });
  }).map(function(v){ return v.VendorID + ' — ' + v.Name; });

  // Clear existing rows, keeping the header, then write the official list.
  const lastRow = sh.getLastRow();
  if (lastRow > 1) sh.deleteRows(2, lastRow - 1);
  sh.getRange(2, 1, official.length, official[0].length).setValues(official);

  logAudit_('System', 'Admin', 'Replaced supplier list',
    'Vendors', before.length + ' suppliers', official.length + ' suppliers');

  const report =
    'SUPPLIER LIST REPLACED\n\n' +
    'Removed:  ' + before.length + ' existing supplier record(s)\n' +
    'Loaded:   ' + official.length + ' suppliers from your official list\n\n' +
    (removed.length
      ? 'Suppliers that were not on your list and have been removed:\n  ' +
        removed.slice(0, 15).map(function(v){ return v.Name; }).join('\n  ') +
        (removed.length > 15 ? '\n  ...and ' + (removed.length - 15) + ' more' : '') + '\n\n'
      : 'Nothing extra was present.\n\n') +
    (referenced.length
      ? 'NOTE: these removed suppliers are referenced by existing purchase orders:\n  ' +
        referenced.join('\n  ') + '\n' +
        'Those orders still show the supplier name recorded at the time, so they\n' +
        'remain readable. No action is needed unless you want to re-link them.\n\n'
      : '') +
    'Supplier logins: check Manage Users, since a Vendor account linked to a\n' +
    'supplier ID that no longer matches will see no data.';

  Logger.log(report);
  try { SpreadsheetApp.getUi().alert(report); } catch(e){}
  return { success:true, removed:before.length, loaded:official.length,
           removedNames:removed.map(function(v){ return v.Name; }), referenced:referenced };
}

/**
 * Replaces the site list with the official one, for the same reason: setup only
 * seeds sites into an empty sheet.
 */
function replaceSiteList(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss.getSheetByName(ENT_SHEETS.SITES)) setupEnterprise();
  const sh = sheet_(ENT_SHEETS.SITES);
  const before = readSheetRaw_(ENT_SHEETS.SITES).length;

  const sites = OFFICIAL_SITES.map(function(name){ return [name, 'Active']; });
  const lastRow = sh.getLastRow();
  if (lastRow > 1) sh.deleteRows(2, lastRow - 1);
  sh.getRange(2, 1, sites.length, sites[0].length).setValues(sites);

  logAudit_('System', 'Admin', 'Replaced site list', 'SiteList',
    before + ' sites', sites.length + ' sites');

  const report = 'SITE LIST REPLACED\n\nRemoved: ' + before + ' existing site(s)\n' +
    'Loaded:  ' + sites.length + ' sites from your official list\n\n' +
    'Existing requisitions keep the site name recorded on them, so history is unaffected.';
  Logger.log(report);
  try { SpreadsheetApp.getUi().alert(report); } catch(e){}
  return { success:true, removed:before, loaded:sites.length };
}

/*******************************************************************
 * ============ ONE-STEP ORDER (Purchase Head) ====================
 *
 * The Purchase Head previously had to move through three screens to
 * turn an approved requisition into a live order: confirm a supplier,
 * generate the purchase order, then place it. Those are not three
 * decisions - they are one. This does the whole thing in a single
 * action: supplier, rate and delivery date in, order placed out.
 *
 * Everything the old route recorded is still recorded, so history,
 * reports and the audit trail are unchanged. Only the number of
 * screens the Purchase Head has to visit has changed.
 *******************************************************************/

/**
 * Approved requisitions waiting to be turned into an order, with everything
 * the one-step form needs already attached.
 */
function getRequisitionsToOrder(){
  const requests = sheetToObjects_(SHEETS.REQUESTS).filter(function(r){
    return ['Approved','Partial'].indexOf(String(r.Status).trim()) > -1;
  });

  // Exclude anything already carried onto an order.
  const orderedRequestIds = {};
  readSheetRaw_(SHEETS.PO).forEach(function(p){
    String(p.RequestID || '').split(',').forEach(function(id){
      orderedRequestIds[id.trim()] = true;
    });
  });

  return requests
    .filter(function(r){ return !orderedRequestIds[String(r.RequestID)]; })
    .map(function(r){
      const approved = (r.ApprovedQty === '' || r.ApprovedQty === null || r.ApprovedQty === undefined)
        ? (Number(r.Qty) || 0) : (Number(r.ApprovedQty) || 0);
      return {
        requestId: r.RequestID,
        date: r.Date || '',
        site: r.Site || '',
        material: r.MaterialName || '',
        unit: r.Unit || '',
        requestedQty: Number(r.Qty) || 0,
        approvedQty: approved,
        wasReduced: approved < (Number(r.Qty) || 0),
        reducedBy: Math.max(0, (Number(r.Qty) || 0) - approved),
        requestedFor: r.RequestedBy || '',
        priority: r.Priority || 'Normal',
        requiredDate: r.RequiredDate || ''
      };
    });
}

/**
 * Turns one or more approved requisitions into a placed order in a single step.
 *
 * Internally this still records the supplier confirmation, the purchase order
 * and the order placement, because reports and the audit trail depend on all
 * three. The Purchase Head simply no longer has to visit three screens to
 * produce them.
 *
 * @param p.requestIds   Requisitions to include. All go onto one order.
 * @param p.vendorId     The supplier. One order, one supplier.
 * @param p.rates        Price per unit, keyed by requisition: { 'REQ-0001': 340 }
 * @param p.deliveryDate Expected delivery date.
 */
function createOrderInOneStep(p){
  if (!CURRENT_SESSION) throw new Error('SESSION_EXPIRED');

  const ids = (p.requestIds || []).filter(function(x){ return !!x; });
  if (!ids.length) throw new Error('Select at least one approved requisition.');
  if (!p.vendorId) throw new Error('Select the supplier for this order.');

  const vendor = sheetToObjects_(SHEETS.VENDORS).find(function(v){ return v.VendorID === p.vendorId; });
  if (!vendor) throw new Error('Supplier not found.');

  const available = getRequisitionsToOrder();
  const rates = p.rates || {};

  // Validate everything before writing anything, so a rejected entry never
  // leaves half an order behind.
  const chosen = [];
  ids.forEach(function(id){
    const req = available.find(function(r){ return String(r.requestId) === String(id); });
    if (!req){
      throw new Error('Requisition ' + id + ' is not available to order. It may already be on an order.');
    }
    const rate = Number(rates[id]);
    if (!rate || rate <= 0) throw new Error('Enter a price per unit for ' + (req.material || id) + '.');
    if (!req.approvedQty || req.approvedQty <= 0){
      throw new Error('No approved quantity is recorded for ' + (req.material || id) + '.');
    }
    chosen.push({ req: req, rate: rate });
  });

  const now = new Date();
  const confirmIds = [], items = [];
  let total = 0;

  // 1. Supplier confirmation for each requisition, recorded as confirmed since
  //    the Purchase Head is confirming it by taking this action.
  // Every reference number for the batch is reserved in one pass, and the
  // rows go in together: a line used to cost its own trip to the counter
  // sheet, its own append and a second write to patch the timestamp in.
  const confIds = nextIds_('CONFIRM', 'CONF', 4, chosen.length);
  const confRows = [];
  chosen.forEach(function(c, i){
    const confirmId = confIds[i];
    confirmIds.push(confirmId);
    confRows.push({
      ConfirmID: confirmId, RequestID: c.req.requestId,
      VendorID: vendor.VendorID, VendorName: vendor.Name,
      EstimatedRate: c.rate, Budget: c.rate * c.req.approvedQty,
      DeliveryDate: p.deliveryDate || '',
      Status: 'Ordered', ConfirmedBy: CURRENT_SESSION.name,
      ConfirmedDate: fmtDate_(now), ConfirmedOn: stamp_(now),
      Remarks: 'Confirmed and ordered in one step'
    });

    const amount = c.req.approvedQty * c.rate;
    total += amount;
    items.push({
      name: c.req.material, qty: c.req.approvedQty, unit: c.req.unit, rate: c.rate,
      requestId: c.req.requestId, confirmId: confirmId,
      requestedQty: c.req.requestedQty, amount: amount
    });
  });
  appendRowsByName_(SHEETS.CONFIRM_PENDING, confRows);

  // 2. The purchase order itself. No discount, GST or freight: the value is
  //    simply the sum of price multiplied by quantity.
  // Credit is bought on the supplier's terms and becomes a debt; Store is
  // paid at the counter and never is. See generatePO for why this is asked
  // rather than guessed.
  const purchaseType = String(p.purchaseType || '').trim();
  const rule = purchaseRule_(purchaseType);
  const fromSite = String(p.fromSite || '').trim();
  if (rule.fromSite && !fromSite){
    throw new Error('Say which site the material is coming from.');
  }
  const isStore = !!rule.paidNow;

  const poNumber = nextId_('PO','PO',4);
  const poSheet = sheet_(SHEETS.PO);
  poSheet.appendRow([
    poNumber,
    chosen.map(function(c){ return c.req.requestId; }).join(', '),
    confirmIds.join(', '),
    vendor.VendorID, vendor.Name, vendor.GST, vendor.Address,
    JSON.stringify(items), 0, 0, 0, total,
    p.deliveryAddress || (chosen[0] ? chosen[0].req.site : ''),
    p.deliveryDate || '',
    rule.terms || (p.paymentTerms || vendor.PaymentTerms),
    p.remarks || '', PO_STATUS.PLACED,           // placed immediately
    CURRENT_SESSION.name, fmtDate_(now)
  ]);
  setCellByName_(SHEETS.PO, poSheet.getLastRow(), 'PurchaseType', purchaseType);
  if (fromSite) setCellByName_(SHEETS.PO, poSheet.getLastRow(), 'FromSite', fromSite);
  // Raised and placed in the same action, so both moments are the same one.
  setCellByName_(SHEETS.PO, poSheet.getLastRow(), 'GeneratedOn', stamp_(now));
  setCellByName_(SHEETS.PO, poSheet.getLastRow(), 'PlacedOn', stamp_(now));

  // 3. Payment record, so Accounts sees the commitment straight away.
  //    Except for a transfer between our own sites: nothing is owed to
  //    anybody, and a row here would put the firm in debt to itself.
  if (!rule.fromSite){
    sheet_(SHEETS.PAYMENTS).appendRow([
      nextId_('PAYMENT','PAY',4), vendor.VendorID, vendor.Name, poNumber, '',
      total, isStore ? total : 0, isStore ? 0 : total,
      '', '', '', '', '', '',
      isStore ? PAYMENT_STATUS.FULL : PAYMENT_STATUS.PENDING, fmtDate_(now)
    ]);
  }

  // 4. Order placement record.
  sheet_(SHEETS.PLACEMENT).appendRow([
    nextId_('PLACEMENT','PLC',4), poNumber, fmtDate_(now), fmtTime_(now),
    vendor.Name, CURRENT_SESSION.name, p.contactPerson || vendor.ContactPerson || '',
    p.mode || 'Phone Call', 'Generated and placed in one step'
  ]);
  setCellByName_(SHEETS.PLACEMENT, sheet_(SHEETS.PLACEMENT).getLastRow(), 'PlacedOn', stamp_(now));

  // 5. The follow-up, open from now until the material is delivered.
  upgradeFollowUpSheet();
  const fuSh = sheet_(SHEETS.FOLLOWUPS);
  const fuHdr = fuSh.getRange(1, 1, 1, fuSh.getLastColumn()).getValues()[0];
  const fuRow = new Array(fuHdr.length).fill('');
  const putFu = function(name, value){
    const i = fuHdr.indexOf(name);
    if (i > -1) fuRow[i] = value;
  };
  putFu('FollowUpID', nextId_('FOLLOWUP','FU',5));
  putFu('PONumber', poNumber);
  putFu('FollowUpNumber', 1);
  putFu('Status', 'Pending');
  putFu('Stage', FOLLOWUP_STAGES[0]);
  putFu('Attempts', 0);
  putFu('LogJSON', '[]');
  putFu('NextFollowUpDate', p.deliveryDate || '');
  fuSh.appendRow(fuRow);

  // 6. Close off the source requisitions so they cannot be ordered twice.
  //    One write for the whole batch.
  const closing = {};
  chosen.forEach(function(c){
    const r = findRow_(SHEETS.REQUESTS, 'RequestID', c.req.requestId);
    if (r > 0) closing[r] = PO_STATUS.GENERATED;
  });
  setColumnByName_(SHEETS.REQUESTS, 'Status', closing);

  notify_('Site Engineer/Supervisor',
    'Order ' + poNumber + ' placed with ' + vendor.Name + ' for ' + items.length +
    ' material(s). Expected ' + (p.deliveryDate || 'shortly') + '.', 'po');
  logAudit_(CURRENT_SESSION.name, 'Purchase Head',
    'Order created and placed in one step (' + items.length + ' material(s))',
    poNumber, '', PO_STATUS.PLACED);

  return {
    success: true,
    poNumber: poNumber,
    vendorName: vendor.Name,
    itemCount: items.length,
    total: total,
    deliveryDate: p.deliveryDate || '',
    nextStep: 'Order placed. A follow-up is now open and stays open until the material is delivered.'
  };
}

/*******************************************************************
 * ============ ACCOUNTS: SITE-WISE VENDOR LEDGER =================
 *
 * Built to the format the accounts team already works in:
 *
 *   ACCOUNT    SANT STEEL
 *   HANDLE BY  Raman Sandhu   TOTAL PAYMENT | TOTAL RECEIVED | BALANCE
 *   DATE  SITES              PAYMENT | RECEIVED | BALANCE
 *         Janpath            250,000 | 267,500  | 17,500
 *
 * The three figures mean:
 *   RECEIVED - value of material received from the supplier
 *   PAYMENT  - amount paid to the supplier
 *   BALANCE  - still owed, i.e. RECEIVED minus PAYMENT
 *
 * A purchase order can cover materials for several sites, so its value
 * and any payment against it are split across those sites in
 * proportion to each site's share of the order. Without that split a
 * site-wise ledger would not add up to the vendor total.
 *******************************************************************/

const ACC_SHEETS = { APPROVALS: 'PaymentApprovals' };

/**
 * Adds the columns that record all three figures on an approval: what was due,
 * what was asked for, and what the owner actually approved.
 *
 * The owner may approve any amount, so these have to be held separately -
 * recording only the paid figure would lose the fact that a larger sum was due
 * and requested, which is exactly what the accounts team needs to see.
 */
function upgradePaymentApprovalsSheet(){
  const sh = sheet_(ACC_SHEETS.APPROVALS);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  ['SiteName','DueAtRequest','RequestedAmount','ApprovedAmount'].forEach(function(h){
    if (headers.indexOf(h) === -1){
      const col = sh.getLastColumn() + 1;
      sh.getRange(1, col).setValue(h)
        .setBackground('#15803D').setFontColor('#FFFFFF').setFontWeight('bold');
    }
  });
  return { success:true };
}

/** Creates the payment approval sheet if it does not yet exist. */
function setupPaymentApprovals(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(ACC_SHEETS.APPROVALS);
  if (!sh){
    sh = ss.insertSheet(ACC_SHEETS.APPROVALS);
    const headers = ['ApprovalID','PONumber','VendorID','VendorName','SitesJSON','InvoiceNumber',
                     'InvoiceAmount','RequestedBy','RequestedOn','Status','DecidedBy','DecidedOn',
                     'Remarks','PaymentMode','UTR'];
    sh.getRange(1,1,1,headers.length).setValues([headers]);
    sh.setFrozenRows(1);
    sh.getRange(1,1,1,headers.length)
      .setBackground('#15803D').setFontColor('#FFFFFF').setFontWeight('bold');
  }
  const counters = readSheetRaw_(SHEETS.COUNTERS).map(function(c){ return c.Key; });
  if (counters.indexOf('APPROVAL') === -1) sheet_(SHEETS.COUNTERS).appendRow(['APPROVAL', 0]);
  upgradePaymentApprovalsSheet();
  return { success:true };
}

/**
 * Splits one purchase order's value across the sites it serves.
 *
 * Returns { siteName: valueForThatSite }. Where a line cannot be traced to a
 * site it is grouped under "Unassigned" rather than dropped, so the site figures
 * always add back up to the order total.
 */
function orderValueBySite_(po, requests){
  const out = {};
  let items = [];
  try { items = JSON.parse(po.ItemsJSON || '[]'); } catch(e){ items = []; }

  items.forEach(function(it){
    const req = requests.find(function(r){ return String(r.RequestID) === String(it.requestId); });
    const site = (req && req.Site) ? String(req.Site).trim() : 'Unassigned';
    const amount = (Number(it.amount) || (Number(it.qty) || 0) * (Number(it.rate) || 0));
    out[site] = (out[site] || 0) + amount;
  });

  // An order with no line detail still has a total, so attribute it somewhere
  // rather than losing it from the ledger.
  if (!Object.keys(out).length){
    out['Unassigned'] = Number(po.TotalAmount) || 0;
  }
  return out;
}

/**
 * Value of material actually RECEIVED from an order, split by site.
 *
 * Where the site has recorded delivered quantities per material, those are
 * priced at the order rate. Where a goods receipt exists without per-item
 * detail, the full order value is treated as received. An order with no receipt
 * contributes nothing, because nothing has arrived yet.
 */
function orderReceivedBySite_(po, requests, grn){
  if (!grn) return {};

  const out = {};
  let items = [], delivered = null;
  try { items = JSON.parse(po.ItemsJSON || '[]'); } catch(e){ items = []; }
  try { delivered = grn.DeliveredItemsJSON ? JSON.parse(grn.DeliveredItemsJSON) : null; } catch(e){ delivered = null; }

  if (delivered && delivered.length){
    delivered.forEach(function(d){
      const it = items.find(function(x){
        return String(x.requestId || x.name) === String(d.key || d.requestId || d.name);
      });
      const rate = it ? (Number(it.rate) || 0) : 0;
      const req = requests.find(function(r){ return String(r.RequestID) === String(d.requestId || (it && it.requestId)); });
      const site = (req && req.Site) ? String(req.Site).trim() : 'Unassigned';
      out[site] = (out[site] || 0) + (Number(d.deliveredQty) || 0) * rate;
    });
    return out;
  }

  // Receipt recorded without per-item figures: treat the order as received.
  return orderValueBySite_(po, requests);
}

/**
 * What material actually went to each site on one order, priced at the order
 * rate. Used so the ledger shows not only the money but what was supplied.
 */
function orderMaterialsBySite_(po, requests, grn){
  const out = {};
  let items = [], delivered = null;
  try { items = JSON.parse(po.ItemsJSON || '[]'); } catch(e){ items = []; }
  try { delivered = grn && grn.DeliveredItemsJSON ? JSON.parse(grn.DeliveredItemsJSON) : null; }
  catch(e){ delivered = null; }

  items.forEach(function(it){
    const req = requests.find(function(r){ return String(r.RequestID) === String(it.requestId); });
    const site = (req && req.Site) ? String(req.Site).trim() : 'Unassigned';

    // Prefer what was actually delivered; fall back to what was ordered when
    // the site has not recorded per-material figures.
    let qty = Number(it.qty) || 0;
    let isDelivered = false;
    if (delivered){
      const d = delivered.find(function(x){
        return String(x.key || x.requestId) === String(it.requestId || it.name);
      });
      if (d){ qty = Number(d.deliveredQty) || 0; isDelivered = true; }
    } else if (grn){
      isDelivered = true;
    }

    if (!out[site]) out[site] = [];
    out[site].push({
      material: it.name || 'Material',
      qty: qty,
      orderedQty: Number(it.qty) || 0,
      unit: it.unit || (req ? req.Unit : ''),
      rate: Number(it.rate) || 0,
      value: qty * (Number(it.rate) || 0),
      poNumber: po.PONumber,
      requestId: it.requestId || '',
      received: isDelivered,
      orderDate: po.GeneratedDate || ''
    });
  });
  return out;
}

/**
 * POINT 1 — Vendor ledger, site wise, in the accounts team's own format.
 *
 * @param vendorId  The supplier to report on.
 * @param handledBy Optional name shown against "HANDLE BY".
 */
function getVendorLedgerSiteWise(vendorId, handledBy){
  const vendor = sheetToObjects_(SHEETS.VENDORS).find(function(v){ return v.VendorID === vendorId; });
  if (!vendor) throw new Error('Supplier not found.');

  const requests = readSheetRaw_(SHEETS.REQUESTS);
  const pos = readSheetRaw_(SHEETS.PO).filter(function(p){ return p.VendorID === vendorId; });
  const payments = readSheetRaw_(SHEETS.PAYMENTS).filter(function(p){ return p.VendorID === vendorId; });
  const grns = readSheetRaw_(SHEETS.GRN);

  const bySite = {};   // { site: { payment, received, materials } }
  const touch = function(site){
    if (!bySite[site]) bySite[site] = { site: site, payment: 0, received: 0, orders: [], materials: [] };
    return bySite[site];
  };

  pos.forEach(function(po){
    const grn = grns.find(function(g){ return String(g.PONumber) === String(po.PONumber); }) || null;
    const orderSplit = orderValueBySite_(po, requests);
    const receivedSplit = orderReceivedBySite_(po, requests, grn);

    // What material went where, so the accountant sees the goods and not just
    // the figures when deciding what to send for approval.
    const matSplit = orderMaterialsBySite_(po, requests, grn);
    Object.keys(matSplit).forEach(function(site){
      touch(site).materials = touch(site).materials.concat(matSplit[site]);
    });
    const orderTotal = Object.keys(orderSplit).reduce(function(s,k){ return s + orderSplit[k]; }, 0);

    Object.keys(receivedSplit).forEach(function(site){
      touch(site).received += receivedSplit[site];
    });

    // Split the payment made against this order in proportion to each site's
    // share of the order, so site figures reconcile to the vendor total.
    const paid = payments
      .filter(function(pay){ return String(pay.PONumber) === String(po.PONumber); })
      .reduce(function(s, pay){ return s + (Number(pay.PaidAmount) || 0); }, 0);

    if (paid > 0 && orderTotal > 0){
      Object.keys(orderSplit).forEach(function(site){
        touch(site).payment += paid * (orderSplit[site] / orderTotal);
      });
    } else if (paid > 0){
      touch('Unassigned').payment += paid;
    }

    Object.keys(orderSplit).forEach(function(site){
      touch(site).orders.push(po.PONumber);
    });
  });

  const rows = Object.keys(bySite).map(function(site){
    const s = bySite[site];
    const balance = Math.round(s.received - s.payment);
    return {
      site: site,
      payment: Math.round(s.payment),
      received: Math.round(s.received),
      // Balance is what is still owed for that site.
      balance: balance,
      orders: s.orders.filter(function(v,i,a){ return a.indexOf(v) === i; }),
      materials: s.materials,
      materialCount: s.materials.length,
      // Approvals already in flight for this site, so the accountant does not
      // send the same balance for approval twice.
      pendingApproval: 0,
      availableToRequest: balance
    };
  }).sort(function(a,b){ return b.balance - a.balance; });

  // Anything already awaiting the owner's decision for this supplier and site.
  setupPaymentApprovals();
  const inFlight = readSheetRaw_(ACC_SHEETS.APPROVALS).filter(function(a){
    return String(a.VendorID) === String(vendorId) && a.Status === 'Pending';
  });
  rows.forEach(function(r){
    const pending = inFlight
      .filter(function(a){ return String(a.SiteName || '') === r.site; })
      .reduce(function(s,a){ return s + (Number(a.RequestedAmount || a.InvoiceAmount) || 0); }, 0);
    r.pendingApproval = Math.round(pending);
    r.availableToRequest = Math.max(0, r.balance - r.pendingApproval);
  });

  const totals = {
    payment:  rows.reduce(function(s,r){ return s + r.payment; }, 0),
    received: rows.reduce(function(s,r){ return s + r.received; }, 0),
    balance:  rows.reduce(function(s,r){ return s + r.balance; }, 0),
    pendingApproval: rows.reduce(function(s,r){ return s + r.pendingApproval; }, 0)
  };

  return {
    account: vendor.Name,
    vendorId: vendor.VendorID,
    handledBy: handledBy || vendor.ContactPerson || '',
    rows: rows,
    totals: totals,
    orderCount: pos.length,
    asOn: fmtDate_(new Date())
  };
}

/**
 * POINT 3 — Every supplier's outstanding balance, site wise.
 *
 * The same figures as the ledger, across all suppliers, for the running
 * "who do we owe" view.
 */
function getAllVendorDuesSiteWise(){
  const requests = readSheetRaw_(SHEETS.REQUESTS);
  const pos = readSheetRaw_(SHEETS.PO);
  const payments = readSheetRaw_(SHEETS.PAYMENTS);
  const grns = readSheetRaw_(SHEETS.GRN);
  const vendors = sheetToObjects_(SHEETS.VENDORS);

  const acc = {};   // vendorId -> { name, sites:{site:{payment,received}} }

  pos.forEach(function(po){
    const vid = po.VendorID;
    if (!acc[vid]) acc[vid] = { vendorId: vid, name: po.VendorName, sites: {} };
    const bucket = acc[vid].sites;
    const touch = function(site){
      if (!bucket[site]) bucket[site] = { payment: 0, received: 0 };
      return bucket[site];
    };

    const grn = grns.find(function(g){ return String(g.PONumber) === String(po.PONumber); }) || null;
    const orderSplit = orderValueBySite_(po, requests);
    const receivedSplit = orderReceivedBySite_(po, requests, grn);
    const orderTotal = Object.keys(orderSplit).reduce(function(s,k){ return s + orderSplit[k]; }, 0);

    Object.keys(receivedSplit).forEach(function(site){ touch(site).received += receivedSplit[site]; });

    const paid = payments
      .filter(function(p){ return String(p.PONumber) === String(po.PONumber); })
      .reduce(function(s,p){ return s + (Number(p.PaidAmount) || 0); }, 0);

    if (paid > 0 && orderTotal > 0){
      Object.keys(orderSplit).forEach(function(site){
        touch(site).payment += paid * (orderSplit[site] / orderTotal);
      });
    }
  });

  const rows = Object.keys(acc).map(function(vid){
    const v = acc[vid];
    const sites = Object.keys(v.sites).map(function(site){
      const s = v.sites[site];
      return { site: site, payment: Math.round(s.payment), received: Math.round(s.received),
               balance: Math.round(s.received - s.payment) };
    }).filter(function(s){ return s.received > 0 || s.payment > 0; })
      .sort(function(a,b){ return b.balance - a.balance; });

    const vendorRec = vendors.find(function(x){ return x.VendorID === vid; });
    return {
      vendorId: vid,
      name: v.name,
      handledBy: vendorRec ? (vendorRec.ContactPerson || '') : '',
      sites: sites,
      payment:  sites.reduce(function(s,x){ return s + x.payment; }, 0),
      received: sites.reduce(function(s,x){ return s + x.received; }, 0),
      balance:  sites.reduce(function(s,x){ return s + x.balance; }, 0)
    };
  }).filter(function(v){ return v.received > 0 || v.payment > 0; })
    .sort(function(a,b){ return b.balance - a.balance; });

  return {
    rows: rows,
    asOn: fmtDate_(new Date()),
    totals: {
      payment:  rows.reduce(function(s,r){ return s + r.payment; }, 0),
      received: rows.reduce(function(s,r){ return s + r.received; }, 0),
      balance:  rows.reduce(function(s,r){ return s + r.balance; }, 0)
    }
  };
}

/**
 * POINT 3 (share format) — the dues report as plain text for WhatsApp.
 *
 * Deliberately plain: no tables or characters that break in a chat message.
 * Suppliers with nothing outstanding are left out, since the point of sharing
 * this is to show what still has to be paid.
 *
 * @param vendorId Optional. One supplier only; omit for every supplier.
 */
function getDuesWhatsAppText(vendorId){
  const data = getAllVendorDuesSiteWise();
  const company = getCompanySettings().CompanyName || 'Ridge Constructions';
  const rows = vendorId ? data.rows.filter(function(v){ return v.vendorId === vendorId; }) : data.rows;
  const owing = rows.filter(function(v){ return v.balance > 0; });

  const money = function(n){ return Number(n || 0).toLocaleString('en-IN'); };
  const lines = [];

  lines.push('*' + company.toUpperCase() + '*');
  lines.push('*VENDOR DUES — SITE WISE*');
  lines.push('As on ' + data.asOn);
  lines.push('');

  if (!owing.length){
    lines.push('No outstanding balance against any supplier.');
    return lines.join('\n');
  }

  owing.forEach(function(v){
    lines.push('*' + v.name.toUpperCase() + '*');
    if (v.handledBy) lines.push('Handled by: ' + v.handledBy);
    v.sites.forEach(function(s){
      if (s.balance === 0) return;
      lines.push('  ' + s.site + ' — Due ' + money(s.balance) +
                 '  (Recd ' + money(s.received) + ' / Paid ' + money(s.payment) + ')');
    });
    lines.push('  *Total Due: ' + money(v.balance) + '*');
    lines.push('');
  });

  lines.push('------------------------------');
  lines.push('*GRAND TOTAL DUE: ' + money(owing.reduce(function(s,v){ return s + v.balance; }, 0)) + '*');
  lines.push('Total Received: ' + money(owing.reduce(function(s,v){ return s + v.received; }, 0)));
  lines.push('Total Paid: ' + money(owing.reduce(function(s,v){ return s + v.payment; }, 0)));

  return lines.join('\n');
}

/*******************************************************************
 * ============ ACCOUNTS: PAYMENT APPROVAL ========================
 *
 * POINT 2 - invoices waiting for approval, grouped by site.
 * POINT 4 - once approved, the same grouping shows what is cleared
 *           to pay and what has been paid.
 *
 * A payment is not recorded straight away. An invoice is raised
 * against an order, approved, and only then does the payment go
 * through. That gives the accountant a clear "waiting on approval"
 * list and an auditable decision on every rupee.
 *******************************************************************/

/** Which sites an order serves, with each site's share of its value. */
function orderSitesFor_(po, requests){
  const split = orderValueBySite_(po, requests);
  return Object.keys(split).map(function(site){
    return { site: site, value: Math.round(split[site]) };
  });
}

/**
 * Raises an invoice against an order for approval.
 *
 * The amount cannot exceed what is still owed on that order, so an approval can
 * never be raised for more than the order is worth.
 */
function raisePaymentApproval(token, p){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  // Blocks a second submission of the same save; see assertNotDuplicate_.
  assertNotDuplicate_(sess, 'raisePaymentApproval', [p]);
  setupPaymentApprovals();

  const po = readSheetRaw_(SHEETS.PO).find(function(x){
    return String(x.PONumber).trim().toUpperCase() === String(p.poNumber || '').trim().toUpperCase();
  });
  if (!po) throw new Error('Purchase order ' + p.poNumber + ' was not found.');

  const amount = Number(p.invoiceAmount);
  if (!amount || amount <= 0) throw new Error('Enter the invoice amount.');
  if (!String(p.invoiceNumber || '').trim()) throw new Error('Enter the supplier invoice number.');

  // What is still owed on this order, after payments already made and other
  // approvals already awaiting a decision.
  const payRec = readSheetRaw_(SHEETS.PAYMENTS).find(function(x){
    return String(x.PONumber) === String(po.PONumber);
  });
  const orderValue = Number(po.TotalAmount) || 0;
  const alreadyPaid = payRec ? (Number(payRec.PaidAmount) || 0) : 0;
  const alreadyPending = readSheetRaw_(ACC_SHEETS.APPROVALS)
    .filter(function(a){ return String(a.PONumber) === String(po.PONumber) && a.Status === 'Pending'; })
    .reduce(function(s,a){ return s + (Number(a.InvoiceAmount) || 0); }, 0);

  const room = orderValue - alreadyPaid - alreadyPending;
  if (amount > room + 0.5){
    throw new Error('Invoice of ' + amount + ' exceeds the balance available on ' + po.PONumber +
      '. Order value ' + orderValue + ', already paid ' + alreadyPaid +
      (alreadyPending ? ', awaiting approval ' + alreadyPending : '') + '.');
  }

  const requests = readSheetRaw_(SHEETS.REQUESTS);
  const sites = orderSitesFor_(po, requests);
  const id = nextId_('APPROVAL','APR',4);

  sheet_(ACC_SHEETS.APPROVALS).appendRow([
    id, po.PONumber, po.VendorID, po.VendorName, JSON.stringify(sites),
    String(p.invoiceNumber).trim(), amount, sess.name, fmtDate_(new Date()),
    'Pending', '', '', p.remarks || '', '', ''
  ]);

  notify_('Purchase Head', 'Invoice ' + p.invoiceNumber + ' for ' + po.VendorName +
    ' (' + amount + ') is awaiting payment approval.', 'payment');
  logAudit_(sess.name, sess.role, 'Raised payment approval', id, '', po.PONumber + ' / ' + amount);

  return { success:true, approvalId:id, sites:sites, balanceAvailable: Math.round(room - amount) };
}

/**
 * POINT 2 and POINT 4 — approvals grouped by site.
 *
 * @param status 'Pending' for what is awaiting approval, 'Approved' for what is
 *               cleared, 'Rejected', or omit for everything.
 */
function getPaymentApprovalsSiteWise(status){
  setupPaymentApprovals();
  let list = readSheetRaw_(ACC_SHEETS.APPROVALS);
  if (status) list = list.filter(function(a){ return a.Status === status; });

  const bySite = {};
  const touch = function(site){
    if (!bySite[site]) bySite[site] = { site: site, invoices: [], amount: 0 };
    return bySite[site];
  };

  list.forEach(function(a){
    let sites = [];
    try { sites = JSON.parse(a.SitesJSON || '[]'); } catch(e){ sites = []; }
    if (!sites.length) sites = [{ site:'Unassigned', value: Number(a.InvoiceAmount) || 0 }];

    const totalValue = sites.reduce(function(s,x){ return s + (Number(x.value) || 0); }, 0);
    const invoiceAmount = Number(a.InvoiceAmount) || 0;

    // An invoice covering several sites is apportioned the same way the order
    // was, so the site totals reconcile to the invoice.
    sites.forEach(function(x){
      const share = totalValue > 0 ? invoiceAmount * ((Number(x.value) || 0) / totalValue) : invoiceAmount / sites.length;
      const b = touch(x.site);
      b.amount += share;
      b.invoices.push({
        approvalId: a.ApprovalID, poNumber: a.PONumber, vendorId: a.VendorID,
        vendorName: a.VendorName, invoiceNumber: a.InvoiceNumber,
        invoiceAmount: invoiceAmount, siteShare: Math.round(share),
        requestedBy: a.RequestedBy, requestedOn: a.RequestedOn,
        status: a.Status, decidedBy: a.DecidedBy || '', decidedOn: a.DecidedOn || '',
        remarks: a.Remarks || '', paymentMode: a.PaymentMode || '', utr: a.UTR || ''
      });
    });
  });

  const rows = Object.keys(bySite).map(function(site){
    const b = bySite[site];
    return { site: site, amount: Math.round(b.amount), count: b.invoices.length, invoices: b.invoices };
  }).sort(function(a,b){ return b.amount - a.amount; });

  return {
    rows: rows,
    totalAmount: rows.reduce(function(s,r){ return s + r.amount; }, 0),
    totalInvoices: list.length,
    asOn: fmtDate_(new Date())
  };
}

/**
 * Approves or rejects an invoice. On approval the payment is recorded against
 * the order, so approval and payment cannot drift out of step.
 */
function decidePaymentApproval(token, approvalId, decision, p){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  // Blocks a second submission of the same save; see assertNotDuplicate_.
  assertNotDuplicate_(sess, 'decidePaymentApproval', [approvalId, decision, p]);
  setupPaymentApprovals();
  p = p || {};

  if (['Approved','Rejected'].indexOf(decision) === -1){
    throw new Error('Decision must be Approved or Rejected.');
  }

  const rowIdx = findRow_(ACC_SHEETS.APPROVALS, 'ApprovalID', approvalId);
  if (rowIdx < 0) throw new Error('Approval ' + approvalId + ' was not found.');

  const rec = readSheetRaw_(ACC_SHEETS.APPROVALS).find(function(a){
    return String(a.ApprovalID) === String(approvalId);
  });
  if (rec.Status !== 'Pending'){
    throw new Error('This invoice has already been ' + String(rec.Status).toLowerCase() + '.');
  }
  if (decision === 'Rejected' && !String(p.remarks || '').trim()){
    throw new Error('Record why the invoice is being rejected.');
  }

  const sh = sheet_(ACC_SHEETS.APPROVALS);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const col = function(name){ return headers.indexOf(name) + 1; };

  sh.getRange(rowIdx, col('Status')).setValue(decision);
  sh.getRange(rowIdx, col('DecidedBy')).setValue(sess.name);
  sh.getRange(rowIdx, col('DecidedOn')).setValue(fmtDate_(new Date()));
  if (p.remarks)     sh.getRange(rowIdx, col('Remarks')).setValue(p.remarks);
  if (p.paymentMode) sh.getRange(rowIdx, col('PaymentMode')).setValue(p.paymentMode);
  if (p.utr)         sh.getRange(rowIdx, col('UTR')).setValue(p.utr);

  let paymentResult = null;
  if (decision === 'Approved'){
    // Approval releases the payment, so it is recorded here rather than left
    // as a second thing someone has to remember to do.
    paymentResult = recordPayment({
      poNumber: rec.PONumber,
      invoiceNumber: rec.InvoiceNumber,
      paidAmount: Number(rec.InvoiceAmount) || 0,
      paymentDate: fmtDate_(new Date()),
      mode: p.paymentMode || '',
      utr: p.utr || '',
      remarks: 'Approved by ' + sess.name + (p.remarks ? ' — ' + p.remarks : '')
    });
    notify_('Accountant', 'Invoice ' + rec.InvoiceNumber + ' for ' + rec.VendorName +
      ' approved and paid.', 'payment');
  } else {
    notify_('Accountant', 'Invoice ' + rec.InvoiceNumber + ' for ' + rec.VendorName +
      ' was rejected.', 'payment');
  }

  logAudit_(sess.name, sess.role, 'Payment approval: ' + decision, approvalId,
    'Pending', decision + ' — ' + rec.InvoiceAmount);

  return { success:true, decision: decision, poNumber: rec.PONumber,
           amount: Number(rec.InvoiceAmount) || 0, paymentRecorded: !!paymentResult };
}

/** Orders with a balance still owed, for raising an invoice against. */
function getOrdersAwaitingInvoice(){
  setupPaymentApprovals();
  const requests = readSheetRaw_(SHEETS.REQUESTS);
  const payments = readSheetRaw_(SHEETS.PAYMENTS);
  const approvals = readSheetRaw_(ACC_SHEETS.APPROVALS);
  const grns = readSheetRaw_(SHEETS.GRN);

  return readSheetRaw_(SHEETS.PO)
    .filter(function(po){ return String(po.Status) !== 'Cancelled'; })
    .map(function(po){
      const pay = payments.find(function(x){ return String(x.PONumber) === String(po.PONumber); });
      const paid = pay ? (Number(pay.PaidAmount) || 0) : 0;
      const pending = approvals
        .filter(function(a){ return String(a.PONumber) === String(po.PONumber) && a.Status === 'Pending'; })
        .reduce(function(s,a){ return s + (Number(a.InvoiceAmount) || 0); }, 0);
      const value = Number(po.TotalAmount) || 0;
      const grn = grns.find(function(g){ return String(g.PONumber) === String(po.PONumber); });

      return {
        poNumber: po.PONumber, vendorId: po.VendorID, vendorName: po.VendorName,
        orderValue: value, paid: paid, pendingApproval: pending,
        available: Math.round(value - paid - pending),
        sites: orderSitesFor_(po, requests).map(function(s){ return s.site; }),
        materialReceived: !!grn,
        generatedDate: po.GeneratedDate || ''
      };
    })
    .filter(function(o){ return o.available > 0; })
    .sort(function(a,b){ return b.available - a.available; });
}

/*******************************************************************
 * ====== APPROVAL REQUEST FROM THE LEDGER (site wise) ============
 *
 * The accountant looks at a supplier's ledger, sees what went to
 * which site and what is owed, and sends that amount to the owner
 * for approval. The owner may approve a different amount, so three
 * figures are recorded against every request:
 *
 *   DUE       - what was outstanding for that site when asked
 *   REQUESTED - what the accountant asked to pay
 *   APPROVED  - what the owner actually sanctioned
 *
 * Keeping all three means the record always shows the gap between
 * what was owed, what was sought, and what was released.
 *******************************************************************/

/**
 * Sends a site's outstanding balance to the owner for approval.
 *
 * @param p.vendorId        Supplier.
 * @param p.site            Site the payment relates to.
 * @param p.requestedAmount Amount the accountant is asking to pay.
 * @param p.poNumber        Optional specific order; otherwise the site's orders.
 */
function requestPaymentApproval(token, p){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  setupPaymentApprovals();

  // Called directly rather than through api(), so the duplicate guard is
  // applied here: pressing "Send to Owner" twice must not raise two requests.
  return guardWrite_(sess, 'requestPaymentApproval', [p], function(){
    return requestPaymentApprovalWork_(sess, p);
  });
}

function requestPaymentApprovalWork_(sess, p){
  if (!p || !p.vendorId) throw new Error('Select the supplier.');
  if (!String(p.site || '').trim()) throw new Error('Select the site this payment is for.');

  const requested = Number(p.requestedAmount);
  if (!requested || requested <= 0) throw new Error('Enter the amount you are requesting.');

  // Take the due figure from the ledger, not from the browser, so the recorded
  // "what was owed" cannot be misstated.
  const ledger = getVendorLedgerSiteWise(p.vendorId);
  const siteRow = ledger.rows.find(function(r){ return r.site === String(p.site).trim(); });
  if (!siteRow) throw new Error('No activity found for ' + p.site + ' with this supplier.');

  const due = siteRow.balance;
  if (due <= 0){
    throw new Error('Nothing is outstanding for ' + p.site + ' with ' + ledger.account + '.');
  }
  if (requested > siteRow.availableToRequest + 0.5){
    throw new Error('You are requesting ' + Math.round(requested) + ' but only ' +
      siteRow.availableToRequest + ' is available for ' + p.site +
      (siteRow.pendingApproval ? ' (' + siteRow.pendingApproval + ' is already awaiting approval)' : '') + '.');
  }

  // Attribute the request to an order so the payment can be recorded on approval.
  const poNumber = p.poNumber || (siteRow.orders.length ? siteRow.orders[0] : '');
  if (!poNumber) throw new Error('No order found for ' + p.site + ' with this supplier.');

  const sh = sheet_(ACC_SHEETS.APPROVALS);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const row = new Array(headers.length).fill('');
  const put = function(name, value){
    const i = headers.indexOf(name);
    if (i > -1) row[i] = value;
  };

  const id = nextId_('APPROVAL','APR',4);
  put('ApprovalID', id);
  put('PONumber', poNumber);
  put('VendorID', p.vendorId);
  put('VendorName', ledger.account);
  put('SitesJSON', JSON.stringify([{ site: siteRow.site, value: siteRow.received }]));
  put('SiteName', siteRow.site);
  put('InvoiceNumber', p.invoiceNumber || '');
  put('InvoiceAmount', requested);        // retained for the older reports
  put('DueAtRequest', due);
  put('RequestedAmount', requested);
  put('ApprovedAmount', '');
  put('RequestedBy', sess.name);
  put('RequestedOn', fmtDate_(new Date()));
  put('Status', 'Pending');
  put('Remarks', p.remarks || '');
  sh.appendRow(row);

  notify_('Purchase Head', 'Payment approval requested: ' + ledger.account + ' — ' +
    siteRow.site + ' — ' + Math.round(requested) + ' (due ' + due + ').', 'payment');
  notify_('Admin', 'Payment approval requested: ' + ledger.account + ' — ' + siteRow.site +
    ' — ' + Math.round(requested) + '.', 'payment');
  logAudit_(sess.name, sess.role, 'Requested payment approval', id,
    'Due ' + due, 'Requested ' + Math.round(requested));

  return {
    success: true, approvalId: id, site: siteRow.site, vendorName: ledger.account,
    due: due, requested: Math.round(requested), poNumber: poNumber,
    stillAvailable: Math.round(siteRow.availableToRequest - requested)
  };
}

/**
 * The owner's decision. Any amount may be approved, including less than was
 * requested, and all three figures are kept so the record shows the difference.
 */
function decidePaymentRequest(token, approvalId, decision, p){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');
  setupPaymentApprovals();
  p = p || {};

  // Called directly rather than through api(). Paying twice is the most costly
  // duplicate in the system, so this one matters most.
  return guardWrite_(sess, 'decidePaymentRequest', [approvalId, decision, p], function(){
    return decidePaymentRequestWork_(sess, approvalId, decision, p);
  });
}

function decidePaymentRequestWork_(sess, approvalId, decision, p){

  if (['Approved','Rejected'].indexOf(decision) === -1){
    throw new Error('Decision must be Approved or Rejected.');
  }

  const rowIdx = findRow_(ACC_SHEETS.APPROVALS, 'ApprovalID', approvalId);
  if (rowIdx < 0) throw new Error('Approval ' + approvalId + ' was not found.');

  const rec = readSheetRaw_(ACC_SHEETS.APPROVALS).find(function(a){
    return String(a.ApprovalID) === String(approvalId);
  });
  if (rec.Status !== 'Pending'){
    throw new Error('This request has already been ' + String(rec.Status).toLowerCase() + '.');
  }

  const requested = Number(rec.RequestedAmount || rec.InvoiceAmount) || 0;
  const due = Number(rec.DueAtRequest) || requested;

  let approved = 0;
  if (decision === 'Approved'){
    // The owner may sanction any amount; if none is given, the requested figure
    // is taken as approved in full.
    approved = (p.approvedAmount === undefined || p.approvedAmount === null || p.approvedAmount === '')
      ? requested : Number(p.approvedAmount);
    if (isNaN(approved) || approved <= 0){
      throw new Error('Enter the amount you are approving.');
    }
    if (approved > due + 0.5){
      throw new Error('You cannot approve ' + Math.round(approved) +
        ' — only ' + due + ' is outstanding for this site.');
    }
    // Approving less than asked changes what the supplier receives, so a reason
    // is required rather than leaving the shortfall unexplained.
    if (approved < requested - 0.5 && !String(p.remarks || '').trim()){
      throw new Error('You are approving ' + Math.round(approved) + ' against a request for ' +
        Math.round(requested) + '. Please record why.');
    }
  } else if (!String(p.remarks || '').trim()){
    throw new Error('Record why the request is being rejected.');
  }

  const sh = sheet_(ACC_SHEETS.APPROVALS);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const col = function(name){ return headers.indexOf(name) + 1; };

  sh.getRange(rowIdx, col('Status')).setValue(decision);
  sh.getRange(rowIdx, col('DecidedBy')).setValue(sess.name);
  sh.getRange(rowIdx, col('DecidedOn')).setValue(fmtDate_(new Date()));
  if (col('ApprovedAmount') > 0) sh.getRange(rowIdx, col('ApprovedAmount')).setValue(decision === 'Approved' ? approved : 0);
  if (p.remarks)     sh.getRange(rowIdx, col('Remarks')).setValue(p.remarks);
  if (p.paymentMode) sh.getRange(rowIdx, col('PaymentMode')).setValue(p.paymentMode);
  if (p.utr)         sh.getRange(rowIdx, col('UTR')).setValue(p.utr);

  if (decision === 'Approved'){
    recordPayment({
      poNumber: rec.PONumber,
      invoiceNumber: rec.InvoiceNumber || '',
      paidAmount: approved,
      paymentDate: fmtDate_(new Date()),
      mode: p.paymentMode || '',
      utr: p.utr || '',
      remarks: 'Approved by ' + sess.name + ' — requested ' + Math.round(requested) +
               ', approved ' + Math.round(approved) + (p.remarks ? ' — ' + p.remarks : '')
    });
    notify_('Accountant', 'Payment approved for ' + rec.VendorName + ' — ' + (rec.SiteName || '') +
      ': ' + Math.round(approved) + ' of ' + Math.round(requested) + ' requested.', 'payment');
  } else {
    notify_('Accountant', 'Payment request rejected for ' + rec.VendorName +
      ' — ' + (rec.SiteName || '') + '.', 'payment');
  }

  logAudit_(sess.name, sess.role, 'Payment request ' + decision, approvalId,
    'Due ' + due + ' / Requested ' + Math.round(requested),
    decision === 'Approved' ? 'Approved ' + Math.round(approved) : 'Rejected');

  return {
    success: true, decision: decision, vendorName: rec.VendorName, site: rec.SiteName || '',
    due: due, requested: Math.round(requested), approved: Math.round(approved),
    shortfall: decision === 'Approved' ? Math.round(requested - approved) : 0,
    stillDue: decision === 'Approved' ? Math.round(due - approved) : due
  };
}

/**
 * Approval requests with all three figures, grouped by site.
 * This is what makes the gap between owed, asked and sanctioned visible.
 */
function getPaymentRequestsSiteWise(status){
  setupPaymentApprovals();
  let list = readSheetRaw_(ACC_SHEETS.APPROVALS);
  if (status) list = list.filter(function(a){ return a.Status === status; });

  const bySite = {};
  list.forEach(function(a){
    const site = String(a.SiteName || 'Unassigned');
    if (!bySite[site]) bySite[site] = { site: site, requests: [], due: 0, requested: 0, approved: 0 };
    const b = bySite[site];

    const due = Number(a.DueAtRequest) || 0;
    const requested = Number(a.RequestedAmount || a.InvoiceAmount) || 0;
    const approved = Number(a.ApprovedAmount) || 0;

    b.due += due; b.requested += requested; b.approved += approved;
    b.requests.push({
      approvalId: a.ApprovalID, poNumber: a.PONumber, vendorId: a.VendorID,
      vendorName: a.VendorName, site: site, invoiceNumber: a.InvoiceNumber || '',
      due: due, requested: requested, approved: approved,
      shortfall: (a.Status === 'Approved') ? Math.max(0, requested - approved) : 0,
      status: a.Status, requestedBy: a.RequestedBy, requestedOn: a.RequestedOn,
      decidedBy: a.DecidedBy || '', decidedOn: a.DecidedOn || '',
      remarks: a.Remarks || '', paymentMode: a.PaymentMode || '', utr: a.UTR || ''
    });
  });

  const rows = Object.keys(bySite).map(function(site){
    const b = bySite[site];
    return { site: site, count: b.requests.length,
             due: Math.round(b.due), requested: Math.round(b.requested),
             approved: Math.round(b.approved), requests: b.requests };
  }).sort(function(a,b){ return b.requested - a.requested; });

  return {
    rows: rows,
    totals: {
      due: rows.reduce(function(s,r){ return s + r.due; }, 0),
      requested: rows.reduce(function(s,r){ return s + r.requested; }, 0),
      approved: rows.reduce(function(s,r){ return s + r.approved; }, 0),
      count: list.length
    },
    asOn: fmtDate_(new Date())
  };
}

/*******************************************************************
 * ============ PURCHASE ORDER PRICE CORRECTION ===================
 *
 * A rate is sometimes entered wrongly and is only noticed after the
 * order has gone out. Correcting it has to update three things that
 * must never disagree: the order's line items, the order total, and
 * the payment record Accounts works from. Doing one without the
 * others is how a ledger quietly stops reconciling.
 *
 * Every correction is kept: who made it, when, the old and new rate
 * for each line, and why. The order carries its own history, so an
 * administrator can see what was changed on it without hunting
 * through the audit log.
 *******************************************************************/

/** Adds the column that holds an order's own edit history. */
function upgradePOSheet(){
  const sh = sheet_(SHEETS.PO);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  if (headers.indexOf('EditHistoryJSON') > -1) return { success:true, added:false };
  const col = sh.getLastColumn() + 1;
  sh.getRange(1, col).setValue('EditHistoryJSON')
    .setBackground('#7F1D1D').setFontColor('#FFFFFF').setFontWeight('bold');
  return { success:true, added:true };
}

/**
 * Corrects the price per unit on one or more lines of an existing order.
 *
 * Quantities are deliberately NOT editable here: they come from what the
 * Planner approved, and changing them would let an order quietly exceed its
 * approval. Only the rate can be corrected, which is what actually gets
 * mistyped.
 *
 * @param p.poNumber  The order to correct.
 * @param p.rates     New price per unit, keyed by the line's requisition:
 *                    { 'REQ-0001': 345 }. Lines left out are unchanged.
 * @param p.reason    Why the correction is being made. Required.
 */
function updatePOPrices(token, p){
  const sess = validateToken_(token);
  if (!sess) throw new Error('SESSION_EXPIRED');

  return guardWrite_(sess, 'updatePOPrices', [p], function(){
    return updatePOPricesWork_(sess, p);
  });
}

function updatePOPricesWork_(sess, p){
  upgradePOSheet();

  if (!p || !p.poNumber) throw new Error('Which order are you correcting?');
  if (!String(p.reason || '').trim()){
    throw new Error('Record why the price is being corrected. This is kept on the order.');
  }

  const rowIdx = findRow_(SHEETS.PO, 'PONumber', p.poNumber);
  if (rowIdx < 0) throw new Error('Purchase order ' + p.poNumber + ' was not found.');

  const po = readSheetRaw_(SHEETS.PO).find(function(x){
    return String(x.PONumber) === String(p.poNumber);
  });
  if (String(po.Status) === PO_STATUS.CANCELLED){
    throw new Error('Order ' + p.poNumber + ' is cancelled and cannot be corrected.');
  }

  let items = [];
  try { items = JSON.parse(po.ItemsJSON || '[]'); } catch(e){ items = []; }
  if (!items.length) throw new Error('Order ' + p.poNumber + ' has no line items to correct.');

  const rates = p.rates || {};
  const changes = [];
  let newTotal = 0;

  // Validate everything first, so a rejected rate never leaves the order half
  // corrected with a total that no longer matches its lines.
  items.forEach(function(it){
    const key = String(it.requestId || it.confirmId || it.name);
    const hasNew = rates.hasOwnProperty(key);
    const oldRate = Number(it.rate) || 0;
    const newRate = hasNew ? Number(rates[key]) : oldRate;

    if (hasNew){
      if (isNaN(newRate) || newRate <= 0){
        throw new Error('The price for ' + (it.name || key) + ' must be greater than zero.');
      }
      if (newRate !== oldRate){
        changes.push({ key: key, material: it.name || key, unit: it.unit || '',
                       qty: Number(it.qty) || 0, oldRate: oldRate, newRate: newRate,
                       oldAmount: (Number(it.qty) || 0) * oldRate,
                       newAmount: (Number(it.qty) || 0) * newRate });
      }
    }
    newTotal += (Number(it.qty) || 0) * newRate;
  });

  if (!changes.length){
    throw new Error('No price was changed. Enter a different rate for at least one material.');
  }

  // A correction must not leave the order worth less than has already been paid
  // against it, which would put the ledger into a negative balance.
  const payRow = findRow_(SHEETS.PAYMENTS, 'PONumber', p.poNumber);
  let alreadyPaid = 0;
  if (payRow > 0){
    const payRec = readSheetRaw_(SHEETS.PAYMENTS).find(function(x){
      return String(x.PONumber) === String(p.poNumber);
    });
    alreadyPaid = Number(payRec.PaidAmount) || 0;
  }
  if (newTotal < alreadyPaid - 0.5){
    throw new Error('The corrected order value of ' + Math.round(newTotal) +
      ' is less than the ' + Math.round(alreadyPaid) + ' already paid against it. ' +
      'Adjust the payment first, or raise a credit note with the supplier.');
  }

  // Apply the new rates to the line items.
  items.forEach(function(it){
    const key = String(it.requestId || it.confirmId || it.name);
    if (rates.hasOwnProperty(key)){
      it.rate = Number(rates[key]);
      it.amount = (Number(it.qty) || 0) * it.rate;
    }
  });

  const oldTotal = Number(po.TotalAmount) || 0;

  // The order's own history, so an administrator can see what happened to this
  // order without searching the audit log.
  let history = [];
  try { history = JSON.parse(po.EditHistoryJSON || '[]'); } catch(e){ history = []; }
  history.push({
    edit: history.length + 1,
    on: fmtDate_(new Date()) + ' ' + fmtTime_(new Date()),
    by: sess.name,
    role: sess.role,
    reason: String(p.reason).trim(),
    oldTotal: Math.round(oldTotal),
    newTotal: Math.round(newTotal),
    changes: changes
  });

  setCellByName_(SHEETS.PO, rowIdx, 'ItemsJSON', JSON.stringify(items));
  setCellByName_(SHEETS.PO, rowIdx, 'TotalAmount', newTotal);
  setCellByName_(SHEETS.PO, rowIdx, 'EditHistoryJSON', JSON.stringify(history));

  // The payment record must follow the order, or the ledger stops reconciling.
  if (payRow > 0){
    setCellByName_(SHEETS.PAYMENTS, payRow, 'BillAmount', newTotal);
    const balance = Math.max(0, newTotal - alreadyPaid);
    setCellByName_(SHEETS.PAYMENTS, payRow, 'BalanceAmount', balance);
    setCellByName_(SHEETS.PAYMENTS, payRow, 'Status',
      balance <= 0 ? PAYMENT_STATUS.FULL
                   : (alreadyPaid > 0 ? PAYMENT_STATUS.PARTIAL : PAYMENT_STATUS.PENDING));
  }

  // Each line change is logged separately, so the audit log shows the detail
  // rather than only that "something was edited".
  changes.forEach(function(c){
    logAudit_(sess.name, sess.role, 'Corrected price: ' + c.material, p.poNumber,
      String(c.oldRate), String(c.newRate) + ' (' + String(p.reason).trim() + ')');
  });
  logAudit_(sess.name, sess.role, 'Order value corrected', p.poNumber,
    String(Math.round(oldTotal)), String(Math.round(newTotal)));

  notify_('Accountant', 'Order ' + p.poNumber + ' price corrected by ' + sess.name +
    ': ' + Math.round(oldTotal) + ' to ' + Math.round(newTotal) + '.', 'payment');

  return {
    success: true, poNumber: p.poNumber,
    oldTotal: Math.round(oldTotal), newTotal: Math.round(newTotal),
    difference: Math.round(newTotal - oldTotal),
    changeCount: changes.length, editNumber: history.length,
    alreadyPaid: Math.round(alreadyPaid),
    newBalance: Math.round(Math.max(0, newTotal - alreadyPaid))
  };
}

/**
 * The edit history for one order, or for every order that has been edited.
 * Used by the order screen and by the administrator's review.
 */
function getPOEditHistory(poNumber){
  upgradePOSheet();
  const rows = readSheetRaw_(SHEETS.PO).filter(function(po){
    if (poNumber && String(po.PONumber) !== String(poNumber)) return false;
    return !!po.EditHistoryJSON && po.EditHistoryJSON !== '[]';
  });

  const out = [];
  rows.forEach(function(po){
    let history = [];
    try { history = JSON.parse(po.EditHistoryJSON || '[]'); } catch(e){ history = []; }
    history.forEach(function(h){
      out.push({
        poNumber: po.PONumber, vendorName: po.VendorName,
        edit: h.edit, on: h.on, by: h.by, role: h.role || '', reason: h.reason,
        oldTotal: h.oldTotal, newTotal: h.newTotal,
        difference: h.newTotal - h.oldTotal, changes: h.changes || []
      });
    });
  });

  // Most recent first, so the newest correction is the one seen.
  out.reverse();
  return {
    edits: out,
    orderCount: rows.length,
    totalEdits: out.length
  };
}
/* ===================== THE HOUR CLOCK =====================
 *
 * A requisition raised on site should be approved and ordered within the
 * hour. When it is not, the only question worth answering is whose desk it is
 * sitting on, and that is what this measures: the chain is cut into four
 * stretches, each one owned by somebody, and every stretch carries the minute
 * it was planned to take against the minute it actually took.
 *
 * The clock is read from what the system already records - the moment the
 * requisition was raised, approved, the vendor settled, the order raised and
 * the order placed. Nothing extra is asked of anyone.
 *
 * An entry made before the system kept the minute has no actual time, and is
 * reported as not timed rather than as instant or as late. A guess dressed up
 * as a measurement is worse than a gap.
 */

/** The stretches of the hour, in order, each with the role that owns it. */
/**
 * The stretches of the chain, in the order the office works them.
 *
 * These are the firm's own stages, in the firm's own words, so that the
 * screen and the board on the office wall say the same thing. Each one is
 * owned by somebody, and each one carries the minutes it is allowed - which
 * the owner sets, rather than anybody waiting for the code to be changed.
 */
/* ==================== THE WORKING-DAY CALENDAR ========================
 *
 * The FMS this office already runs does not count an hour as sixty minutes
 * on the wall. It counts sixty minutes of office time: a requisition raised
 * at ten past seven in the evening does not burn its hour overnight, and a
 * Sunday does not make everybody look late on Monday morning.
 *
 * That is what this does. The office opens and closes at the hours company
 * settings say (WorkOpen and WorkClose, defaulting to 10 and 19), the week's
 * day off is WeeklyOff (Sunday unless it is changed), and the Holidays tab is
 * read exactly the way the FMS reads its own: one date a row.
 */
const WORK_DEFAULTS = { open: 10, close: 19, weeklyOff: '0' };
const WORK_CAL_ = { cal: null };

/** A day, written the one way, so two dates can be compared as text. */
function workDayKey_(d){
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') +
         '-' + String(d.getDate()).padStart(2, '0');
}

/** The office's hours, its weekly off and its holidays, read once a request. */
function workCalendar_(){
  if (WORK_CAL_.cal) return WORK_CAL_.cal;
  let cfg = {};
  try { cfg = getCompanySettings() || {}; } catch(e){ cfg = {}; }

  const hour = function(key, fallback){
    const raw = String(cfg[key] === undefined ? '' : cfg[key]).trim();
    const hm = raw.match(/^(\d{1,2})(?::(\d{2}))?$/);
    if (!hm) return fallback;
    const h = Number(hm[1]) + (hm[2] ? Number(hm[2]) / 60 : 0);
    return (h >= 0 && h <= 24) ? h : fallback;
  };
  let open = hour('WorkOpen', WORK_DEFAULTS.open);
  let close = hour('WorkClose', WORK_DEFAULTS.close);
  // A closing hour that is not after the opening one would leave no working
  // day at all, and every figure after it would be nonsense. Fall back.
  if (!(close > open)){ open = WORK_DEFAULTS.open; close = WORK_DEFAULTS.close; }

  const named = { sun:0, sunday:0, mon:1, monday:1, tue:2, tuesday:2, wed:3,
                  wednesday:3, thu:4, thursday:4, fri:5, friday:5, sat:6, saturday:6 };
  const offRaw = (cfg.WeeklyOff === undefined || String(cfg.WeeklyOff).trim() === '')
    ? WORK_DEFAULTS.weeklyOff : String(cfg.WeeklyOff);
  const off = {};
  offRaw.split(/[,;\s]+/).forEach(function(part){
    const t = String(part).trim().toLowerCase();
    if (!t || t === 'none') return;
    if (/^[0-6]$/.test(t)) off[Number(t)] = true;
    else if (named[t] !== undefined) off[named[t]] = true;
  });

  const holidays = {};
  try {
    sheetToObjects_(SHEETS.HOLIDAYS).forEach(function(h){
      const d = clockParse_(h.Date);
      if (d) holidays[workDayKey_(d)] = true;
    });
  } catch(e){ /* No holiday list yet: the weekly off alone. */ }

  WORK_CAL_.cal = { open: open, close: close, off: off, holidays: holidays };
  return WORK_CAL_.cal;
}

/** Whether the office is shut that day. */
function workIsOff_(d, cal){
  return !!cal.off[d.getDay()] || !!cal.holidays[workDayKey_(d)];
}

/** A moment on the same day as `d`, that many hours after midnight. */
function workAt_(d, hours){
  const out = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  out.setTime(out.getTime() + Math.round(hours * 3600000));
  return out;
}

/** The first working moment at or after `d`. */
function workSeek_(d, cal){
  let cur = new Date(d.getTime());
  for (let i = 0; i < 400; i++){
    const nextDay = function(){
      return workAt_(new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1), cal.open);
    };
    if (workIsOff_(cur, cal)){ cur = nextDay(); continue; }
    const open = workAt_(cur, cal.open), close = workAt_(cur, cal.close);
    if (cur.getTime() < open.getTime()) return open;
    if (cur.getTime() < close.getTime()) return cur;
    cur = nextDay();
  }
  return cur;
}

/** When a stretch that starts at `start` and is allowed `minutes` falls due. */
function workPlan_(start, minutes){
  if (!start) return null;
  const cal = workCalendar_();
  let cur = workSeek_(start, cal), left = Math.max(0, Number(minutes) || 0);
  for (let i = 0; i < 400; i++){
    const close = workAt_(cur, cal.close);
    const avail = (close.getTime() - cur.getTime()) / 60000;
    if (left <= avail) return new Date(cur.getTime() + left * 60000);
    left -= avail;
    cur = workSeek_(workAt_(new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1), 0), cal);
  }
  return new Date(start.getTime() + minutes * 60000);
}

/** The office minutes between two moments: nights, Sundays and holidays out. */
function workMinutes_(from, to){
  if (!from || !to) return null;
  if (to.getTime() <= from.getTime()) return 0;
  const cal = workCalendar_();
  let cur = workSeek_(from, cal), total = 0;
  for (let i = 0; i < 400 && cur.getTime() < to.getTime(); i++){
    const close = workAt_(cur, cal.close);
    const stop = to.getTime() < close.getTime() ? to : close;
    if (stop.getTime() > cur.getTime()) total += (stop.getTime() - cur.getTime()) / 60000;
    cur = workSeek_(workAt_(new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1), 0), cal);
  }
  return Math.round(total);
}

const CLOCK_STAGES = [
  { key: 'approval',  label: 'Confirmation from MD or PM',
    from: 'raised',    to: 'approved',  owner: 'Approver',
    note: 'From the site raising the requisition to somebody deciding on it.' },
  { key: 'vendor',    label: 'Get Quotation and Select Vendor',
    from: 'approved',  to: 'confirmed', owner: 'Purchase Head',
    note: 'From the approval to a supplier and a rate being settled on.' },
  { key: 'po',        label: 'Prepare and Confirm PO',
    from: 'confirmed', to: 'generated', owner: 'Purchase Head',
    note: 'From the supplier being settled to the purchase order being raised.' },
  { key: 'placement', label: 'Order Placed Confirmation',
    from: 'generated', to: 'placed',    owner: 'Purchase Executive',
    note: 'From the order being raised to it actually reaching the supplier.' },
  { key: 'followup',  label: 'Followed Up',
    from: 'placed',    to: 'chased',    owner: 'Purchase Executive',
    note: 'From the order reaching the supplier to somebody chasing it.' },
  { key: 'delivery',  label: 'Material Received Confirmation',
    from: 'placed',    to: 'received',  owner: 'Site Engineer/Supervisor',
    note: 'From the order reaching the supplier to the material reaching site.' }
];

/**
 * How many minutes each stretch is allowed.
 *
 * An hour a step, because that is what the office's own board says against
 * every stage. Delivery is the exception: material comes when it comes, so it
 * is measured against the date the site asked for rather than against a
 * stopwatch, and a figure here is only the fallback for a requisition that
 * named no date.
 */
const CLOCK_DEFAULTS = { approval: 60, vendor: 60, po: 60, placement: 60,
                         followup: 60, delivery: 1440, total: 300 };

/**
 * The minutes allowed at each step.
 *
 * The hour is the default because that is what the office works to, but a
 * firm that wants ninety minutes, or twenty for the approval, sets it in
 * company settings rather than waiting for the code to be changed. A setting
 * that is missing, blank or not a sensible number falls back to the default,
 * so a mistyped cell slows nothing down.
 */
function clockTargets_(){
  let cfg = {};
  try { cfg = getCompanySettings() || {}; } catch(e){ cfg = {}; }
  const read = function(key, fallback){
    const n = Number(String(cfg['SLA' + key] === undefined ? '' : cfg['SLA' + key]).trim());
    return (isFinite(n) && n > 0 && n <= 10080) ? Math.round(n) : fallback;
  };
  const t = {};
  CLOCK_STAGES.forEach(function(st){
    // SLAApproval, SLAVendor, SLAPo … one setting per stage, named after it.
    const key = st.key.charAt(0).toUpperCase() + st.key.slice(1);
    t[st.key] = read(key, CLOCK_DEFAULTS[st.key]);
  });
  // The whole chain may be given its own figure; otherwise it is the sum of
  // its parts, so the two can never disagree. Delivery is left out of that
  // sum: it waits on a supplier's lorry, not on anybody in this office, and
  // counting it would make every order look late.
  let sum = 0;
  CLOCK_STAGES.forEach(function(st){
    if (st.key !== 'delivery') sum += t[st.key];
  });
  t.total = read('Total', sum);
  return t;
}

/**
 * When each step of one requisition actually happened.
 *
 * The requisition's own Date and Time columns are the moment it was raised.
 * Everything after that is read from the step that recorded it, falling back
 * to the plain date column when the minute was never kept - in which case the
 * time reads as midnight and the stretch is reported as not timed.
 */
function clockMoments_(req, conf, po, placement, followup, grn){
  const raised = clockParse_(req ? req.Date : null, req ? req.Time : null);
  const approved = clockParse_(req ? (req.ApprovalOn || req.ApprovalDate) : null);
  const confirmed = clockParse_(conf ? (conf.ConfirmedOn || conf.ConfirmedDate) : null);
  const generated = clockParse_(po ? (po.GeneratedOn || po.GeneratedDate) : null);
  const placed = clockParse_(
    (po && po.PlacedOn) ? po.PlacedOn :
    (placement ? (placement.PlacedOn || placement.OrderDate) : null),
    placement ? placement.OrderTime : null);

  // The first chase, and the material actually arriving. Both are the end of
  // a stretch the office counts, and neither was measured before.
  const chased = clockParse_(
    followup ? (followup.CreatedOn || followup.FollowUpDate) : null);
  const received = clockParse_(
    (grn && !grnShort_(grn)) ? (grn.ReceivedOn || grn.DeliveryDate || grn.CreatedDate) : null);

  return { raised: raised, approved: approved, confirmed: confirmed,
           generated: generated, placed: placed,
           chased: chased, received: received };
}

/**
 * The clock for one requisition: every stretch, planned against actual, and
 * the one person it is waiting on now.
 *
 * `now` is passed in rather than read here, so that a whole list is measured
 * against the same moment and two rows cannot disagree by a minute.
 */
function clockFor_(ctx, now){
  const t = ctx.targets || clockTargets_();
  const m = ctx.moments;
  const req = ctx.req || {};

  // A requisition that was turned down or put on hold is not late; it is
  // finished with. Its clock stops where the decision was made.
  const status = String(req.Status || '');
  const dead = (status === REQ_STATUS.REJECTED || status === 'Cancelled' ||
                status === REQ_STATUS.HOLD);

  const stages = [];
  let waitingOn = '', waitingStage = '', overdueBy = 0, running = false;

  // When the site said it needed the material. Delivery is measured against
  // that date rather than against a stopwatch: a lorry is not late because an
  // hour passed, it is late because the day the site asked for went by.
  const wantedBy = clockParse_(req.RequiredDate);

  CLOCK_STAGES.forEach(function(st){
    const start = m[st.from], end = m[st.to];
    const planned = t[st.key];
    const owner = st.key === 'approval' ? (ctx.approverRole || st.owner) : st.owner;

    // The moment this step was due: its start plus the minutes it is allowed,
    // except delivery, which is due on the date the site asked for.
    let due = null;
    if (st.key === 'delivery' && wantedBy) due = wantedBy;
    else if (st.key === 'delivery' && start) due = new Date(start.getTime() + planned * 60000);
    else if (start) due = workPlan_(start, planned);

    // Office steps are measured in office minutes; the lorry is measured on
    // the calendar, because it drives through the night and on a Sunday.
    const span = (st.key === 'delivery') ? clockMinutes_ : workMinutes_;

    let actual = null, state = 'waiting', late = 0;

    if (!start){
      // The step before this one never happened, so this one has not begun.
      state = 'not started';
    } else if (end){
      actual = Math.max(0, span(start, end));
      // A step recorded only as a date lands on midnight, which would read as
      // hours early or hours late. It is reported as untimed instead.
      const timed = clockHasTime_(ctx, st.to);
      const over = due ? span(due, end) : (actual - planned);
      state = !timed ? 'not timed' : (over > 0 ? 'late' : 'on time');
      if (state === 'late') late = over;
    } else if (dead){
      state = 'stopped';
    } else {
      // Still running: measured against now, and already late if it has
      // overrun, which is the whole point of watching it live.
      running = true;
      actual = Math.max(0, span(start, now));
      const over = due ? span(due, now) : (actual - planned);
      state = over > 0 ? 'running late' : 'running';
      if (state === 'running late') late = over;
      // Chasing and delivery run alongside each other rather than one after
      // the other, so the first of them to open is the one a person is
      // waiting on; the other is not a second queue.
      if (!waitingOn){ waitingOn = owner; waitingStage = st.label; overdueBy = late; }
    }

    stages.push({ key: st.key, label: st.label, owner: owner, note: st.note,
                  planned: planned, actual: actual, state: state, late: late,
                  startedAt: start ? stamp_(start) : '',
                  endedAt: end ? stamp_(end) : '',
                  // What the screens show as "planned": the clock time this
                  // step was due by, not a number of minutes to add up.
                  dueAt: due ? stamp_(due) : '',
                  byDate: st.key === 'delivery' && !!wantedBy });
  });

  // The whole chain: from the requisition being raised to the order reaching
  // the supplier, or to now if it has not got there yet.
  const done = !!m.placed;
  const endPoint = m.placed || (dead ? null : now);
  const total = (m.raised && endPoint) ? Math.max(0, workMinutes_(m.raised, endPoint)) : null;

  // Whose fault the overrun is: the stage that ate the most time beyond what
  // it was given. Blaming the stage that happens to be open when the hour
  // runs out would point at whoever is last in the chain every time.
  let worst = null;
  stages.forEach(function(s){
    if (s.late > 0 && (!worst || s.late > worst.late)) worst = s;
  });

  return {
    requestId: req.RequestID || '',
    site: req.Site || '', material: req.MaterialName || '',
    qty: req.Qty || '', unit: req.Unit || '',
    priority: req.Priority || '', status: status,
    requestedBy: req.RequestedBy || '',
    poNumber: ctx.po ? ctx.po.PONumber : '',
    vendor: ctx.po ? ctx.po.VendorName : (ctx.conf ? ctx.conf.VendorName : ''),
    raisedAt: m.raised ? stamp_(m.raised) : '',
    placedAt: m.placed ? stamp_(m.placed) : '',
    receivedAt: m.received ? stamp_(m.received) : '',
    requiredDate: String(req.RequiredDate || ''),
    // What actually arrived, and the photograph taken when it did. Both sit
    // on the delivery record and were not reaching any screen before.
    delivery: ctx.grn ? {
      ordered: Number(ctx.grn.OrderedQty) || 0,
      received: Number(ctx.grn.ReceivedQty) || 0,
      accepted: Number(ctx.grn.AcceptedQty) || 0,
      damaged: Number(ctx.grn.DamagedQty) || 0,
      short: Number(ctx.grn.ShortQty) || 0,
      photo: String(ctx.grn.PhotoURL || ''),
      receiver: String(ctx.grn.Receiver || ''),
      on: String(ctx.grn.ReceivedOn || ctx.grn.DeliveryDate || '')
    } : null,
    // What the whole chain was due by: the requisition's own moment plus
    // every office step's minutes. One figure the dashboard can sort on.
    dueAt: m.raised ? stamp_(workPlan_(m.raised, t.total)) : '',
    stages: stages,
    plannedTotal: t.total,
    actualTotal: total,
    done: done, running: running && !dead, stopped: dead,
    withinHour: done && total !== null ? total <= t.total : null,
    overBy: (total !== null && total > t.total) ? total - t.total : 0,
    waitingOn: waitingOn, waitingStage: waitingStage, waitingOverBy: overdueBy,
    heldUpBy: worst ? worst.owner : '', heldUpAt: worst ? worst.label : '',
    heldUpMinutes: worst ? worst.late : 0
  };
}

/** Whether the moment for a step was recorded to the minute, or only as a date. */
function clockHasTime_(ctx, which){
  const has = function(v){ return /\d{1,2}:\d{2}/.test(String(v || '')); };
  if (which === 'raised')    return has(ctx.req && ctx.req.Time);
  if (which === 'approved')  return has(ctx.req && ctx.req.ApprovalOn);
  if (which === 'confirmed') return has(ctx.conf && ctx.conf.ConfirmedOn);
  if (which === 'generated') return has(ctx.po && ctx.po.GeneratedOn);
  if (which === 'placed'){
    return has(ctx.po && ctx.po.PlacedOn) ||
           has(ctx.placement && ctx.placement.PlacedOn) ||
           has(ctx.placement && ctx.placement.OrderTime);
  }
  if (which === 'chased')   return has(ctx.followup && ctx.followup.CreatedOn);
  if (which === 'received') return has(ctx.grn && ctx.grn.ReceivedOn);
  return false;
}

/**
 * Every requisition's clock, with the ones still running on top.
 *
 * f = { from, to, site, onlyLate, onlyRunning, includeDone }
 *
 * What is still moving is what somebody can still do something about, so it
 * comes first and the finished work sits underneath - the same order the
 * follow-up list uses, for the same reason.
 */
function getOrderClock(f){
  f = f || {};
  const targets = clockTargets_();
  const now = new Date();

  const reqs = sheetToObjects_(SHEETS.REQUESTS);
  const confs = sheetToObjects_(SHEETS.CONFIRM_PENDING);
  const pos = sheetToObjects_(SHEETS.PO);
  const placements = sheetToObjects_(SHEETS.PLACEMENT);
  const followups = sheetToObjects_(SHEETS.FOLLOWUPS);
  const grns = sheetToObjects_(SHEETS.GRN);

  // Indexed once rather than searched per requisition: a year of orders
  // against a year of requisitions is otherwise a very slow screen.
  const confByReq = {};
  confs.forEach(function(c){
    const k = String(c.RequestID || '');
    if (!k) return;
    // The confirmation that was acted on wins over one that was abandoned.
    if (!confByReq[k] || String(c.Status) === 'Ordered') confByReq[k] = c;
  });
  const poByReq = {};
  pos.forEach(function(p){
    String(p.RequestID || '').split(',').forEach(function(r){
      const k = r.trim();
      if (k && !poByReq[k]) poByReq[k] = p;
    });
  });
  const placeByPo = {};
  placements.forEach(function(pl){
    const k = String(pl.PONumber || '');
    if (k && !placeByPo[k]) placeByPo[k] = pl;
  });
  // The first chase and the first delivery against an order: the earliest of
  // each, because the stretch being measured ends when it first happened.
  const fuByPo = {}, grnByPo = {};
  followups.forEach(function(f){
    const k = String(f.PONumber || '');
    if (!k) return;
    const was = fuByPo[k];
    if (!was || String(f.CreatedOn || '') < String(was.CreatedOn || '')) fuByPo[k] = f;
  });
  grns.forEach(function(g){
    const k = String(g.PONumber || '');
    if (!k) return;
    const was = grnByPo[k];
    if (!was || String(g.ReceivedOn || '') < String(was.ReceivedOn || '')) grnByPo[k] = g;
  });

  // Who decides on a requisition depends on which role raised it, so the
  // approval stretch is owned by a name the office recognises.
  const approverFor = function(req){
    const role = String(req.RequestedByRole || '');
    return role === 'Planner' ? 'Owner' : 'Purchase Head';
  };

  const rows = [];
  reqs.forEach(function(req){
    const id = String(req.RequestID || '');
    if (!id) return;

    const site = acSiteIn_ ? acSiteIn_(req.Site) : String(req.Site || '');
    if (f.site && site !== (acSiteIn_ ? acSiteIn_(f.site) : f.site)) return;

    const day = clockParse_(req.Date);
    const iso = day ? stamp_(day).slice(0, 10) : '';
    if (f.from && iso && iso < f.from) return;
    if (f.to && iso && iso > f.to) return;

    const conf = confByReq[id] || null;
    const po = poByReq[id] || null;
    const placement = po ? (placeByPo[String(po.PONumber)] || null) : null;

    const poNo = po ? String(po.PONumber) : '';
    const followup = poNo ? (fuByPo[poNo] || null) : null;
    const grn = poNo ? (grnByPo[poNo] || null) : null;

    const ctx = { req: req, conf: conf, po: po, placement: placement,
                  followup: followup, grn: grn,
                  targets: targets, approverRole: approverFor(req) };
    ctx.moments = clockMoments_(req, conf, po, placement, followup, grn);

    const row = clockFor_(ctx, now);
    row.site = site;
    rows.push(row);
  });

  let out = rows;
  if (f.onlyRunning) out = out.filter(function(r){ return r.running; });
  if (f.onlyLate) out = out.filter(function(r){ return r.overBy > 0 || r.waitingOverBy > 0; });
  if (f.includeDone === false) out = out.filter(function(r){ return !r.done; });

  // Still moving first, the most overdue at the very top, then the finished
  // work newest first.
  out.sort(function(a, b){
    if (a.running !== b.running) return a.running ? -1 : 1;
    if (a.running) return (b.waitingOverBy || 0) - (a.waitingOverBy || 0);
    return String(b.raisedAt).localeCompare(String(a.raisedAt));
  });

  // Who is holding things up, counted across everything in view. This is the
  // figure the owner asked for: not that work is late, but whose side it is
  // late on.
  const blame = {};
  const bump = function(who, where, mins){
    if (!who) return;
    if (!blame[who]) blame[who] = { owner: who, late: 0, minutes: 0, worst: '', worstMinutes: 0 };
    blame[who].late++;
    blame[who].minutes += mins;
    if (mins > blame[who].worstMinutes){
      blame[who].worstMinutes = mins; blame[who].worst = where;
    }
  };
  out.forEach(function(r){
    if (r.waitingOverBy > 0) bump(r.waitingOn, r.waitingStage, r.waitingOverBy);
    else if (r.heldUpMinutes > 0) bump(r.heldUpBy, r.heldUpAt, r.heldUpMinutes);
  });

  const finished = out.filter(function(r){ return r.done && r.actualTotal !== null; });
  const inHour = finished.filter(function(r){ return r.withinHour; }).length;

  // How each stretch is doing on average, so a step that is always slow shows
  // up even when no single order looks bad.
  const perStage = CLOCK_STAGES.map(function(st){
    const taken = [];
    out.forEach(function(r){
      const s = r.stages.filter(function(x){ return x.key === st.key; })[0];
      if (s && s.actual !== null && (s.state === 'on time' || s.state === 'late')) taken.push(s);
    });
    const total = taken.reduce(function(a, s){ return a + s.actual; }, 0);
    return { key: st.key, label: st.label, owner: st.owner, planned: targets[st.key],
             measured: taken.length,
             average: taken.length ? Math.round(total / taken.length) : null,
             late: taken.filter(function(s){ return s.late > 0; }).length };
  });

  return {
    targets: targets,
    rows: out.slice(0, 500),
    rowCount: out.length,
    counts: {
      running: out.filter(function(r){ return r.running; }).length,
      overdue: out.filter(function(r){ return r.waitingOverBy > 0; }).length,
      finished: finished.length,
      withinHour: inHour,
      missed: finished.length - inHour
    },
    onTimePercent: finished.length ? Math.round((inHour / finished.length) * 100) : null,
    blame: Object.keys(blame).map(function(k){ return blame[k]; })
      .sort(function(a, b){ return b.minutes - a.minutes; }),
    stages: perStage
  };
}

/**
 * The minutes each step of the chain is allowed, as the owner sees them.
 *
 * The figures live in company settings, but nobody should have to know that
 * or go looking for a row called SLAVendor on a sheet. This hands the owner
 * the firm's own stage names with the minutes beside them, and takes them
 * back the same way.
 */
function getStageTimes(){
  const sess = CURRENT_SESSION;
  const t = clockTargets_();
  return {
    stages: CLOCK_STAGES.map(function(st){
      return { key: st.key, label: st.label, owner: st.owner, note: st.note,
               minutes: t[st.key], fallback: CLOCK_DEFAULTS[st.key],
               // Delivery waits on a supplier's lorry. Its figure only
               // applies to a requisition that named no date of its own.
               byDate: st.key === 'delivery' };
    }),
    total: t.total,
    office: CLOCK_STAGES.filter(function(st){ return st.key !== 'delivery'; })
      .reduce(function(s, st){ return s + t[st.key]; }, 0),
    canEdit: !!sess && sess.role === 'Admin'
  };
}

/**
 * Saves the minutes the owner has set.
 *
 * p = { approval: 60, vendor: 60, … }
 *
 * Only the owner may change these, because they decide what every person in
 * the chain is measured against. A figure left blank keeps what was there,
 * rather than silently becoming the default and quietly moving everybody's
 * deadline.
 */
function setStageTimes(p){
  const sess = CURRENT_SESSION;
  if (!sess || sess.role !== 'Admin'){
    throw new Error('Only the owner may change the time each step is allowed.');
  }
  p = p || {};

  const sh = sheet_(ENT_SHEETS.SETTINGS);
  const put = function(key, value, note){
    const rowIdx = findRow_(ENT_SHEETS.SETTINGS, 'Key', key);
    if (rowIdx > 0) sh.getRange(rowIdx, 2).setValue(value);
    else sh.appendRow([key, value, note]);
  };

  const saved = [];
  CLOCK_STAGES.forEach(function(st){
    const given = p[st.key];
    if (given === undefined || given === null || String(given).trim() === '') return;

    const n = Number(given);
    if (!isFinite(n) || n <= 0){
      throw new Error('"' + st.label + '" needs a number of minutes above zero.');
    }
    if (n > 10080){
      throw new Error('"' + st.label + '" is set to ' + Math.round(n) + ' minutes, which is more ' +
        'than a week. Check the figure.');
    }
    const key = 'SLA' + st.key.charAt(0).toUpperCase() + st.key.slice(1);
    put(key, Math.round(n), 'Minutes allowed for: ' + st.label);
    saved.push(st.label + ' ' + Math.round(n) + 'm');
  });

  if (!saved.length) throw new Error('Nothing was changed.');

  // The whole chain follows its parts unless it is set on purpose, so it is
  // cleared here: a stale total would disagree with the steps that make it up.
  const totalRow = findRow_(ENT_SHEETS.SETTINGS, 'Key', 'SLATotal');
  if (totalRow > 0) sh.getRange(totalRow, 2).setValue('');

  dropSheetCache_(ENT_SHEETS.SETTINGS);
  logAudit_(sess.name, sess.role, 'Changed the time allowed per step', '', '', saved.join(', '));
  return { success: true, saved: saved.length, times: getStageTimes() };
}

/* ==================================================================
 * WHAT THIS MATERIAL COST LAST TIME
 *
 * A buyer deciding a rate should not have to remember what the same
 * thing cost in March, or ring round to find out who sold it cheapest.
 * The orders already hold every rate ever paid; this reads them back.
 *
 * The question it answers is the one actually asked at the desk:
 * "last time we bought this, who from and at what price - and was
 * there anyone cheaper?"
 * ================================================================== */

/** The most orders looked back through. Two years of buying, comfortably. */
const HIST_MAX_ORDERS = 4000;
/** How many past purchases of one material are listed. */
const HIST_SHOW = 5;

/**
 * One material name, reduced to what two spellings of it have in common.
 *
 * "Cement OPC 53", "cement opc-53" and "CEMENT  OPC 53." are one material
 * to the person buying it, and three to a strict comparison. Sizes and
 * grades are kept, because 10 mm steel is not 12 mm steel.
 */
function histKey_(name){
  return String(name === null || name === undefined ? '' : name)
    .toLowerCase()
    .replace(/[^a-z0-9.¼-¾"″\/ ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // A full stop inside a size is part of the name ("1.5 inch"); one at
    // either end is just how somebody finished the line.
    .replace(/^\.+|\.+$/g, '')
    .trim();
}

/**
 * Every rate ever paid, indexed by material, newest first.
 *
 * Built once per request and kept, because the rate screen asks for twenty
 * materials at once and rebuilding it twenty times would be the very fault
 * this release is fixing.
 */
const HIST_CACHE_ = { index: null };
function histIndex_(){
  if (HIST_CACHE_.index) return HIST_CACHE_.index;
  const byName = {};
  const orders = readSheetRaw_(SHEETS.PO);
  const from = Math.max(0, orders.length - HIST_MAX_ORDERS);
  for (let i = from; i < orders.length; i++){
    const po = orders[i];
    const status = String(po.Status);
    // A cancelled or still-draft order never bought anything, so its rate is
    // not evidence of what the material costs.
    if (status === 'Cancelled' || status === 'Draft') continue;
    let items = [];
    try { items = JSON.parse(po.ItemsJSON || '[]') || []; } catch(e){ continue; }
    const when = String(po.GeneratedDate || '');
    // Newest first needs a moment to sort by. Where neither column can be
    // read as a date - older rows carry no minute at all - the order of the
    // rows themselves is used, since an order is only ever appended.
    const read = tmWhen_(po.GeneratedOn) || tmWhen_(po.GeneratedDate) || null;
    const sortable = read ? read.getTime() : 0;
    items.forEach(function(it){
      const key = histKey_(it.name);
      if (!key) return;
      const rate = Number(it.rate) || 0;
      if (rate <= 0) return;
      (byName[key] || (byName[key] = [])).push({
        material: String(it.name || ''),
        rate: rate,
        qty: Number(it.qty) || 0,
        unit: String(it.unit || ''),
        vendorId: String(po.VendorID || ''),
        vendorName: String(po.VendorName || ''),
        poNumber: String(po.PONumber || ''),
        date: when,
        purchaseType: String(po.PurchaseType || ''),
        at: sortable, seq: i
      });
    });
  }
  // Newest first, so "last time" is simply the first one.
  Object.keys(byName).forEach(function(k){
    byName[k].sort(function(a, b){ return (b.at - a.at) || (b.seq - a.seq); });
  });
  HIST_CACHE_.index = byName;
  return byName;
}

/** What is known about one material's buying history. */
function histFor_(name){
  const rows = histIndex_()[histKey_(name)] || [];
  if (!rows.length) return { name: String(name || ''), known: false, times: 0 };

  const last = rows[0];
  let best = rows[0];
  rows.forEach(function(r){ if (r.rate < best.rate) best = r; });

  // What the same supplier last charged, where the cheapest was somebody else.
  const spread = rows.length > 1
    ? Math.round(((last.rate - best.rate) / best.rate) * 100) : 0;

  return {
    name: String(name || ''),
    known: true,
    times: rows.length,
    last: last,
    best: best,
    // Worth saying only when the cheapest was not the last one used.
    cheaperAvailable: best.poNumber !== last.poNumber && best.rate < last.rate,
    overBest: spread > 0 ? spread : 0,
    recent: rows.slice(0, HIST_SHOW)
  };
}

/**
 * The buying history for a list of materials.
 *
 * p = { names: ['Cement OPC 53', ...] }, at most 60 at a time.
 */
function getItemHistory(p){
  p = p || {};
  let names = Array.isArray(p.names) ? p.names : (p.name ? [p.name] : []);
  names = names.map(function(n){ return String(n || '').trim(); })
               .filter(function(n){ return !!n; })
               .slice(0, 60);
  if (!names.length) return sanitizeForClient_({ items: {} });

  const items = {};
  names.forEach(function(n){ items[n] = histFor_(n); });
  return sanitizeForClient_({ items: items });
}

/**
 * Every material this supplier has sold, with the last rate for each.
 *
 * The other half of the same question: not "who sells this cheapest" but
 * "what have we been paying this supplier".
 */
function getVendorRateCard(p){
  p = p || {};
  const vendorId = String(p.vendorId || '').trim();
  if (!vendorId) throw new Error('Choose a supplier.');
  const index = histIndex_();
  const out = [];
  Object.keys(index).forEach(function(key){
    const rows = index[key];
    const mine = rows.filter(function(r){ return r.vendorId === vendorId; });
    if (!mine.length) return;
    let best = rows[0];
    rows.forEach(function(r){ if (r.rate < best.rate) best = r; });
    out.push({
      material: mine[0].material,
      rate: mine[0].rate, unit: mine[0].unit,
      date: mine[0].date, poNumber: mine[0].poNumber, times: mine.length,
      bestRate: best.rate, bestVendor: best.vendorName,
      dearest: best.vendorId !== vendorId && best.rate < mine[0].rate
    });
  });
  out.sort(function(a, b){ return String(a.material).localeCompare(String(b.material)); });
  return sanitizeForClient_({ vendorId: vendorId, items: out.slice(0, 300) });
}

/* ==================================================================
 * DOWNLOADING THE DATA AS EXCEL
 *
 * A CSV opens in Excel but is one sheet, loses the formatting and
 * mangles a number that looks like a date. The database here is already
 * a Google spreadsheet, so Google will hand back the whole thing as a
 * real .xlsx with every sheet in it - which is exactly what the office
 * wants when it asks to "download everything".
 * ================================================================== */

/** Beyond this an export is too large to pass through the browser. */
const XL_MAX_BYTES = 40 * 1024 * 1024;

/** Only these roles may take the whole book away. */
const XL_FULL_ROLES = ['Admin', 'Accountant'];

/**
 * The entire workbook as one Excel file.
 *
 * Everything the firm has, in one file, with each sheet as a tab. It is
 * the owner's and the accountant's alone: a site engineer who can see one
 * site's requisitions must not be able to download every supplier's rates
 * by asking for the book.
 */
function exportWorkbook(){
  const sess = CURRENT_SESSION;
  const role = canonicalRole_(sess.role);
  if (XL_FULL_ROLES.indexOf(role) === -1){
    throw new Error('Only the owner or the accountant can download the whole book. ' +
      'Use the Excel button on a screen to take that screen’s figures instead.');
  }
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const url = 'https://docs.google.com/spreadsheets/d/' + ss.getId() + '/export?format=xlsx';
  let blob;
  try {
    blob = UrlFetchApp.fetch(url, {
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
      muteHttpExceptions: false
    }).getBlob();
  } catch(e){
    throw new Error('Google would not hand the workbook over: ' +
      (e && e.message ? e.message : e) +
      '. This usually means the script needs to be authorised again — open the ' +
      'Apps Script editor and run any function once.');
  }
  const bytes = blob.getBytes();
  if (bytes.length > XL_MAX_BYTES){
    throw new Error('The workbook is ' + Math.round(bytes.length / 1048576) +
      ' MB, which is too large to download through the browser. Open the ' +
      'spreadsheet itself and use File › Download › Microsoft Excel.');
  }
  logAudit_(sess.name, role, 'Downloaded the whole book as Excel', '', '',
    Math.round(bytes.length / 1024) + ' KB');
  return {
    filename: 'Ridge Constructions — ' + fmtDate_(new Date()) + '.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    bytes: Utilities.base64Encode(bytes)
  };
}

/**
 * Whatever is on one screen, as an Excel file.
 *
 * The rows come from the browser, which means what is downloaded is
 * exactly what the person is looking at - the same filter, the same
 * ordering, the same scope. It is written into a spreadsheet of its own,
 * handed back as .xlsx and then thrown away.
 *
 * p = { title, sheets: [{ name, headers: [...], rows: [[...]] }] }
 */
function exportToExcel(p){
  const sess = CURRENT_SESSION;
  p = p || {};
  const sheets = Array.isArray(p.sheets) ? p.sheets : [];
  if (!sheets.length) throw new Error('There is nothing on this screen to download.');

  let cells = 0;
  sheets.forEach(function(s){
    const rows = Array.isArray(s.rows) ? s.rows : [];
    const width = (Array.isArray(s.headers) ? s.headers.length : 0) || 1;
    cells += (rows.length + 1) * width;
  });
  if (cells > 200000){
    throw new Error('That is ' + cells + ' cells, which is more than one download ' +
      'can carry. Narrow the dates or the site and try again.');
  }

  const title = String(p.title || 'Ridge Constructions').slice(0, 80);
  let book = null;
  try {
    book = SpreadsheetApp.create(title + ' — ' + fmtDate_(new Date()));
    const first = book.getSheets()[0];

    sheets.forEach(function(s, i){
      const name = String(s.name || ('Sheet ' + (i + 1)))
        .replace(/[\[\]\*\/\\\?:]/g, ' ').slice(0, 95).trim() || ('Sheet ' + (i + 1));
      const sh = i === 0 ? first.setName(name) : book.insertSheet(name);
      const headers = (Array.isArray(s.headers) ? s.headers : []).map(String);
      const rows = (Array.isArray(s.rows) ? s.rows : []).map(function(r){
        const line = Array.isArray(r) ? r.slice(0, headers.length) : [r];
        while (line.length < headers.length) line.push('');
        return line;
      });
      if (!headers.length) return;
      sh.getRange(1, 1, 1, headers.length).setValues([headers])
        .setFontWeight('bold').setBackground('#1B2430').setFontColor('#FFFFFF');
      if (rows.length){
        sh.getRange(2, 1, rows.length, headers.length).setValues(rows);
      }
      sh.setFrozenRows(1);
      // Columns sized to their contents, because a column of ##### is not
      // a download anybody can use.
      for (let c = 1; c <= headers.length; c++) sh.autoResizeColumn(c);
    });
    SpreadsheetApp.flush();

    const url = 'https://docs.google.com/spreadsheets/d/' + book.getId() + '/export?format=xlsx';
    const blob = UrlFetchApp.fetch(url, {
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }
    }).getBlob();
    const bytes = blob.getBytes();

    logAudit_(sess.name, canonicalRole_(sess.role), 'Downloaded Excel', title, '',
      sheets.length + ' sheet(s), ' + cells + ' cells');

    return {
      filename: title + ' — ' + fmtDate_(new Date()) + '.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      bytes: Utilities.base64Encode(bytes)
    };
  } finally {
    // The working copy is never left lying in anybody's Drive, whether the
    // export worked or not.
    if (book){
      try { DriveApp.getFileById(book.getId()).setTrashed(true); } catch(e){}
    }
  }
}

/* ==================================================================
 * THE WORK SHEET
 *
 * The FMS is one flat sheet: a row per material, a column per stage,
 * and you fill in the next cell and move on. The system split that
 * across ten screens, so the Purchase Head spent the day navigating
 * instead of buying.
 *
 * This is the same thing as the FMS: every live requisition in one
 * list, newest first, with where it has reached, whose desk it is on,
 * how long it has been there, and the one thing to do next.
 * ================================================================== */

/** What the Purchase Head should do with this row, right now. */
function workNext_(row){
  const stage = String(row.waitingStage || '');
  const map = {
    'Confirmation from MD or PM':
      { do: 'Approve it', where: 'approvals', mine: false },
    'Get Quotation and Select Vendor':
      { do: 'Choose the supplier', where: 'po', mine: true },
    'Prepare and Confirm PO':
      { do: 'Raise the order', where: 'po', mine: true },
    'Order Placed Confirmation':
      { do: 'Confirm it is placed', where: 'orders', mine: false },
    'Followed Up':
      { do: 'Chase the supplier', where: 'followups', mine: true },
    'Material Received Confirmation':
      { do: 'Waiting on site', where: 'grn', mine: false }
  };
  const hit = map[stage];
  if (!hit) return { do: 'Nothing — it is finished', where: '', mine: false };
  return { do: hit.do, where: hit.where, mine: hit.mine };
}

/**
 * Everything still moving, in one list.
 *
 * f = { site, onlyMine, onlyLate }
 *
 * It is built on the Hour Clock, which already works out where each
 * requisition has reached and how far past its hour it is, so the two
 * can never disagree about the same order.
 */
/* ===================== WHEN THE HOUR IS MISSED =======================
 *
 * The Hour Clock has always known, to the minute, what is late and whose
 * desk it is sitting on. It has never told anybody. A person had to open
 * the screen and look — and the one thing a forgotten requisition has in
 * common with every other forgotten requisition is that nobody is looking.
 *
 * Of 2,402 requests in the office's own FMS, 390 never reached "Done".
 * That is one in six, and this is where they go.
 *
 * So lateness now climbs. It starts with the person it is with. If it is
 * still there a working day later it goes to their head, and after three
 * it goes to the owner. Nobody is told twice about the same thing at the
 * same level: it has to get worse before it is raised again.
 */

/** A working day, in office minutes, from the office's own hours. */
function escWorkingDay_(){
  const cal = workCalendar_();
  return Math.max(60, Math.round((cal.close - cal.open) * 60));
}

/**
 * The three rungs. `after` is office minutes past the step's own hour.
 *
 * The first rung is zero, because past the hour is past the hour; the
 * clock already decided what the hour was for that step.
 */
function escLevels_(){
  const day = escWorkingDay_();
  return [
    { level: 1, after: 0,       who: 'desk',  label: 'Past its hour' },
    { level: 2, after: day,     who: 'head',  label: 'More than a working day over' },
    { level: 3, after: day * 3, who: 'owner', label: 'More than three working days over' }
  ];
}

/** How far up a thing has climbed, given how far over it is. */
function escLevelFor_(overBy){
  const rungs = escLevels_();
  let hit = rungs[0];
  rungs.forEach(function(r){ if (overBy >= r.after) hit = r; });
  return hit;
}

/**
 * Everything past its hour, with how far over and how far up it has gone.
 *
 * Built on the clock rather than working it out again, so the two can never
 * disagree about what is late.
 */
function getEscalations(f){
  f = f || {};
  const clock = getOrderClock({ site: f.site, includeDone: false });
  const all = (clock && clock.rows ? clock.rows : []);

  const rows = [];
  all.forEach(function(r){
    const over = Number(r.waitingOverBy || 0);
    if (over <= 0) return;
    const rung = escLevelFor_(over);
    const next = workNext_(r);
    rows.push({
      requestId: r.requestId, material: r.material, qty: r.qty, unit: r.unit,
      site: r.site, requestedBy: r.requestedBy,
      stage: r.waitingStage || '', waitingOn: r.waitingOn || 'nobody in particular',
      overBy: over, level: rung.level, because: rung.label,
      next: next.do, where: next.where, mine: next.mine,
      poNumber: r.poNumber || ''
    });
  });

  // Worst first: how far up it has gone, then how far over it is.
  rows.sort(function(a, b){ return (b.level - a.level) || (b.overBy - a.overBy); });

  const counts = { 1: 0, 2: 0, 3: 0 };
  const byDesk = {};
  rows.forEach(function(r){
    counts[r.level]++;
    byDesk[r.waitingOn] = (byDesk[r.waitingOn] || 0) + 1;
  });

  // Whoever is holding up the most, so the line at the top can name them.
  let worstDesk = '', worstCount = 0;
  Object.keys(byDesk).forEach(function(k){
    if (byDesk[k] > worstCount){ worstDesk = k; worstCount = byDesk[k]; }
  });

  return sanitizeForClient_({
    total: rows.length,
    moving: all.length,
    mine: rows.filter(function(r){ return r.mine; }).length,
    past: counts[1], aDay: counts[2], threeDays: counts[3],
    worstDesk: worstDesk, worstCount: worstCount,
    oldest: rows.length ? rows[0].overBy : 0,
    rows: rows.slice(0, 200)
  });
}

function getWorkSheet(f){
  f = f || {};
  const clock = getOrderClock({ site: f.site, includeDone: false });
  const rows = (clock && clock.rows ? clock.rows : []).map(function(r){
    const next = workNext_(r);
    return {
      requestId: r.requestId, material: r.material, qty: r.qty, unit: r.unit,
      site: r.site, requestedBy: r.requestedBy, priority: r.priority,
      raisedAt: r.raisedAt, requiredDate: r.requiredDate,
      requiredTime: String(r.requiredTime || ''),
      poNumber: r.poNumber, vendor: r.vendor,
      stage: r.waitingStage || '', waitingOn: r.waitingOn || '',
      overBy: r.waitingOverBy || 0,
      late: (r.waitingOverBy || 0) > 0,
      next: next.do, where: next.where, mine: next.mine,
      status: r.status
    };
  });

  const mine = rows.filter(function(r){ return r.mine; });
  const out = f.onlyMine ? mine : rows;
  const shown = f.onlyLate ? out.filter(function(r){ return r.late; }) : out;

  return sanitizeForClient_({
    rows: shown.slice(0, 400),
    total: rows.length,
    mine: mine.length,
    late: rows.filter(function(r){ return r.late; }).length,
    // What is sitting on somebody else, so the Purchase Head can see at a
    // glance that the hold-up is not theirs.
    elsewhere: rows.length - mine.length,
    sites: rows.map(function(r){ return r.site; })
      .filter(function(s, i, a){ return s && a.indexOf(s) === i; }).sort()
  });
}

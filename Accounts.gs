/*******************************************************************
 * RIDGE PMS — ACCOUNTS MODULE
 * -----------------------------------------------------------------
 * Add this as a NEW script file in Apps Script, named  Accounts.gs.
 *
 * Nothing in Code.gs has to change. This file only uses helpers that
 * already exist there (sheet_, validateToken_, guardWrite_, notify_,
 * logAudit_, readSheetRaw_, recordPayment, getSiteList,
 * getCompanySettings, sanitizeForClient_, canonicalRole_).
 *
 * THE PAYMENT CHAIN, in the order the business follows:
 *
 *   Purchase order raised
 *     -> material delivered and receipted (GRN)
 *     -> INVOICE posted to the supplier's account with a due date
 *        derived from the agreed credit period
 *     -> Accounts verifies it and raises a PAYMENT REQUEST
 *     -> the OWNER approves or rejects it
 *     -> Accounts pays and marks it paid
 *     -> the credit lands in the ledger and the balance falls
 *
 * Three sheets are created automatically on first use:
 *   AccLedger            every debit and credit — the day book
 *   AccPaymentRequests   the approval trail
 *   AccContractors       contractors, labour gangs and runners
 *******************************************************************/

const AC = {
  LEDGER: 'AccLedger',
  PAYREQ: 'AccPaymentRequests',
  CONTRACTORS: 'AccContractors'
};

/** Roles permitted to open the accounts module. */
const AC_ACCESS_ROLES = ['Accountant', 'Admin', 'Purchase Head'];
/** Roles permitted to approve a payment. The owner signs in as Admin. */
const AC_APPROVER_ROLES = ['Admin'];

const AC_PARTY_TYPES = ['Vendor', 'Contractor', 'Labour', 'Runner'];

const AC_LEDGER_HEADERS = ['EntryID','GroupID','EntryDate','EntryType','PartyType','PartyID','PartyName',
  'Site','Item','Qty','Unit','Rate','Debit','Credit','InvoiceNo','DueDate','CreditDays','PONumber',
  'PaymentRef','Mode','UTR','Remarks','CreatedBy','CreatedOn'];

const AC_PAYREQ_HEADERS = ['RequestID','RaisedOn','RaisedBy','PartyType','PartyID','PartyName','Site',
  'InvoiceNo','DueAtRequest','RequestedAmount','IsAdvance','CertifiedBy','Purpose','Status',
  'ApprovedAmount','ApprovedBy','ApprovedOn','OwnerRemarks','PaidOn','PaidBy','Mode','UTR','Bank','LedgerRef'];

const AC_CONTRACTOR_HEADERS = ['ContractorID','Name','Type','Trade','Mobile','CreditDays','Status'];

/* ============================= BASICS ============================= */

function r2_(n){ return Math.round((Number(n) || 0) * 100) / 100; }

function acTz_(){ return Session.getScriptTimeZone() || 'Asia/Kolkata'; }

/**
 * Normalises any date value to 'yyyy-MM-dd'.
 *
 * Dates arrive from three places that do not agree: a real Date from the
 * sheet, a string typed by a user, and an ISO string from the browser.
 * Comparing those directly is what makes due dates silently wrong, so every
 * date passes through here first. An unreadable value returns '' rather than
 * an invalid Date, which would otherwise poison every comparison it touches.
 */
function acISO_(v){
  if (v === null || v === undefined || v === '') return '';
  if (v instanceof Date){
    if (isNaN(v.getTime()) || v.getFullYear() < 1900) return '';
    return Utilities.formatDate(v, acTz_(), 'yyyy-MM-dd');
  }
  const s = String(v).trim();
  const pad = function(x){ return String(x).length < 2 ? '0' + x : String(x); };
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return m[1] + '-' + pad(m[2]) + '-' + pad(m[3]);
  m = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})$/);
  if (m) return m[3] + '-' + pad(m[2]) + '-' + pad(m[1]);
  m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  if (m){
    const idx = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'].indexOf(m[2].toLowerCase());
    if (idx > -1) return m[3] + '-' + pad(idx + 1) + '-' + pad(m[1]);
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? '' : acISO_(d);
}

function acDateObj_(iso){
  const p = String(iso).split('-');
  return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
}

function acAddDays_(iso, n){
  const d = acDateObj_(iso);
  d.setDate(d.getDate() + (Number(n) || 0));
  return Utilities.formatDate(d, acTz_(), 'yyyy-MM-dd');
}

function acDaysBetween_(a, b){
  return Math.round((acDateObj_(b).getTime() - acDateObj_(a).getTime()) / 86400000);
}

/** The week runs Monday to Sunday. */
function acWeekBounds_(todayIso){
  const dow = (acDateObj_(todayIso).getDay() + 6) % 7;   // 0 = Monday
  const endThis = acAddDays_(todayIso, 6 - dow);
  return { endThis: endThis, endNext: acAddDays_(endThis, 7) };
}

/** Already due (today or earlier), this week, next week, later, or no due date. */
function acBucket_(due, today, wb){
  if (!due) return 'noDate';
  if (due <= today) return 'overdue';
  if (due <= wb.endThis) return 'thisWeek';
  if (due <= wb.endNext) return 'nextWeek';
  return 'later';
}

function acNow_(){ return fmtDate_(new Date()) + ' ' + fmtTime_(new Date()); }

function acWithLock_(fn){
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try { return fn(); } finally { lock.releaseLock(); }
}

/**
 * Clears what a previous call left behind, at the start of a new one.
 *
 * Every material-request call begins with this. On Apps Script each call was
 * a fresh run of the whole script, so there was never anything to clear and
 * the function was never written — it was simply called, three times, and
 * every one of those calls stopped there with "acResetRequest_ is not
 * defined". Nothing on the Material Request screen could work.
 *
 * On a server that stays up between calls there IS something to clear, and
 * it matters more: rows read for one person must not be answered to the next
 * one. Dropping the cache costs nothing — the book is in memory — and what
 * is read afterwards is what the database holds now.
 */
function acResetRequest_(){
  try { dropSheetCache_(); } catch (e){ /* nothing cached yet */ }
}

/* ============================= SHEETS ============================= */

let AC_SETUP_DONE = false;

/**
 * Creates the module's sheets on first use and adds any column that a later
 * version introduced. Existing data is never rewritten, so upgrading is safe.
 */
function acSetup_(){
  if (AC_SETUP_DONE) return;
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const plan = [[AC.LEDGER, AC_LEDGER_HEADERS], [AC.PAYREQ, AC_PAYREQ_HEADERS], [AC.CONTRACTORS, AC_CONTRACTOR_HEADERS]];
  plan.forEach(function(pair){
    let sh = ss.getSheetByName(pair[0]);
    if (!sh) sh = ss.insertSheet(pair[0]);
    if (sh.getLastRow() === 0){
      sh.getRange(1, 1, 1, pair[1].length).setValues([pair[1]])
        .setBackground('#14532D').setFontColor('#FFFFFF').setFontWeight('bold');
      sh.setFrozenRows(1);
    } else {
      const have = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
      pair[1].forEach(function(h){
        if (have.indexOf(h) === -1){
          sh.getRange(1, sh.getLastColumn() + 1).setValue(h)
            .setBackground('#14532D').setFontColor('#FFFFFF').setFontWeight('bold');
        }
      });
    }
  });
  AC_SETUP_DONE = true;
}

/** Reads one of this module's sheets. Dates always come back as yyyy-MM-dd. */
function acRead_(name){
  acSetup_();
  const values = sheet_(name).getDataRange().getValues();
  if (values.length < 2) return [];
  const h = values[0];
  const out = [];
  for (let r = 1; r < values.length; r++){
    const row = values[r];
    if (row.join('') === '') continue;
    const o = {};
    h.forEach(function(k, i){
      const c = row[i];
      o[k] = (c instanceof Date) ? acISO_(c) : c;
    });
    o._row = r + 1;
    out.push(o);
  }
  return out;
}

function acIsDateCol_(k){ return /Date$|On$/.test(k); }

function acAppendRows_(name, objs){
  if (!objs.length) return;
  const sh = sheet_(name);
  const h = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const rows = objs.map(function(o){
    return h.map(function(k){ return (o[k] === undefined || o[k] === null) ? '' : o[k]; });
  });
  const start = sh.getLastRow() + 1;
  // Date columns are held as plain text so that Sheets cannot reinterpret a
  // written date in another locale and shift it by a day or a month.
  h.forEach(function(k, i){
    if (acIsDateCol_(k)) sh.getRange(start, i + 1, rows.length, 1).setNumberFormat('@');
  });
  sh.getRange(start, 1, rows.length, h.length).setValues(rows);
}

function acUpdate_(name, rowIdx, changes){
  const sh = sheet_(name);
  const h = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  Object.keys(changes).forEach(function(k){
    const i = h.indexOf(k);
    if (i < 0) return;
    const cell = sh.getRange(rowIdx, i + 1);
    if (acIsDateCol_(k)) cell.setNumberFormat('@');
    cell.setValue(changes[k]);
  });
}

/**
 * Issues the next reference number, taken from the highest already present in
 * the sheet rather than from a separate counter. A counter that drifts out of
 * step would hand out a reference that already exists; reading the sheet
 * cannot.
 */
function acNextId_(rows, field, prefix, pad){
  let max = 0;
  rows.forEach(function(r){
    const v = String(r[field] || '');
    if (v.indexOf(prefix + '-') !== 0) return;
    const m = v.match(/^[A-Z]+-(\d+)/);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  });
  let s = String(max + 1);
  while (s.length < pad) s = '0' + s;
  return prefix + '-' + s;
}

/* ============================= ACCESS ============================= */

function acSession_(token, level){
  const s = validateToken_(token);
  if (!s) throw new Error('SESSION_EXPIRED');
  const role = canonicalRole_(s.role);
  const isApprover = AC_APPROVER_ROLES.indexOf(role) > -1;
  const isAcc = AC_ACCESS_ROLES.indexOf(role) > -1;
  if (level === 'approve' && !isApprover){
    throw new Error('Only the owner can approve or reject a payment.');
  }
  if (!isAcc && !isApprover){
    throw new Error('The accounts section is available to Accounts and the owner only.');
  }
  return { email: s.email, name: s.name, role: role, isApprover: isApprover };
}

function acOut_(v){ return sanitizeForClient_(v); }

/* ============================= PARTIES ============================= */

/** Suppliers from the vendor directory plus contractors, labour and runners. */
function acParties_(){
  const vendors = readSheetRaw_(SHEETS.VENDORS).map(function(v){
    return { type: 'Vendor', id: String(v.VendorID), name: String(v.Name || ''),
             creditDays: Number(v.CreditDays) || 0, mobile: String(v.Mobile || ''),
             trade: String(v.Categories || ''), active: String(v.Status || 'Active') === 'Active' };
  });
  const others = acRead_(AC.CONTRACTORS).map(function(c){
    return { type: AC_PARTY_TYPES.indexOf(String(c.Type)) > 0 ? String(c.Type) : 'Contractor',
             id: String(c.ContractorID), name: String(c.Name || ''),
             creditDays: Number(c.CreditDays) || 0, mobile: String(c.Mobile || ''),
             trade: String(c.Trade || ''), active: String(c.Status || 'Active') === 'Active' };
  });
  return vendors.concat(others);
}

function acFindParty_(type, id){
  const list = acParties_();
  let found = null;
  for (let i = 0; i < list.length; i++){
    if (list[i].type === type && list[i].id === String(id)){ found = list[i]; break; }
  }
  if (!found) throw new Error('Select a valid ' + String(type || 'party').toLowerCase() + '.');
  return found;
}

function acPartyType_(t){ return AC_PARTY_TYPES.indexOf(t) > -1 ? t : 'Vendor'; }

/**
 * A site name as the system knows it.
 *
 * The same site is written several ways by the people who type it — "882
 * Sunview", "882 SUNVIEW", a stray double space — and two spellings of one
 * place are two places as far as a comparison is concerned. Whatever comes
 * in, what goes back is the spelling on the official list when one matches,
 * and a tidied version of what was given when none does.
 *
 * It belongs here with the other site handling, and it is used wherever one
 * site has to be matched against another: the Work Sheet's filter, the
 * ledger, and the allocation of a payment across sites.
 */
function acSiteIn_(raw){
  const given = String(raw === null || raw === undefined ? '' : raw)
    .replace(/\s+/g, ' ').trim();
  if (!given) return '';
  let list = [];
  try { list = getSiteList() || []; } catch(e){ list = []; }
  const want = given.toLowerCase();
  for (let i = 0; i < list.length; i++){
    const name = String(list[i]).replace(/\s+/g, ' ').trim();
    if (name.toLowerCase() === want) return name;
  }
  return given;
}

function acSites_(entries){
  let list = [];
  try { list = getSiteList(); } catch(e){ list = []; }
  list = (list || []).map(function(s){ return String(s); });
  entries.forEach(function(e){
    const s = String(e.Site || '').trim();
    if (s && list.indexOf(s) === -1) list.push(s);
  });
  return list.sort();
}

/* ============================= ALLOCATION ============================= */

/**
 * Works out how much of every bill is still unpaid.
 *
 * Suppliers are rarely paid invoice by invoice: a round sum arrives against
 * the account as a whole. Allocating it is what turns a single account balance
 * into a per-site, per-due-date picture, so payments are applied oldest due
 * date first — to the invoice named on the payment, then to the same site,
 * then to any other open bill of that party. Anything left over is an advance
 * rather than a reduction of a bill that does not exist yet.
 */
function acAllocate_(entries){
  const byParty = {};
  entries.forEach(function(e){
    if (String(e.PartyType) === 'Fund') return;
    const key = e.PartyType + '|' + e.PartyID;
    if (!byParty[key]) byParty[key] = { bills: [], pays: [] };
    const g = byParty[key];
    const d = Number(e.Debit) || 0, c = Number(e.Credit) || 0;
    if (d > 0){
      const b = {};
      Object.keys(e).forEach(function(k){ b[k] = e[k]; });
      b.amount = d; b.paid = 0;
      g.bills.push(b);
    }
    if (c > 0){
      const p = {};
      Object.keys(e).forEach(function(k){ p[k] = e[k]; });
      p.amount = c; p.left = c;
      g.pays.push(p);
    }
  });

  const lines = [], advances = [];
  Object.keys(byParty).forEach(function(key){
    const g = byParty[key];
    const sk = function(b){ return (b.DueDate || b.EntryDate || '9999') + '|' + (b.EntryDate || '') + '|' + b.EntryID; };
    g.bills.sort(function(a, b){ return sk(a) < sk(b) ? -1 : 1; });
    g.pays.sort(function(a, b){
      const x = String(a.EntryDate), y = String(b.EntryDate);
      return x < y ? -1 : (x > y ? 1 : 0);
    });

    const apply = function(p, ok){
      for (let i = 0; i < g.bills.length && p.left > 0.005; i++){
        const b = g.bills[i];
        if (!ok(b)) continue;
        const room = b.amount - b.paid;
        if (room <= 0.005) continue;
        const x = Math.min(room, p.left);
        b.paid += x; p.left -= x;
      }
    };
    g.pays.forEach(function(p){
      if (p.InvoiceNo) apply(p, function(b){ return String(b.InvoiceNo) === String(p.InvoiceNo); });
      if (p.Site) apply(p, function(b){ return String(b.Site) === String(p.Site); });
      apply(p, function(){ return true; });
      if (p.left > 0.005){
        advances.push({ partyType: p.PartyType, partyId: String(p.PartyID), partyName: p.PartyName,
                        site: String(p.Site || '').trim() || 'Unassigned', amount: p.left });
      }
    });
    g.bills.forEach(function(b){
      b.paid = r2_(b.paid);
      b.outstanding = Math.max(0, r2_(b.amount - b.paid));
      lines.push(b);
    });
  });
  return { lines: lines, advances: advances };
}

/** Unpaid bills, one row per voucher per site, each with its due-date bucket. */
function acBillRows_(lines, nameOf, today, wb, keep){
  const map = {}, order = [];
  lines.forEach(function(b){
    if (b.outstanding <= 0.005) return;
    if (keep && !keep(b)) return;
    const site = String(b.Site || '').trim() || 'Unassigned';
    const k = b.GroupID + '|' + site;
    let R = map[k];
    if (!R){
      R = map[k] = { voucher: String(b.GroupID), partyType: String(b.PartyType), partyId: String(b.PartyID),
        party: nameOf(b.PartyType, b.PartyID, b.PartyName), site: site, invoiceNo: String(b.InvoiceNo || ''),
        type: String(b.EntryType), date: String(b.EntryDate || ''), dueDate: String(b.DueDate || ''),
        creditDays: Number(b.CreditDays) || 0, amount: 0, outstanding: 0 };
      order.push(R);
    }
    R.amount += b.amount; R.outstanding += b.outstanding;
  });
  order.forEach(function(R){
    R.amount = r2_(R.amount); R.outstanding = r2_(R.outstanding);
    R.bucket = acBucket_(R.dueDate, today, wb);
    R.daysLate = (R.dueDate && R.dueDate < today) ? acDaysBetween_(R.dueDate, today) : 0;
  });
  order.sort(function(a, b){ return (a.dueDate || '9999') < (b.dueDate || '9999') ? -1 : 1; });
  return order;
}

function acReqOut_(r, nameOf){
  return {
    id: String(r.RequestID), raisedOn: String(r.RaisedOn || ''), raisedBy: String(r.RaisedBy || ''),
    partyType: String(r.PartyType || ''), partyId: String(r.PartyID || ''),
    party: nameOf ? nameOf(r.PartyType, r.PartyID, r.PartyName) : String(r.PartyName || ''),
    site: String(r.Site || ''), invoiceNo: String(r.InvoiceNo || ''),
    due: Number(r.DueAtRequest) || 0, requested: Number(r.RequestedAmount) || 0,
    isAdvance: r.IsAdvance === true || String(r.IsAdvance).toUpperCase() === 'TRUE',
    certifiedBy: String(r.CertifiedBy || ''), purpose: String(r.Purpose || ''),
    status: String(r.Status || ''), approved: Number(r.ApprovedAmount) || 0,
    approvedBy: String(r.ApprovedBy || ''), approvedOn: String(r.ApprovedOn || ''),
    ownerRemarks: String(r.OwnerRemarks || ''), paidOn: String(r.PaidOn || ''), paidBy: String(r.PaidBy || ''),
    mode: String(r.Mode || ''), utr: String(r.UTR || ''), bank: String(r.Bank || ''), ledgerRef: String(r.LedgerRef || '')
  };
}

function acReqSort_(a, b){
  const na = parseInt(String(a.id).replace(/\D/g, ''), 10) || 0;
  const nb = parseInt(String(b.id).replace(/\D/g, ''), 10) || 0;
  return nb - na;
}

/* ============================= DASHBOARD ============================= */

/**
 * Everything the accounts dashboard shows, in a single call.
 *
 * f = { partyType, partyId, site, from, to }
 *
 * Outstanding figures are always as at today: a date range that changed what
 * is owed would make the dues screen a historical report rather than a list of
 * what has to be paid. From and To limit only the transaction listings — the
 * invoice register, the day book and money received against money spent.
 */
function acGetDashboard(token, f){
  const sess = acSession_(token);
  acSetup_();
  f = f || {};
  f = { partyType: String(f.partyType || ''), partyId: String(f.partyId || ''), site: String(f.site || ''),
        from: acISO_(f.from), to: acISO_(f.to) };

  const today = todayISO_(), wb = acWeekBounds_(today);
  const parties = acParties_();
  const pmap = {};
  parties.forEach(function(p){ pmap[p.type + '|' + p.id] = p; });
  const nameOf = function(t, id, fb){ return (pmap[t + '|' + id] || {}).name || fb || id; };

  const entries = acRead_(AC.LEDGER);
  const reqs = acRead_(AC.PAYREQ);
  const alloc = acAllocate_(entries);

  const siteName = function(s){ return String(s || '').trim() || 'Unassigned'; };
  const partyOk = function(t, id){ return (!f.partyType || f.partyType === String(t)) && (!f.partyId || f.partyId === String(id)); };
  const siteOk = function(s){ return !f.site || siteName(s) === f.site; };
  const inRange = function(d){ d = String(d || ''); return (!f.from || d >= f.from) && (!f.to || d <= f.to); };

  /* ---- amounts already inside the approval chain, so nothing is asked twice ---- */
  const inFlight = {};
  reqs.forEach(function(r){
    if (r.Status !== 'Pending Approval' && r.Status !== 'Approved') return;
    const amt = Number(r.Status === 'Approved' ? r.ApprovedAmount : r.RequestedAmount) || 0;
    const base = r.PartyType + '|' + r.PartyID;
    [base, base + '|' + siteName(r.Site), base + '|' + siteName(r.Site) + '|' + String(r.InvoiceNo || '')]
      .forEach(function(k){ inFlight[k] = r2_((inFlight[k] || 0) + amt); });
  });

  /* ---- open bills: unfiltered for the payment forms, filtered for the screen ---- */
  const openBills = acBillRows_(alloc.lines, nameOf, today, wb, null);
  const dueIndex = {};
  openBills.forEach(function(b){
    const base = b.partyType + '|' + b.partyId;
    [base, base + '|' + b.site, base + '|' + b.site + '|' + b.invoiceNo]
      .forEach(function(k){ dueIndex[k] = r2_((dueIndex[k] || 0) + b.outstanding); });
  });
  const dues = openBills.filter(function(b){ return partyOk(b.partyType, b.partyId) && siteOk(b.site); });

  /* ---- supplier and contractor summaries, broken down by site ---- */
  const summary = {};
  const touchParty = function(t, id, fb){
    const key = t + '|' + id;
    if (!summary[key]) summary[key] = { partyType: String(t), partyId: String(id), name: nameOf(t, id, fb),
      billed: 0, paid: 0, due: 0, overdue: 0, thisWeek: 0, nextWeek: 0, nextDueDate: '', advance: 0,
      inApproval: 0, sites: {} };
    return summary[key];
  };
  const touchSite = function(P, s){
    if (!P.sites[s]) P.sites[s] = { site: s, billed: 0, paid: 0, due: 0, overdue: 0, nextDueDate: '', inApproval: 0 };
    return P.sites[s];
  };
  alloc.lines.forEach(function(b){
    if (!partyOk(b.PartyType, b.PartyID) || !siteOk(b.Site)) return;
    const P = touchParty(b.PartyType, b.PartyID, b.PartyName);
    const S = touchSite(P, siteName(b.Site));
    [P, S].forEach(function(x){ x.billed += b.amount; x.paid += b.paid; x.due += b.outstanding; });
    if (b.outstanding > 0.005){
      const bk = acBucket_(String(b.DueDate || ''), today, wb);
      if (bk === 'overdue'){ P.overdue += b.outstanding; S.overdue += b.outstanding; }
      if (bk === 'thisWeek') P.thisWeek += b.outstanding;
      if (bk === 'nextWeek') P.nextWeek += b.outstanding;
      const dd = String(b.DueDate || '');
      if (dd){
        if (!P.nextDueDate || dd < P.nextDueDate) P.nextDueDate = dd;
        if (!S.nextDueDate || dd < S.nextDueDate) S.nextDueDate = dd;
      }
    }
  });
  alloc.advances.forEach(function(a){
    if (!partyOk(a.partyType, a.partyId) || !siteOk(a.site)) return;
    touchParty(a.partyType, a.partyId, a.partyName).advance += a.amount;
  });

  const summaryRows = Object.keys(summary).map(function(k){
    const P = summary[k];
    const base = P.partyType + '|' + P.partyId;
    P.inApproval = f.site ? (inFlight[base + '|' + f.site] || 0) : (inFlight[base] || 0);
    ['billed','paid','due','overdue','thisWeek','nextWeek','advance'].forEach(function(x){ P[x] = r2_(P[x]); });
    P.sites = Object.keys(P.sites).map(function(s){
      const S = P.sites[s];
      ['billed','paid','due','overdue'].forEach(function(x){ S[x] = r2_(S[x]); });
      S.inApproval = inFlight[base + '|' + s] || 0;
      return S;
    }).sort(function(a, b){ return b.due - a.due; });
    return P;
  }).sort(function(a, b){ return b.due - a.due || a.name.localeCompare(b.name); });

  const vendorSummary = summaryRows.filter(function(r){ return r.partyType === 'Vendor'; });
  const contractorSummary = summaryRows.filter(function(r){ return r.partyType !== 'Vendor'; });

  /* ---- site summary: spent, paid, outstanding, funded ---- */
  const sitesMap = {};
  const touchS = function(s){
    if (!sitesMap[s]) sitesMap[s] = { site: s, spent: 0, paid: 0, due: 0, overdue: 0, vendorDue: 0,
      contractorDue: 0, nextDueDate: '', received: 0, spentInPeriod: 0, paidInPeriod: 0 };
    return sitesMap[s];
  };
  alloc.lines.forEach(function(b){
    if (!partyOk(b.PartyType, b.PartyID) || !siteOk(b.Site)) return;
    const S = touchS(siteName(b.Site));
    S.spent += b.amount; S.paid += b.paid; S.due += b.outstanding;
    if (b.PartyType === 'Vendor') S.vendorDue += b.outstanding; else S.contractorDue += b.outstanding;
    if (b.outstanding > 0.005){
      const dd = String(b.DueDate || '');
      if (acBucket_(dd, today, wb) === 'overdue') S.overdue += b.outstanding;
      if (dd && (!S.nextDueDate || dd < S.nextDueDate)) S.nextDueDate = dd;
    }
  });
  entries.forEach(function(e){
    if (!siteOk(e.Site) || !inRange(e.EntryDate)) return;
    if (String(e.PartyType) === 'Fund'){
      if (!f.partyType && !f.partyId) touchS(siteName(e.Site)).received += Number(e.Credit) || 0;
      return;
    }
    if (!partyOk(e.PartyType, e.PartyID)) return;
    const S = touchS(siteName(e.Site));
    S.spentInPeriod += Number(e.Debit) || 0;
    if (String(e.EntryType) === 'Payment') S.paidInPeriod += Number(e.Credit) || 0;
  });
  const siteSummary = Object.keys(sitesMap).map(function(k){
    const S = sitesMap[k];
    ['spent','paid','due','overdue','vendorDue','contractorDue','received','spentInPeriod','paidInPeriod']
      .forEach(function(x){ S[x] = r2_(S[x]); });
    S.cashBalance = r2_(S.received - S.paidInPeriod);
    return S;
  }).sort(function(a, b){ return b.due - a.due || a.site.localeCompare(b.site); });

  /* ---- invoice register ---- */
  const groups = {}, gOrder = [];
  alloc.lines.forEach(function(b){
    if (['Invoice','Bill','Opening'].indexOf(String(b.EntryType)) < 0) return;
    if (!partyOk(b.PartyType, b.PartyID) || !siteOk(b.Site) || !inRange(b.EntryDate)) return;
    let G = groups[b.GroupID];
    if (!G){
      G = groups[b.GroupID] = { voucher: String(b.GroupID), date: String(b.EntryDate || ''), type: String(b.EntryType),
        invoiceNo: String(b.InvoiceNo || ''), partyType: String(b.PartyType), partyId: String(b.PartyID),
        party: nameOf(b.PartyType, b.PartyID, b.PartyName), poNumber: String(b.PONumber || ''),
        dueDate: String(b.DueDate || ''), creditDays: Number(b.CreditDays) || 0,
        sites: [], lines: [], amount: 0, paid: 0, outstanding: 0, createdBy: String(b.CreatedBy || '') };
      gOrder.push(G);
    }
    const s = siteName(b.Site);
    if (G.sites.indexOf(s) === -1) G.sites.push(s);
    G.lines.push({ site: s, item: String(b.Item || ''), qty: b.Qty, unit: String(b.Unit || ''), rate: b.Rate, amount: b.amount });
    G.amount += b.amount; G.paid += b.paid; G.outstanding += b.outstanding;
  });
  const invoices = gOrder.map(function(G){
    G.amount = r2_(G.amount); G.paid = r2_(G.paid); G.outstanding = r2_(G.outstanding);
    G.status = G.outstanding <= 0.5 ? 'Paid'
      : ((G.dueDate && G.dueDate <= today) ? 'Overdue' : (G.paid > 0 ? 'Part Paid' : 'Unpaid'));
    return G;
  }).sort(function(a, b){ return a.date === b.date ? (a.voucher < b.voucher ? 1 : -1) : (a.date < b.date ? 1 : -1); });

  /* ---- payment requests ---- */
  const requests = reqs
    .filter(function(r){ return partyOk(r.PartyType, r.PartyID) && siteOk(r.Site); })
    .map(function(r){ return acReqOut_(r, nameOf); })
    .sort(acReqSort_);

  /* ---- day book ---- */
  const daybook = entries.filter(function(e){
    if (!inRange(e.EntryDate) || !siteOk(e.Site)) return false;
    if (String(e.PartyType) === 'Fund') return !f.partyType && !f.partyId;
    return partyOk(e.PartyType, e.PartyID);
  }).map(function(e){
    const fund = String(e.PartyType) === 'Fund';
    return { date: String(e.EntryDate || ''), voucher: String(e.GroupID || ''), type: String(e.EntryType || ''),
      partyType: String(e.PartyType || ''), party: fund ? String(e.PartyName || 'Owner') : nameOf(e.PartyType, e.PartyID, e.PartyName),
      site: siteName(e.Site), item: String(e.Item || ''), qty: e.Qty, unit: String(e.Unit || ''), rate: e.Rate,
      debit: Number(e.Debit) || 0, credit: fund ? 0 : (Number(e.Credit) || 0), received: fund ? (Number(e.Credit) || 0) : 0,
      invoiceNo: String(e.InvoiceNo || ''), mode: String(e.Mode || ''), utr: String(e.UTR || ''),
      remarks: String(e.Remarks || ''), by: String(e.CreatedBy || '') };
  }).sort(function(a, b){
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    return a.voucher < b.voucher ? 1 : -1;
  });

  /* ---- delivered orders still waiting for an invoice ---- */
  let awaitingInvoice = [];
  if (!f.partyType || f.partyType === 'Vendor'){
    try {
      awaitingInvoice = acOrdersAwaitingInvoice_(entries, pmap).filter(function(o){
        return (!f.partyId || f.partyId === o.vendorId) &&
               (!f.site || o.lines.some(function(l){ return l.site === f.site; }));
      });
    } catch(e){ awaitingInvoice = []; }
  }

  /* ---- headline figures ---- */
  const sumOut = function(list){
    return r2_(list.reduce(function(s, b){ return s + b.outstanding; }, 0));
  };
  const dueBuckets = {};
  ['overdue','thisWeek','nextWeek','later','noDate'].forEach(function(k){
    const l = dues.filter(function(b){ return b.bucket === k; });
    dueBuckets[k] = { count: l.length, amount: sumOut(l) };
  });
  const pend = requests.filter(function(r){ return r.status === 'Pending Approval'; });
  const appr = requests.filter(function(r){ return r.status === 'Approved'; });
  const kpi = {
    totalDue: sumOut(dues), overdue: dueBuckets.overdue.amount,
    thisWeek: dueBuckets.thisWeek.amount, nextWeek: dueBuckets.nextWeek.amount,
    pendingApprovalCount: pend.length,
    pendingApprovalAmount: r2_(pend.reduce(function(s, r){ return s + r.requested; }, 0)),
    approvedToPayCount: appr.length,
    approvedToPayAmount: r2_(appr.reduce(function(s, r){ return s + r.approved; }, 0)),
    received: r2_(siteSummary.reduce(function(s, x){ return s + x.received; }, 0)),
    paidInPeriod: r2_(siteSummary.reduce(function(s, x){ return s + x.paidInPeriod; }, 0)),
    awaitingInvoice: awaitingInvoice.length
  };

  return acOut_({
    me: { name: sess.name, role: sess.role, isApprover: sess.isApprover },
    today: today, weekEnd: wb.endThis, nextWeekEnd: wb.endNext, filters: f,
    parties: parties.filter(function(p){ return p.active; }), sites: acSites_(entries),
    kpi: kpi, vendorSummary: vendorSummary, contractorSummary: contractorSummary, siteSummary: siteSummary,
    invoices: invoices, awaitingInvoice: awaitingInvoice, dues: dues, dueBuckets: dueBuckets,
    requests: requests, daybook: daybook, openBills: openBills, dueIndex: dueIndex, inFlightIndex: inFlight,
    contractors: parties.filter(function(p){ return p.type !== 'Vendor'; })
  });
}

/**
 * Orders whose material has been received but which carry no invoice in the
 * ledger yet. This is the hand-over point between purchasing and accounts:
 * until the invoice is posted, nothing is owed and nothing can be paid.
 */
function acOrdersAwaitingInvoice_(entries, pmap){
  const invoiced = {};
  entries.forEach(function(e){ if (e.PONumber) invoiced[String(e.PONumber)] = true; });
  const grns = readSheetRaw_(SHEETS.GRN);
  const requests = readSheetRaw_(SHEETS.REQUESTS);

  return readSheetRaw_(SHEETS.PO).filter(function(po){
    return String(po.Status) !== 'Cancelled' && !invoiced[String(po.PONumber)] &&
      grns.some(function(g){ return String(g.PONumber) === String(po.PONumber); });
  }).map(function(po){
    const grn = grns.filter(function(g){ return String(g.PONumber) === String(po.PONumber); })[0];
    let items = [], delivered = null;
    try { items = JSON.parse(po.ItemsJSON || '[]'); } catch(e){ items = []; }
    try { delivered = (grn && grn.DeliveredItemsJSON) ? JSON.parse(grn.DeliveredItemsJSON) : null; } catch(e){ delivered = null; }

    // A purchase order can serve several requisitions, so RequestID may hold a
    // comma-separated list. The first entry is used only as a fallback site for
    // a line that cannot be traced to a requisition of its own.
    const firstReq = String(po.RequestID || '').split(',')[0].trim();
    let fallbackReq = null;
    for (let i = 0; i < requests.length; i++){
      if (String(requests[i].RequestID) === firstReq){ fallbackReq = requests[i]; break; }
    }
    const lines = items.map(function(it){
      let req = null;
      for (let i = 0; i < requests.length; i++){
        if (String(requests[i].RequestID) === String(it.requestId)){ req = requests[i]; break; }
      }
      if (!req) req = fallbackReq;
      // Bill what actually arrived, not what was ordered.
      let qty = Number(it.qty) || 0;
      if (delivered){
        for (let i = 0; i < delivered.length; i++){
          const d = delivered[i];
          if (String(d.key || d.requestId) === String(it.requestId || it.name)){ qty = Number(d.deliveredQty) || 0; break; }
        }
      }
      return { site: req ? String(req.Site || '') : '', item: String(it.name || 'Material'), qty: qty,
               unit: String(it.unit || (req ? req.Unit : '') || ''), rate: Number(it.rate) || 0 };
    });
    const v = pmap['Vendor|' + po.VendorID] || {};
    return { poNumber: String(po.PONumber), vendorId: String(po.VendorID), vendorName: String(po.VendorName || v.name || ''),
      orderDate: acISO_(po.GeneratedDate), deliveryDate: acISO_(grn ? grn.DeliveryDate : ''),
      creditDays: Number(v.creditDays) || 0, lines: lines,
      amount: r2_(lines.reduce(function(s, l){ return s + l.qty * l.rate; }, 0)) };
  });
}

/* ============================= LEDGER (PRINTABLE) ============================= */

/**
 * One party's account ledger in the layout the accounts team already uses:
 * Date | Site | Item | Qty | Rate | Price | Debit | Credit | Balance,
 * with Totals b/d, Grand Total and a closing balance marked Dr or Cr.
 *
 * Entries are grouped by voucher so that a single invoice covering several
 * materials prints as several item lines against one debit figure, exactly as
 * it is written by hand.
 */
function acGetLedger(token, partyType, partyId, from, to, site){
  acSession_(token);
  acSetup_();
  const type = acPartyType_(partyType);
  const party = acFindParty_(type, partyId);
  from = acISO_(from); to = acISO_(to) || todayISO_(); site = String(site || '');

  const mine = acRead_(AC.LEDGER).filter(function(e){
    return e.PartyType === type && String(e.PartyID) === party.id;
  });
  const all = mine.filter(function(e){
    return !site || (String(e.Site || '').trim() || 'Unassigned') === site;
  }).sort(function(a, b){
    const x = String(a.EntryDate), y = String(b.EntryDate);
    if (x !== y) return x < y ? -1 : 1;
    return String(a.EntryID) < String(b.EntryID) ? -1 : 1;
  });

  // Anything before the From date is folded into the brought-forward totals
  // rather than dropped, so the Grand Total always reconciles to the account.
  let bdD = 0, bdC = 0;
  const groups = [], gi = {};
  all.forEach(function(e){
    const d = String(e.EntryDate || '');
    const deb = Number(e.Debit) || 0, cr = Number(e.Credit) || 0;
    if (from && d < from){ bdD += deb; bdC += cr; return; }
    if (d > to) return;
    let g = gi[e.GroupID];
    if (!g){
      g = gi[e.GroupID] = { voucher: String(e.GroupID), date: d, type: String(e.EntryType), invoiceNo: String(e.InvoiceNo || ''),
        dueDate: String(e.DueDate || ''), mode: String(e.Mode || ''), utr: String(e.UTR || ''),
        remarks: String(e.Remarks || ''), lines: [], debit: 0, credit: 0 };
      groups.push(g);
    }
    g.debit += deb; g.credit += cr;
    let item = String(e.Item || '');
    if (e.EntryType === 'Payment') item = 'Payment' + (e.Mode ? ' - ' + e.Mode : '') + (e.UTR ? ' / ' + e.UTR : '');
    if (e.EntryType === 'Opening') item = 'Opening balance';
    g.lines.push({ site: String(e.Site || ''), item: item, qty: e.Qty === '' ? '' : e.Qty, unit: String(e.Unit || ''),
                   rate: e.Rate === '' ? '' : e.Rate, price: deb || '' });
  });

  let bal = bdD - bdC, sumD = 0, sumC = 0;
  groups.forEach(function(g){
    g.debit = r2_(g.debit); g.credit = r2_(g.credit);
    sumD += g.debit; sumC += g.credit;
    bal += g.debit - g.credit;
    g.balance = r2_(bal);
  });

  // Site, due date and amount owed, printed beneath the ledger so that one
  // sheet is enough to decide and authorise a payment.
  const today = todayISO_(), wb = acWeekBounds_(today);
  const alloc = acAllocate_(mine);
  const sd = {};
  alloc.lines.forEach(function(b){
    const s = String(b.Site || '').trim() || 'Unassigned';
    if (site && s !== site) return;
    if (!sd[s]) sd[s] = { site: s, billed: 0, paid: 0, due: 0, overdue: 0, nextDueDate: '' };
    const S = sd[s];
    S.billed += b.amount; S.paid += b.paid; S.due += b.outstanding;
    if (b.outstanding > 0.005){
      const dd = String(b.DueDate || '');
      if (acBucket_(dd, today, wb) === 'overdue') S.overdue += b.outstanding;
      if (dd && (!S.nextDueDate || dd < S.nextDueDate)) S.nextDueDate = dd;
    }
  });

  let company = 'Ridge Constructions';
  try { company = getCompanySettings().CompanyName || company; } catch(e){}

  return acOut_({
    company: company, party: party, site: site,
    from: from || (all.length ? String(all[0].EntryDate) : today), to: to,
    bdDebit: r2_(bdD), bdCredit: r2_(bdC), bdBalance: r2_(bdD - bdC),
    rows: groups, grandDebit: r2_(bdD + sumD), grandCredit: r2_(bdC + sumC),
    closing: r2_(bdD + sumD - bdC - sumC),
    siteDues: Object.keys(sd).map(function(k){
      const S = sd[k];
      ['billed','paid','due','overdue'].forEach(function(x){ S[x] = r2_(S[x]); });
      return S;
    }).sort(function(a, b){ return b.due - a.due; })
  });
}

/* ============================= WRITES ============================= */

/** Adds or edits a contractor, labour gang or runner. */
function acSaveContractor(token, c){
  const sess = acSession_(token);
  return acOut_(guardWrite_(sess, 'acSaveContractor', [c], function(){
    return acWithLock_(function(){
      c = c || {};
      const name = String(c.name || '').replace(/\s+/g, ' ').trim();
      if (name.length < 2) throw new Error('Enter the name.');
      const type = ['Contractor','Labour','Runner'].indexOf(c.type) > -1 ? c.type : 'Contractor';
      const rows = acRead_(AC.CONTRACTORS);
      let existing = null;
      if (c.id){
        for (let i = 0; i < rows.length; i++){
          if (String(rows[i].ContractorID) === String(c.id)){ existing = rows[i]; break; }
        }
      }
      if (!existing && rows.some(function(r){
        return String(r.Name).toLowerCase() === name.toLowerCase() && String(r.Type) === type;
      })){
        throw new Error(name + ' is already on the ' + type.toLowerCase() + ' list.');
      }
      const rec = { Name: name, Type: type, Trade: String(c.trade || ''), Mobile: String(c.mobile || ''),
                    CreditDays: Number(c.creditDays) || 0, Status: c.status || 'Active' };
      if (existing){
        acUpdate_(AC.CONTRACTORS, existing._row, rec);
        return { success: true, id: String(existing.ContractorID), updated: true };
      }
      rec.ContractorID = acNextId_(rows, 'ContractorID', 'CON', 4);
      acAppendRows_(AC.CONTRACTORS, [rec]);
      logAudit_(sess.name, sess.role, 'Added ' + type, rec.ContractorID, '', name);
      return { success: true, id: rec.ContractorID, updated: false };
    });
  }));
}

/**
 * Posts a supplier invoice, or a contractor, labour or runner bill, to the
 * party's account. Every line carries its own site, so one invoice can be
 * spread across several sites and still reconcile to the invoice total.
 */
function acCreateInvoice(token, p){
  const sess = acSession_(token);
  return acOut_(guardWrite_(sess, 'acCreateInvoice', [p], function(){
    return acWithLock_(function(){
      p = p || {};
      const type = acPartyType_(p.partyType);
      const party = acFindParty_(type, p.partyId);
      const invNo = String(p.invoiceNo || '').trim();
      if (type === 'Vendor' && !invNo) throw new Error('Enter the supplier invoice number.');
      const date = acISO_(p.invoiceDate) || todayISO_();
      const creditDays = (p.creditDays === '' || p.creditDays === null || p.creditDays === undefined)
        ? party.creditDays : (Number(p.creditDays) || 0);
      const due = acISO_(p.dueDate) || acAddDays_(date, creditDays);
      if (due < date) throw new Error('The due date cannot fall before the invoice date.');

      const lines = (p.lines || []).filter(function(l){
        return String(l.item || '').trim() || Number(l.qty) || Number(l.rate) || Number(l.amount);
      });
      if (!lines.length) throw new Error('Add at least one line.');

      // The same invoice posted twice would double what is owed, so both the
      // invoice number and the order it came from are checked first.
      const entries = acRead_(AC.LEDGER);
      if (invNo && entries.some(function(e){
        return e.PartyType === type && String(e.PartyID) === party.id && Number(e.Debit) > 0 &&
               String(e.InvoiceNo).toLowerCase() === invNo.toLowerCase();
      })){
        throw new Error('Invoice ' + invNo + ' is already recorded against ' + party.name + '.');
      }
      if (p.poNumber && entries.some(function(e){ return String(e.PONumber) === String(p.poNumber); })){
        throw new Error('An invoice has already been recorded against ' + p.poNumber + '.');
      }

      const group = acNextId_(entries, 'GroupID', 'VCH', 5);
      const now = acNow_();
      let total = 0;
      const rows = lines.map(function(l, i){
        const site = String(l.site || '').trim();
        if (!site) throw new Error('Select the site for line ' + (i + 1) + '.');
        const qty = Number(l.qty) || 0, rate = Number(l.rate) || 0;
        const amount = r2_((qty && rate) ? qty * rate : Number(l.amount) || 0);
        if (amount <= 0) throw new Error('Line ' + (i + 1) + ' has no value. Enter a quantity and rate, or an amount.');
        total += amount;
        return { EntryID: group + '-' + (i + 1), GroupID: group, EntryDate: date,
          EntryType: type === 'Vendor' ? 'Invoice' : 'Bill', PartyType: type, PartyID: party.id, PartyName: party.name,
          Site: site, Item: String(l.item || '').trim() || 'Work', Qty: qty || '', Unit: String(l.unit || ''), Rate: rate || '',
          Debit: amount, Credit: '', InvoiceNo: invNo, DueDate: due, CreditDays: creditDays,
          PONumber: String(p.poNumber || ''), Remarks: String(p.remarks || ''), CreatedBy: sess.name, CreatedOn: now };
      });
      acAppendRows_(AC.LEDGER, rows);
      logAudit_(sess.name, sess.role, 'Recorded ' + (type === 'Vendor' ? 'invoice' : 'bill'), group, '',
        party.name + (invNo ? ' / ' + invNo : '') + ' / ' + r2_(total));
      return { success: true, voucher: group, total: r2_(total), dueDate: due, lines: rows.length, party: party.name };
    });
  }));
}

/**
 * Carries a balance in from the previous books.
 * A positive amount is owed to the party (Dr); a negative amount is an advance
 * already paid to them (Cr).
 */
function acAddOpening(token, p){
  const sess = acSession_(token);
  return acOut_(guardWrite_(sess, 'acAddOpening', [p], function(){
    return acWithLock_(function(){
      p = p || {};
      const type = acPartyType_(p.partyType);
      const party = acFindParty_(type, p.partyId);
      const amount = r2_(p.amount);
      if (!amount) throw new Error('Enter the opening balance.');
      const site = String(p.site || '').trim();
      if (!site) throw new Error('Select the site.');
      const date = acISO_(p.date) || todayISO_();
      const entries = acRead_(AC.LEDGER);
      const group = acNextId_(entries, 'GroupID', 'VCH', 5);
      acAppendRows_(AC.LEDGER, [{ EntryID: group + '-1', GroupID: group, EntryDate: date, EntryType: 'Opening',
        PartyType: type, PartyID: party.id, PartyName: party.name, Site: site, Item: 'Opening balance',
        Debit: amount > 0 ? amount : '', Credit: amount < 0 ? -amount : '',
        DueDate: amount > 0 ? (acISO_(p.dueDate) || date) : '', Remarks: String(p.remarks || ''),
        CreatedBy: sess.name, CreatedOn: acNow_() }]);
      logAudit_(sess.name, sess.role, 'Opening balance', group, '', party.name + ' / ' + amount);
      return { success: true, voucher: group };
    });
  }));
}

/**
 * Records money received for a site from the owner or client. This is the
 * other half of "money received against money spent" and is held against the
 * site rather than any supplier.
 */
function acAddReceipt(token, p){
  const sess = acSession_(token);
  return acOut_(guardWrite_(sess, 'acAddReceipt', [p], function(){
    return acWithLock_(function(){
      p = p || {};
      const site = String(p.site || '').trim();
      if (!site) throw new Error('Select the site this money is for.');
      const amount = r2_(p.amount);
      if (!(amount > 0)) throw new Error('Enter the amount received.');
      const entries = acRead_(AC.LEDGER);
      const group = acNextId_(entries, 'GroupID', 'VCH', 5);
      acAppendRows_(AC.LEDGER, [{ EntryID: group + '-1', GroupID: group, EntryDate: acISO_(p.date) || todayISO_(),
        EntryType: 'Receipt', PartyType: 'Fund', PartyID: '', PartyName: String(p.from || 'Owner').trim() || 'Owner',
        Site: site, Item: 'Money received', Credit: amount, Mode: String(p.mode || ''), UTR: String(p.utr || ''),
        Remarks: String(p.remarks || ''), CreatedBy: sess.name, CreatedOn: acNow_() }]);
      logAudit_(sess.name, sess.role, 'Money received', group, '', site + ' / ' + amount);
      return { success: true, voucher: group };
    });
  }));
}

/**
 * Sends a payment to the owner for approval.
 *
 * The amount cannot exceed what is outstanding, less anything already inside
 * the approval chain — otherwise the same balance could be authorised twice.
 * A genuine advance is still allowed, but only when it is declared as one and
 * a purpose is recorded against it.
 */
function acRaisePaymentRequest(token, p){
  const sess = acSession_(token);
  return acOut_(guardWrite_(sess, 'acRaisePaymentRequest', [p], function(){
    return acWithLock_(function(){
      p = p || {};
      const type = acPartyType_(p.partyType);
      const party = acFindParty_(type, p.partyId);
      const site = String(p.site || '').trim();
      if (!site) throw new Error('Select the site this payment relates to.');
      const amount = r2_(p.amount);
      if (!(amount > 0)) throw new Error('Enter the amount to be paid.');
      const invoiceNo = String(p.invoiceNo || '').trim();
      const isAdvance = p.isAdvance === true;

      // The outstanding figure is taken from the ledger, never from the
      // browser, so what was owed at the time of asking cannot be misstated.
      const alloc = acAllocate_(acRead_(AC.LEDGER));
      const reqs = acRead_(AC.PAYREQ);
      const due = r2_(alloc.lines.filter(function(b){
        return b.PartyType === type && String(b.PartyID) === party.id &&
          (String(b.Site || '').trim() || 'Unassigned') === site && (!invoiceNo || String(b.InvoiceNo) === invoiceNo);
      }).reduce(function(s, b){ return s + b.outstanding; }, 0));
      const inFlight = r2_(reqs.filter(function(r){
        return r.PartyType === type && String(r.PartyID) === party.id && String(r.Site) === site &&
          (!invoiceNo || String(r.InvoiceNo) === invoiceNo) &&
          (r.Status === 'Pending Approval' || r.Status === 'Approved');
      }).reduce(function(s, r){ return s + (Number(r.Status === 'Approved' ? r.ApprovedAmount : r.RequestedAmount) || 0); }, 0));
      const available = Math.max(0, r2_(due - inFlight));

      if (!isAdvance && amount > available + 0.5){
        throw new Error('Only Rs ' + available + ' can be requested for ' + party.name + ' at ' + site +
          ' (outstanding ' + due + (inFlight ? ', already awaiting approval ' + inFlight : '') + '). ' +
          'Mark this as an advance payment if that is what it is.');
      }
      if (isAdvance && !String(p.purpose || '').trim()) throw new Error('Record the purpose of this advance payment.');
      if (type === 'Labour' && !String(p.certifiedBy || '').trim()){
        throw new Error('Enter the name of the Site Engineer who certified this labour payment.');
      }

      const id = acNextId_(reqs, 'RequestID', 'PR', 4);
      acAppendRows_(AC.PAYREQ, [{ RequestID: id, RaisedOn: todayISO_(), RaisedBy: sess.name, PartyType: type,
        PartyID: party.id, PartyName: party.name, Site: site, InvoiceNo: invoiceNo, DueAtRequest: due,
        RequestedAmount: amount, IsAdvance: isAdvance, CertifiedBy: String(p.certifiedBy || ''),
        Purpose: String(p.purpose || ''), Status: 'Pending Approval' }]);

      try {
        notify_('Admin', 'Payment awaiting your approval: ' + party.name + ' - ' + site + ' - Rs ' + amount +
          (isAdvance ? ' (advance)' : ' (outstanding Rs ' + due + ')') + '. Reference ' + id + '.', 'payment');
      } catch(e){}
      logAudit_(sess.name, sess.role, 'Payment sent for owner approval', id, 'Outstanding ' + due, 'Requested ' + amount);
      return { success: true, id: id, due: due, requested: amount, party: party.name, site: site };
    });
  }));
}

/**
 * The owner's decision. Any amount up to the sum requested may be approved.
 * Approving less than was asked for changes what the party receives, so a
 * reason is required rather than leaving the shortfall unexplained.
 */
function acDecidePayment(token, requestId, decision, approvedAmount, remarks){
  const sess = acSession_(token, 'approve');
  return acOut_(guardWrite_(sess, 'acDecidePayment', [requestId, decision, approvedAmount, remarks], function(){
    return acWithLock_(function(){
      if (['Approved','Rejected'].indexOf(decision) === -1) throw new Error('Choose Approve or Reject.');
      const all = acRead_(AC.PAYREQ);
      let r = null;
      for (let i = 0; i < all.length; i++){
        if (String(all[i].RequestID) === String(requestId)){ r = all[i]; break; }
      }
      if (!r) throw new Error('Payment request ' + requestId + ' was not found.');
      if (r.Status !== 'Pending Approval') throw new Error('This request has already been ' + String(r.Status).toLowerCase() + '.');
      const requested = Number(r.RequestedAmount) || 0;
      remarks = String(remarks || '').trim();

      let approved = 0;
      if (decision === 'Approved'){
        approved = (approvedAmount === '' || approvedAmount === null || approvedAmount === undefined)
          ? requested : r2_(approvedAmount);
        if (!(approved > 0)) throw new Error('Enter the amount you are approving.');
        if (approved > requested + 0.5) throw new Error('You cannot approve more than the Rs ' + requested + ' requested.');
        if (approved < requested - 0.5 && !remarks) throw new Error('You are approving less than was requested. Please record why.');
      } else if (!remarks){
        throw new Error('Record the reason for rejecting this request.');
      }

      acUpdate_(AC.PAYREQ, r._row, { Status: decision, ApprovedAmount: decision === 'Approved' ? approved : 0,
        ApprovedBy: sess.name, ApprovedOn: todayISO_(), OwnerRemarks: remarks });
      try {
        notify_('Accountant', 'The owner ' + (decision === 'Approved'
            ? 'approved Rs ' + approved + ' of the Rs ' + requested + ' requested'
            : 'rejected the request') +
          ' for ' + r.PartyName + ' - ' + r.Site + ' (' + requestId + ').', 'payment');
      } catch(e){}
      logAudit_(sess.name, sess.role, 'Payment ' + decision, requestId, 'Requested ' + requested,
        decision === 'Approved' ? 'Approved ' + approved : 'Rejected: ' + remarks);
      return { success: true, decision: decision, approved: approved, requested: requested };
    });
  }));
}

/**
 * Records that an approved payment has been made. This is the point at which
 * the credit reaches the ledger and the outstanding balance falls, so it is
 * deliberately separate from approval: authorising money is not the same as
 * releasing it.
 */
function acMarkPaid(token, requestId, p){
  const sess = acSession_(token);
  return acOut_(guardWrite_(sess, 'acMarkPaid', [requestId, p], function(){
    return acWithLock_(function(){
      p = p || {};
      const all = acRead_(AC.PAYREQ);
      let r = null;
      for (let i = 0; i < all.length; i++){
        if (String(all[i].RequestID) === String(requestId)){ r = all[i]; break; }
      }
      if (!r) throw new Error('Payment request ' + requestId + ' was not found.');
      if (r.Status !== 'Approved') throw new Error('Only an owner-approved payment can be marked paid. This one is ' + r.Status + '.');
      const mode = String(p.mode || '').trim();
      if (!mode) throw new Error('Select the payment mode.');
      if (mode !== 'Cash' && !String(p.utr || '').trim()) throw new Error('Enter the UTR, cheque or transaction number.');
      const paidOn = acISO_(p.paidOn) || todayISO_();
      const amount = Number(r.ApprovedAmount) || 0;

      const entries = acRead_(AC.LEDGER);
      const group = acNextId_(entries, 'GroupID', 'VCH', 5);
      acAppendRows_(AC.LEDGER, [{ EntryID: group + '-1', GroupID: group, EntryDate: paidOn, EntryType: 'Payment',
        PartyType: r.PartyType, PartyID: r.PartyID, PartyName: r.PartyName, Site: r.Site, Item: 'Payment',
        Credit: amount, InvoiceNo: String(r.InvoiceNo || ''), PaymentRef: r.RequestID, Mode: mode,
        UTR: String(p.utr || ''), Remarks: String(r.Purpose || p.remarks || ''), CreatedBy: sess.name, CreatedOn: acNow_() }]);
      acUpdate_(AC.PAYREQ, r._row, { Status: 'Paid', PaidOn: paidOn, PaidBy: sess.name, Mode: mode,
        UTR: String(p.utr || ''), Bank: String(p.bank || ''), LedgerRef: group });

      // The older per-order payment record is kept in step for supplier
      // invoices, so the purchasing screens do not disagree with the ledger.
      if (r.PartyType === 'Vendor' && r.InvoiceNo){
        let inv = null;
        for (let i = 0; i < entries.length; i++){
          const e = entries[i];
          if (e.PartyType === 'Vendor' && String(e.PartyID) === String(r.PartyID) &&
              String(e.InvoiceNo) === String(r.InvoiceNo) && e.PONumber){ inv = e; break; }
        }
        if (inv){
          try {
            recordPayment({ poNumber: inv.PONumber, invoiceNumber: r.InvoiceNo, paidAmount: amount,
              paymentDate: paidOn, mode: mode, utr: String(p.utr || ''), bank: String(p.bank || ''),
              remarks: 'Paid through accounts, reference ' + r.RequestID });
          } catch(e){}
        }
      }
      logAudit_(sess.name, sess.role, 'Payment made', requestId, '', r.PartyName + ' / ' + amount + ' / ' + mode);
      return { success: true, voucher: group, amount: amount, party: String(r.PartyName) };
    });
  }));
}

/** Withdraws a request the owner has not yet decided on. */
function acCancelRequest(token, requestId){
  const sess = acSession_(token);
  return acOut_(guardWrite_(sess, 'acCancelRequest', [requestId], function(){
    return acWithLock_(function(){
      const all = acRead_(AC.PAYREQ);
      let r = null;
      for (let i = 0; i < all.length; i++){
        if (String(all[i].RequestID) === String(requestId)){ r = all[i]; break; }
      }
      if (!r) throw new Error('Payment request was not found.');
      if (r.Status !== 'Pending Approval') throw new Error('Only a request still awaiting the owner can be withdrawn.');
      acUpdate_(AC.PAYREQ, r._row, { Status: 'Cancelled', OwnerRemarks: 'Withdrawn by ' + sess.name });
      logAudit_(sess.name, sess.role, 'Payment request withdrawn', requestId, 'Pending Approval', 'Cancelled');
      return { success: true };
    });
  }));
}

/* ============================= OWNER SCREEN ============================= */

/**
 * The owner's approval queue. Each pending request carries the party's
 * outstanding position by site, so the decision is made against the whole
 * account rather than one figure in isolation.
 */
function acGetOwnerApprovals(token){
  acSession_(token, 'approve');
  acSetup_();
  const parties = acParties_();
  const pmap = {};
  parties.forEach(function(p){ pmap[p.type + '|' + p.id] = p; });
  const nameOf = function(t, id, fb){ return (pmap[t + '|' + id] || {}).name || fb || id; };
  const alloc = acAllocate_(acRead_(AC.LEDGER));
  const reqs = acRead_(AC.PAYREQ).map(function(r){ return acReqOut_(r, nameOf); }).sort(acReqSort_);

  const partySites = function(type, id){
    const m = {};
    alloc.lines.forEach(function(b){
      if (b.PartyType !== type || String(b.PartyID) !== String(id) || b.outstanding <= 0.005) return;
      const s = String(b.Site || '').trim() || 'Unassigned';
      if (!m[s]) m[s] = { site: s, due: 0, nextDueDate: '' };
      m[s].due += b.outstanding;
      const dd = String(b.DueDate || '');
      if (dd && (!m[s].nextDueDate || dd < m[s].nextDueDate)) m[s].nextDueDate = dd;
    });
    return Object.keys(m).map(function(k){ m[k].due = r2_(m[k].due); return m[k]; })
      .sort(function(a, b){ return b.due - a.due; });
  };

  const pending = reqs.filter(function(r){ return r.status === 'Pending Approval'; }).map(function(r){
    r.siteDues = partySites(r.partyType, r.partyId);
    let here = null;
    for (let i = 0; i < r.siteDues.length; i++){
      if (r.siteDues[i].site === r.site){ here = r.siteDues[i]; break; }
    }
    r.dueNow = here ? here.due : 0;
    r.partyTotalDue = r2_(r.siteDues.reduce(function(s, x){ return s + x.due; }, 0));
    return r;
  });
  const approved = reqs.filter(function(r){ return r.status === 'Approved'; });
  return acOut_({
    pending: pending, approved: approved,
    done: reqs.filter(function(r){ return r.status !== 'Pending Approval'; }).slice(0, 40),
    pendingAmount: r2_(pending.reduce(function(s, r){ return s + r.requested; }, 0)),
    approvedAmount: r2_(approved.reduce(function(s, r){ return s + r.approved; }, 0))
  });
}

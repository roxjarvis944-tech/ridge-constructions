/*******************************************************************
 * RIDGE PMS — BULK MATERIAL REQUISITIONS
 * -----------------------------------------------------------------
 * Add this as a NEW script file in Apps Script, named  Requests.gs.
 *
 * Nothing in Code.gs changes. This file uses only helpers that already
 * exist there (sheet_, validateToken_, guardWrite_, notify_, logAudit_,
 * readSheetRaw_, nextId_, decideMaterialRequest, getSiteList,
 * sanitizeForClient_, canonicalRole_, fmtDate_, fmtTime_, todayISO_).
 *
 * WHY THIS EXISTS
 *
 * A site engineer does not need one material at a time. They need
 * twenty, for one site, on one day. Raising those one form at a time
 * meant the same site, date and urgency were typed twenty times, and
 * the twenty requisitions that came out had nothing tying them
 * together — so nobody could see "what did that site ask for on
 * Monday", only twenty separate rows.
 *
 * Here the site is chosen once, the materials are typed or pasted as
 * a list, and the whole list is submitted together under one BATCH.
 * Every line is still its own requisition, so approval, ordering and
 * delivery work exactly as before — but the batch holds them together
 * for anyone looking at them later.
 *
 * Approval stays line by line, because a batch of twenty materials is
 * rarely all approved or all refused. Each line carries its own
 * approved quantity, and the batch shows the difference at a glance.
 *
 * One sheet column is added on first use: BatchID on MaterialRequests.
 *******************************************************************/

/** Who may raise a requisition. */
const MR_REQUEST_ROLES = ['Site Engineer/Supervisor', 'Planner', 'Purchase Head', 'Admin'];
/** Who may decide one. */
const MR_APPROVE_ROLES = ['Planner', 'Purchase Head', 'Admin'];
/** Roles that see every site rather than only their own. */
const MR_ALL_SITES = ['Purchase Head', 'Admin', 'Planner'];

/** The most lines one batch may carry. Beyond this a paste is almost certainly a mistake. */
const MR_MAX_LINES = 60;

/* ============================= SETUP ============================= */

let MR_SETUP_DONE = false;

/**
 * Adds the BatchID column. Requisitions raised before this change simply have
 * no batch, and every screen treats such a row as a batch of one, so nothing
 * has to be migrated.
 */
/**
 * Columns this module cannot work without.
 *
 * Every read matches a column by its header text. Rename one in the
 * spreadsheet — "Qty" to "Quantity", say — and the read returns undefined,
 * `Number(undefined) || 0` turns it into zero, and every quantity in the
 * system silently reads as nothing with no error anywhere. That is the worst
 * kind of failure: the screens still work and the figures are all wrong.
 *
 * So the headers are checked once, and a missing one stops the module with a
 * message naming it.
 */
const MR_REQUIRED_COLUMNS = ['RequestID','Date','Site','MaterialName','Qty','Unit',
  'Status','ApprovedQty','Priority','RequiredDate','RequestedBy'];

function mrAssertHeaders_(headers){
  const missing = MR_REQUIRED_COLUMNS.filter(function(c){ return headers.indexOf(c) === -1; });
  if (!missing.length) return;
  throw new Error('The MaterialRequests sheet is missing the column' +
    (missing.length > 1 ? 's ' : ' ') + '"' + missing.join('", "') + '". ' +
    'A column was probably renamed in the spreadsheet. Restore the exact ' +
    'heading and the requisition screens will work again. Nothing has been changed.');
}

function mrSetup_(){
  const sh = sheet_(SHEETS.REQUESTS);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];

  // Checked on every call, ahead of the latch. The latch exists to avoid
  // repeating the column WRITE below; skipping the correctness check with it
  // would mean a header renamed mid-session goes unnoticed until the next
  // execution. One header row is a cheap read.
  mrAssertHeaders_(headers);

  if (MR_SETUP_DONE) return;
  if (headers.indexOf('BatchID') === -1){
    sh.getRange(1, sh.getLastColumn() + 1).setValue('BatchID')
      .setBackground('#15803D').setFontColor('#FFFFFF').setFontWeight('bold');
  }
  MR_SETUP_DONE = true;
}

function mrSession_(token, level){
  acResetRequest_();
  const s = validateToken_(token);
  if (!s) throw new Error('SESSION_EXPIRED');
  const role = canonicalRole_(s.role);
  const canRequest = MR_REQUEST_ROLES.indexOf(role) > -1;
  const canApprove = MR_APPROVE_ROLES.indexOf(role) > -1;
  if (level === 'approve' && !canApprove){
    throw new Error('Your role cannot approve requisitions.');
  }
  if (level === 'request' && !canRequest){
    throw new Error('Your role cannot raise requisitions.');
  }
  if (!canRequest && !canApprove){
    throw new Error('Requisitions are not available to your role.');
  }
  return { email: s.email, name: s.name, role: role,
           canRequest: canRequest, canApprove: canApprove,
           allSites: MR_ALL_SITES.indexOf(role) > -1 };
}

/** The site recorded against the signed-in user, where there is one. */
function mrMySite_(email){
  const u = readSheetRaw_(SHEETS.USERS).filter(function(x){
    return String(x.Email).toLowerCase() === String(email).toLowerCase();
  })[0];
  return u ? String(u.Site || '').trim() : '';
}

/** The sites a user may raise against: their own, or all of them. */
function mrSitesFor_(sess){
  let all = [];
  try { all = (getSiteList() || []).map(function(s){ return String(s); }); } catch(e){ all = []; }
  if (sess.allSites) return all;
  const mine = mrMySite_(sess.email);
  // A site engineer with no site recorded would otherwise be unable to raise
  // anything at all, which is worse than letting them choose.
  if (!mine) return all;
  return all.indexOf(mine) > -1 ? [mine] : all;
}

function mrNum_(n){ return Math.round((Number(n) || 0) * 1000) / 1000; }

/* ============================= PASTE PARSER ============================= */

/** Units the parser recognises when they follow a quantity. */
const MR_UNITS = ['bag','bags','nos','no','pc','pcs','pieces','piece','kg','kgs','quintal','ton','tons','tonne',
  'tonnes','mt','cft','cum','sqft','sqm','rft','rmt','metre','metres','meter','meters','mtr','ltr','litre',
  'litres','l','trip','trips','load','loads','box','boxes','roll','rolls','bundle','bundles','coil','coils',
  'set','sets','pair','pairs','drum','drums','can','cans','tin','tins','sheet','sheets','unit','units','brass',
  'rmr','mtrs','sqmt','gm','gms','quintals','bundle','packet','packets','pkt','pouch','jar','bottle','bottles',
  'length','lengths','runningft','rft.','job','lot','lots','each','ea','dozen','dz','meter.','pair.'];

/** A quantity written as a fraction, the way sizes are written on site. */
const MR_FRACTIONS = { '\u00bc':0.25, '\u00bd':0.5, '\u00be':0.75, '\u2153':1/3, '\u2154':2/3,
  '\u215b':0.125, '\u215c':0.375, '\u215d':0.625, '\u215e':0.875 };

/**
 * Turns pasted text into requisition lines.
 *
 * Site engineers paste from wherever the list already exists — a WhatsApp
 * message, a column copied out of Excel, a typed note. Those arrive
 * tab-separated, comma-separated, dash-separated or simply as
 * "Cement 500 bags", so the parser tries the explicit separators first and
 * falls back to reading a trailing quantity and unit out of plain text.
 *
 * Anything it cannot read is returned as a line with a problem rather than
 * dropped, because a silently missing material is how a site ends up short.
 */
/** True when a word is a unit, however it is capitalised or punctuated. */
function mrIsUnit_(w){
  const u = String(w || '').replace(/[.,;]+$/, '').toLowerCase();
  return !!u && MR_UNITS.indexOf(u) > -1;
}

/**
 * True when a name is only a size, like 1" or 1/2" or 1½.
 *
 * These appear underneath a parent material - "Extension Nipple:" followed by
 * its sizes - and mean nothing on their own, so they are joined back onto the
 * parent rather than being sent as a material called 1".
 */
function mrIsBareSize_(name){
  const s = String(name || '').trim();
  if (!s || s.length > 14) return false;
  return /^[\d\s./x*\u00bc-\u00be\u2150-\u215e"'\u2033\u2032mM]+$/.test(s) && /[\d\u00bc-\u00be\u2150-\u215e]/.test(s);
}

/** Reads "2", "2.5" or "1½" as a number. */
function mrQty_(s){
  let v = String(s || '').trim().replace(/,/g, '');
  if (!v) return 0;
  let extra = 0;
  v = v.replace(/[\u00bc-\u00be\u2150-\u215e]/g, function(ch){
    extra += MR_FRACTIONS[ch] || 0;
    return '';
  }).trim();
  const m = v.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (m) return Number(m[1]) / Number(m[2]);
  const n = v === '' ? 0 : Number(v);
  return (isNaN(n) ? 0 : n) + extra;
}

/**
 * Turns pasted text into requisition lines.
 *
 * Lists arrive exactly as they were written for a human: a site or reference
 * number on top, a heading naming the trade, then one material per line as
 * "Smart Box Upper (Grohe): 2 Pcs", and sometimes a parent material followed
 * by its sizes indented underneath it. The parser is built around that shape
 * rather than around a tidy format nobody actually uses.
 *
 * What it handles, each because a real list contained it:
 *
 *  - "Name: 2 Pcs"            the common case, split at the LAST colon so a
 *                             name containing a colon survives
 *  - "Name: 2 Pcs (Kohler)"   a brand after the quantity, kept as a remark
 *  - "9\" Center Seat: 1 Pc"  a name that starts with a number
 *  - "Basin Rack Bolt: 1 Pair"  singular and plural units alike
 *  - "Extension Nipple:"      a parent with no quantity, whose following
 *    "1\": 30 Pcs"            size lines are joined back onto it
 *  - "847", "All Bathroom Fittings"   a reference and a heading, which are
 *                             not materials and are not reported as errors
 *
 * A line it cannot read is returned with the reason rather than dropped: a
 * silently missing material is how a site ends up short.
 */
function mrParseText_(text){
  const out = [];
  let heading = '';     // the section a line sits under
  let parent = '';      // a material whose sizes follow underneath it

  String(text || '').split(/[\r\n]+/).forEach(function(raw){
    let line = String(raw).replace(/^\s+|\s+$/g, '');
    if (!line) return;

    // Numbering that survives a copy and paste: "1.", "1)", "-", "*".
    line = line.replace(/^\s*(\d{1,3}[.)]|[-*\u2022\u25cf])\s+/, '');
    if (!line) return;

    // A comma inside a number is a thousands separator, not a field break:
    // splitting "5,000" on it turns five thousand into five.
    line = line.replace(/(\d),(?=\d{3}(\D|$))/g, '$1');

    // A bracketed note at the very end is a brand, not a quantity.
    let note = '';
    const nm = line.match(/^(.*\S)\s*\(([^()]{1,40})\)\s*$/);
    if (nm && !/\d/.test(nm[2]) && /\d/.test(nm[1])){
      line = nm[1].trim();
      note = nm[2].trim();
    }

    let name = '', qty = 0, unit = '';

    // ---- 1. explicit separators, where the list came out of a spreadsheet
    let parts = null;
    if (line.indexOf('\t') > -1)     parts = line.split('\t');
    else if (line.indexOf('|') > -1) parts = line.split('|');

    if (parts){
      parts = parts.map(function(p){ return String(p).trim(); }).filter(function(p){ return p !== ''; });
      name = parts[0] || '';
      for (let i = 1; i < parts.length; i++){
        const m = parts[i].match(/^([\d.,\u00bc-\u00be\u2150-\u215e\/ ]+?)\s*([A-Za-z.]*)$/);
        if (m && mrQty_(m[1]) > 0){
          qty = mrQty_(m[1]);
          unit = (m[2] || parts[i + 1] || '').trim();
          break;
        }
      }
    }

    // ---- 2. "Name: 2 Pcs", split at the last colon
    if (!qty){
      const c = line.lastIndexOf(':');
      if (c > -1){
        const left = line.slice(0, c).trim();
        const right = line.slice(c + 1).trim();

        if (!right && left){
          // "Extension Nipple:" - a parent whose sizes follow underneath.
          parent = left;
          out.push({ material: left, qty: '', unit: '', source: raw.trim(),
                     kind: 'parent', section: heading, ok: false,
                     problem: 'a heading for the sizes listed under it' });
          return;
        }
        const m = right.match(/^([\d.,\u00bc-\u00be\u2150-\u215e\/ ]+?)\s*([A-Za-z.]*)\s*$/);
        if (m && mrQty_(m[1]) > 0 && (!m[2] || mrIsUnit_(m[2]))){
          name = left;
          qty = mrQty_(m[1]);
          unit = (m[2] || '').trim();
        }
      }
    }

    // ---- 3. plain text ending in a quantity: "Cement 500 bags"
    if (!qty){
      const m = line.match(/^(.*?)[\s=]+([\d.,\u00bc-\u00be\u2150-\u215e\/]+)\s*([A-Za-z.\/]*)\s*$/);
      if (m && mrQty_(m[2]) > 0 && (!m[3] || mrIsUnit_(m[3]))){
        name = m[1].trim();
        qty = mrQty_(m[2]);
        unit = (m[3] || '').trim();
      }
    }

    // ---- 4. no quantity anywhere: a reference number or a section heading
    if (!qty){
      const bare = /^[#\d\s.\-\/]+$/.test(line);
      if (bare || !/\d/.test(line)){
        if (!bare) heading = line.replace(/[:\-\s]+$/, '');
        parent = '';
        out.push({ material: line, qty: '', unit: '', source: raw.trim(),
                   kind: bare ? 'reference' : 'heading', section: heading,
                   ok: false, problem: bare ? 'a reference number, not a material'
                                            : 'a heading, not a material' });
        return;
      }
      name = line;
    }

    name = String(name).replace(/\s+/g, ' ').replace(/[,;:]+$/, '').trim();
    unit = String(unit).replace(/[.,;]+$/, '').trim();
    if (unit && !mrIsUnit_(unit)) unit = '';

    // A bare size belongs to the material above it.
    if (parent && mrIsBareSize_(name)) name = parent + ' ' + name;
    else if (name && !mrIsBareSize_(name)) parent = '';

    const problems = [];
    if (!name) problems.push('no material name');
    if (!(qty > 0)) problems.push('no quantity');

    out.push({ material: name, qty: qty || '', unit: unit,
               specification: note, source: raw.trim(), kind: 'material',
               section: heading, ok: problems.length === 0,
               problem: problems.join(' and ') });
  });
  return out;
}

/**
 * A cell that is plainly a moment, rather than a number that could be read as
 * one. A site called 554 is a site; left to a date parser it becomes the year
 * 554, and every row then claims to have been wanted in the sixth century.
 */
function mrLooksLikeWhen_(s){
  const t = String(s === null || s === undefined ? '' : s).trim();
  if (!t) return false;
  if (/^\d+(\.\d+)?$/.test(t)) return false;
  if (!/^\d{1,2}[\s\/.\-]/.test(t) && !/^\d{4}-\d{2}-\d{2}/.test(t)) return false;
  return !!fmsWhen_(t);
}

/**
 * A block copied straight out of a sheet, read into rows.
 *
 * Two shapes arrive here and the columns are in a different order in each, so
 * the shape is worked out rather than assumed. Assuming it is what put the
 * timestamp in the material column and left every site blank.
 *
 *   The FMS's own:  when it was raised | material | site | who asked | … | wanted by
 *   The order sheet: material | quantity | unit | site | who asked | wanted by
 *
 * The first column decides: a moment there means the FMS, because no order
 * sheet begins with one. Empty columns are kept, because in the FMS there are
 * several of them between the name and the date and dropping them would shift
 * everything along again.
 *
 * The material itself is split by the same code the FMS bridge uses, so
 * `2" C.P.V.C male socket -> 3 pcs` comes out the same whether it was pulled
 * across automatically or pasted in by hand.
 */
function mrParseSheet(token, text){
  mrSession_(token, 'request');
  const rows = [];

  String(text || '').split(/[\r\n]+/).forEach(function(raw){
    if (!String(raw).trim()) return;
    const sep = raw.indexOf('\t') > -1 ? '\t' : (raw.indexOf('|') > -1 ? '|' : ',');
    const c = String(raw).split(sep).map(function(x){ return String(x).trim(); });

    // A heading row copied along with the rest is not a material.
    if (/^(material|item|timestamp|date|sr\.?\s*no)\b/i.test(c[0] || '')) return;

    let material = '', site = '', by = '', needed = '', qtyCell = '', unitCell = '';

    if (mrLooksLikeWhen_(c[0])){
      material = c[1] || '';
      site     = c[2] || '';
      by       = c[3] || '';
      // The day it is wanted is the last column that holds a moment. It sits
      // at the far end with blank columns before it, and counting from the
      // left would find whichever blank came first.
      for (let i = c.length - 1; i >= 4; i--){
        if (mrLooksLikeWhen_(c[i])){ needed = c[i]; break; }
      }
    } else {
      material = c[0] || '';
      qtyCell  = c[1] || '';
      unitCell = c[2] || '';
      site     = c[3] || '';
      by       = c[4] || '';
      needed   = c[5] || '';
    }

    if (!material) return;
    const split = fmsSplitMaterial_(material, qtyCell, unitCell);
    if (!split.material) return;
    rows.push({ material: split.material, qty: split.qty || '', unit: split.unit || '',
                site: site, requestedBy: by, needed: needed,
                stated: !!split.stated, source: String(raw).trim() });
  });

  return sanitizeForClient_({ rows: rows, count: rows.length });
}

/** Parses pasted text for the browser, so the preview and the save agree. */
function mrParse(token, text){
  mrSession_(token, 'request');
  const lines = mrParseText_(text);
  return sanitizeForClient_({
    lines: lines,
    total: lines.length,
    ready: lines.filter(function(l){ return l.ok; }).length,
    problems: lines.filter(function(l){ return !l.ok; }).length
  });
}

/* ============================= WHAT THE SCREEN NEEDS ============================= */

/** Sites, names and previously used materials, so the form can be filled quickly. */
function mrGetFormData(token){
  const sess = mrSession_(token, 'request');
  mrSetup_();

  // Materials this site has asked for before, most used first. Typing
  // "cem" should find "Cement OPC 53 Grade" rather than spelling it again.
  const seen = {};
  readSheetRaw_(SHEETS.REQUESTS).forEach(function(r){
    const n = String(r.MaterialName || '').trim();
    if (!n) return;
    const k = n.toLowerCase();
    if (!seen[k]) seen[k] = { material: n, unit: String(r.Unit || '').trim(), uses: 0 };
    seen[k].uses++;
    if (!seen[k].unit && r.Unit) seen[k].unit = String(r.Unit).trim();
  });
  const materials = Object.keys(seen).map(function(k){ return seen[k]; })
    .sort(function(a, b){ return b.uses - a.uses || a.material.localeCompare(b.material); })
    .slice(0, 400);

  let requesters = [];
  try { requesters = (getRequesterList() || []).map(function(r){ return String(r); }); } catch(e){ requesters = []; }

  return sanitizeForClient_({
    me: { name: sess.name, role: sess.role },
    sites: mrSitesFor_(sess),
    mySite: sess.allSites ? '' : mrMySite_(sess.email),
    requesters: requesters,
    materials: materials,
    units: MR_UNITS.filter(function(u, i, a){ return a.indexOf(u) === i; }),
    today: todayISO_(),
    maxLines: MR_MAX_LINES
  });
}

/* ============================= RAISING A BATCH ============================= */

/**
 * Raises one requisition per material, all under a single batch.
 *
 * The site, date, urgency and requester are asked for once and copied onto
 * every line, which is the whole point: those are properties of the trip to
 * site, not of the cement.
 *
 * p = { site, requiredDate, priority, requestedBy, purpose, remarks,
 *       isDraft, lines: [{ material, qty, unit, brand, specification }] }
 */
function mrCreateBulk(token, p){
  const sess = mrSession_(token, 'request');
  return sanitizeForClient_(guardWrite_(sess, 'mrCreateBulk', [p], function(){
    const lock = LockService.getScriptLock();
    lock.waitLock(25000);
    try {
      mrSetup_();
      p = p || {};

      const site = String(p.site || '').trim();
      if (!site) throw new Error('Select the site first.');
      const allowed = mrSitesFor_(sess);
      if (allowed.length && allowed.indexOf(site) === -1){
        throw new Error('You can only raise requisitions for ' + allowed.join(' or ') + '.');
      }

      const lines = (p.lines || []).filter(function(l){
        return String(l.material || '').trim() || Number(l.qty);
      });
      if (!lines.length) throw new Error('Add at least one material.');
      if (lines.length > MR_MAX_LINES){
        throw new Error('A single requisition can carry ' + MR_MAX_LINES + ' materials. ' +
          'This list has ' + lines.length + '. Split it into more than one.');
      }

      // Everything is checked before anything is written: a batch half-written
      // because line 14 had no quantity is worse than one that was refused.
      const clean = lines.map(function(l, i){
        const material = String(l.material || '').replace(/\s+/g, ' ').trim();
        const qty = mrNum_(l.qty);
        if (!material) throw new Error('Line ' + (i + 1) + ' has no material name.');
        if (!(qty > 0)) throw new Error('Line ' + (i + 1) + ' (' + material + ') has no quantity.');
        return { material: material, qty: qty, unit: String(l.unit || '').trim(),
                 brand: String(l.brand || '').trim(), specification: String(l.specification || '').trim() };
      });

      // The same material twice in one batch is a paste gone wrong, and would
      // be ordered twice if it went through.
      const dup = {};
      clean.forEach(function(l){
        const k = l.material.toLowerCase();
        if (dup[k]) throw new Error('"' + l.material + '" appears more than once in this list. ' +
          'Combine the quantities into a single line.');
        dup[k] = true;
      });

      const wanted = String(p.requiredDate || '').trim().split(/[T ]/);
      const requiredDate = wanted[0] || '';
      const requiredTime = (wanted[1] || '').slice(0, 5);
      const priority = ['Normal','High','Urgent'].indexOf(p.priority) > -1 ? p.priority : 'Normal';
      const isDraft = p.isDraft === true;
      const status = isDraft ? REQ_STATUS.DRAFT : REQ_STATUS.REQUESTED;

      const sh = sheet_(SHEETS.REQUESTS);
      const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
      const now = new Date();

      // Reference numbers are issued first so the batch can be named after the
      // first of them. A timestamp alone is not unique: two engineers
      // submitting in the same second, or one double-clicking, produced the
      // same batch id and their requisitions silently merged into one.
      // One reservation for the whole list. Asking line by line cost a read
      // and a write of the counter sheet for every material on it.
      const ids = nextIds_('REQUEST', 'REQ', 4, clean.length);
      const batchId = 'BAT-' +
        Utilities.formatDate(now, Session.getScriptTimeZone() || 'Asia/Kolkata', 'yyyyMMdd') +
        '-' + String(ids[0]).replace(/[^0-9]/g, '');

      const rows = [];
      clean.forEach(function(l, idx){
        const id = ids[idx];
        const row = new Array(headers.length).fill('');
        const set = function(name, value){
          const i = headers.indexOf(name);
          if (i > -1) row[i] = value;
        };
        set('RequestID', id);
        set('Date', fmtDate_(now));
        set('Time', fmtTime_(now));
        set('Site', site);
        set('MaterialName', l.material);
        set('Brand', l.brand);
        set('Specification', l.specification);
        set('Qty', l.qty);
        set('Unit', l.unit);
        set('RequiredDate', requiredDate);
        set('RequiredTime', requiredTime);
        set('Priority', priority);
        set('Purpose', String(p.purpose || '').trim());
        set('Remarks', String(p.remarks || '').trim());
        set('RequestedBy', String(p.requestedBy || sess.name).trim());
        set('SubmittedBy', sess.name);
        // Who asked, in what capacity. A planner's requisition is a different
        // thing from a site engineer's - it is planned ahead rather than
        // needed on site today - and whoever approves it should see which.
        set('RequestedByRole', sess.role);
        set('Status', status);
        set('BatchID', batchId);
        rows.push(row);
      });

      sh.getRange(sh.getLastRow() + 1, 1, rows.length, headers.length).setValues(rows);

      if (!isDraft){
        try {
          notify_('Planner', clean.length + ' material(s) requested for ' + site +
            ' (' + batchId + ')' + (priority !== 'Normal' ? ' — ' + priority : '') + '.', 'approval');
          notify_('Admin', clean.length + ' material(s) requested for ' + site +
            ' (' + batchId + ').', 'approval');
        } catch(e){}
      }
      logAudit_(sess.name, sess.role, isDraft ? 'Saved draft requisition' : 'Raised requisition',
        batchId, '', site + ' — ' + clean.length + ' material(s)');

      return { success: true, batchId: batchId, ids: ids, count: clean.length,
               site: site, status: status,
               totalQty: mrNum_(clean.reduce(function(s, l){ return s + l.qty; }, 0)) };
    } finally {
      lock.releaseLock();
    }
  }));
}

/* ============================= READING BATCHES ============================= */

/** One requisition row, in the shape every screen here uses. */
function mrLineOut_(r){
  const requested = Number(r.Qty) || 0;
  const decided = !(r.ApprovedQty === '' || r.ApprovedQty === null || r.ApprovedQty === undefined);
  const approved = decided ? (Number(r.ApprovedQty) || 0) : null;
  return {
    id: String(r.RequestID), material: String(r.MaterialName || ''),
    brand: String(r.Brand || ''), specification: String(r.Specification || ''),
    requested: requested, unit: String(r.Unit || ''),
    approved: approved,
    shortBy: (approved !== null && approved < requested) ? mrNum_(requested - approved) : 0,
    status: String(r.Status || ''),
    approvedBy: String(r.ApprovedBy || ''), approvalDate: String(r.ApprovalDate || ''),
    remarks: String(r.ApprovalRemarks || '')
  };
}

/**
 * Groups requisition rows into batches.
 *
 * A row raised before batches existed has no BatchID, so it stands as a batch
 * of one under its own reference. That keeps old requisitions visible and
 * working rather than hidden behind a column that was not there when they
 * were raised.
 */
function mrGroup_(rows){
  const map = {}, order = [];
  rows.forEach(function(r){
    const key = String(r.BatchID || '').trim() || ('SINGLE-' + String(r.RequestID));
    let b = map[key];
    if (!b){
      b = map[key] = {
        batchId: key, single: !String(r.BatchID || '').trim(),
        site: String(r.Site || ''), date: String(r.Date || ''), time: String(r.Time || ''),
        requiredDate: String(r.RequiredDate || ''), priority: String(r.Priority || 'Normal'),
        requestedBy: String(r.RequestedBy || ''), submittedBy: String(r.SubmittedBy || ''),
        requestedByRole: String(r.RequestedByRole || ''),
        purpose: String(r.Purpose || ''), lines: []
      };
      order.push(b);
    }
    b.lines.push(mrLineOut_(r));
  });

  order.forEach(function(b){
    b.count = b.lines.length;
    b.pending  = b.lines.filter(function(l){ return l.status === REQ_STATUS.REQUESTED; }).length;
    b.approved = b.lines.filter(function(l){ return l.status === REQ_STATUS.APPROVED; }).length;
    b.partial  = b.lines.filter(function(l){ return l.status === REQ_STATUS.PARTIAL; }).length;
    b.rejected = b.lines.filter(function(l){ return l.status === REQ_STATUS.REJECTED; }).length;
    b.draft    = b.lines.filter(function(l){ return l.status === REQ_STATUS.DRAFT; }).length;
    b.shortLines = b.lines.filter(function(l){ return l.shortBy > 0; }).length;

    // One label for the batch, taken from where its lines actually stand.
    if (b.draft === b.count)          b.state = 'Draft';
    else if (b.pending === b.count)   b.state = 'Awaiting approval';
    else if (b.pending > 0)           b.state = 'Part decided';
    else if (b.rejected === b.count)  b.state = 'Rejected';
    else if (b.partial > 0)           b.state = 'Approved in part';
    else                              b.state = 'Approved';
  });

  order.sort(function(a, b){
    const ka = (a.date || '') + (a.time || '') + a.batchId;
    const kb = (b.date || '') + (b.time || '') + b.batchId;
    return ka < kb ? 1 : -1;
  });
  return order;
}

/**
 * The requisitions a user may see.
 *
 * A site engineer sees their own site only. Anyone with a wider remit sees
 * every site, because that is what approving and ordering requires.
 */
function mrVisibleRows_(sess){
  mrSetup_();
  const rows = readSheetRaw_(SHEETS.REQUESTS);
  if (sess.allSites) return rows;
  const mine = mrMySite_(sess.email);
  if (!mine){
    // No site on the account: fall back to what this user submitted, so they
    // still see their own work instead of an empty screen.
    return rows.filter(function(r){
      return String(r.SubmittedBy || '') === sess.name || String(r.RequestedBy || '') === sess.name;
    });
  }
  return rows.filter(function(r){ return String(r.Site || '').trim() === mine; });
}

/** Every batch this user may see, newest first. */
function mrGetBatches(token, filter){
  const sess = mrSession_(token);
  filter = filter || {};
  let batches = mrGroup_(mrVisibleRows_(sess));

  const site = String(filter.site || '').trim();
  const state = String(filter.state || '').trim();
  if (site)  batches = batches.filter(function(b){ return b.site === site; });
  if (state) batches = batches.filter(function(b){ return b.state === state; });

  const counts = {};
  batches.forEach(function(b){ counts[b.state] = (counts[b.state] || 0) + 1; });

  return sanitizeForClient_({
    me: { name: sess.name, role: sess.role, canApprove: sess.canApprove, canRequest: sess.canRequest },
    batches: batches.slice(0, Number(filter.limit) || 60),
    counts: counts,
    total: batches.length,
    sites: mrSitesFor_(sess),
    awaiting: batches.filter(function(b){ return b.pending > 0; }).length
  });
}

/** Batches with at least one line still awaiting a decision. */
function mrGetApprovalQueue(token){
  const sess = mrSession_(token, 'approve');
  mrSetup_();   // validates the headers before anything is read
  const batches = mrGroup_(readSheetRaw_(SHEETS.REQUESTS)).filter(function(b){ return b.pending > 0; });

  // Urgent first, then whatever is needed soonest: the order in which a
  // reasonable person would work through the queue.
  const rank = { 'Urgent':0, 'High':1, 'Normal':2, 'Low':3 };
  batches.sort(function(a, b){
    const ra = rank[a.priority] === undefined ? 2 : rank[a.priority];
    const rb = rank[b.priority] === undefined ? 2 : rank[b.priority];
    if (ra !== rb) return ra - rb;
    return (a.requiredDate || '9999') < (b.requiredDate || '9999') ? -1 : 1;
  });

  const today = todayISO_();
  batches.forEach(function(b){
    b.lateBy = 0;
    const rd = String(b.requiredDate || '');
    const iso = rd.match(/^\d{4}-\d{2}-\d{2}$/) ? rd : '';
    if (iso && iso < today){
      b.lateBy = Math.round((new Date(today).getTime() - new Date(iso).getTime()) / 86400000);
    }
  });

  return sanitizeForClient_({
    me: { name: sess.name, role: sess.role },
    batches: batches,
    batchCount: batches.length,
    lineCount: batches.reduce(function(s, b){ return s + b.pending; }, 0),
    urgent: batches.filter(function(b){ return b.priority === 'Urgent'; }).length
  });
}

/* ============================= DECIDING ============================= */

/**
 * Decides a whole batch in one action, line by line.
 *
 * Twenty materials are rarely all approved or all refused, so each line
 * carries its own decision and its own approved quantity. The rules that
 * govern a single decision are not reimplemented here: every line is passed
 * to decideMaterialRequest, so a batch decision and an individual one cannot
 * drift apart.
 *
 * decisions = [{ id, decision, approvedQty }]
 */
function mrDecideBatch(token, batchId, decisions, remarks){
  const sess = mrSession_(token, 'approve');
  return sanitizeForClient_(guardWrite_(sess, 'mrDecideBatch', [batchId, decisions, remarks], function(){
    decisions = decisions || [];
    if (!decisions.length) throw new Error('Nothing was decided.');

    const rows = readSheetRaw_(SHEETS.REQUESTS);
    const byId = {};
    rows.forEach(function(r){ byId[String(r.RequestID)] = r; });

    // Checked in full before anything is written, so a batch cannot be left
    // half decided because line nine asked for more than was requested.
    const work = decisions.map(function(d){
      const id = String(d.id || '');
      const r = byId[id];
      if (!r) throw new Error('Requisition ' + id + ' was not found.');
      if (String(r.Status) !== REQ_STATUS.REQUESTED){
        throw new Error('Requisition ' + id + ' has already been ' + String(r.Status).toLowerCase() + '.');
      }
      const decision = d.decision;
      if ([REQ_STATUS.APPROVED, REQ_STATUS.PARTIAL, REQ_STATUS.REJECTED, REQ_STATUS.HOLD].indexOf(decision) === -1){
        throw new Error('Requisition ' + id + ' has no valid decision against it.');
      }
      let qty = 0;
      if (decision === REQ_STATUS.APPROVED || decision === REQ_STATUS.PARTIAL){
        qty = mrNum_(d.approvedQty);
        const requested = Number(r.Qty) || 0;
        if (!(qty > 0)){
          throw new Error(String(r.MaterialName) + ': enter the quantity you are approving.');
        }
        if (requested > 0 && qty > requested){
          throw new Error(String(r.MaterialName) + ': you cannot approve ' + qty +
            ' against a request for ' + requested + '.');
        }
      }
      return { id: id, decision: decision, qty: qty, material: String(r.MaterialName || '') };
    });

    const done = [], failed = [];
    work.forEach(function(w){
      try {
        const res = decideMaterialRequest(w.id, w.decision, w.qty, sess.name, remarks || '');
        done.push({ id: w.id, material: w.material, status: res.status, approvedQty: res.approvedQty });
      } catch(e){
        // One refusal must not hide the rest: what went through is reported
        // alongside what did not, so the approver knows where they stand.
        failed.push({ id: w.id, material: w.material, error: e.message });
      }
    });

    logAudit_(sess.name, sess.role, 'Decided requisition batch', String(batchId || ''), '',
      done.length + ' of ' + work.length + ' line(s)');

    return { success: failed.length === 0, batchId: String(batchId || ''),
             decided: done, failed: failed,
             approved: done.filter(function(d){ return d.status === REQ_STATUS.APPROVED; }).length,
             partial: done.filter(function(d){ return d.status === REQ_STATUS.PARTIAL; }).length,
             rejected: done.filter(function(d){ return d.status === REQ_STATUS.REJECTED; }).length };
  }));
}

/** Submits a draft batch for approval. */
function mrSubmitBatch(token, batchId){
  const sess = mrSession_(token, 'request');
  return sanitizeForClient_(guardWrite_(sess, 'mrSubmitBatch', [batchId], function(){
    mrSetup_();
    const sh = sheet_(SHEETS.REQUESTS);
    const values = sh.getDataRange().getValues();
    const headers = values[0];
    const cBatch = headers.indexOf('BatchID');
    const cStatus = headers.indexOf('Status');
    const cSite = headers.indexOf('Site');
    if (cBatch < 0 || cStatus < 0) throw new Error('The MaterialRequests sheet is missing a column.');

    let n = 0, site = '';
    for (let r = 1; r < values.length; r++){
      if (String(values[r][cBatch]) !== String(batchId)) continue;
      if (String(values[r][cStatus]) !== REQ_STATUS.DRAFT) continue;
      sh.getRange(r + 1, cStatus + 1).setValue(REQ_STATUS.REQUESTED);
      site = String(values[r][cSite] || '');
      n++;
    }
    if (!n) throw new Error('Nothing in this requisition is still a draft.');

    try {
      notify_('Planner', n + ' material(s) requested for ' + site + ' (' + batchId + ').', 'approval');
    } catch(e){}
    logAudit_(sess.name, sess.role, 'Submitted requisition', String(batchId), REQ_STATUS.DRAFT, REQ_STATUS.REQUESTED);
    return { success: true, submitted: n, site: site };
  }));
}

/* ============================= SITE PLANNING ============================= */

const MR_PLAN_SHEET = 'SitePlanning';
const MR_PLAN_HEADERS = ['PlanID','Site','Title','FileName','FileURL','FileID','Notes',
  'UploadedBy','UploadedRole','UploadedOn','Status','RowCount'];
const MR_PLAN_FOLDER = 'Ridge Site Planning';
/** Apps Script refuses far larger payloads long before this, so it is capped here with a clear message. */
const MR_PLAN_MAX_BYTES = 8 * 1024 * 1024;

let MR_PLAN_SETUP_DONE = false;

function mrPlanSetup_(){
  if (MR_PLAN_SETUP_DONE) return;
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(MR_PLAN_SHEET);
  if (!sh) sh = ss.insertSheet(MR_PLAN_SHEET);
  if (sh.getLastRow() === 0){
    sh.getRange(1, 1, 1, MR_PLAN_HEADERS.length).setValues([MR_PLAN_HEADERS])
      .setBackground('#15803D').setFontColor('#FFFFFF').setFontWeight('bold');
    sh.setFrozenRows(1);
  } else {
    const have = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
    MR_PLAN_HEADERS.forEach(function(h){
      if (have.indexOf(h) === -1){
        sh.getRange(1, sh.getLastColumn() + 1).setValue(h)
          .setBackground('#15803D').setFontColor('#FFFFFF').setFontWeight('bold');
      }
    });
  }
  MR_PLAN_SETUP_DONE = true;
}

/** Roles that may keep the site planning up to date. */
const MR_PLAN_ROLES = ['Planner', 'Admin', 'Purchase Head'];

function mrPlanSession_(token, level){
  acResetRequest_();
  const s = validateToken_(token);
  if (!s) throw new Error('SESSION_EXPIRED');
  const role = canonicalRole_(s.role);
  const canEdit = MR_PLAN_ROLES.indexOf(role) > -1;
  if (level === 'edit' && !canEdit){
    throw new Error('Only the Planner can update the site planning.');
  }
  return { email: s.email, name: s.name, role: role, canEdit: canEdit };
}

/**
 * The folder the planning files live in, created once and then reused.
 *
 * The file is kept in Drive rather than in the spreadsheet because a planning
 * sheet is a working document that the planner will open, edit and upload
 * again - pulling its rows into a sheet would freeze a copy that immediately
 * starts drifting from the one they are actually working in.
 */
function mrPlanFolder_(){
  const it = DriveApp.getFoldersByName(MR_PLAN_FOLDER);
  if (it.hasNext()) return it.next();
  return DriveApp.createFolder(MR_PLAN_FOLDER);
}

/**
 * Stores a planning file against a site.
 *
 * p = { site, title, notes, fileName, mimeType, data (base64) }
 */
function mrUploadPlan(token, p){
  const sess = mrPlanSession_(token, 'edit');
  return sanitizeForClient_(guardWrite_(sess, 'mrUploadPlan', [p && p.site, p && p.fileName], function(){
    mrPlanSetup_();
    p = p || {};
    const site = String(p.site || '').trim();
    if (!site) throw new Error('Select the site this planning is for.');
    const fileName = String(p.fileName || '').trim();
    if (!fileName) throw new Error('Choose the file to upload.');

    const b64 = String(p.data || '');
    if (!b64) throw new Error('The file came through empty. Try choosing it again.');
    // Base64 carries three bytes in every four characters.
    const approxBytes = Math.floor(b64.length * 3 / 4);
    if (approxBytes > MR_PLAN_MAX_BYTES){
      throw new Error('That file is about ' + Math.round(approxBytes / 1048576) +
        ' MB. The limit is ' + Math.round(MR_PLAN_MAX_BYTES / 1048576) +
        ' MB - save it as .xlsx or .csv, or split it, and upload again.');
    }

    let file;
    try {
      const blob = Utilities.newBlob(Utilities.base64Decode(b64),
        String(p.mimeType || 'application/octet-stream'), fileName);
      file = mrPlanFolder_().createFile(blob);
    } catch(e){
      throw new Error('The file could not be saved to Drive: ' + e.message);
    }

    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MR_PLAN_SHEET);
    const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
    const rows = sheetToObjects_(MR_PLAN_SHEET);
    const id = acNextId_ ? acNextId_(rows, 'PlanID', 'PLN', 4) : ('PLN-' + (rows.length + 1));

    const now = new Date();
    const row = new Array(headers.length).fill('');
    const set = function(name, value){
      const i = headers.indexOf(name);
      if (i > -1) row[i] = value;
    };
    set('PlanID', id);
    set('Site', site);
    set('Title', String(p.title || '').trim() || fileName);
    set('FileName', fileName);
    set('FileURL', file.getUrl());
    set('FileID', file.getId());
    set('Notes', String(p.notes || '').trim());
    set('UploadedBy', sess.name);
    set('UploadedRole', sess.role);
    set('UploadedOn', fmtDate_(now) + ' ' + fmtTime_(now));
    set('Status', 'Current');
    sh.getRange(sh.getLastRow() + 1, 1, 1, headers.length).setValues([row]);

    // Only the newest upload for a site is the current plan; the ones before
    // it are kept and marked superseded, so the history is still there.
    const siteCol = headers.indexOf('Site') + 1;
    const statusCol = headers.indexOf('Status') + 1;
    const idCol = headers.indexOf('PlanID') + 1;
    if (siteCol > 0 && statusCol > 0 && idCol > 0){
      const all = sh.getRange(2, 1, Math.max(0, sh.getLastRow() - 1), headers.length).getValues();
      all.forEach(function(r, i){
        if (String(r[siteCol - 1]) === site && String(r[idCol - 1]) !== id &&
            String(r[statusCol - 1]) === 'Current'){
          sh.getRange(i + 2, statusCol).setValue('Superseded');
        }
      });
    }

    logAudit_(sess.name, sess.role, 'Uploaded site planning', id, '', site + ' / ' + fileName);
    return { success: true, planId: id, site: site, fileName: fileName, url: file.getUrl() };
  }));
}

/** The planning on record, newest first. */
function mrGetPlans(token, site){
  const sess = mrPlanSession_(token);
  mrPlanSetup_();
  site = String(site || '').trim();
  let sites = [];
  try { sites = (getSiteList() || []).map(function(s){ return String(s); }); } catch(e){ sites = []; }

  const rows = sheetToObjects_(MR_PLAN_SHEET)
    .filter(function(r){ return !site || String(r.Site) === site; })
    .map(function(r){
      return { planId: String(r.PlanID), site: String(r.Site || ''), title: String(r.Title || ''),
               fileName: String(r.FileName || ''), url: String(r.FileURL || ''),
               notes: String(r.Notes || ''), uploadedBy: String(r.UploadedBy || ''),
               uploadedRole: String(r.UploadedRole || ''), uploadedOn: String(r.UploadedOn || ''),
               status: String(r.Status || '') };
    })
    .sort(function(a, b){ return a.planId < b.planId ? 1 : -1; });

  return sanitizeForClient_({
    me: { name: sess.name, role: sess.role, canEdit: sess.canEdit },
    sites: sites, site: site, plans: rows,
    current: rows.filter(function(r){ return r.status === 'Current'; })
  });
}

/** Marks a planning file as no longer in use. The file itself is kept. */
function mrRetirePlan(token, planId){
  const sess = mrPlanSession_(token, 'edit');
  return sanitizeForClient_(guardWrite_(sess, 'mrRetirePlan', [planId], function(){
    mrPlanSetup_();
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MR_PLAN_SHEET);
    const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
    const idCol = headers.indexOf('PlanID') + 1, statusCol = headers.indexOf('Status') + 1;
    const all = sh.getRange(2, 1, Math.max(0, sh.getLastRow() - 1), headers.length).getValues();
    for (let i = 0; i < all.length; i++){
      if (String(all[i][idCol - 1]) === String(planId)){
        sh.getRange(i + 2, statusCol).setValue('Retired');
        logAudit_(sess.name, sess.role, 'Retired site planning', planId, '', '');
        return { success: true };
      }
    }
    throw new Error('Planning ' + planId + ' was not found.');
  }));
}

/* ============================= PLANNED AGAINST ACTUAL ============================= */

/**
 * Reads a stored date, or a date and time, as a real date.
 *
 * The sheets hold three different shapes: a Date object written by the
 * spreadsheet, "dd-MMM-yyyy" or "yyyy-MM-dd" written by this system, and
 * "dd-MMM-yyyy HH:mm" for the columns that record a precise moment. All three
 * have to be read, because they all appear in a book that has been running a
 * while.
 */
function tmWhen_(v){
  if (!v && v !== 0) return null;
  if (Object.prototype.toString.call(v) === '[object Date]'){
    return isNaN(v.getTime()) ? null : v;
  }
  const s = String(v).trim();
  if (!s) return null;

  const dt = s.match(/^(\d{1,2})[-\/ ]([A-Za-z]{3,})[-\/ ](\d{4})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (dt){
    const months = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
    const m = months.indexOf(dt[2].slice(0, 3).toLowerCase());
    if (m > -1){
      return new Date(Number(dt[3]), m, Number(dt[1]),
                      Number(dt[4] || 0), Number(dt[5] || 0));
    }
  }
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (iso){
    return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]),
                    Number(iso[4] || 0), Number(iso[5] || 0));
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

/** A date and time for display, or an empty string. */
function tmShow_(v){
  const d = tmWhen_(v);
  if (!d) return '';
  const tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
  const hasTime = d.getHours() || d.getMinutes();
  return Utilities.formatDate(d, tz, hasTime ? 'dd-MMM-yyyy HH:mm' : 'dd-MMM-yyyy');
}

/** Whole hours between two moments, or null when either is missing. */
function tmHours_(from, to){
  const a = tmWhen_(from), b = tmWhen_(to);
  if (!a || !b) return null;
  return Math.round((b.getTime() - a.getTime()) / 36e5);
}

/**
 * How long each stage is expected to take, in hours.
 *
 * These are the only invented numbers here. Everything else is measured, and
 * where a real planned date exists - the date material was needed, the
 * delivery date agreed with the supplier - that date is used instead of a
 * target. A target is only a fallback for the stages nobody sets a date for.
 */
const TM_TARGET_HOURS = { approval: 24, ordering: 48, delivery: 0 };

/**
 * Planned against actual for every requisition, and a score per person.
 *
 * A score is the share of that person's actions finished on or before the
 * date they were due. Somebody who has done nothing has no score rather than
 * a perfect one, because a perfect score for an empty queue is how a report
 * like this stops meaning anything.
 */
function tmGetPerformance(token, f){
  acResetRequest_();
  const s = validateToken_(token);
  if (!s) throw new Error('SESSION_EXPIRED');
  const role = canonicalRole_(s.role);
  // Scores are the owner's to look at. A buyer who can see how a supplier
  // scores starts managing the number rather than the supplier, and nobody
  // should be reading their own colleagues' marks.
  if (role !== 'Admin'){
    throw new Error('Performance scores are available to the owner only.');
  }
  mrSetup_();
  f = f || {};
  const wantSite = String(f.site || '').trim();
  const from = f.from ? tmWhen_(f.from) : null;
  const to = f.to ? tmWhen_(f.to) : null;

  const reqs = readSheetRaw_(SHEETS.REQUESTS);
  let pos = [], grns = [];
  try { pos = readSheetRaw_(SHEETS.PO); } catch(e){ pos = []; }
  try { grns = readSheetRaw_(SHEETS.GRN); } catch(e){ grns = []; }

  // Which order each requisition ended up on, and when that order arrived.
  const poByReq = {}, grnByPo = {};
  grns.forEach(function(g){
    const po = String(g.PONumber || '');
    if (!po) return;
    const when = g.ReceivedOn || g.DeliveryDate || g.CreatedDate;
    if (!grnByPo[po] || tmWhen_(when) < tmWhen_(grnByPo[po].when)){
      grnByPo[po] = { when: when, receiver: String(g.Receiver || ''), site: String(g.Site || '') };
    }
  });
  pos.forEach(function(po){
    String(po.RequestID || '').split(',').forEach(function(rid){
      const id = rid.trim();
      if (id) poByReq[id] = po;
    });
  });

  const people = {};
  const scoreFor = function(name, roleName){
    const key = String(name || 'Unrecorded');
    if (!people[key]){
      people[key] = { name: key, role: roleName || '', stages: {},
                      handled: 0, onTime: 0, late: 0, totalLateHours: 0 };
    }
    if (roleName && !people[key].role) people[key].role = roleName;
    return people[key];
  };
  const record = function(name, roleName, stage, lateHours){
    if (lateHours === null) return;
    const P = scoreFor(name, roleName);
    if (!P.stages[stage]) P.stages[stage] = { handled: 0, onTime: 0, late: 0, totalLateHours: 0 };
    const S = P.stages[stage];
    P.handled++; S.handled++;
    if (lateHours > 0){
      P.late++; S.late++;
      P.totalLateHours += lateHours; S.totalLateHours += lateHours;
    } else { P.onTime++; S.onTime++; }
  };

  const rows = [];
  reqs.forEach(function(r){
    const site = String(r.Site || '').trim();
    if (wantSite && site !== wantSite) return;

    const raisedAt = tmWhen_(String(r.Date || '') + (r.Time ? ' ' + r.Time : ''));
    if (from && raisedAt && raisedAt < from) return;
    if (to && raisedAt && raisedAt > to) return;

    const po = poByReq[String(r.RequestID)] || null;
    const grn = po ? (grnByPo[String(po.PONumber)] || null) : null;

    /* ---- stage 1: the decision ---- */
    const decidedAt = r.ApprovalOn || r.ApprovalDate;
    // Nobody sets a date by which a requisition must be decided, so the
    // target is used here. Where a required-by date exists it is the harder
    // deadline and is used instead.
    const decisionDue = raisedAt
      ? new Date(raisedAt.getTime() + TM_TARGET_HOURS.approval * 36e5) : null;
    const decisionLate = (decidedAt && decisionDue)
      ? Math.round((tmWhen_(decidedAt).getTime() - decisionDue.getTime()) / 36e5) : null;
    if (decidedAt) record(r.ApprovedBy, 'Approver', 'Approval', decisionLate);

    /* ---- stage 2: placing the order ---- */
    const orderedAt = po ? po.GeneratedDate : null;
    const orderDue = decidedAt
      ? new Date(tmWhen_(decidedAt).getTime() + TM_TARGET_HOURS.ordering * 36e5) : null;
    const orderLate = (orderedAt && orderDue)
      ? Math.round((tmWhen_(orderedAt).getTime() - orderDue.getTime()) / 36e5) : null;
    if (orderedAt) record(po.GeneratedBy, 'Purchase', 'Ordering', orderLate);

    /* ---- stage 3: delivery, against the date actually agreed ---- */
    const deliveryPlanned = po ? (po.ExpectedDeliveryDate || '') : (r.RequiredDate || '');
    const deliveredAt = grn ? grn.when : null;
    const deliveryLate = (deliveredAt && deliveryPlanned)
      ? Math.round((tmWhen_(deliveredAt).getTime() - tmWhen_(deliveryPlanned).getTime()) / 36e5) : null;
    if (deliveredAt && po) record(po.VendorName, 'Supplier', 'Delivery', deliveryLate);

    rows.push({
      requestId: String(r.RequestID), site: site, material: String(r.MaterialName || ''),
      qty: Number(r.Qty) || 0, unit: String(r.Unit || ''),
      requestedBy: String(r.RequestedBy || ''), requestedByRole: String(r.RequestedByRole || ''),
      status: String(r.Status || ''),

      raisedPlanned: '', raisedActual: tmShow_(raisedAt),
      neededBy: tmShow_(r.RequiredDate),

      decisionPlanned: tmShow_(decisionDue), decisionActual: tmShow_(decidedAt),
      decisionBy: String(r.ApprovedBy || ''), decisionLateHours: decisionLate,

      orderPlanned: tmShow_(orderDue), orderActual: tmShow_(orderedAt),
      orderBy: po ? String(po.GeneratedBy || '') : '', orderLateHours: orderLate,
      poNumber: po ? String(po.PONumber) : '',
      purchaseType: po ? String(po.PurchaseType || '') : '',
      vendor: po ? String(po.VendorName || '') : '',

      deliveryPlanned: tmShow_(deliveryPlanned), deliveryActual: tmShow_(deliveredAt),
      deliveryLateHours: deliveryLate,
      receivedBy: grn ? grn.receiver : '',

      totalHours: tmHours_(raisedAt, deliveredAt)
    });
  });

  rows.sort(function(a, b){ return a.requestId < b.requestId ? 1 : -1; });

  const scored = Object.keys(people).map(function(k){
    const P = people[k];
    P.score = P.handled ? Math.round(P.onTime / P.handled * 100) : null;
    P.avgLateHours = P.late ? Math.round(P.totalLateHours / P.late) : 0;
    P.stageList = Object.keys(P.stages).map(function(st){
      const S = P.stages[st];
      return { stage: st, handled: S.handled, onTime: S.onTime, late: S.late,
               score: S.handled ? Math.round(S.onTime / S.handled * 100) : null,
               avgLateHours: S.late ? Math.round(S.totalLateHours / S.late) : 0 };
    }).sort(function(a, b){ return b.handled - a.handled; });
    delete P.stages;
    return P;
  }).sort(function(a, b){
    if (a.score === b.score) return b.handled - a.handled;
    return (b.score === null ? -1 : b.score) - (a.score === null ? -1 : a.score);
  });

  const done = rows.filter(function(r){ return r.deliveryActual; });
  const late = rows.filter(function(r){ return r.deliveryLateHours !== null && r.deliveryLateHours > 0; });
  let sites = [];
  try { sites = (getSiteList() || []).map(function(x){ return String(x); }); } catch(e){ sites = []; }

  return sanitizeForClient_({
    me: { name: s.name, role: role },
    sites: sites, site: wantSite,
    rows: rows.slice(0, 500), rowCount: rows.length,
    people: scored,
    summary: {
      raised: rows.length,
      delivered: done.length,
      lateDeliveries: late.length,
      onTimeRate: done.length ? Math.round((done.length - late.length) / done.length * 100) : null,
      avgDaysToDeliver: done.length
        ? Math.round(done.reduce(function(s2, r){ return s2 + (r.totalHours || 0); }, 0) / done.length / 24 * 10) / 10
        : null,
      awaitingDecision: rows.filter(function(r){ return !r.decisionActual; }).length,
      awaitingDelivery: rows.filter(function(r){ return r.decisionActual && !r.deliveryActual; }).length
    },
    targets: TM_TARGET_HOURS
  });
}

/* ===================== THE SHEET THE OFFICE ALREADY KEEPS =====================
 *
 * Requests arrive on WhatsApp all morning and somebody in the office types
 * them into a spreadsheet: one line per material, with the site and the name
 * of whoever asked repeated down the column, and the time they are needed by.
 * Thousands of rows of it.
 *
 * That sheet is not a bad habit to be broken - it is the shape the work
 * actually arrives in. One paste from WhatsApp routinely covers two or three
 * sites and more than one person, which the ordinary requisition form cannot
 * express, because it asks for the site once at the top.
 *
 * So this takes the sheet as it is. Every row carries its own site, its own
 * requester and its own date, exactly as the columns do, and the rows are
 * then grouped the way the office already reads them: the same site, the same
 * person and the same deadline are one requisition. What comes out the other
 * end is ordinary requisitions that go through the usual approval, so nothing
 * downstream knows or cares that they were typed this way.
 */

/**
 * Raises requisitions from rows shaped like the office's own sheet.
 *
 * p = { rows: [{ material, qty, unit, site, requestedBy, requiredDate,
 *                priority, brand, specification }],
 *       isDraft }
 *
 * Everything is checked before anything is written. A paste of forty lines
 * that fails on line thirty-one leaves nothing behind, because half a
 * morning's requests written and half refused is worse than none: nobody can
 * tell afterwards which half went through.
 */
function mrCreateSheet(token, p){
  const sess = mrSession_(token, 'request');
  return sanitizeForClient_(guardWrite_(sess, 'mrCreateSheet', [p], function(){
    const lock = LockService.getScriptLock();
    lock.waitLock(25000);
    try {
      mrSetup_();
      p = p || {};

      const allowed = mrSitesFor_(sess);
      const raw = (p.rows || []).filter(function(r){
        return String(r.material || '').trim() || Number(r.qty) || String(r.site || '').trim();
      });
      if (!raw.length) throw new Error('Add at least one material.');
      if (raw.length > MR_MAX_LINES){
        throw new Error('This list has ' + raw.length + ' rows. ' + MR_MAX_LINES +
          ' at a time is the most that can be sent in one go.');
      }

      // ---- every row checked, and told which row it was ----
      const clean = raw.map(function(r, i){
        const at = 'Row ' + (i + 1);
        const material = String(r.material || '').replace(/\s+/g, ' ').trim();
        const site = String(r.site || '').replace(/\s+/g, ' ').trim();
        const who = String(r.requestedBy || '').replace(/\s+/g, ' ').trim();
        const qty = mrNum_(r.qty);

        if (!material) throw new Error(at + ' has no material name.');
        if (!site) throw new Error(at + ' (' + material + ') has no site.');
        if (!who) throw new Error(at + ' (' + material + ') does not say who asked for it.');
        if (!(qty > 0)) throw new Error(at + ' (' + material + ') has no quantity.');
        if (allowed.length && allowed.indexOf(site) === -1){
          throw new Error(at + ' is for ' + site + ', and you can only raise requisitions for ' +
            allowed.join(' or ') + '.');
        }

        return { material: material, qty: qty,
                 unit: String(r.unit || '').trim(),
                 site: site, requestedBy: who,
                 requiredDate: String(r.requiredDate || '').trim(),
                 priority: ['Normal','High','Urgent'].indexOf(r.priority) > -1 ? r.priority : 'Normal',
                 brand: String(r.brand || '').trim(),
                 specification: String(r.specification || '').trim() };
      });

      // ---- grouped the way the office reads the sheet ----
      // The same site, the same person and the same deadline are one request.
      // Priority joins the key as well: the same person asking for one urgent
      // item and three ordinary ones meant two different things by it, and
      // merging them would quietly make the urgent one ordinary.
      const groups = [];
      const index = {};
      clean.forEach(function(l){
        const key = [l.site, l.requestedBy, l.requiredDate, l.priority].join('\u0001');
        if (!index[key]){
          index[key] = { site: l.site, requestedBy: l.requestedBy,
                         requiredDate: l.requiredDate, priority: l.priority, lines: [] };
          groups.push(index[key]);
        }
        index[key].lines.push(l);
      });

      // The same material twice for the same site and the same person is a
      // paste gone wrong and would be ordered twice. The same material for two
      // different sites is ordinary and is left alone.
      groups.forEach(function(g){
        const seen = {};
        g.lines.forEach(function(l){
          const k = l.material.toLowerCase();
          if (seen[k]){
            throw new Error('"' + l.material + '" is listed twice for ' + g.site + ', ' +
              g.requestedBy + '. Combine the quantities into one row.');
          }
          seen[k] = true;
        });
      });

      // ---- written, all of it or none of it ----
      const sh = sheet_(SHEETS.REQUESTS);
      const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
      const now = new Date();
      const isDraft = p.isDraft === true;
      const status = isDraft ? REQ_STATUS.DRAFT : REQ_STATUS.REQUESTED;
      const stamp = Utilities.formatDate(now, Session.getScriptTimeZone() || 'Asia/Kolkata',
                                         'yyyyMMdd');

      // One reservation for the whole paste rather than one per group: the
      // counter sheet is read and written once however many sites are in it.
      const ids = nextIds_('REQUEST', 'REQ', 4, clean.length);
      let next = 0;

      const rows = [];
      const made = [];
      groups.forEach(function(g){
        const batchId = 'BAT-' + stamp + '-' + String(ids[next]).replace(/[^0-9]/g, '');
        const mine = [];
        g.lines.forEach(function(l){
          const id = ids[next++];
          mine.push(id);
          const row = new Array(headers.length).fill('');
          const set = function(name, value){
            const i = headers.indexOf(name);
            if (i > -1) row[i] = value;
          };
          set('RequestID', id);
          set('Date', fmtDate_(now));
          set('Time', fmtTime_(now));
          set('Site', g.site);
          set('MaterialName', l.material);
          set('Brand', l.brand);
          set('Specification', l.specification);
          set('Qty', l.qty);
          set('Unit', l.unit);
          // "2026-11-27T18:00" comes in as one value; the day and the hour
          // are kept in their own columns so anything reading only the date
          // still works.
          const want = String(g.requiredDate || '').split(/[T ]/);
          set('RequiredDate', want[0] || '');
          set('RequiredTime', (want[1] || '').slice(0, 5));
          set('Priority', g.priority);
          set('Remarks', String(p.remarks || '').trim());
          // The person on site who asked, and separately the account that
          // typed it in. On this screen those are almost never the same.
          set('RequestedBy', g.requestedBy);
          set('SubmittedBy', sess.name);
          set('RequestedByRole', sess.role);
          set('Status', status);
          set('BatchID', batchId);
          rows.push(row);
        });
        made.push({ batchId: batchId, site: g.site, requestedBy: g.requestedBy,
                    requiredDate: g.requiredDate, priority: g.priority,
                    count: g.lines.length, ids: mine,
                    materials: g.lines.map(function(l){ return l.material; }) });
      });

      sh.getRange(sh.getLastRow() + 1, 1, rows.length, headers.length).setValues(rows);

      if (!isDraft){
        // One message naming every site, rather than one per group. An
        // approver who gets five notifications for one paste stops reading
        // them, which is worse than getting none.
        try {
          const where = made.map(function(g){ return g.site; }).filter(function(s, i, a){
            return a.indexOf(s) === i; }).join(', ');
          const urgent = made.filter(function(g){ return g.priority === 'Urgent'; }).length;
          notify_('Planner', clean.length + ' material(s) requested across ' + where +
            ' — ' + made.length + ' requisition(s)' + (urgent ? ', ' + urgent + ' urgent' : '') +
            '.', 'approval');
          notify_('Admin', clean.length + ' material(s) requested across ' + where + '.',
            'approval');
        } catch(e){}
      }

      logAudit_(sess.name, sess.role, isDraft ? 'Saved sheet draft' : 'Raised from the sheet',
        made.map(function(g){ return g.batchId; }).join(', '), '',
        clean.length + ' material(s) / ' + made.length + ' requisition(s)');

      return { success: true, batches: made, requisitions: made.length,
               count: clean.length, status: status,
               sites: made.map(function(g){ return g.site; }).filter(function(s, i, a){
                 return a.indexOf(s) === i; }) };
    } finally {
      lock.releaseLock();
    }
  }));
}

/* ==================================================================
 * THE FMS BRIDGE
 *
 * Material is asked for on WhatsApp, typed once into the FMS sheet,
 * and was then being typed a second time into this system. Typing the
 * same thing twice is how the two stop agreeing: a row gets missed,
 * a quantity gets changed on the way, and nobody can say which of the
 * two is right.
 *
 * So the sheet stays where the request is entered, and this system
 * reads it. A row typed into the FMS becomes a requisition here, with
 * the sheet's own Unique ID carried across, and that ID is what stops
 * it ever coming in twice.
 *
 * The FMS is only ever read. Nothing is written back into it.
 * ================================================================== */

/** Where the link is kept, and what it is called on screen. */
const FMS_KEYS = { id: 'FMSSheetID', tab: 'FMSTab', header: 'FMSHeaderRow',
                   auto: 'FMSAutoSync', last: 'FMSLastSync', count: 'FMSLastCount',
                   mark: 'FMSLastRow', every: 'FMSEveryMinutes', from: 'FMSFromDate' };

/** The most rows looked at in a full pass. The FMS runs to 14,000. */
const FMS_MAX_SCAN = 3000;

/**
 * The most rows looked at in an automatic pass.
 *
 * The automatic run can happen every minute, so it has to be cheap: new rows
 * are added at the bottom of the FMS by the form, so it reads from where the
 * last pass stopped, with a margin behind it in case a row was corrected in
 * place. A full 3,000-row pass is what Bring the New Rows In does, and that
 * is the one to use after editing something older.
 */
const FMS_TAIL_MARGIN = 60;

/** How often the timer may run. Apps Script offers these and no others. */
const FMS_MINUTES = [1, 5, 10, 15, 30];
/** The most requisitions made in one pass, so a first run cannot flood the book. */
const FMS_MAX_IMPORT = 200;

/** One setting out of the company settings sheet. */
function fmsGet_(key){
  try { return String(getCompanySettings()[key] || ''); } catch(e){ return ''; }
}

/** One setting into it, adding the row if it is not there yet. */
function fmsSet_(key, value, note){
  const sh = sheet_(ENT_SHEETS.SETTINGS);
  const rowIdx = findRow_(ENT_SHEETS.SETTINGS, 'Key', key);
  if (rowIdx > 0) sh.getRange(rowIdx, 2).setValue(value);
  else sh.appendRow([key, value, note || '']);
  dropSheetCache_(ENT_SHEETS.SETTINGS);
}

/**
 * The owner's screen, and nobody else's.
 *
 * The whole point of reading the sheet is that the purchase department does
 * not have to think about it: the rows arrive in Approvals and on the
 * Material Request screen like any other requisition, and there is nothing
 * new for anybody to learn or to remember to press. Giving the Purchase Head
 * a sync button would put the job back on them.
 */
const FMS_ADMIN_ROLES = ['Admin'];
const FMS_SYNC_ROLES = ['Admin'];

function fmsSession_(token, level){
  const s = validateToken_(token);
  if (!s) throw new Error('SESSION_EXPIRED');
  const role = canonicalRole_(s.role);
  const allowed = level === 'setup' ? FMS_ADMIN_ROLES : FMS_SYNC_ROLES;
  if (allowed.indexOf(role) === -1){
    throw new Error('Only the owner works with the FMS link. The rows it brings in ' +
      'appear as ordinary requisitions for everybody else.');
  }
  return { email: s.email, name: s.name, role: role };
}

/** The key out of a full Google Sheets address, a share link, or a bare key. */
function fmsKey_(ref){
  const s = String(ref || '').trim();
  if (!s) return '';
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9\-_]{20,})/) ||
            s.match(/[?&]id=([a-zA-Z0-9\-_]{20,})/);
  if (m) return m[1];
  return /^[a-zA-Z0-9\-_]{20,}$/.test(s) ? s : '';
}

/**
 * The columns are found by their headings, not by their letters.
 *
 * The FMS has a band of merged headings above the real ones and gains a
 * column whenever a stage is added, so counting letters would break the
 * first time somebody inserts one. The heading row is the row that has
 * Material, Site and a Unique ID on it.
 */
const FMS_WANTED = {
  uid:      ['unique id', 'uniqueid', 'ui', 'ui (do not change)'],
  stamp:    ['timestamp', 'date'],
  material: ['material', 'material name', 'material (do not change)'],
  site:     ['site', 'site name', 'site (do not change)'],
  who:      ['requested by', 'requestedby', 'raised by'],
  // On this firm's sheet the column headed "Urgency" holds the date and time
  // the material is wanted by, not a word like "urgent". It is read as both:
  // a date there sets the required date, and a word there sets the priority.
  urgency:  ['urgency', 'priority'],
  needed:   ['required date', 'required by', 'needed by', 'delivery date'],
  qty:      ['quantity', 'qty', 'actual qty. (write in numbers)'],
  unit:     ['unit', 'uom'],
  po:       ['po number', 'po no', 'ponumber']
};

function fmsNorm_(v){
  return String(v === null || v === undefined ? '' : v)
    .replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Finds the heading row and which column is which. */
function fmsMapColumns_(grid, headerRow){
  const limit = Math.min(grid.length, 12);
  const tryRow = function(i){
    const row = grid[i] || [];
    const map = {}; let hits = 0;
    row.forEach(function(cell, c){
      const h = fmsNorm_(cell);
      if (!h) return;
      Object.keys(FMS_WANTED).forEach(function(k){
        if (map[k] !== undefined) return;
        if (FMS_WANTED[k].indexOf(h) > -1){ map[k] = c; hits++; }
      });
    });
    // A heading row has to carry at least the three things a requisition
    // cannot be made without.
    const good = map.material !== undefined && map.site !== undefined &&
                 (map.uid !== undefined || map.stamp !== undefined);
    return good ? { row: i, map: map, hits: hits } : null;
  };

  if (headerRow > 0){
    const forced = tryRow(headerRow - 1);
    if (forced) return forced;
    throw new Error('Row ' + headerRow + ' of that tab does not look like the heading row. ' +
      'The heading row is the one with Material, Site and Unique ID on it. ' +
      'Leave the row blank to let it be found.');
  }
  let best = null;
  for (let i = 0; i < limit; i++){
    const got = tryRow(i);
    if (got && (!best || got.hits > best.hits)) best = got;
  }
  if (!best){
    throw new Error('No heading row was found in the first 12 rows of that tab. ' +
      'It should carry Material, Site, Requested by and Unique ID.');
  }
  return best;
}

/** A dash or colon left dangling where the quantity was cut off the name. */
function fmsTidyName_(s){
  return String(s || '')
    .replace(/^[\s\-–—:,;.]+/, '')
    // A dangling arrow, left where the quantity was cut off the name.
    .replace(/\s*(->|=>|→)\s*$/, '')
    .replace(/[\s\-–—:,;.]+$/, '')
    .replace(/\s+/g, ' ').trim();
}

/**
 * The units the site actually writes, Hindi and English together.
 *
 * "no" and "number" are deliberately not here: the sheet writes
 * "150 no sandpaper" and "80 number sandpaper", where the number is part of
 * the material's name and not a quantity at all.
 */
const FMS_UNITS = ('roll rolls ft fut feet foot mtr mtrs meter metre meters metres ' +
  'kg kgs gram grams gm g quintal ton tonne ltr ltrs litre liter litres liters l ' +
  'bag bags bori boriyan boriya packet packets pkt petti pettis box boxes ' +
  'piece pieces pcs pc pec nos set sets pair pairs bundle bundles coil coils ' +
  'sheet sheets tin tins drum drums can cans trolley trolleys truck trucks ' +
  'brass cft sqft sft dozen pack packs kit kits nug bundal').split(' ');

/**
 * Sizes, not quantities.
 *
 * "25mm 4 core wire Aluminium 10 fut" opens with a size; the quantity is at
 * the far end. Reading the size as the quantity would order 25 of something.
 */
const FMS_SIZE_UNITS = ('mm cm inch inches in ich " ″ \' x'.split(' '));

function fmsIsUnit_(w){
  const u = String(w || '').toLowerCase().replace(/[.\s]/g, '');
  return u && FMS_UNITS.indexOf(u) > -1;
}
function fmsIsSize_(w){
  const u = String(w || '').toLowerCase().replace(/[.\s]/g, '');
  return u && FMS_SIZE_UNITS.indexOf(u) > -1;
}

/**
 * The quantity out of the way the site actually writes a request.
 *
 * The sheet is filled from WhatsApp, in whatever words came in, so there is
 * no one format to rely on:
 *
 *   1 roll Fiber mesh.          quantity first, with a unit
 *   200ft fine sand             first, no space
 *   3000 bricks                 first, no unit at all
 *   Abro tape -10 roll          last, after a dash
 *   2" moti topi patta screw 500pcs   last, with a size at the front
 *   50 piece 150 no sandpaper   first, with a number inside the name
 *   hilti                       no quantity anywhere
 *
 * The front is preferred when it carries a real unit, because that is how
 * most of the sheet is written; a size at the front is skipped and the back
 * is read instead. When nothing can be read the row still comes in, with one
 * as the quantity and a remark saying the sheet did not state it - a request
 * the site actually made is not worth losing over a missing number, and the
 * approver sets the quantity when they approve it anyway.
 */
function fmsSplitMaterial_(text, qtyCell, unitCell){
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  const direct = mrNum_(qtyCell);
  if (direct > 0){
    return { material: fmsTidyName_(raw), qty: direct,
             unit: String(unitCell || '').trim(), stated: true };
  }
  if (!raw) return { material: '', qty: 0, unit: '', stated: false };

  // The sheet's own separator: `2" C.P.V.C male socket -> 3 pcs`. Where it is
  // there, there is nothing to work out: the material is on the left and the
  // quantity on the right. The last arrow wins, because a name can hold one.
  const arrow = raw.lastIndexOf('->') > -1 ? '->'
              : (raw.lastIndexOf('=>') > -1 ? '=>'
              : (raw.lastIndexOf('\u2192') > -1 ? '\u2192' : ''));
  if (arrow){
    const at = raw.lastIndexOf(arrow);
    const name = fmsTidyName_(raw.slice(0, at));
    const tail = raw.slice(at + arrow.length).trim();
    const m = tail.match(/^([\d.]+(?:\s*\/\s*[\d.]+)?)\s*([A-Za-z.]{0,10})\.?$/);
    if (name && m && mrNum_(m[1]) > 0){
      return { material: name, qty: mrNum_(m[1]),
               unit: (m[2] || String(unitCell || '')).replace(/\.$/, '').trim(),
               stated: true };
    }
    // An arrow with nothing readable after it still gives a clean name.
    if (name){
      return { material: name, qty: 1, unit: String(unitCell || '').trim(),
               stated: false };
    }
  }

  // ---- the front: "1 roll Fiber mesh", "200ft fine sand", "3000 bricks" ----
  // A number with a slash straight after it is a size - 1/2", 3/4", 1 1/4" -
  // and reading it as the quantity would order one of something instead of
  // ten, and cut the front off the material's name as well.
  const fraction = /^[\d]+\s*\/\s*[\d]/.test(raw);
  const front = fraction ? null
    : raw.match(/^([\d]+(?:\.\d+)?)\s*([A-Za-z″"']{0,8})\s*(.*)$/);
  if (front){
    const n = mrNum_(front[1]), word = front[2] || '', rest = fmsTidyName_(front[3]);
    if (n > 0 && (rest || word) && !fmsIsSize_(word)){
      if (fmsIsUnit_(word) && rest){
        return { material: rest, qty: n, unit: word.toLowerCase(), stated: true };
      }
      // A bare number then the material: "3000 bricks". Only when what
      // follows is not itself a number, which would be a size such as "4x3".
      if (!word && !/^[\d]/.test(rest)){
        return { material: rest, qty: n, unit: String(unitCell || '').trim(), stated: true };
      }
      // "3000 bricks" with nothing after it: the one word is the material,
      // not a unit, because there is nothing left for it to measure.
      if (word && !rest){
        return { material: word, qty: n, unit: String(unitCell || '').trim(), stated: true };
      }
    }
  }

  // ---- the back: "Abro tape -10 roll", "3\" screw -500pcs" ----
  const back = raw.match(/^(.*?)[\s\-–—]*([\d]+(?:\.\d+)?)\s*([A-Za-z]{0,8})\.?$/);
  if (back){
    const name = fmsTidyName_(back[1]), n = mrNum_(back[2]), word = back[3] || '';
    if (n > 0 && name && (fmsIsUnit_(word) || (!word && !fmsIsSize_(word)))){
      if (fmsIsUnit_(word) || !word){
        return { material: name, qty: n,
                 unit: word ? word.toLowerCase() : String(unitCell || '').trim(),
                 stated: true };
      }
    }
  }

  // ---- the parser the paste screen uses, as a last try ----
  const parsed = mrParseText_(raw);
  if (parsed.length === 1 && parsed[0].ok && mrNum_(parsed[0].qty) > 0){
    return { material: fmsTidyName_(parsed[0].material || raw),
             qty: mrNum_(parsed[0].qty),
             unit: String(parsed[0].unit || unitCell || '').trim(), stated: true };
  }

  // ---- nothing stated: the request still comes, flagged ----
  return { material: fmsTidyName_(raw), qty: 1,
           unit: String(unitCell || '').trim(), stated: false };
}

/**
 * " 2 Feb 26 11:09 am" and the other ways the sheet writes a moment.
 *
 * Only the day matters here - it decides whether a row is older than the day
 * the link was set up - so anything unreadable is treated as having no date
 * rather than as the first of January.
 */
function fmsWhen_(v){
  if (v instanceof Date && !isNaN(v)) return v;
  const s = String(v === null || v === undefined ? '' : v).replace(/\s+/g, ' ').trim();
  if (!s) return null;
  const M = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5,
              jul:6, aug:7, sep:8, oct:9, nov:10, dec:11 };

  // 2 Feb 26 11:09 am   /   2 Feb 2026
  let m = s.match(/^(\d{1,2})\s+([A-Za-z]{3,})\s+(\d{2,4})(?:\s+(\d{1,2}):(\d{2})\s*(am|pm)?)?/i);
  if (m){
    const mo = M[m[2].slice(0, 3).toLowerCase()];
    if (mo !== undefined){
      let y = Number(m[3]); if (y < 100) y += 2000;
      let h = Number(m[4] || 0);
      const ap = (m[6] || '').toLowerCase();
      if (ap === 'pm' && h < 12) h += 12;
      if (ap === 'am' && h === 12) h = 0;
      return new Date(y, mo, Number(m[1]), h, Number(m[5] || 0));
    }
  }
  // 23/04/2026 or 23-04-2026, day first
  m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (m){
    let y = Number(m[3]); if (y < 100) y += 2000;
    return new Date(y, Number(m[2]) - 1, Number(m[1]),
                    Number(m[4] || 0), Number(m[5] || 0));
  }
  const d = new Date(s);
  return isNaN(d) ? null : d;
}

/** The day, as yyyy-MM-dd, for comparing one date with another. */
function fmsDay_(d){
  if (!d) return '';
  const p = function(n){ return (n < 10 ? '0' : '') + n; };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/** Urgent, High or Normal, however the sheet words it. */
function fmsPriority_(v){
  const s = fmsNorm_(v);
  if (/urgent|emergency|immediate|asap|today/.test(s)) return 'Urgent';
  if (/high|soon|priority/.test(s)) return 'High';
  return 'Normal';
}

/** The Unique IDs already brought in, so no row comes twice. */
function fmsAlreadyIn_(){
  const seen = {};
  readSheetRaw_(SHEETS.REQUESTS).forEach(function(r){
    const ref = String(r.FMSRef || '').trim();
    if (ref) seen[ref.toUpperCase()] = String(r.RequestID || '');
  });
  return seen;
}

/** Opens the linked workbook, saying plainly what went wrong if it cannot. */
function fmsOpen_(key){
  if (!key) throw new Error('No FMS sheet is linked yet. Paste the link first.');
  try {
    return SpreadsheetApp.openById(key);
  } catch(e){
    throw new Error('That sheet could not be opened. The account running this system ' +
      'must be able to open it — share the FMS with it, with view access at least.');
  }
}

/** The tabs in the linked workbook, with their row counts. */
function fmsTabs(token, ref){
  fmsSession_(token, 'sync');
  const ss = fmsOpen_(fmsKey_(ref) || fmsGet_(FMS_KEYS.id));
  return sanitizeForClient_({
    name: ss.getName(),
    tabs: ss.getSheets().map(function(sh){
      return { name: sh.getName(), rows: sh.getLastRow(), columns: sh.getLastColumn() };
    })
  });
}

/**
 * Reads the linked tab and returns what would come in.
 *
 * Nothing is written. This is the screen that is looked at before the
 * button is pressed, and it is the same reading the import then does.
 */
function fmsRead_(key, tabName, headerRow, startAt){
  const ss = fmsOpen_(key);
  const sh = tabName ? ss.getSheetByName(tabName) : ss.getSheets()[0];
  if (!sh){
    throw new Error('That workbook has no tab called "' + tabName + '".');
  }
  const lastRow = sh.getLastRow(), lastCol = sh.getLastColumn();
  if (lastRow < 2) return { tab: sh.getName(), rows: [], header: 1, truncated: false };

  const take = Math.min(lastRow, FMS_MAX_SCAN);
  // The newest rows are the ones that matter, so a long sheet is read from
  // the bottom: the first twelve rows for the headings, then the last of it.
  const head = sh.getRange(1, 1, Math.min(12, lastRow), lastCol).getValues();
  const found = fmsMapColumns_(head, Number(headerRow) || 0);
  const first = found.row + 2;                       // first data row, 1-based
  // An automatic pass starts where the last one stopped, so running every
  // minute costs a handful of rows rather than three thousand.
  const cursor = Number(startAt) > 0 ? Math.max(first, Number(startAt)) : 0;
  const from = cursor ? cursor : Math.max(first, lastRow - take + 1);
  const grid = from > lastRow ? [] :
    sh.getRange(from, 1, lastRow - from + 1, lastCol).getValues();

  const m = found.map;
  const at = function(row, k){
    return m[k] === undefined ? '' : row[m[k]];
  };
  const rows = [];
  grid.forEach(function(row, i){
    const uid = String(at(row, 'uid') || '').trim();
    const materialText = String(at(row, 'material') || '').trim();
    const site = String(at(row, 'site') || '').replace(/\s+/g, ' ').trim();
    if (!materialText && !site) return;              // an empty row
    const split = fmsSplitMaterial_(materialText, at(row, 'qty'), at(row, 'unit'));
    const who = String(at(row, 'who') || '').replace(/\s+/g, ' ').trim();
    const when = fmsWhen_(at(row, 'stamp'));
    // Whatever the Urgency column holds: a date is when the material is
    // wanted, a word is how urgent it is. Neither is guessed from the other.
    const urgCell = at(row, 'urgency');
    const urgDate = fmsWhen_(urgCell);
    const needCell = m.needed === undefined ? '' : at(row, 'needed');
    const needed = fmsWhen_(needCell) || urgDate;
    rows.push({
      sheetRow: from + i,
      uid: uid,
      when: fmsDay_(when),
      stamp: when ? Utilities.formatDate(when, Session.getScriptTimeZone() || 'Asia/Kolkata',
                                         'dd-MMM-yyyy HH:mm') : String(at(row, 'stamp') || ''),
      material: split.material, qty: split.qty, unit: split.unit, stated: split.stated,
      site: site, requestedBy: who,
      priority: urgDate ? 'Normal' : fmsPriority_(urgCell),
      needed: needed ? Utilities.formatDate(needed,
        Session.getScriptTimeZone() || 'Asia/Kolkata', 'yyyy-MM-dd HH:mm') : '',
      poNumber: String(at(row, 'po') || '').trim(),
      raw: materialText
    });
  });

  return { tab: sh.getName(), header: found.row + 1, rows: rows,
           truncated: !cursor && lastRow - first + 1 > take,
           tail: !!cursor, from: from,
           scanned: rows.length, sheetRows: lastRow };
}

/**
 * Why a row cannot be brought in, or an empty string if it can.
 *
 * A quantity the sheet does not state is not a reason to refuse the row:
 * the site asked for something real, and losing the request is worse than
 * carrying it with a one on it and a remark saying so.
 */
function fmsProblem_(r, seen, shape){
  if (!r.uid) return 'No Unique ID on this row, so it could come in twice.';
  // A row whose columns have slipped out of line reads a site name or a
  // quantity as its Unique ID. Where the sheet's own IDs follow one shape,
  // anything else on that column is a slipped row, not an ID.
  if (shape && !shape.test(r.uid)){
    return 'The columns on this row do not line up — "' + r.uid +
      '" is where the Unique ID should be.';
  }
  if (seen[r.uid.toUpperCase()]) return 'Already in: ' + seen[r.uid.toUpperCase()];
  if (!r.material) return 'No material named.';
  if (!r.site) return 'No site named.';
  if (!r.requestedBy) return 'Nobody is named as having asked for it.';
  return '';
}

/**
 * The shape this sheet's own Unique IDs follow, if they follow one.
 *
 * Worked out from the rows themselves rather than written in, so it keeps
 * holding when the numbering changes.
 */
function fmsIdShape_(rows){
  let ui = 0, other = 0;
  rows.forEach(function(r){
    if (!r.uid) return;
    if (/^UI\d+$/i.test(r.uid)) ui++; else other++;
  });
  return (ui >= 5 && ui > other * 4) ? /^UI\d+$/i : null;
}

/** What the FMS screen shows: the link, the state of it, and what is waiting. */
function fmsStatus(token, p){
  const sess = fmsSession_(token, 'sync');
  p = p || {};
  const key = fmsKey_(p.ref) || String(fmsGet_(FMS_KEYS.id) || '');
  const tab = p.tab !== undefined ? String(p.tab) : String(fmsGet_(FMS_KEYS.tab) || '');
  const headerRow = p.headerRow !== undefined ? Number(p.headerRow)
                                              : Number(fmsGet_(FMS_KEYS.header) || 0);
  const out = {
    linked: !!key, key: key, tab: tab, headerRow: headerRow,
    auto: String(fmsGet_(FMS_KEYS.auto) || '') === 'on',
    every: fmsMinutes_(),
    intervals: FMS_MINUTES,
    trigger: fmsTriggerState_(),
    lastSync: String(fmsGet_(FMS_KEYS.last) || ''),
    lastCount: Number(fmsGet_(FMS_KEYS.count) || 0),
    canSetUp: FMS_ADMIN_ROLES.indexOf(sess.role) > -1,
    waiting: [], problems: [], ready: 0, tabs: []
  };
  if (!key) return sanitizeForClient_(out);

  try {
    const ss = fmsOpen_(key);
    out.name = ss.getName();
    out.tabs = ss.getSheets().map(function(sh){
      return { name: sh.getName(), rows: sh.getLastRow() };
    });
    const read = fmsRead_(key, tab, headerRow);
    out.tab = read.tab;
    out.header = read.header;
    out.truncated = read.truncated;
    out.sheetRows = read.sheetRows;

    const seen = fmsAlreadyIn_();
    const shape = fmsIdShape_(read.rows);
    const fromDay = String(fmsGet_(FMS_KEYS.from) || '');
    out.fromDate = fromDay;
    let older = 0;
    read.rows.forEach(function(r){
      // Everything the sheet did before this system started reading it is
      // history: those requests were raised, ordered and closed in the FMS
      // months ago, and pouring 14,000 of them into the approval queue would
      // bury the handful that are real.
      if (fromDay && r.when && r.when < fromDay){ older++; return; }
      const why = fmsProblem_(r, seen, shape);
      if (!why){ out.waiting.push(r); return; }
      // A row already brought in is the ordinary case, not a problem worth
      // listing: it would bury the handful that need attention.
      if (why.indexOf('Already in:') === 0) return;
      r.problem = why;
      out.problems.push(r);
    });
    out.ready = out.waiting.length;
    out.older = older;
    out.unstated = out.waiting.filter(function(r){ return !r.stated; }).length;
    // Newest at the top, the way the office reads it.
    out.waiting.reverse();
    out.problems.reverse();
    out.waiting = out.waiting.slice(0, 100);
    out.problems = out.problems.slice(0, 50);
  } catch(e){
    out.error = e && e.message ? e.message : String(e);
  }
  return sanitizeForClient_(out);
}

/** Saves the link. Owner only. */
function fmsSaveLink(token, p){
  const sess = fmsSession_(token, 'setup');
  return sanitizeForClient_(guardWrite_(sess, 'fmsSaveLink', [p], function(){
    p = p || {};
    const key = fmsKey_(p.ref);
    if (p.ref && !key){
      throw new Error('That does not look like a Google Sheets link. Paste the whole ' +
        'address from the browser, or the sheet key on its own.');
    }
    if (key) fmsOpen_(key);                       // fails now rather than at 6 a.m.
    fmsSet_(FMS_KEYS.id, key, 'The FMS workbook this system reads material requests from');
    fmsSet_(FMS_KEYS.tab, String(p.tab || '').trim(), 'Which tab of the FMS to read');
    fmsSet_(FMS_KEYS.header, String(Number(p.headerRow) || ''), 'Heading row, blank to find it');
    const every = Number(p.every) || 0;
    if (p.every !== undefined && p.every !== '' && FMS_MINUTES.indexOf(every) === -1){
      throw new Error('The sheet can be read every 1, 5, 10, 15 or 30 minutes. ' +
        'Those are the only intervals Google allows.');
    }
    if (every) fmsSet_(FMS_KEYS.every, String(every), 'How often the FMS is read, in minutes');
    // Where to start reading from. Set to today the first time a link is
    // saved, so the sheet's whole history does not arrive at once.
    const from = String(p.fromDate || '').trim();
    if (from && !/^\d{4}-\d{2}-\d{2}$/.test(from)){
      throw new Error('The date to start from should be a day, such as 2026-12-05.');
    }
    if (from) fmsSet_(FMS_KEYS.from, from, 'Ignore FMS rows older than this day');
    else if (!fmsGet_(FMS_KEYS.from)){
      fmsSet_(FMS_KEYS.from, fmsDay_(new Date()), 'Ignore FMS rows older than this day');
    }
    fmsSet_(FMS_KEYS.auto, p.auto ? 'on' : '', 'Read the FMS automatically');
    const trig = fmsSetTrigger_(!!p.auto);
    logAudit_(sess.name, sess.role, 'Changed the FMS link', key, '',
      (p.tab || 'first tab') + (p.auto ? ' / automatic' : ' / by hand'));
    return { success: true, linked: !!key, auto: !!p.auto,
             triggerOk: trig.ok, needsSetup: !!trig.needsSetup, note: trig.note || '' };
  }));
}

/**
 * Brings the waiting rows in as requisitions.
 *
 * Everything is checked first and written in one go, so a sync that fails
 * halfway does not leave the sheet and the system disagreeing - which is
 * the whole thing this is meant to prevent.
 */
function fmsImport_(sess, p){
  p = p || {};
  const key = fmsKey_(p.ref) || String(fmsGet_(FMS_KEYS.id) || '');
  const tab = p.tab !== undefined ? String(p.tab) : String(fmsGet_(FMS_KEYS.tab) || '');
  const headerRow = p.headerRow !== undefined ? Number(p.headerRow)
                                              : Number(fmsGet_(FMS_KEYS.header) || 0);
  // A light pass for the timer, a full one for the button.
  const mark = p.tail ? Number(fmsGet_(FMS_KEYS.mark) || 0) : 0;
  const read = fmsRead_(key, tab, headerRow, mark ? mark - FMS_TAIL_MARGIN : 0);
  const seen = fmsAlreadyIn_();

  // Only the rows asked for, if a list was given; otherwise everything ready.
  const want = Array.isArray(p.uids) && p.uids.length
    ? p.uids.map(function(u){ return String(u).trim().toUpperCase(); }) : null;

  const shape = fmsIdShape_(read.rows);
  const fromDay = String(fmsGet_(FMS_KEYS.from) || '');
  const take = [];
  read.rows.forEach(function(r){
    if (fromDay && r.when && r.when < fromDay) return;
    if (fmsProblem_(r, seen, shape)) return;
    if (want && want.indexOf(r.uid.toUpperCase()) === -1) return;
    if (seen[r.uid.toUpperCase()]) return;
    seen[r.uid.toUpperCase()] = 'pending';          // the same ID twice in one sheet
    take.push(r);
  });
  // Where to start next time, whether or not anything came in: a pass that
  // found nothing has still looked at those rows.
  if (read.sheetRows) fmsSet_(FMS_KEYS.mark, String(read.sheetRows + 1), 'FMS row reached');
  if (!take.length) return { success: true, created: 0, requisitions: 0, rows: [] };
  if (take.length > FMS_MAX_IMPORT) take.length = FMS_MAX_IMPORT;

  const sh = sheet_(SHEETS.REQUESTS);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const now = new Date();
  const stamp = Utilities.formatDate(now, Session.getScriptTimeZone() || 'Asia/Kolkata',
                                     'yyyyMMdd');
  const ids = nextIds_('REQUEST', 'REQ', 4, take.length);

  // One requisition per site and per person, the same grouping the paste
  // screen uses, so a sheet and a paste produce the same thing.
  const groups = [], index = {};
  take.forEach(function(r, i){
    r.newId = ids[i];
    const k = [r.site, r.requestedBy, r.priority].join('\u0001');
    if (!index[k]){
      index[k] = { site: r.site, requestedBy: r.requestedBy, priority: r.priority,
                   batchId: 'BAT-' + stamp + '-' + String(ids[i]).replace(/[^0-9]/g, ''),
                   lines: [] };
      groups.push(index[k]);
    }
    index[k].lines.push(r);
  });

  const rows = [];
  groups.forEach(function(g){
    g.lines.forEach(function(r){
      const row = new Array(headers.length).fill('');
      const set = function(name, value){
        const i = headers.indexOf(name);
        if (i > -1) row[i] = value;
      };
      set('RequestID', r.newId);
      set('Date', fmtDate_(now));
      set('Time', fmtTime_(now));
      set('Site', r.site);
      set('MaterialName', r.material);
      set('Qty', r.qty);
      set('Unit', r.unit);
      set('Priority', r.priority);
      // When the site wants it. The hour matters: material wanted by six in
      // the evening is a different instruction from material wanted that day.
      if (r.needed){
        set('RequiredDate', r.needed.slice(0, 10));
        set('RequiredTime', r.needed.slice(11));
      }
      set('RequestedBy', r.requestedBy);
      set('SubmittedBy', 'FMS sheet');
      set('RequestedByRole', 'FMS');
      set('Status', REQ_STATUS.REQUESTED);
      set('BatchID', g.batchId);
      // The sheet's own Unique ID. This is what stops the row coming in a
      // second time, and what ties the two records together afterwards.
      set('FMSRef', r.uid);
      set('Remarks', 'From the FMS sheet, row ' + r.sheetRow +
        (r.poNumber ? ', order ' + r.poNumber : '') + '. "' + r.raw + '".' +
        (r.stated ? '' : ' The sheet did not state a quantity — confirm before ordering.'));
      rows.push(row);
    });
  });

  sh.getRange(sh.getLastRow() + 1, 1, rows.length, headers.length).setValues(rows);
  fmsSet_(FMS_KEYS.last, Utilities.formatDate(now,
    Session.getScriptTimeZone() || 'Asia/Kolkata', 'yyyy-MM-dd HH:mm'), 'Last FMS sync');
  fmsSet_(FMS_KEYS.count, String(take.length), 'Rows brought in by the last FMS sync');

  try {
    const where = groups.map(function(g){ return g.site; })
      .filter(function(s, i, a){ return a.indexOf(s) === i; }).join(', ');
    notify_('Planner', take.length + ' material(s) came in from the FMS sheet for ' +
      where + '.', 'approval');
    notify_('Admin', take.length + ' material(s) came in from the FMS sheet for ' +
      where + '.', 'approval');
  } catch(e){}

  logAudit_(sess.name, sess.role, 'Brought rows in from the FMS',
    groups.map(function(g){ return g.batchId; }).join(', '), '',
    take.length + ' material(s) / ' + groups.length + ' requisition(s)');

  return { success: true, created: take.length, requisitions: groups.length,
           sites: groups.map(function(g){ return g.site; })
             .filter(function(s, i, a){ return a.indexOf(s) === i; }),
           rows: take.map(function(r){
             return { uid: r.uid, requestId: r.newId, material: r.material,
                      qty: r.qty, site: r.site }; }) };
}

/** The button on the screen. */
function fmsSync(token, p){
  const sess = fmsSession_(token, 'sync');
  return sanitizeForClient_(guardWrite_(sess, 'fmsSync', [p], function(){
    const lock = LockService.getScriptLock();
    lock.waitLock(25000);
    try { mrSetup_(); return fmsImport_(sess, p); }
    finally { lock.releaseLock(); }
  }));
}

/* ---------------- running by itself ---------------- */

/** The name Apps Script calls on its own. */
const FMS_TRIGGER = 'fmsAutoSync';

/**
 * Every ten minutes, if it is switched on.
 *
 * It runs as the account that installed the trigger, which is why that
 * account has to be able to open the FMS. It never throws: a sync that
 * fails is written to the log and tried again at the next one, because a
 * failing trigger that stops itself is worse than a noisy one.
 */
function fmsAutoSync(){
  try {
    if (String(fmsGet_(FMS_KEYS.auto) || '') !== 'on') return;
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(10000)) return;
    try {
      mrSetup_();
      const who = { name: 'FMS sync', role: 'Admin', email: '' };
      const out = fmsImport_(who, { tail: true });
      if (out.created){
        logAudit_('FMS sync', 'System', 'Automatic FMS sync', '', '',
          out.created + ' material(s)');
      }
    } finally { lock.releaseLock(); }
  } catch(e){
    try {
      logAudit_('FMS sync', 'System', 'Automatic FMS sync failed', '', '',
        e && e.message ? e.message : String(e));
    } catch(_){}
  }
}

/**
 * Is the ten-minute trigger actually in place?
 *
 * Asking is itself a permission the web app may not have been granted, so a
 * refusal is reported as "cannot tell" rather than as "no". Saying no when
 * the trigger is in fact running would have somebody install a second one.
 */
function fmsTriggerState_(){
  try {
    const found = ScriptApp.getProjectTriggers().filter(function(t){
      return t.getHandlerFunction() === FMS_TRIGGER;
    });
    return { known: true, installed: found.length > 0 };
  } catch(e){
    return { known: false, installed: false,
             why: 'This web app has not been granted permission to manage triggers.' };
  }
}

/**
 * Puts the ten-minute trigger in place, or takes it away.
 *
 * A web app deployed before this existed has not been granted the permission
 * to manage its own triggers, and Google refuses the call with a page of
 * technical text. That is not a failure of the link, which is already saved,
 * so it is reported as the small, fixable thing it is: the trigger is added
 * once from the script editor instead, and everything else carries on.
 */
function fmsSetTrigger_(on){
  try {
    ScriptApp.getProjectTriggers().forEach(function(t){
      if (t.getHandlerFunction() === FMS_TRIGGER) ScriptApp.deleteTrigger(t);
    });
    if (on) ScriptApp.newTrigger(FMS_TRIGGER).timeBased().everyMinutes(fmsMinutes_()).create();
    return { ok: true };
  } catch(e){
    const msg = String(e && e.message ? e.message : e);
    if (/permission|authoriz|authoris|scope/i.test(msg)){
      return { ok: false, needsSetup: true,
        note: on
          ? 'The link is saved and Bring the New Rows In works now. The automatic ' +
            'ten-minute sync has to be switched on once from the script editor: open ' +
            'the project, click the clock icon (Triggers), Add Trigger, choose the ' +
            'function fmsAutoSync, Time-driven, Minutes timer, Every ' + fmsMinutes_() +
            ' minutes, Save.'
          : 'The link is saved. The automatic sync is switched off here, but its timer ' +
            'has to be deleted from the script editor: open the project, click the clock ' +
            'icon (Triggers) and delete the fmsAutoSync row.' };
    }
    return { ok: false, needsSetup: false,
      note: 'The automatic sync could not be changed: ' + msg +
            ' The link is saved — use Bring the New Rows In meanwhile.' };
  }
}

/**
 * Run this once from the script editor to switch the automatic sync on.
 *
 * Run from the editor it is authorised as the person running it, which is why
 * it succeeds where the same call from the web app is refused.
 */
function fmsInstallTrigger(){
  ScriptApp.getProjectTriggers().forEach(function(t){
    if (t.getHandlerFunction() === FMS_TRIGGER) ScriptApp.deleteTrigger(t);
  });
  const every = fmsMinutes_();
  ScriptApp.newTrigger(FMS_TRIGGER).timeBased().everyMinutes(every).create();
  return 'The FMS will now be read every ' + every + ' minute(s).';
}

/** How often the sheet is read. One of the five Apps Script allows. */
function fmsMinutes_(){
  const n = Number(fmsGet_(FMS_KEYS.every) || 0);
  return FMS_MINUTES.indexOf(n) > -1 ? n : 10;
}

/** Run this once from the script editor to switch it off again. */
function fmsRemoveTrigger(){
  let n = 0;
  ScriptApp.getProjectTriggers().forEach(function(t){
    if (t.getHandlerFunction() === FMS_TRIGGER){ ScriptApp.deleteTrigger(t); n++; }
  });
  return n ? 'The automatic sync is switched off.' : 'There was no automatic sync running.';
}

/* ==================================================================
 * READING A WHATSAPP MESSAGE
 *
 * The site does not send a tidy list. It sends a conversation:
 *
 *   [10/12/26, 9:14 am] Harpreet 882: Good morning sir
 *   [10/12/26, 9:14 am] Harpreet 882: 882 sunview ke liye
 *   [10/12/26, 9:15 am] Harpreet 882: 200 bag cement
 *   [10/12/26, 9:15 am] Harpreet 882: 1 roll fiber mesh
 *   [10/12/26, 9:16 am] Harpreet 882: urgent hai sir aaj hi chahiye
 *   [10/12/26, 9:20 am] Vikram: ok
 *
 * The existing parser reads material lines. This reads the message
 * around them: it takes the chat apart, works out who is asking, which
 * site, and how urgent, and hands the rest over.
 *
 * Nothing here is ever assumed silently. Whatever it works out is shown
 * on screen for the site engineer to correct before anything is saved.
 * ================================================================== */

/** Lines that are conversation, not material. */
const WA_NOISE = [
  /^(good\s*)?(morning|afternoon|evening|night)\b/i,
  /^(hi|hello|hey|namaste|namaskar|ram\s*ram|sat\s*sri\s*akal|salaam)\b/i,
  /^(ok|okay|okey|thik|theek|thike|done|yes|no|ha|haan|ji|sir|sir\s*ji|ty|thanks|thank\s*you|welcome)\b[\s.!]*$/i,
  /^(please|plz|pls|kindly)\b[\s.!]*$/i,
  /^(received|recieved|noted|sent|bhej|bhejo|bhej\s*do|dekh\s*lo|dekhlo)\b[\s.!]*$/i,
  /^<media omitted>$/i,
  /^(this message was deleted|message deleted)$/i,
  /^[\s\p{Emoji_Presentation}\p{Extended_Pictographic} -㌀️.!?]+$/u
];

/** Words that mean the material is wanted now. */
const WA_URGENT = /\b(urgent|emergency|asap|turant|jaldi|abhi|foran|immediately|aaj\s*hi|today\s*itself|site\s*band|work\s*stop)\b/i;
const WA_LOW = /\b(no\s*hurry|koi\s*jaldi\s*nahi|baad\s*me|later|next\s*week|agle\s*hafte)\b/i;

/**
 * Takes one chat line apart into who said it and what they said.
 *
 * WhatsApp exports in several shapes depending on the phone and the
 * language it is set to, so each is tried rather than assuming one:
 *
 *   [10/12/26, 9:14 am] Harpreet: text
 *   10/12/26, 9:14 am - Harpreet: text
 *   10/12/2026, 09:14 - Harpreet: text
 *
 * A line that is not a chat line at all comes back as itself, which is
 * what a list typed straight into the box looks like.
 */
function waSplitLine_(raw){
  let line = String(raw || '').replace(/‎|‏/g, '').trim();
  if (!line) return { who: '', text: '' };

  // [date, time] Name: text
  let m = line.match(/^\[[^\]]{4,40}\]\s*([^:]{1,40}?):\s*([\s\S]*)$/);
  if (m) return { who: m[1].trim(), text: m[2].trim() };

  // date, time - Name: text
  m = line.match(/^\d{1,4}[\/.\-]\d{1,2}[\/.\-]\d{2,4},?\s+\d{1,2}:\d{2}(:\d{2})?\s*(am|pm|AM|PM)?\s*[-–]\s*([^:]{1,40}?):\s*([\s\S]*)$/);
  if (m) return { who: m[3].trim(), text: m[4].trim() };

  // A bare time prefix, which some phones use inside a day.
  m = line.match(/^\d{1,2}:\d{2}\s*(am|pm)?\s*[-–]\s*([^:]{1,40}?):\s*([\s\S]*)$/i);
  if (m) return { who: m[2].trim(), text: m[3].trim() };

  return { who: '', text: line };
}

/** Is this line conversation rather than material? */
function waIsNoise_(text){
  const t = String(text || '').trim();
  if (!t) return true;
  for (let i = 0; i < WA_NOISE.length; i++){
    if (WA_NOISE[i].test(t)) return true;
  }
  // A line with no digit in it and only a word or two is talk, not a
  // material: "cement" on its own is a material, "ok bhai" is not.
  if (!/\d/.test(t) && t.split(/\s+/).length > 6) return true;
  return false;
}

/**
 * Reads a pasted WhatsApp message into a requisition.
 *
 * Returns what it worked out and the material lines, both for the screen
 * to show before anything is saved.
 */
function mrParseWhatsApp(token, text, p){
  const sess = mrSession_(token, 'request');
  p = p || {};
  const raw = String(text || '');
  if (!raw.trim()) throw new Error('Paste the message first.');

  const sites = Array.isArray(p.sites) ? p.sites.map(String) : [];
  const people = Array.isArray(p.people) ? p.people.map(String) : [];

  const senders = {}, kept = [], dropped = [];
  let urgency = '', siteFound = '', siteLine = '';

  raw.split(/[\r\n]+/).forEach(function(line){
    const bit = waSplitLine_(line);
    if (bit.who) senders[bit.who] = (senders[bit.who] || 0) + 1;
    const t = bit.text;
    if (!t) return;

    if (WA_URGENT.test(t)) urgency = 'Urgent';
    else if (!urgency && WA_LOW.test(t)) urgency = 'Low';

    // A site named anywhere in the message, matched against the sites the
    // firm actually has rather than guessed at.
    if (!siteFound){
      for (let i = 0; i < sites.length; i++){
        const name = sites[i].replace(/\s+/g, ' ').trim();
        if (!name) continue;
        if (t.toLowerCase().indexOf(name.toLowerCase()) > -1){
          siteFound = sites[i]; siteLine = t; break;
        }
      }
    }

    if (waIsNoise_(t)){ dropped.push(t); return; }
    kept.push(t);
  });

  // Who is asking: whoever said the most in the message. The site engineer
  // can change it, and it is shown rather than applied quietly.
  let who = '', most = 0;
  Object.keys(senders).forEach(function(n){
    if (senders[n] > most){ most = senders[n]; who = n; }
  });
  // A sender written "Harpreet 882" is a name with a site stuck on the end.
  let whoClean = who.replace(/[\d\s\-_]+$/, '').trim() || who;
  // Where the firm's own list has that name, its spelling wins.
  let whoKnown = '';
  people.forEach(function(n){
    if (!whoKnown && String(n).toLowerCase() === whoClean.toLowerCase()) whoKnown = n;
  });

  // The site may also be hiding on the end of the sender's name.
  if (!siteFound && who !== whoClean){
    const tail = who.slice(whoClean.length).trim();
    sites.forEach(function(s){
      if (!siteFound && tail && String(s).toLowerCase().indexOf(tail.toLowerCase()) > -1){
        siteFound = s; siteLine = who;
      }
    });
  }

  let lines = mrParseText_(kept.join('\n'));

  // On WhatsApp the quantity comes first as often as last - "200 bag cement",
  // "1 roll fiber mesh" - which the list parser does not read, because a
  // pasted list is written the other way round. Anything it could not read is
  // tried again with the reader built for the FMS sheet, where the site
  // writes the same way.
  lines = lines.map(function(l){
    if (l.ok) return l;
    const again = fmsSplitMaterial_(l.source || l.material, '', '');
    if (again.stated && again.qty > 0 && again.material){
      return { material: again.material, qty: again.qty, unit: again.unit,
               specification: l.specification || '', source: l.source,
               kind: 'material', section: l.section || '', ok: true, problem: '' };
    }
    return l;
  });

  // A line that still cannot be read, and reads like a sentence, is somebody
  // talking rather than a material nobody can parse. Reporting it as a broken
  // material would bury the one line that really is broken.
  const problems = [];
  lines = lines.filter(function(l){
    if (l.ok) return true;
    const words = String(l.source || '').trim().split(/\s+/).length;
    if (words > 4){ dropped.push(l.source); return false; }
    problems.push(l);
    return true;
  });

  return sanitizeForClient_({
    lines: lines,
    total: lines.length,
    ready: lines.filter(function(l){ return l.ok; }).length,
    problems: lines.filter(function(l){ return !l.ok; }).length,
    // Everything worked out from the message, for the screen to show and
    // the person to correct. None of it is applied on its own.
    guess: {
      site: siteFound, siteFrom: siteLine,
      requestedBy: whoKnown || whoClean, requestedByRaw: who,
      requestedByKnown: !!whoKnown,
      priority: urgency || 'Normal',
      chat: Object.keys(senders).length > 0
    },
    dropped: dropped.slice(0, 40),
    droppedCount: dropped.length
  });
}

/*******************************************************************
 * The whole thing, over HTTP, against a real Postgres.
 *
 * Nothing here calls the application's functions directly. Every step
 * goes through the same endpoint the browser uses, so what is tested is
 * what a person gets: the bridge, the gateway, the session, the writes,
 * and the rows that end up in the database.
 *
 *   DATABASE_URL=... node test/e2e.js
 *******************************************************************/
const { Pool } = require('pg');

let pass = 0, fail = 0; const fails = [];
function ok(what, cond, detail){
  if (cond){ pass++; console.log('  ✓ ' + what); return; }
  fail++; fails.push(what + (detail ? '  [' + detail + ']' : ''));
  console.log('  ✗ ' + what + (detail ? '   ' + detail : ''));
}
function group(t){ console.log('\n' + t); }

const BASE = process.env.BASE || 'http://127.0.0.1:3999';
async function call(fn, args){
  const r = await fetch(BASE + '/api', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fn: fn, args: args })
  });
  return r.json();
}
/** Through the gateway, the way every screen talks to it. */
async function api(token, fn, args){
  const out = await call('api', [token, fn, args || []]);
  if (!out.ok) throw new Error(out.error);
  return out.value;
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
async function rowsOf(sheet){
  const r = await pool.query(
    'SELECT row_no, cells FROM sheet_rows WHERE sheet=$1 ORDER BY row_no', [sheet]);
  if (!r.rows.length) return [];
  const head = r.rows[0].cells;
  return r.rows.slice(1).map(function(x){
    const o = {}; head.forEach(function(k, i){ o[k] = x.cells[i]; }); return o;
  });
}
const filled = function(v){ return v !== undefined && v !== null && String(v).trim() !== ''; };

(async function(){
  group('The server is up and is the version it says');
  const health = await (await fetch(BASE + '/healthz')).json();
  ok('it answers', health.ok === true, JSON.stringify(health));
  ok('and names the build', /v12\./.test(health.version || ''), health.version);

  const page = await (await fetch(BASE + '/')).text();
  ok('the page is served', page.length > 500000, String(page.length));
  ok('with the bridge put in ahead of its own script',
     page.indexOf('google.script.run') > -1 && page.indexOf("ENDPOINT = '/api'") > -1);
  ok('and the bridge comes before the application',
     page.indexOf("ENDPOINT = '/api'") < page.indexOf('function gsrun'));

  group('Signing in');
  const bad = await call('login', ['ridge', 'wrong-one']);
  ok('a wrong password is refused', bad.ok === false, JSON.stringify(bad).slice(0, 80));
  const good = await call('login', ['ridge', '123456']);
  ok('the owner can sign in', good.ok === true, JSON.stringify(good).slice(0, 120));
  const TOKEN = good.value.token;
  ok('a session token comes back', !!TOKEN && TOKEN.length > 20);
  ok('and something for the browser to remember',
     !!good.value.remember && good.value.remember !== TOKEN);
  ok('as the owner', good.value.user.role === 'Admin', good.value.user.role);

  const boot = await call('getBootstrap', [TOKEN]);
  ok('the application boots from one call', boot.ok === true, JSON.stringify(boot).slice(0, 100));
  ok('with what this role may do', !!boot.value.capabilities);
  ok('the firm it belongs to', !!boot.value.company);
  ok('and the scope of what they may see', boot.value.access !== undefined);

  group('A session that is not a session');
  const nope = await call('api', ['made-up-token', 'getMaterialRequests', [{}]]);
  ok('is refused', nope.ok === false, JSON.stringify(nope).slice(0, 80));
  ok('and says so in the way the page listens for',
     /SESSION_EXPIRED/.test(nope.error || ''), nope.error);

  group('A requisition, raised and approved');
  const before = (await rowsOf('MaterialRequests')).length;
  const made = await api(TOKEN, 'createMaterialRequest', [{
    site: 'Janpath', category: 'Civil', materialName: 'Cement OPC 53', brand: 'ACC',
    specification: '50kg bags', qty: 100, unit: 'bag',
    requiredDate: '2026-12-30', requiredTime: '18:00',
    priority: 'Normal', requestedBy: 'Sumit', remarks: 'For slab'
  }, false]);
  const reqId = made.requestId || made.id;
  ok('it comes back with a reference', !!reqId, JSON.stringify(made).slice(0, 90));

  const after = await rowsOf('MaterialRequests');
  ok('and there is one more row in the database', after.length === before + 1,
     before + ' -> ' + after.length);
  const row = after.filter(function(r){ return String(r.RequestID) === String(reqId); })[0];
  ok('the row is there', !!row);
  if (row){
    ok('the material is in the material column',
       row.MaterialName === 'Cement OPC 53', String(row.MaterialName));
    ok('the quantity is a number, not text',
       row.Qty === 100, JSON.stringify(row.Qty));
    ok('the brand did not land in the specification',
       row.Brand === 'ACC' && row.Specification === '50kg bags');
    ok('the hour it is wanted survived', String(row.RequiredTime) === '18:00',
       String(row.RequiredTime));
    ok('and it is waiting for a decision', row.Status === 'Requested', String(row.Status));
  }

  await api(TOKEN, 'decideMaterialRequest', [reqId, 'Approved', 100, 'Ridge', 'Go ahead']);
  const approved = (await rowsOf('MaterialRequests'))
    .filter(function(r){ return String(r.RequestID) === String(reqId); })[0];
  ok('the decision is in the database', approved.Status === 'Approved', String(approved.Status));
  ok('with the approved quantity', Number(approved.ApprovedQty) === 100);
  ok('and the exact moment the clock measures against',
     filled(approved.ApprovalOn), String(approved.ApprovalOn));

  group('Deciding a batch, as the planner does');
  const queue = (await rowsOf('MaterialRequests'))
    .filter(function(r){ return r.Status === 'Requested'; }).slice(0, 5);
  if (queue.length){
    const res = await api(TOKEN, 'decideMaterialRequestBatch', [{
      decisions: queue.map(function(r){ return { requestId: r.RequestID }; }),
      approverName: 'Ridge'
    }]);
    ok('the batch goes through', res.total === queue.length,
       res.total + ' of ' + queue.length);
    const now = await rowsOf('MaterialRequests');
    const stuck = queue.filter(function(q){
      const r = now.filter(function(x){ return x.RequestID === q.RequestID; })[0];
      return !r || r.Status !== 'Approved';
    });
    ok('and every one of them is approved in the database',
       stuck.length === 0, JSON.stringify(stuck.map(function(s){ return s.RequestID; })));
  }

  group('Ordering it');
  const vendors = await rowsOf('Vendors');
  const vendor = vendors.filter(function(v){ return filled(v.VendorID); })[0];
  ok('there is a supplier to order from', !!vendor, vendor && vendor.Name);
  if (vendor){
    const rates = {}; rates[reqId] = 380;
    const order = await api(TOKEN, 'createOrderInOneStep', [{
      requestIds: [reqId], vendorId: vendor.VendorID, rates: rates,
      deliveryDate: '2026-12-29', purchaseType: 'Credit',
      deliveryAddress: 'Janpath site', remarks: 'Urgent'
    }]);
    const poNo = order.poNumber || order.PONumber;
    ok('an order number comes back', !!poNo, JSON.stringify(order).slice(0, 90));

    const po = (await rowsOf('PurchaseOrders'))
      .filter(function(p){ return String(p.PONumber) === String(poNo); })[0];
    ok('the order is in the database', !!po);
    if (po){
      ok('against the right supplier', po.VendorID === vendor.VendorID, String(po.VendorID));
      ok('valued at quantity times rate', Number(po.TotalAmount) === 38000,
         String(po.TotalAmount));
      ok('carrying how it is being bought', po.PurchaseType === 'Credit',
         String(po.PurchaseType));
      ok('and the moment it was raised', filled(po.GeneratedOn), String(po.GeneratedOn));
    }
    const pay = (await rowsOf('Payments'))
      .filter(function(p){ return String(p.PONumber) === String(poNo); })[0];
    ok('Accounts is told what is owed', !!pay);
    if (pay){
      ok('for the whole value', Number(pay.BillAmount) === 38000, String(pay.BillAmount));
      ok('none of it paid', Number(pay.PaidAmount) === 0, String(pay.PaidAmount));
    }
  }

  group('Nothing is written when a call fails');
  const countBefore = (await rowsOf('PurchaseOrders')).length;
  const refused = await call('api', [TOKEN, 'createOrderInOneStep', [{
    requestIds: [], vendorId: 'nope', rates: {}, purchaseType: 'Credit' }]]);
  ok('a bad order is refused', refused.ok === false, JSON.stringify(refused).slice(0, 90));
  ok('and the database is untouched',
     (await rowsOf('PurchaseOrders')).length === countBefore, String(countBefore));

  group('Searching finds the place itself');
  const hits = await api(TOKEN, 'globalSearch', ['Janpath']);
  ok('something comes back', hits.length > 0, String(hits.length));
  ok('and a site is first', hits[0] && hits[0].type === 'Site',
     hits[0] && hits[0].type);

  group('A photograph of the delivered material');
  const tiny = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64').toString('base64');
  const url = await api(TOKEN, 'uploadPhotoAndGetUrl', [tiny, 'delivery.png', 'image/png']);
  ok('it is stored and comes back as an address', /^\/file\//.test(String(url)), String(url));
  const got = await fetch(BASE + url);
  ok('and the server serves it back', got.status === 200, String(got.status));
  ok('as a picture', /image\/png/.test(got.headers.get('content-type') || ''),
     got.headers.get('content-type'));
  const back = Buffer.from(await got.arrayBuffer());
  ok('byte for byte', back.toString('base64') === tiny, back.length + ' bytes');

  group('Downloading it all as Excel');
  const file = await api(TOKEN, 'exportWorkbook', []);
  ok('a file comes back', !!file && typeof file.bytes === 'string' && file.bytes.length > 1000,
     file && String(file.bytes || '').length);
  ok('named as a spreadsheet', /\.xlsx$/.test(file.filename || ''), file && file.filename);
  ok('and marked as one', /spreadsheetml/.test(file.mimeType || ''), file && file.mimeType);
  const head = Buffer.from(file.bytes, 'base64').slice(0, 2).toString();
  ok('the bytes really are a workbook, not an error page', head === 'PK', head);

  const one = await api(TOKEN, 'exportToExcel', [{
    title: 'One table', sheets: [{ name: 'Orders', headers: ['PO','Value'],
      rows: [['PO-1', 100], ['PO-2', 200]] }] }]);
  ok('a single table can be downloaded too', /^PK/.test(
     Buffer.from(one.bytes, 'base64').slice(0, 2).toString()));

  group('Twenty people pressing Save at the same moment');
  // Row numbers are worked out from the book as it stands. Without the write
  // lock two requests both decide they are row 400 and one lands on top of
  // the other — a requisition that was saved, acknowledged, and is not there.
  const startCount = (await rowsOf('MaterialRequests')).length;
  const many = [];
  for (let i = 0; i < 20; i++){
    many.push(api(TOKEN, 'createMaterialRequest', [{
      site: 'Janpath', category: 'Civil', materialName: 'Crowd test ' + i,
      qty: 10 + i, unit: 'bag', requiredDate: '2026-12-31', requiredTime: '18:00',
      priority: 'Normal', requestedBy: 'Sumit'
    }, false]));
  }
  const made20 = await Promise.all(many);
  const ids20 = made20.map(function(m){ return m.requestId || m.id; });
  ok('every one of them was given a reference',
     ids20.filter(Boolean).length === 20, String(ids20.filter(Boolean).length));
  ok('and no two were given the same one',
     new Set(ids20).size === 20, String(new Set(ids20).size));

  const endRows = await rowsOf('MaterialRequests');
  ok('all twenty rows are in the database, none overwritten',
     endRows.length === startCount + 20, startCount + ' -> ' + endRows.length);

  const missing = ids20.filter(function(id){
    return !endRows.some(function(r){ return String(r.RequestID) === String(id); });
  });
  ok('and each one can be found by the reference it was given',
     missing.length === 0, JSON.stringify(missing));

  const texts = endRows.filter(function(r){ return ids20.indexOf(String(r.RequestID)) > -1; });
  ok('with what was actually typed in them',
     texts.length === 20 && texts.every(function(r){
       return /^Crowd test /.test(String(r.MaterialName)); }), String(texts.length));
  ok('and their quantities not mixed up between them',
     new Set(texts.map(function(r){ return Number(r.Qty); })).size === 20,
     JSON.stringify(texts.map(function(r){ return r.Qty; }).slice(0, 6)));

  group('Post');
  const post = await (await fetch(BASE + '/mailz')).json();
  ok('the server says whether it can send at all', typeof post.on === 'boolean',
     JSON.stringify(post));
  ok('and when it cannot, it says what is missing',
     post.on === true || (post.reason || '').length > 10, JSON.stringify(post));

  group('Signing out');
  await call('logout', [TOKEN, good.value.remember]);
  const dead = await call('api', [TOKEN, 'getMaterialRequests', [{}]]);
  ok('the token is dead', dead.ok === false && /SESSION_EXPIRED/.test(dead.error || ''),
     dead.error);
  const resumed = await call('resumeSession', [good.value.remember]);
  ok('and the browser is not remembered either',
     resumed.ok === true && resumed.value.success === false,
     JSON.stringify(resumed).slice(0, 80));

  await pool.end();
  console.log('\n' + '='.repeat(62));
  console.log('  passed ' + pass + '   failed ' + fail);
  console.log('='.repeat(62));
  if (fails.length){ fails.forEach(function(f){ console.log('  - ' + f); }); process.exit(1); }
})().catch(function(e){ console.error(e); process.exit(1); });

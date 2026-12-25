/*******************************************************************
 * The page itself, in a real browser, against the real server.
 *
 *   node test/browser.js
 *******************************************************************/
const { chromium } = require('playwright');

let pass = 0, fail = 0; const fails = [];
function ok(what, cond, detail){
  if (cond){ pass++; console.log('  ✓ ' + what); return; }
  fail++; fails.push(what + (detail ? '  [' + detail + ']' : ''));
  console.log('  ✗ ' + what + (detail ? '   ' + detail : ''));
}
function group(t){ console.log('\n' + t); }

const BASE = process.env.BASE || 'http://127.0.0.1:3999';

(async function(){
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', function(e){ errors.push(String(e.message).slice(0, 200)); });
  page.on('console', function(m){
    if (m.type() !== 'error') return;
    const t = m.text();
    if (/jsdelivr|ERR_TUNNEL|net::ERR_/.test(t)) return;   // no route to the chart CDN here
    errors.push(t.slice(0, 200));
  });

  const visible = function(id){
    return page.evaluate(function(i){
      const el = document.getElementById(i);
      return !!el && !el.classList.contains('hidden') && el.style.display !== 'none';
    }, id);
  };
  const wait = function(ms){ return page.waitForTimeout(ms); };

  group('Opening it');
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await wait(2500);
  ok('the login screen is shown', await visible('loginScreen'));
  ok('the application is not yet', !(await visible('appShell')));
  ok('the bridge replaced Google with this server',
     await page.evaluate(function(){
       return typeof google === 'object' && typeof google.script.run.withSuccessHandler === 'function';
     }));
  ok('and nothing has gone wrong on the page',
     errors.length === 0, errors.slice(0, 2).join(' | '));

  group('Signing in');
  errors.length = 0;
  await page.fill('#loginEmail', 'ridge');
  await page.fill('#loginPin', '123456');
  await page.click('#loginBtn');
  await wait(4000);
  ok('the application opens', await visible('appShell'));
  ok('the login screen goes away', !(await visible('loginScreen')));
  const who = await page.evaluate(function(){ return CURRENT_USER; });
  ok('as the owner', who && who.role === 'Admin', JSON.stringify(who));
  const kept = await page.evaluate(function(){
    return localStorage.getItem('ridge_pms_remember'); });
  ok('the browser is given something to remember', !!kept && kept.length > 20);
  ok('nothing went wrong signing in', errors.length === 0, errors.slice(0, 3).join(' | '));

  group('The menu is built and the screens open');
  const nav = await page.evaluate(function(){
    return Array.prototype.slice.call(document.querySelectorAll('.nav-item'))
      .map(function(el){ return (el.innerText || '').trim().split('\n')[0]; })
      .filter(function(t){ return t; }); });
  ok('there is a menu, built for this role', nav.length > 3, JSON.stringify(nav.slice(0, 6)));

  const sections = ['dashboard','approvals','po','orders','grn','clock','reports','vendors'];
  for (const s of sections){
    errors.length = 0;
    const exists = await page.evaluate(function(id){
      return !!document.getElementById('sec-' + id); }, s);
    if (!exists) continue;
    await page.evaluate(function(id){ showSection(id, id); }, s);
    await wait(1400);
    const open = await page.evaluate(function(id){
      const el = document.getElementById('sec-' + id);
      return !!el && el.classList.contains('active'); }, s);
    ok('the ' + s + ' screen opens', open);
    ok('  without an error', errors.length === 0, errors.slice(0, 2).join(' | '));
  }

  group('Coming back without signing in again');
  errors.length = 0;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await wait(4000);
  ok('it goes straight in', await visible('appShell'));
  ok('with no login box', !(await visible('loginScreen')));
  ok('and nothing went wrong', errors.length === 0, errors.slice(0, 2).join(' | '));

  group('Signing out');
  await page.evaluate(function(){ performLogout(); });
  await wait(1500);
  ok('the login screen comes back', await visible('loginScreen'));
  ok('the browser has forgotten',
     !(await page.evaluate(function(){ return localStorage.getItem('ridge_pms_remember'); })));
  ok('and the Sign In button works again',
     await page.evaluate(function(){
       const b = document.getElementById('loginBtn'); return !!b && !b.disabled; }));

  await browser.close();
  console.log('\n' + '='.repeat(62));
  console.log('  passed ' + pass + '   failed ' + fail);
  console.log('='.repeat(62));
  if (fails.length){ fails.forEach(function(f){ console.log('  - ' + f); }); process.exit(1); }
})().catch(function(e){ console.error(e); process.exit(1); });

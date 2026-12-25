/**
 * The server.
 *
 * One endpoint does the work: the browser posts the name of a function and
 * its arguments, exactly as it used to hand them to google.script.run, and
 * gets the answer back. The application's own gateway still decides who may
 * call what, so the rules that have been in force all along are the rules
 * here too.
 */
const express = require('express');
const path = require('path');
const fs = require('fs');

const db = require('./db');
const gas = require('./gas');
const sheets = require('./sheets');
const { build, pendingFiles } = require('./load');
const { withWriteLock } = require('./db');
const extras = require('./extras');
const external = require('./external');
const { migrate } = require('./setup');

const PORT = process.env.PORT || 3000;
const ROOT = path.join(__dirname, '..');

let APP = null;          // the loaded application
let READY = false;
let BOOTING = null;

/* The page, with one line changed: where its calls go. */
function page(){
  const html = fs.readFileSync(path.join(ROOT, 'Index.html'), 'utf8');
  const shim = fs.readFileSync(path.join(ROOT, 'public', 'bridge.js'), 'utf8');
  // The bridge has to exist before any of the page's own script runs, so it
  // goes in ahead of everything else.
  let out = html.replace('<script>', '<script>\n' + shim + '\n', 1);

  // The look, laid over the page's own stylesheet rather than written into
  // it. Index.html is left exactly as it is, so the Apps Script copy still
  // runs unchanged and this comes off again by deleting one file.
  const theme = path.join(ROOT, 'public', 'theme.css');
  if (fs.existsSync(theme)){
    out = out.replace('</head>',
      '<style id="house-style">\n' + fs.readFileSync(theme, 'utf8') + '\n</style>\n</head>', 1);
  }
  // The line at the top saying what is past its hour. Same arrangement as the
  // style above: alongside the page, not inside it.
  const alerts = path.join(ROOT, 'public', 'alerts.js');
  if (fs.existsSync(alerts)){
    out = out.replace('</body>',
      '<script id="late-strip">\n' + fs.readFileSync(alerts, 'utf8') + '\n</script>\n</body>', 1);
  }

  return out;
}

async function boot(){
  await migrate();
  await sheets.loadAll();
  await gas.loadProps();
  APP = build();

  // A database with nothing in it has never been set up, so set it up.
  //
  // `npm run setup` does this from a shell, but Render's free plan has no
  // shell, and an install that cannot be finished is not an install. The
  // guard is strict: not "looks empty", but no tabs at all. Once there is a
  // single tab this never runs again, so it cannot touch an office's data.
  if (Object.keys(sheets.BOOK).length === 0){
    console.log('Empty database — building the tabs for the first time.');
    sheets.beginRequest();
    try {
      const out = APP.setupEverything();
      await sheets.flush();
      (out && out.steps ? out.steps : []).forEach(function(s){ console.log('  - ' + s); });
      await sheets.loadAll();
      console.log('\nSign in with:');
      console.log('   Login ID   ' + APP.SUPER_ADMIN_LOGIN_ID);
      console.log('   Password   ' + APP.SUPER_ADMIN_PASSWORD);
      console.log('\nChange that password the moment you are in.\n');
    } catch (e){
      // The service still comes up: a half-built install is easier to look at
      // than one that will not start and says nothing.
      console.error('First-time setup failed: ' + e.message);
    }
  }

  READY = true;
  console.log('Loaded ' + Object.keys(sheets.BOOK).length + ' tabs.');
}

const app = express();
app.use(express.json({ limit: '25mb' }));
app.disable('x-powered-by');

/** Whether post can go out, and why not when it cannot. */
app.get('/mailz', function(req, res){
  res.json(require('./mail').status());
});

app.get('/healthz', function(req, res){
  res.json({ ok: READY, version: APP ? APP.APP_VERSION : null });
});

app.get('/', function(req, res){
  if (!READY) return res.status(503).send('Starting up. Refresh in a moment.');
  res.set('Content-Type', 'text/html; charset=utf-8').send(page());
});

/**
 * Everything the browser asks for.
 *
 * `fn` is either `api`, the application's own gateway, or one of the
 * functions that takes the session token itself. That is the same pair of
 * routes the page has always used, so nothing in it had to change.
 */
app.post('/api', async function(req, res){
  if (!READY) return res.status(503).json({ error: 'Starting up. Try again in a moment.' });

  const fn = String((req.body && req.body.fn) || '');
  const args = Array.isArray(req.body && req.body.args) ? req.body.args : [];

  const target = APP[fn];
  if (typeof target !== 'function'){
    return res.status(400).json({ error: 'There is no action called "' + fn + '".' });
  }

  // Does this one change anything? The application keeps that list, and the
  // gateway's second argument names the action when the call goes through it.
  const action = (fn === 'api') ? String(args[1] || '') : fn;
  const writes = !!(APP.WRITE_ACTIONS && APP.WRITE_ACTIONS[action]) ||
                 /^(login|logout|resumeSession|setup|provision|repair|load|remove|import|fmsSync|fmsSaveLink|fmsInstallTrigger|fmsRemoveTrigger)/i.test(action);

  // Anything this request changes is collected and sent in one transaction
  // when it finishes, so a request either lands whole or not at all. A
  // request that writes also takes the write lock, so two copies of this
  // server cannot both decide they are appending the same row.
  return withWriteLock2(writes, async function(){
  sheets.beginRequest();
  try {
    await sheets.refresh();

    // The bridge reads the office's FMS, which lives outside this database.
    // The application is synchronous and cannot wait for a download in the
    // middle of a call, so anything it is about to open is fetched first.
    if (/^fms/i.test(fn) || (fn === 'api' && /^fms/i.test(String(args[1] || '')))){
      // The application's own reader decides what is a sheet reference and
      // what is not. Hunting through the arguments for anything long enough
      // to be one finds the session token, which is not a spreadsheet.
      const ids = [];
      args.forEach(function(a, i){
        if (i === 0 || typeof a !== 'string') return;   // the first is the token
        try { const k = APP.fmsKey_ ? APP.fmsKey_(a) : ''; if (k) ids.push(k); } catch (e){}
      });
      if (args[2] && typeof args[2] === 'object'){
        Object.keys(args[2]).forEach(function(k){
          const v = args[2][k];
          if (typeof v !== 'string') return;
          try { const key = APP.fmsKey_ ? APP.fmsKey_(v) : ''; if (key) ids.push(key); } catch (e){}
        });
      }
      try {
        const stored = APP.fmsGet_ ? APP.fmsGet_(APP.FMS_KEYS.id) : '';
        if (stored) ids.push(String(stored));
      } catch (e){ /* nothing stored yet */ }
      for (const id of Array.from(new Set(ids))){
        try { await external.prefetch(id); }
        catch (e){ return res.json({ ok: false, error: e.message }); }
      }
    }

    // The session the token names is who Session.getActiveUser() reports, so
    // the parts of the application that ask Google who is calling still get
    // a straight answer.
    const token = args[0];
    let who = '';
    try {
      const sess = APP.validateToken_ ? APP.validateToken_(token) : null;
      if (sess) who = sess.email;
    } catch (e){ /* not a token-bearing call */ }
    gas.setActiveUser(who);

    const value = target.apply(null, args);
    await sheets.flush();
    await extras.flushFiles(pendingFiles);
    res.json({ ok: true, value: value === undefined ? null : value });
  } catch (e){
    // Nothing is written when a call fails: the collected changes are thrown
    // away with the request rather than being half-applied.
    sheets.beginRequest();
    const msg = e && e.message ? e.message : String(e);
    if (!/SESSION_EXPIRED|already|Choose |Say which|not found|permission/i.test(msg)){
      console.error('[' + fn + ']', msg);
    }
    res.status(200).json({ ok: false, error: msg });
  }
  });
});

/** Takes the write lock only when the request is one that writes. */
function withWriteLock2(needed, work){
  return needed ? withWriteLock(work) : work();
}

/**
 * The hourly job.
 *
 * Render runs this on a schedule. It replaces the Apps Script triggers, and
 * unlike them it is something you can see, run by hand, and read the log of.
 */
app.post('/cron', async function(req, res){
  const secret = process.env.CRON_SECRET;
  if (secret && req.get('X-Cron-Key') !== secret){
    return res.status(403).json({ error: 'Not allowed.' });
  }
  if (!READY) return res.status(503).json({ error: 'Starting up.' });
  sheets.beginRequest();
  try {
    await sheets.refresh();
    const done = [];
    if (typeof APP.fmsAutoSync === 'function'){ APP.fmsAutoSync(); done.push('fms'); }
    if (typeof APP.dailyMaintenance === 'function'){ APP.dailyMaintenance(); done.push('maintenance'); }

    // Each role's summary of what is waiting on them. The function has been
    // in the code all along with nothing calling it — on Apps Script it
    // needed a time trigger that was never installed, so it has very likely
    // never run. The job here is hourly, so it goes out once, in the morning.
    const hour = Number(new Date().toLocaleString('en-GB', {
      timeZone: process.env.TZ || 'Asia/Kolkata', hour: '2-digit', hour12: false }));
    const digestAt = Number(process.env.DIGEST_HOUR || 9);
    if (hour === digestAt && typeof APP.sendDailyDigests === 'function'){
      APP.sendDailyDigests();
      done.push('digest');
    }

    // What is past its hour climbs every run, not once a day: a step measured
    // in hours cannot be chased once in twenty-four of them.
    if (typeof APP.runEscalations === 'function'){
      const raised = APP.runEscalations();
      if (raised && raised.sent) done.push('escalations:' + raised.sent);
    }

    await sheets.flush();
    res.json({ ok: true, ran: done });
  } catch (e){
    sheets.beginRequest();
    res.status(500).json({ ok: false, error: e.message });
  }
});

/** A photograph of delivered material. */
app.get('/file/:id', async function(req, res){
  try {
    const f = await extras.readFile(String(req.params.id));
    if (!f) return res.status(404).send('Not found.');
    res.set('Content-Type', f.mime);
    res.set('Content-Disposition', 'inline; filename="' + f.name.replace(/"/g, '') + '"');
    // These never change once written, so a browser may keep one.
    res.set('Cache-Control', 'private, max-age=86400');
    res.send(f.bytes);
  } catch (e){
    res.status(500).send('Could not read that file.');
  }
});

app.use('/public', express.static(path.join(ROOT, 'public')));

if (require.main === module){
  BOOTING = boot().then(function(){
    app.listen(PORT, function(){
      console.log('Ridge Constructions PMS listening on ' + PORT);
    });
  }).catch(function(e){
    console.error('Could not start:', e.message);
    process.exit(1);
  });
}

module.exports = { app, boot, getApp: function(){ return APP; } };

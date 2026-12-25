/**
 * The rest of Apps Script, rebuilt.
 *
 * Everything here exists because the application calls it. Each one is as
 * close to Google's behaviour as it needs to be and no closer — and where
 * this version is deliberately better than Google's, the comment says so.
 */
const crypto = require('crypto');
const { query } = require('./db');

/* ---------- Utilities ---------------------------------------------- */

const Utilities = {
  DigestAlgorithm: { MD5:'MD5', SHA_1:'SHA_1', SHA_256:'SHA_256' },
  Charset: { UTF_8:'UTF_8' },

  getUuid: function(){ return crypto.randomUUID(); },

  /** Signed bytes, the way Apps Script hands them back. */
  computeDigest: function(alg, text){
    const map = { MD5:'md5', SHA_1:'sha1', SHA_256:'sha256' };
    const buf = crypto.createHash(map[alg] || 'sha256').update(String(text), 'utf8').digest();
    return Array.from(buf).map(function(b){ return b > 127 ? b - 256 : b; });
  },

  base64Encode: function(v){
    if (Array.isArray(v)){
      return Buffer.from(v.map(function(b){ return b < 0 ? b + 256 : b; })).toString('base64');
    }
    return Buffer.from(String(v), 'utf8').toString('base64');
  },
  base64Decode: function(s){
    return Array.from(Buffer.from(String(s), 'base64'))
      .map(function(b){ return b > 127 ? b - 256 : b; });
  },

  newBlob: function(data, type, name){
    const bytes = Array.isArray(data) ? Buffer.from(data.map(function(b){ return b < 0 ? b + 256 : b; }))
                                      : Buffer.from(String(data), 'utf8');
    return {
      getBytes: function(){ return Array.from(bytes); },
      getDataAsString: function(){ return bytes.toString('utf8'); },
      getName: function(){ return name || 'blob'; },
      getContentType: function(){ return type || 'application/octet-stream'; },
      setName: function(n){ name = n; return this; }
    };
  },

  sleep: function(ms){
    // Busy-waiting would hold the whole server. Nothing in the application
    // needs to sleep now that there is no quota to back off from.
    void ms;
  },

  formatDate: function(date, tz, pattern){
    const d = (date instanceof Date) ? date : new Date(date);
    if (isNaN(d.getTime())) return '';
    const zone = tz && tz !== 'IST' ? tz : (process.env.TZ || 'Asia/Kolkata');
    const parts = {};
    new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, year:'numeric', month:'2-digit', day:'2-digit',
      hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false
    }).formatToParts(d).forEach(function(p){ parts[p.type] = p.value; });
    const month = new Intl.DateTimeFormat('en-GB', { timeZone: zone, month:'short' }).format(d);
    let hh = parts.hour === '24' ? '00' : parts.hour;
    const h12 = (Number(hh) % 12) || 12;
    return String(pattern)
      .replace(/yyyy/g, parts.year).replace(/yy/g, String(parts.year).slice(-2))
      .replace(/MMM/g, month).replace(/MM/g, parts.month)
      .replace(/dd/g, parts.day)
      .replace(/HH/g, hh).replace(/hh/g, String(h12).padStart(2,'0'))
      .replace(/mm/g, parts.minute).replace(/ss/g, parts.second)
      .replace(/a/g, Number(hh) < 12 ? 'AM' : 'PM');
  },

  parseCsv: function(text){
    const out = []; let row = [], field = '', quoted = false;
    const s = String(text);
    for (let i = 0; i < s.length; i++){
      const c = s[i];
      if (quoted){
        if (c === '"' && s[i+1] === '"'){ field += '"'; i++; }
        else if (c === '"') quoted = false;
        else field += c;
      } else if (c === '"') quoted = true;
      else if (c === ','){ row.push(field); field = ''; }
      else if (c === '\n'){ row.push(field); out.push(row); row = []; field = ''; }
      else if (c !== '\r') field += c;
    }
    if (field !== '' || row.length){ row.push(field); out.push(row); }
    return out;
  },

  zip: function(){ throw new Error('Zipping is not available on this server.'); }
};

/* ---------- The short-lived cache ----------------------------------- */
/*
 * This was CacheService, which is best-effort storage: it drops what it is
 * holding whenever it feels like it, and that cost this system its sessions
 * once already. Here it is a plain map in the process, which keeps what it is
 * given for as long as it was asked to. It is only ever used for
 * double-click protection, so it does not need to outlive a restart.
 */
const CACHE = new Map();
function cacheGet(key){
  const e = CACHE.get(key);
  if (!e) return null;
  if (e.until < Date.now()){ CACHE.delete(key); return null; }
  return e.value;
}
setInterval(function(){
  const now = Date.now();
  for (const [k, e] of CACHE) if (e.until < now) CACHE.delete(k);
}, 60000).unref();

const CacheService = {
  getScriptCache: function(){ return {
    get: function(k){ return cacheGet(k); },
    put: function(k, v, seconds){
      CACHE.set(k, { value: String(v), until: Date.now() + (seconds || 600) * 1000 });
    },
    remove: function(k){ CACHE.delete(k); },
    getAll: function(keys){
      const out = {};
      (keys || []).forEach(function(k){ const v = cacheGet(k); if (v !== null) out[k] = v; });
      return out;
    }
  }; },
  getUserCache: function(){ return CacheService.getScriptCache(); },
  getDocumentCache: function(){ return CacheService.getScriptCache(); }
};

/* ---------- Script properties: sessions and remembered browsers ------ */
/*
 * These have to survive a restart — a deploy must not sign the whole office
 * out — so they are kept in Postgres. They are read synchronously from a copy
 * held in memory and written through to the database behind the request, so
 * the application sees exactly what it wrote without waiting for it.
 */
const PROPS = new Map();
const PROP_QUEUE = [];
let draining = false;

async function loadProps(){
  await query('DELETE FROM kv_store WHERE expires IS NOT NULL AND expires < now()');
  const res = await query('SELECT key, value FROM kv_store');
  PROPS.clear();
  res.rows.forEach(function(r){ PROPS.set(r.key, r.value); });
}

function queueProp(op){
  PROP_QUEUE.push(op);
  if (draining) return;
  draining = true;
  setImmediate(async function drain(){
    while (PROP_QUEUE.length){
      const job = PROP_QUEUE.shift();
      try {
        if (job.kind === 'set'){
          await query(
            'INSERT INTO kv_store (key, value, expires) VALUES ($1,$2,$3) ' +
            'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires = EXCLUDED.expires',
            [job.key, job.value, job.expires || null]);
        } else {
          await query('DELETE FROM kv_store WHERE key = $1', [job.key]);
        }
      } catch (e){
        console.error('kv_store write failed for ' + job.key + ':', e.message);
      }
    }
    draining = false;
  });
}

const PropertiesService = {
  getScriptProperties: function(){ return {
    getProperty: function(k){ return PROPS.has(k) ? PROPS.get(k) : null; },
    setProperty: function(k, v){
      PROPS.set(k, String(v));
      // A session or a remembered browser carries its own expiry inside the
      // value; the column lets the database clear them out by itself.
      let expires = null;
      try {
        const parsed = JSON.parse(v);
        if (parsed && parsed.exp) expires = new Date(Number(parsed.exp)).toISOString();
      } catch (e){ /* not a session: no expiry */ }
      queueProp({ kind:'set', key:k, value:String(v), expires:expires });
      return this;
    },
    deleteProperty: function(k){
      PROPS.delete(k);
      queueProp({ kind:'del', key:k });
      return this;
    },
    getProperties: function(){
      const out = {};
      for (const [k, v] of PROPS) out[k] = v;
      return out;
    },
    getKeys: function(){ return Array.from(PROPS.keys()); }
  }; },
  getUserProperties: function(){ return PropertiesService.getScriptProperties(); },
  getDocumentProperties: function(){ return PropertiesService.getScriptProperties(); }
};

/* ---------- Locks ---------------------------------------------------- */
/*
 * One process, one thread. Node runs the whole of a request's synchronous
 * work without interruption, so by the time anything else runs the write has
 * already happened. A lock here would protect against nothing.
 */
const LockService = {
  getScriptLock: function(){ return {
    tryLock: function(){ return true; },
    waitLock: function(){ return true; },
    releaseLock: function(){ },
    hasLock: function(){ return true; }
  }; },
  getUserLock: function(){ return LockService.getScriptLock(); },
  getDocumentLock: function(){ return LockService.getScriptLock(); }
};

/* ---------- Who is asking --------------------------------------------- */
/*
 * Google filled this in from the Google account. Here people sign in with
 * their own login and password, so the session the request carries is the
 * answer, and the server sets it before the call.
 */
let ACTIVE_EMAIL = '';
function setActiveUser(email){ ACTIVE_EMAIL = email || ''; }

const Session = {
  getActiveUser: function(){ return { getEmail: function(){ return ACTIVE_EMAIL; } }; },
  getEffectiveUser: function(){ return Session.getActiveUser(); },
  getScriptTimeZone: function(){ return process.env.TZ || 'Asia/Kolkata'; },
  getTemporaryActiveUserKey: function(){ return ACTIVE_EMAIL || 'anonymous'; }
};

/* ---------- Things with no equivalent here ---------------------------- */

function notHere(what, instead){
  return function(){
    throw new Error(what + ' is not available on this server. ' + instead);
  };
}

const ScriptApp = {
  // Scheduled work belongs to the host now, not to the script. Render runs a
  // cron job against /cron, which is both visible and under your control.
  getProjectTriggers: function(){ return []; },
  newTrigger: function(){
    const b = { forSpreadsheet: function(){ return b; }, timeBased: function(){ return b; },
                everyMinutes: function(){ return b; }, everyHours: function(){ return b; },
                onChange: function(){ return b; }, onEdit: function(){ return b; },
                create: function(){ return { getUniqueId: function(){ return 'none'; } }; } };
    return b;
  },
  deleteTrigger: function(){ },
  getOAuthToken: notHere('A Google OAuth token',
    'Exports are built on this server instead of being fetched from Google.'),
  getService: function(){ return { getUrl: function(){ return process.env.PUBLIC_URL || ''; } }; }
};

const DriveApp = {
  Access: { ANYONE_WITH_LINK:'ANYONE_WITH_LINK' },
  Permission: { VIEW:'VIEW' },
  getFoldersByName: function(){ return { hasNext: function(){ return false; } }; },
  createFolder: notHere('Google Drive', 'Photographs are stored by this server.'),
  createFile: notHere('Google Drive', 'Photographs are stored by this server.'),
  getFileById: notHere('Google Drive', 'Photographs are stored by this server.')
};

const UrlFetchApp = {
  fetch: notHere('Fetching from Google',
    'Excel files are built on this server instead.'),
  fetchAll: notHere('Fetching from Google', 'Excel files are built on this server instead.')
};

/* Post. See mail.js — with no SMTP settings this stays off and says so in
   the log, rather than silently doing nothing as it did before. */
const mail = require('./mail');
const MailApp = {
  sendEmail: function(a, b, c){
    // Apps Script takes either one object or (to, subject, body).
    const msg = (a && typeof a === 'object') ? a : { to: a, subject: b, body: c };
    return mail.send(msg);
  },
  getRemainingDailyQuota: function(){ return mail.status().on ? 1000 : 0; }
};
const GmailApp = MailApp;

const HtmlService = {
  XFrameOptionsMode: { ALLOWALL:'ALLOWALL', DEFAULT:'DEFAULT' },
  createHtmlOutputFromFile: function(){ return htmlOut(); },
  createTemplateFromFile: function(){ return { evaluate: htmlOut }; },
  createHtmlOutput: function(html){ return htmlOut(html); }
};
function htmlOut(html){
  const o = {
    _h: html || '',
    setTitle: function(){ return o; }, setXFrameOptionsMode: function(){ return o; },
    setWidth: function(){ return o; }, setHeight: function(){ return o; },
    addMetaTag: function(){ return o; }, getContent: function(){ return o._h; }
  };
  return o;
}

const ContentService = {
  MimeType: { JSON:'application/json', TEXT:'text/plain' },
  createTextOutput: function(text){
    const o = { _t: text || '', setMimeType: function(){ return o; },
                getContent: function(){ return o._t; } };
    return o;
  }
};

const Logger = {
  log: function(){ if (process.env.VERBOSE) console.log.apply(console, arguments); },
  getLog: function(){ return ''; }
};

module.exports = {
  Utilities, CacheService, PropertiesService, LockService, Session,
  ScriptApp, DriveApp, UrlFetchApp, MailApp, GmailApp, HtmlService,
  ContentService, Logger, loadProps, setActiveUser
};

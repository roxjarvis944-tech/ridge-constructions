/**
 * The connection to Neon.
 *
 * One pool for the whole process. Neon closes idle connections itself, so the
 * pool is kept small and the idle timeout short: a free Neon project has a
 * connection limit, and holding ten open to serve two people wastes it.
 */
const { Pool } = require('pg');

const url = process.env.DATABASE_URL;
if (!url){
  console.error('DATABASE_URL is not set. Copy it from your Neon project ' +
                '(Connection Details → Connection string) into the environment.');
  process.exit(1);
}

// Neon always wants TLS; a Postgres running on this machine for tests does
// not have it at all, and offering TLS to a server without it fails outright.
const local = /@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url) ||
              /sslmode=disable/.test(url);

const pool = new Pool({
  connectionString: url,
  // Neon's certificate is a normal public one, but its pooled hostname can
  // present a chain Node has no root for, which is why the connection string
  // it gives you carries ?sslmode=require.
  ssl: local ? false : { rejectUnauthorized: false },
  max: Number(process.env.DB_POOL_MAX || 5),
  idleTimeoutMillis: 20000,
  connectionTimeoutMillis: 15000
});

pool.on('error', function(err){
  // A pooled connection dropped while idle. The pool replaces it; this is
  // logged rather than thrown so one dead socket cannot take the server down.
  console.error('postgres idle client error:', err.message);
});

async function query(text, params){
  return pool.query(text, params);
}

/** Everything inside one transaction, rolled back if any part of it throws. */
async function transaction(work){
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Held until this transaction ends, whichever way it ends. Two copies of
    // the server cannot interleave their rows partway through a write.
    await client.query('SELECT pg_advisory_xact_lock($1)', [WRITE_LOCK]);
    const out = await work(client);
    await client.query('COMMIT');
    return out;
  } catch (e){
    try { await client.query('ROLLBACK'); } catch (_){}
    throw e;
  } finally {
    client.release();
  }
}

/**
 * One writer at a time.
 *
 * Row numbers are worked out from the book as it stands, so two requests that
 * append at the same moment would both decide they are row 400 and one would
 * land on top of the other: a requisition that was saved, acknowledged, and
 * is not there.
 *
 * Writers queue here, in this process, one behind another. A write takes a
 * few milliseconds, so twenty people pressing Save together wait a fifth of a
 * second between them and nobody notices.
 *
 * This is deliberately NOT done by holding a database connection for the
 * length of each request. That was tried: with a pool of five and twenty
 * people saving at once, five requests held a connection while waiting for
 * one, the work inside them needed a sixth, and every one of them timed out.
 * A queue in memory costs no connection at all.
 *
 * Across two copies of the server a queue in one of them means nothing, which
 * is why the flush itself also takes a lock that Postgres holds — see below —
 * and why the setup notes say to run one copy.
 */
let writerQueue = Promise.resolve();

function withWriteLock(work){
  const run = writerQueue.then(work, work);
  // The queue must carry on whether or not this piece of work succeeded.
  writerQueue = run.then(function(){}, function(){});
  return run;
}

/**
 * The number the flush locks on, so that two copies of the server cannot
 * write their rows into one another. It is arbitrary; it only has to be the
 * same everywhere.
 */
const WRITE_LOCK = 718231;

module.exports = { pool, query, transaction, withWriteLock, WRITE_LOCK };

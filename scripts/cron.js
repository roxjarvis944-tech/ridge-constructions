/**
 * The hourly job, as Render runs it.
 *
 * It does nothing itself: it asks the running web service to do the work, so
 * there is one copy of the application and one connection to the database
 * rather than two of each.
 */
const url = process.env.APP_URL;
const key = process.env.CRON_SECRET || '';

if (!url){
  console.error('APP_URL is not set. It should be the web service\'s address, ' +
                'for example https://ridge-pms.onrender.com');
  process.exit(1);
}

fetch(url.replace(/\/+$/, '') + '/cron', {
  method: 'POST',
  headers: { 'X-Cron-Key': key }
}).then(function(r){
  return r.json().then(function(body){
    console.log(r.status, JSON.stringify(body));
    process.exit(r.ok && body.ok ? 0 : 1);
  });
}).catch(function(e){
  console.error('Could not reach the application:', e.message);
  process.exit(1);
});

/**
 * Post.
 *
 * On Apps Script this was MailApp, and four things used it: the purchase
 * order that goes to the supplier, each role's daily summary, the data
 * archive, and a test message to check the archive address. When the system
 * moved here MailApp became a stub that quietly did nothing, so all four
 * stopped — without a word, which is the worst way for something to stop.
 *
 * This puts them back. It sends through whatever mailbox the office already
 * has: a Google Workspace account, the company's own mail server, or a
 * sending service. Nothing is hard-wired.
 *
 * With no SMTP settings it stays off, and says so in the log rather than
 * pretending. Sending is never allowed to break the work that asked for it:
 * a purchase order is raised whether or not the email leaves.
 */
let nodemailer = null;
try { nodemailer = require('nodemailer'); } catch (e){ /* reported below */ }

let transport = null;
let ready = false;
let why = '';

function configured(){
  return !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

function init(){
  if (ready) return;
  ready = true;
  if (!nodemailer){ why = 'the mail library is not installed (npm install nodemailer)'; return; }
  if (!configured()){ why = 'no SMTP_HOST / SMTP_USER / SMTP_PASS is set'; return; }

  const port = Number(process.env.SMTP_PORT || 587);
  transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: port,
    // 465 is the implicitly encrypted port; 587 starts in the clear and
    // upgrades, which is what most mailboxes want.
    secure: port === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
  });
  why = '';
}

function from(){
  return process.env.MAIL_FROM ||
         ('Ridge Constructions PMS <' + (process.env.SMTP_USER || 'no-reply@localhost') + '>');
}

/** Whether post can go out at all, and why not when it cannot. */
function status(){
  init();
  return { on: !!transport, reason: why };
}

/**
 * Sends one message. Never throws.
 *
 * The application calls this from the middle of raising an order or writing a
 * backup. If the mailbox is refusing, the order must still be raised: the
 * failure is written to the log and the work carries on.
 */
function send(msg){
  init();
  if (!transport){
    console.log('[mail] not sent (' + why + '): ' + (msg && msg.subject));
    return { sent: false, reason: why };
  }
  const payload = {
    from: from(),
    to: msg.to,
    subject: msg.subject || '(no subject)',
    html: msg.htmlBody || msg.body || '',
    text: msg.plainBody || undefined
  };
  if (msg.attachments && msg.attachments.length){
    payload.attachments = msg.attachments.map(function(a){
      return { filename: a.name || 'attachment', content: a.content, contentType: a.mimeType };
    });
  }
  // Fired and followed up in the log. The caller is synchronous application
  // code that cannot wait for a mail server, and must not be made to.
  transport.sendMail(payload)
    .then(function(){ console.log('[mail] sent to ' + payload.to + ': ' + payload.subject); })
    .catch(function(e){ console.error('[mail] FAILED to ' + payload.to + ': ' + e.message); });
  return { sent: true };
}

module.exports = { send, status };

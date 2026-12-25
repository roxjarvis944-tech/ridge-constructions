# Ridge Constructions — Purchase Management System

The same system, off Google Apps Script and onto Node, Express and Postgres.

**Build v12.3.** The screens, the rules, the Hour Clock, the approvals, the
ledger — all of it is the code that has been in daily use. What changed is
underneath it: Google Sheets became Postgres, and Apps Script became a server
you control.

| | Before | Now |
|---|---|---|
| The database | A Google Sheet | **Neon** (Postgres) |
| The server | Apps Script | **Render** (Node) |
| The code | Pasted into an editor | **GitHub** — push and it deploys |
| A screen opening | Seconds | Tens of milliseconds |
| Two people at once | Queued behind each other | Side by side |
| A half-written save | Possible | Impossible — one transaction |

## Getting it running

**[SETUP.md](SETUP.md) is the step-by-step.** Neon, then GitHub, then Render —
about twenty minutes, and nothing in it needs anything you do not already have.

## What is in here

```
Code.gs  Accounts.gs  Requests.gs   the application, unchanged
Index.html                          every screen, unchanged
public/bridge.js                    gives the page the same object it
                                    always had, pointing here instead
server/
  index.js      the server: one endpoint, as google.script.run was
  sheets.js     the spreadsheet, as the application still believes it to be
  db.js         the connection to Neon
  gas.js        Utilities, CacheService, LockService and the rest
  load.js       loads the three .gs files and gives them that world
  extras.js     photographs and Excel, which used to go through Drive
  external.js   reading the office's FMS, which is still a Google Sheet
  schema.sql    the tables
scripts/
  setup.js      first run: build the tables and the tabs
  import-sheet.js   bring the existing spreadsheet across
  cron.js       the hourly job, as Render runs it
test/
  e2e.js        the whole chain over HTTP against a real Postgres
  browser.js    the page itself, in a real browser
```

## The idea

The application was not rewritten. It was given a different world to live in.

`sheets.js` is a spreadsheet as far as the application can tell — the same
`getRange`, `appendRow`, `getValues`, `setValues` — with Postgres underneath.
The book is read into memory when the server starts, so a screen that used to
wait on Google for every tab it touched now waits on nothing. Writes are
collected as a request runs and sent in **one transaction** when it finishes,
which is something the spreadsheet could never promise: a request either lands
whole or not at all.

That is why this is the same system rather than a new one that looks like it.
Every rule, every refusal, every figure is the code that was already working.

## Day to day

```
npm run setup     build the tables and the tabs (safe to run again)
npm start         run it
npm test          the full check: the chain over HTTP, then the real page
npm run import -- book.xlsx    bring the old spreadsheet across
```

## What is different, honestly

- **Scheduled work** is a Render cron job hitting `/cron`, not an Apps Script
  trigger. You can see it, run it by hand, and read its log.
- **Photographs** are in the database rather than a Drive folder, so they are
  backed up with everything else and cannot be moved or shared by accident.
- **Excel files** are built by the server instead of by making a second
  spreadsheet in Drive and throwing it away.
- **Email is not sent.** Notifications appear on screen, as they did. If you
  want mail, that is a small addition and worth doing deliberately.
- **The FMS is still a Google Sheet** and is still only read. It needs to be
  shared as "anyone with the link can view" — which is how your people already
  have it. Nothing is installed in it and nothing in it is changed.

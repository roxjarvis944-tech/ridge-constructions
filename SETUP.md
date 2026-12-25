# Setting it up

Three accounts, all free to start: **Neon** holds the data, **GitHub** holds
the code, **Render** runs it. About twenty minutes.

Do them in this order. Each step needs something from the one before it.

---

## 1. Neon — the database

1. Go to **neon.tech** and sign up (GitHub or Google is quickest).
2. **Create a project.** Name it `ridge-pms`. For the region choose
   **AWS ap-southeast-1 (Singapore)** — it is the closest to Ludhiana.
3. On the project page, find **Connection string** and copy it. It looks like:

   ```
   postgresql://ridge_owner:AbC123@ep-cool-fire-12345-pooler.ap-southeast-1.aws.neon.tech/ridgepms?sslmode=require
   ```

   Take the **pooled** one (its host has `-pooler` in it). Keep it somewhere
   for the next two steps. **It is a password — do not put it in a message or
   commit it to GitHub.**

That is the whole database. There are no tables to create by hand.

---

## 2. GitHub — the code

1. Go to **github.com** → **New repository**. Name it `ridge-pms`, set it to
   **Private**, and create it. Add no README; this one has its own.
2. On your own computer, unzip the folder you were given, open a terminal in
   it and run what GitHub shows you — it is these lines:

   ```bash
   git init
   git add .
   git commit -m "Ridge Constructions PMS v12.3"
   git branch -M main
   git remote add origin https://github.com/YOUR-NAME/ridge-pms.git
   git push -u origin main
   ```

`.gitignore` already keeps `node_modules` and any `.env` out, so the
connection string cannot be pushed by accident.

---

## 3. Render — the server

1. Go to **render.com** and sign up with the **same GitHub account**.
2. **New → Blueprint**, pick the `ridge-pms` repository, and press Apply.
   Render reads `render.yaml` and sets up both services itself: the web
   service and the hourly job.
3. It will ask for the values that are deliberately not in the file. Fill in:

   | Where | Name | What to put |
   |---|---|---|
   | ridge-pms | `DATABASE_URL` | the Neon string from step 1 |
   | ridge-pms | `CRON_SECRET` | any long phrase you invent |
   | ridge-pms-hourly | `APP_URL` | the web address Render gives you |
   | ridge-pms-hourly | `CRON_SECRET` | **the same phrase** |

   `APP_URL` only exists once the web service has been created, so set the
   two web-service values first, let it deploy, copy the address from the top
   of its page, then fill in the cron job's two.

4. Wait for the first deploy — four or five minutes. The log ends with
   `Ridge Constructions PMS listening on 10000`.

---

## 4. Build the tabs, once

On the web service's page: **Shell** (left-hand menu), then:

```bash
npm run setup
```

It creates every tab with the right columns, the owner's account and the
sample records, and prints:

```
Sign in with:
   Login ID   ridge
   Password   123456
```

It is safe to run again. Nothing is duplicated, and a tab that has gained a
column since last time gains it here.

**Open the web address and sign in. Change that password straight away** —
it is the owner's account and it can do everything.

---

## 5. Bring your existing data across

Only if you want what is already in the Google Sheet.

1. In the spreadsheet: **File → Download → Microsoft Excel (.xlsx)**.
2. Upload it somewhere Render's shell can reach it, or run this from your own
   computer with `DATABASE_URL` set to the Neon string:

   ```bash
   npm install
   DATABASE_URL="postgresql://..." npm run import -- ~/Downloads/your-pms.xlsx
   npm run setup
   ```

Every tab comes across with its heading row and its rows in the same order.
`npm run setup` afterwards adds any column this build expects that your sheet
did not have yet.

Try `-- --dry-run` first to see what it would do without writing anything.

---

## 6. The FMS

The FMS stays a Google Sheet. This system only reads it.

Open it in Google Sheets → **Share** → set **"Anyone with the link"** to
**Viewer**. Then paste its address into the FMS screen in the application.

Nothing is installed in it and nothing in it is changed.

---

## Afterwards

**Changing something.** Edit the files, `git push`, and Render deploys it by
itself. No pasting, no "New version", no footer saying MISMATCH.

**Backups.** Neon keeps a rolling history and can restore the database to any
moment in the last few days — look for *Branches* or *Restore* on the project
page. Set a reminder to download a copy as well, from the Reports screen.

**Cost.** Neon and Render both have free plans, and this fits in them. The one
thing to know about Render's free plan is that the service **sleeps after
fifteen minutes of nothing**, so the first person each morning waits half a
minute for it to wake. The Starter plan (about $7 a month) does not sleep. The
`render.yaml` here asks for Starter; change `plan: starter` to `plan: free` in
both services if you would rather begin free.

**If something goes wrong.** The web service's **Logs** page shows every
error, as it happened, with the name of the call that caused it. That alone is
more than Apps Script ever told you.

---

## Checking it yourself

```bash
npm test
```

The chain over HTTP against a real Postgres — sign in, raise a requisition,
approve it, order it, check the rows that ended up in the database — and then
the page itself driven in a real browser.

---

## Running more than one copy

Render can be told to run two or more copies of the web service. **Do not,
unless you ask for the change to be made properly first.**

Row numbers are worked out from the book as the server holds it. Inside one
copy, writers queue one behind another and that is safe. Two copies have two
queues, and although the write itself is locked in the database so the two can
never interleave halfway, they can still both decide they are appending the
same row.

One copy handles an office of this size with room to spare — a write takes a
few milliseconds. If the day comes that it is not enough, the fix is a small
one, but it is a deliberate change rather than a setting to flip.

---

## 7. Post — so the system can reach people who are not looking at it

Everything in this system is on a screen. The Hour Clock knows to the minute
when a step is late; the dashboard knows what is waiting on each person. None
of it reaches anybody who is not already logged in and looking.

Four things were written to go out by email long ago. On Apps Script they
needed a mail trigger that was never set up, and when the system moved here
they stopped altogether. Filling in five settings turns all four on:

| | What it does |
|---|---|
| **The purchase order to the supplier** | The PO, as a PDF, straight to the supplier's address on file |
| **Each role's daily summary** | At 9 every morning: *"4 item(s) need attention"*, with the list |
| **The data archive** | The whole book, emailed, so a copy exists outside Neon |
| **The archive test** | A test message, to check that address before you rely on it |

### Setting it up with the office's own Gmail

1. Sign in to the account the system should send **from** — a working address
   like `purchase@yourcompany.com`, not somebody's personal one.
2. **myaccount.google.com → Security**. Turn on **2-Step Verification** if it
   is not already on; app passwords do not exist without it.
3. On the same page open **App passwords**, name it `Ridge PMS`, and copy the
   sixteen letters it gives you. **That is the password to use here, not the
   real one.** It can be revoked on its own without touching the account.
4. In Render, on the web service → **Environment**:

   | Name | Value |
   |---|---|
   | `SMTP_HOST` | `smtp.gmail.com` |
   | `SMTP_PORT` | `587` |
   | `SMTP_USER` | `purchase@yourcompany.com` |
   | `SMTP_PASS` | the sixteen letters from step 3 |
   | `MAIL_FROM` | `Ridge Constructions PMS <purchase@yourcompany.com>` |
   | `DIGEST_HOUR` | `9` |

5. Save. Render restarts by itself.

### Checking it

Open **`/mailz`** on the web address — for example
`https://ridge-pms.onrender.com/mailz`. It answers:

```json
{"on":true,"reason":""}
```

If it says `on: false`, the reason names exactly what is missing. Nothing
else breaks while it is off: a purchase order is still raised, the archive is
still written, and the log says the message was not sent and why.

Every address the summary goes to is the **Email** column on the Users tab.
Somebody with no address there simply does not get one.

> **Gmail sends about 500 a day on a personal account and 2,000 on
> Workspace.** This system sends a handful. If you ever outgrow that, change
> `SMTP_HOST` to a sending service and nothing else changes.

## 8. When the hour is missed

The Hour Clock has always known, to the minute, what is late and whose desk it
is sitting on. Until now it only knew. A person had to open the screen and
look, and a forgotten requisition is forgotten precisely because nobody is
looking. In the office's own FMS, 390 of 2,402 requests never reached "Done" —
one in six.

So lateness now climbs, and it is said out loud.

**On screen.** A line sits above everything, on every screen, naming how many
items are past their hour, how many are on the reader's own desk, and whose
desk is holding up the most. It turns red once something is over a working
day. Pressing it opens the list. Nothing is shown when nothing is late.

**By post.** Every hour, each person is sent what is past its hour on their
desk — one message covering everything of theirs, not one per item. A
requisition is raised once per rung; it has to get worse before anybody hears
about it again.

| Rung | Reached at | Who hears |
|---|---|---|
| 1 | past the step's own hour | the role whose desk it is on |
| 2 | more than a working day over | that role, and the Purchase Head |
| 3 | more than three working days over | that role, the Purchase Head, and the owner |

A working day is taken from `WorkOpen` and `WorkClose` in **CompanySettings**,
and holidays from the **Holidays** tab, so an item is never counted as late for
a night, a Sunday or a festival.

**Setup: none.** The hourly job that already runs does this too, and the
`Escalations` tab that records what has been raised is created the first time it
is needed. The post goes out only once section 7 is filled in; without it the
line on screen still works.

To change what counts as a working day, change the office hours in
CompanySettings — the rungs follow them.

-- ====================================================================
--  Ridge Constructions PMS — the shape of the database
--
--  Every tab of the old spreadsheet becomes rows in `sheet_rows`, which
--  keeps the application's behaviour identical to the version that has
--  been in daily use: row 1 is the heading row, and a row is a list of
--  cells, exactly as the sheet had it.
--
--  That is deliberate. Rewriting fourteen thousand rows into a dozen
--  typed tables, and rewriting every line of the application to match,
--  would mean re-finding every bug that has already been found once.
--  The readable, properly-columned views come after, built from this.
-- ====================================================================

CREATE TABLE IF NOT EXISTS sheet_rows (
  sheet    text    NOT NULL,
  row_no   integer NOT NULL,
  cells    jsonb   NOT NULL,
  PRIMARY KEY (sheet, row_no)
);

CREATE INDEX IF NOT EXISTS sheet_rows_sheet_idx ON sheet_rows (sheet);

-- A counter per tab, raised on every write. Each request compares it with
-- what it has in memory, so a second server instance — or a change made by
-- hand in the Neon console — is noticed rather than silently ignored.
CREATE TABLE IF NOT EXISTS sheet_version (
  sheet    text PRIMARY KEY,
  version  bigint NOT NULL DEFAULT 1,
  changed  timestamptz NOT NULL DEFAULT now()
);

-- Sessions and remembered browsers. These were script properties before;
-- they live here so a restart, or a second instance, does not sign everybody
-- out. Expired rows are cleared on sign-in.
CREATE TABLE IF NOT EXISTS kv_store (
  key      text PRIMARY KEY,
  value    text NOT NULL,
  expires  timestamptz
);

CREATE INDEX IF NOT EXISTS kv_store_expires_idx ON kv_store (expires);

-- The short-lived cache the application uses for duplicate-click protection.
-- In Apps Script this was CacheService, which lost entries whenever it felt
-- like it; here it is a table, so it keeps what it is given.
CREATE TABLE IF NOT EXISTS cache_store (
  key      text PRIMARY KEY,
  value    text NOT NULL,
  expires  timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS cache_store_expires_idx ON cache_store (expires);

-- Photographs of delivered material. They were files in a Drive folder; here
-- they are backed up with everything else and cannot be moved or shared by
-- accident. Small by design: the server refuses anything over 8 MB.
CREATE TABLE IF NOT EXISTS files (
  id       text PRIMARY KEY,
  name     text NOT NULL,
  mime     text NOT NULL,
  bytes    bytea NOT NULL,
  created  timestamptz NOT NULL DEFAULT now()
);

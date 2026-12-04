-- D1 (SQLite) schema. Apply once:  npx wrangler d1 execute event-automation --file=schema.sql
-- sent_* columns: 0 = waiting, 1 = sent, 2 = skipped (too late, or not needed)

CREATE TABLE IF NOT EXISTS registrations (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    TEXT NOT NULL,
  mode          TEXT NOT NULL,      -- live | shadow (shadow = dry run, nothing written anywhere)
  idem_key      TEXT,               -- "<email>|<event id>" on live rows: one per person per event
  status        TEXT,               -- processing | done | partial | error | skipped
  error         TEXT,
  steps         TEXT,               -- JSON: result of each step, or { planned: ... } in shadow mode
  payload       TEXT,               -- the webhook body as received
  email         TEXT,
  first_name    TEXT,
  last_name     TEXT,
  event_id      TEXT,
  topic         TEXT,
  start_time    TEXT,               -- UTC, 2026-03-14T17:00:00Z
  end_time      TEXT,
  person_tz     TEXT,               -- the person's own time zone, NULL = unknown
  join_url      TEXT,
  registrant_id TEXT,
  send_1day     TEXT,
  send_dayof    TEXT,
  send_10min    TEXT,
  sent_1day     INTEGER DEFAULT 2,
  sent_dayof    INTEGER DEFAULT 2,
  sent_10min    INTEGER DEFAULT 2
);

-- SQLite allows many NULLs in a UNIQUE index, so shadow rows (no idem_key) never collide.
CREATE UNIQUE INDEX IF NOT EXISTS registrations_idem ON registrations (idem_key);
CREATE INDEX IF NOT EXISTS registrations_status ON registrations (mode, status);
CREATE INDEX IF NOT EXISTS registrations_start ON registrations (start_time);

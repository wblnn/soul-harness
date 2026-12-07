-- P2 E4-0: audited disable/enable and disconnect grace state.
--
-- SQLite cannot ALTER a CHECK constraint, so the audit table is rebuilt inside
-- the migration transaction. Existing rows, ids, FKs and the subscriber index
-- are preserved.

ALTER TABLE event_notification_subscribers
  ADD COLUMN disconnected_at INTEGER;

CREATE TABLE event_notification_subscriber_audits_v4 (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  subscriber_id  TEXT NOT NULL REFERENCES event_notification_subscribers(subscriber_id),
  persona_id     TEXT REFERENCES personas(id),
  action         TEXT NOT NULL CHECK (action IN ('resync','skip','delete','disable','enable')),
  actor          TEXT NOT NULL,
  reason         TEXT NOT NULL,
  happened_at    INTEGER NOT NULL,
  operation_id   TEXT,
  sequence       INTEGER,
  original_state TEXT,
  cursor_before  INTEGER,
  cursor_after   INTEGER,
  gap_from       INTEGER,
  gap_through    INTEGER,
  grace_ms       INTEGER CHECK (grace_ms IS NULL OR grace_ms >= 0),
  close_code     TEXT,
  CHECK (action IN ('delete','disable','enable') OR persona_id IS NOT NULL)
);

INSERT INTO event_notification_subscriber_audits_v4
  (id, subscriber_id, persona_id, action, actor, reason, happened_at, operation_id,
   sequence, original_state, cursor_before, cursor_after, gap_from, gap_through,
   grace_ms, close_code)
SELECT id, subscriber_id, persona_id, action, actor, reason, happened_at, operation_id,
       sequence, original_state, cursor_before, cursor_after, gap_from, gap_through,
       NULL, NULL
  FROM event_notification_subscriber_audits;

DROP TABLE event_notification_subscriber_audits;
ALTER TABLE event_notification_subscriber_audits_v4 RENAME TO event_notification_subscriber_audits;

CREATE INDEX ix_event_notification_subscriber_audits_subscriber
  ON event_notification_subscriber_audits (subscriber_id, happened_at);

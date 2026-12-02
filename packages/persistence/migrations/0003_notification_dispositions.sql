-- P2 E4: explicit DLQ disposition and subscriber operation audit.
--
-- Disposition is deliberately separate from attempt.state. A skipped attempt
-- remains a dead_letter attempt for history; the disposition row is the
-- explicit audit fact that releases the E3 retention pin.

CREATE TABLE event_notification_dispositions (
  notification_id INTEGER NOT NULL REFERENCES event_status_notifications(id),
  subscriber_id   TEXT NOT NULL REFERENCES event_notification_subscribers(subscriber_id),
  persona_id      TEXT NOT NULL REFERENCES personas(id),
  sequence        INTEGER NOT NULL CHECK (sequence >= 1),
  disposition     TEXT NOT NULL CHECK (disposition IN ('skipped')),
  actor           TEXT NOT NULL,
  reason          TEXT NOT NULL,
  disposed_at     INTEGER NOT NULL,
  original_state  TEXT NOT NULL CHECK (original_state = 'dead_letter'),
  operation_id    TEXT,
  PRIMARY KEY (notification_id, subscriber_id)
);

CREATE UNIQUE INDEX ux_event_notification_dispositions_sequence
  ON event_notification_dispositions (subscriber_id, persona_id, sequence);
CREATE INDEX ix_event_notification_dispositions_subscriber
  ON event_notification_dispositions (subscriber_id, disposed_at);

CREATE TABLE event_notification_subscriber_audits (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  subscriber_id  TEXT NOT NULL REFERENCES event_notification_subscribers(subscriber_id),
  persona_id     TEXT REFERENCES personas(id),
  action         TEXT NOT NULL CHECK (action IN ('resync','skip','delete')),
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
  CHECK (action = 'delete' OR persona_id IS NOT NULL)
);

CREATE INDEX ix_event_notification_subscriber_audits_subscriber
  ON event_notification_subscriber_audits (subscriber_id, happened_at);

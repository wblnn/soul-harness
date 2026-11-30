-- P2 E1: durable internal Event status notifications.
--
-- This migration adds storage only. It does not implement Dispatcher,
-- Subscriber delivery, cursor advancement, retention cleanup or resync.
-- Outbox insertion is performed by the Persistence atomic Event writer.

CREATE TABLE event_notification_sequences (
  persona_id    TEXT PRIMARY KEY REFERENCES personas(id),
  last_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
  updated_at    INTEGER NOT NULL
);

CREATE TABLE event_status_notifications (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  persona_id     TEXT NOT NULL REFERENCES personas(id),
  event_id       TEXT NOT NULL REFERENCES events(id),
  sequence       INTEGER NOT NULL CHECK (sequence >= 1),
  status         TEXT NOT NULL CHECK (status IN
                   ('received','accepted','noticed','understood',
                    'response_committed','acted','rejected','expired')),
  status_reason  TEXT,
  created_at     INTEGER NOT NULL,
  CHECK (
    (status IN ('expired','rejected') AND status_reason IS NOT NULL)
    OR
    (status NOT IN ('expired','rejected') AND status_reason IS NULL)
  )
);

CREATE UNIQUE INDEX ux_event_status_notifications_persona_sequence
  ON event_status_notifications (persona_id, sequence);
CREATE INDEX ix_event_status_notifications_created_at
  ON event_status_notifications (created_at);
CREATE INDEX ix_event_status_notifications_event_id
  ON event_status_notifications (event_id);

CREATE TABLE event_notification_subscribers (
  subscriber_id   TEXT PRIMARY KEY,
  state           TEXT NOT NULL CHECK (state IN ('active','disabled','deleted')),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  disabled_at     INTEGER,
  disabled_reason TEXT,
  CHECK (state = 'active' OR disabled_at IS NOT NULL)
);

CREATE TABLE event_notification_cursors (
  subscriber_id   TEXT NOT NULL REFERENCES event_notification_subscribers(subscriber_id),
  persona_id      TEXT NOT NULL REFERENCES personas(id),
  cursor_sequence INTEGER NOT NULL DEFAULT 0 CHECK (cursor_sequence >= 0),
  needs_resync    INTEGER NOT NULL DEFAULT 0 CHECK (needs_resync IN (0, 1)),
  gap_from        INTEGER,
  gap_through     INTEGER,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (subscriber_id, persona_id),
  CHECK (needs_resync = 0 OR (gap_from IS NOT NULL AND gap_through IS NOT NULL))
);

CREATE TABLE event_notification_retention (
  persona_id     TEXT PRIMARY KEY REFERENCES personas(id),
  pruned_through INTEGER NOT NULL DEFAULT 0 CHECK (pruned_through >= 0),
  updated_at     INTEGER NOT NULL
);

CREATE TABLE event_notification_attempts (
  notification_id   INTEGER NOT NULL REFERENCES event_status_notifications(id),
  subscriber_id     TEXT NOT NULL REFERENCES event_notification_subscribers(subscriber_id),
  state             TEXT NOT NULL CHECK (state IN
                      ('pending','claimed','delivered','dead_letter')),
  attempts          INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_owner       TEXT,
  lease_generation  INTEGER NOT NULL DEFAULT 0 CHECK (lease_generation >= 0),
  lease_expires_at  INTEGER,
  next_attempt_at   INTEGER,
  last_error        TEXT,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (notification_id, subscriber_id)
);

CREATE INDEX ix_event_notification_attempts_subscriber_state
  ON event_notification_attempts (subscriber_id, state, notification_id);

CREATE TABLE event_notification_gaps (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  subscriber_id TEXT NOT NULL REFERENCES event_notification_subscribers(subscriber_id),
  persona_id    TEXT NOT NULL REFERENCES personas(id),
  gap_from      INTEGER NOT NULL CHECK (gap_from >= 1),
  gap_through   INTEGER NOT NULL CHECK (gap_through >= gap_from),
  detected_at   INTEGER NOT NULL,
  resolved_at   INTEGER,
  reason        TEXT
);

CREATE INDEX ix_event_notification_gaps_subscriber
  ON event_notification_gaps (subscriber_id, detected_at);

CREATE TABLE event_notification_totals (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  total_rows INTEGER NOT NULL DEFAULT 0 CHECK (total_rows >= 0)
);

INSERT INTO event_notification_totals (id, total_rows) VALUES (1, 0);

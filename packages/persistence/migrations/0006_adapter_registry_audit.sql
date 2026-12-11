-- CA-OPEN-16 / SH-010 E2b: Adapter Registry audit metadata.
--
-- Only actor/reason/operationId plus adapter/action/time are stored. The
-- capability plaintext, digest and request body never enter this table.
-- Retention is enforced by the repository: inserts prune rows older than 30
-- days in the same transaction.

CREATE TABLE adapter_registry_audits (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  adapter_id   TEXT NOT NULL,
  action       TEXT NOT NULL CHECK (action IN ('issued','rotated','revoked')),
  actor        TEXT NOT NULL,
  reason       TEXT NOT NULL,
  operation_id TEXT,
  happened_at  INTEGER NOT NULL
);

CREATE INDEX ix_adapter_registry_audits_happened_at
  ON adapter_registry_audits (happened_at);

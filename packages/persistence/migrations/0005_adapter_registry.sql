-- CA-OPEN-16 / SH-010 E2a: persistent adapter Registry.
--
-- The capability plaintext is never stored. Only an irreversible digest is
-- persisted. `sources_json` / `persona_ids_json` are non-empty arrays of
-- controlled identifiers; repositories validate the identifiers again.
--
-- A rotation may keep exactly one previous capability for a bounded overlap:
-- previous_capability_* are all NULL or all present.

CREATE TABLE adapter_registry (
  adapter_id              TEXT PRIMARY KEY,
  status                  TEXT NOT NULL CHECK (status IN ('active','revoked')),
  sources_json            TEXT NOT NULL CHECK (
                            json_valid(sources_json)
                            AND json_type(sources_json) = 'array'
                            AND json_array_length(sources_json) > 0
                          ),
  persona_ids_json        TEXT NOT NULL CHECK (
                            json_valid(persona_ids_json)
                            AND json_type(persona_ids_json) = 'array'
                            AND json_array_length(persona_ids_json) > 0
                          ),
  capability_id           TEXT NOT NULL UNIQUE,
  capability_hash         TEXT NOT NULL UNIQUE,
  created_at              INTEGER NOT NULL,
  expires_at              INTEGER NOT NULL CHECK (expires_at > created_at),
  rotated_at              INTEGER,
  revoked_at              INTEGER,
  version                 INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  previous_capability_id     TEXT,
  previous_capability_hash   TEXT,
  previous_expires_at        INTEGER,
  CHECK (status = 'active' OR revoked_at IS NOT NULL),
  CHECK (status = 'revoked' OR revoked_at IS NULL),
  CHECK (
    (previous_capability_id IS NULL AND previous_capability_hash IS NULL AND previous_expires_at IS NULL)
    OR
    (previous_capability_id IS NOT NULL AND previous_capability_hash IS NOT NULL AND previous_expires_at IS NOT NULL)
  ),
  CHECK (rotated_at IS NULL OR rotated_at >= created_at)
);

CREATE UNIQUE INDEX ux_adapter_registry_previous_capability
  ON adapter_registry (previous_capability_hash)
  WHERE previous_capability_hash IS NOT NULL;

CREATE INDEX ix_adapter_registry_status
  ON adapter_registry (status);

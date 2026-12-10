/**
 * Expected P1 schema.
 *
 * One list of truth used by two consumers:
 *   - `verifySchema()` — proves an opened database really is at the expected shape
 *   - the field-mapping tests (batch B) — every column round-trips snake↔camel
 *
 * Derived from DATA-MODEL.md §3. When a migration adds or renames a column,
 * changes a constraint, or changes an index, the identifier in this file must
 * be updated in the same change, otherwise `verifySchema()` fails — which is
 * the intended alarm.
 *
 * `P1_SCHEMA_SQL` is the normalized `sqlite_master.sql` of a freshly migrated
 * database: line comments removed, whitespace collapsed. Comparing that text
 * catches a CHECK, foreign key, column type, UNIQUE flag, or partial-index
 * predicate that a name-only check would miss.
 */

export const P1_TABLE_COLUMNS = {
  adapter_registry_audits: [
    'id',
    'adapter_id',
    'action',
    'actor',
    'reason',
    'operation_id',
    'happened_at',
  ],
  adapter_registry: [
    'adapter_id',
    'status',
    'sources_json',
    'persona_ids_json',
    'capability_id',
    'capability_hash',
    'created_at',
    'expires_at',
    'rotated_at',
    'revoked_at',
    'version',
    'previous_capability_id',
    'previous_capability_hash',
    'previous_expires_at',
  ],
  personas: [
    'id',
    'display_name',
    'state',
    'version',
    'epoch',
    'boot_id',
    'created_at',
    'updated_at',
  ],
  sessions: [
    'id',
    'persona_id',
    'adapter_id',
    'external_id',
    'opened_at',
    'closed_at',
    'meta_json',
  ],
  events: [
    'id',
    'persona_id',
    'session_id',
    'source',
    'adapter_id',
    'adapter_event_ref',
    'status',
    'attention_outcome',
    'salience',
    'summary',
    'archive_ref',
    'received_at',
    'occurred_at',
    'updated_at',
    'archive_disposition',
    'archive_state',
    'status_reason',
  ],
  tasks: [
    'id',
    'persona_id',
    'kind',
    'channel',
    'state',
    'priority',
    'run_id',
    'payload_json',
    'scheduled_at',
    'started_at',
    'finished_at',
    'attempt',
  ],
  runtime_state: ['persona_id', 'state', 'boot_id', 'epoch', 'checkpoint_json', 'updated_at'],
  schema_migrations: ['version', 'name', 'checksum', 'applied_at'],
  event_notification_sequences: ['persona_id', 'last_sequence', 'updated_at'],
  event_status_notifications: [
    'id',
    'persona_id',
    'event_id',
    'sequence',
    'status',
    'status_reason',
    'created_at',
  ],
  event_notification_subscribers: [
    'subscriber_id',
    'state',
    'created_at',
    'updated_at',
    'disabled_at',
    'disabled_reason',
    'disconnected_at',
  ],
  event_notification_cursors: [
    'subscriber_id',
    'persona_id',
    'cursor_sequence',
    'needs_resync',
    'gap_from',
    'gap_through',
    'updated_at',
  ],
  event_notification_retention: ['persona_id', 'pruned_through', 'updated_at'],
  event_notification_attempts: [
    'notification_id',
    'subscriber_id',
    'state',
    'attempts',
    'lease_owner',
    'lease_generation',
    'lease_expires_at',
    'next_attempt_at',
    'last_error',
    'updated_at',
  ],
  event_notification_gaps: [
    'id',
    'subscriber_id',
    'persona_id',
    'gap_from',
    'gap_through',
    'detected_at',
    'resolved_at',
    'reason',
  ],
  event_notification_totals: ['id', 'total_rows'],
  event_notification_dispositions: [
    'notification_id',
    'subscriber_id',
    'persona_id',
    'sequence',
    'disposition',
    'actor',
    'reason',
    'disposed_at',
    'original_state',
    'operation_id',
  ],
  event_notification_subscriber_audits: [
    'id',
    'subscriber_id',
    'persona_id',
    'action',
    'actor',
    'reason',
    'happened_at',
    'operation_id',
    'sequence',
    'original_state',
    'cursor_before',
    'cursor_after',
    'gap_from',
    'gap_through',
    'grace_ms',
    'close_code',
  ],
} as const satisfies Record<string, readonly string[]>;

export type P1TableName = keyof typeof P1_TABLE_COLUMNS;

export const P1_INDEXES = [
  'ix_sessions_persona',
  'ux_sessions_external',
  'ix_events_persona_status',
  'ix_events_session',
  'ux_events_dedupe',
  'ix_tasks_persona_state',
  'ux_event_status_notifications_persona_sequence',
  'ix_event_status_notifications_created_at',
  'ix_event_status_notifications_event_id',
  'ix_event_notification_attempts_subscriber_state',
  'ix_event_notification_gaps_subscriber',
  'ux_event_notification_dispositions_sequence',
  'ix_event_notification_dispositions_subscriber',
  'ix_event_notification_subscriber_audits_subscriber',
  'ux_adapter_registry_previous_capability',
  'ix_adapter_registry_status',
  'ix_adapter_registry_audits_happened_at',
] as const;

/**
 * Normalized SQL for every table and index `verifySchema()` must recognize.
 * Comments are already stripped and whitespace is collapsed; do not reformat
 * these strings by hand without re-reading `sqlite_master` after `migrate()`.
 */
export const P1_SCHEMA_SQL = {
  adapter_registry_audits:
    "CREATE TABLE adapter_registry_audits ( id INTEGER PRIMARY KEY AUTOINCREMENT, adapter_id TEXT NOT NULL, action TEXT NOT NULL CHECK (action IN ('issued','rotated','revoked')), actor TEXT NOT NULL, reason TEXT NOT NULL, operation_id TEXT, happened_at INTEGER NOT NULL )",
  ix_adapter_registry_audits_happened_at:
    'CREATE INDEX ix_adapter_registry_audits_happened_at ON adapter_registry_audits (happened_at)',
  adapter_registry:
    "CREATE TABLE adapter_registry ( adapter_id TEXT PRIMARY KEY, status TEXT NOT NULL CHECK (status IN ('active','revoked')), sources_json TEXT NOT NULL CHECK ( json_valid(sources_json) AND json_type(sources_json) = 'array' AND json_array_length(sources_json) > 0 ), persona_ids_json TEXT NOT NULL CHECK ( json_valid(persona_ids_json) AND json_type(persona_ids_json) = 'array' AND json_array_length(persona_ids_json) > 0 ), capability_id TEXT NOT NULL UNIQUE, capability_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL CHECK (expires_at > created_at), rotated_at INTEGER, revoked_at INTEGER, version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1), previous_capability_id TEXT, previous_capability_hash TEXT, previous_expires_at INTEGER, CHECK (status = 'active' OR revoked_at IS NOT NULL), CHECK (status = 'revoked' OR revoked_at IS NULL), CHECK ( (previous_capability_id IS NULL AND previous_capability_hash IS NULL AND previous_expires_at IS NULL) OR (previous_capability_id IS NOT NULL AND previous_capability_hash IS NOT NULL AND previous_expires_at IS NOT NULL) ), CHECK (rotated_at IS NULL OR rotated_at >= created_at) )",
  ux_adapter_registry_previous_capability:
    'CREATE UNIQUE INDEX ux_adapter_registry_previous_capability ON adapter_registry (previous_capability_hash) WHERE previous_capability_hash IS NOT NULL',
  ix_adapter_registry_status:
    'CREATE INDEX ix_adapter_registry_status ON adapter_registry (status)',
  events:
    "CREATE TABLE events ( id TEXT PRIMARY KEY, persona_id TEXT NOT NULL REFERENCES personas(id), session_id TEXT REFERENCES sessions(id), source TEXT NOT NULL, adapter_id TEXT NOT NULL, adapter_event_ref TEXT NOT NULL CHECK (length(adapter_event_ref) BETWEEN 1 AND 64), status TEXT NOT NULL CHECK (status IN ('received','accepted','noticed','understood', 'response_committed','acted','rejected','expired')), attention_outcome TEXT CHECK (attention_outcome IN ('not_evaluated','ignored','queued','partially_aware','fully_aware','forced_control')), salience REAL NOT NULL DEFAULT 0, summary TEXT, archive_ref TEXT, received_at INTEGER NOT NULL, occurred_at INTEGER, updated_at INTEGER NOT NULL, archive_disposition TEXT CHECK (archive_disposition IN ('required','excluded')), archive_state TEXT NOT NULL DEFAULT 'none' CHECK (archive_state IN ('none','pending','archived','failed','excluded')), status_reason TEXT, CHECK ( (status IN ('expired','rejected') AND status_reason IS NOT NULL) OR (status NOT IN ('expired','rejected') AND status_reason IS NULL) ), CHECK ( status_reason IS NULL OR (status = 'expired' AND status_reason IN ('buffer_lost','ttl_expired','queue_overflow')) OR (status = 'rejected' AND status_reason IN ('auth_failed','untrusted_source','schema_invalid','rate_limited', 'archive_unavailable','archive_conflict','processing_failed')) ) )",
  ix_events_persona_status:
    'CREATE INDEX ix_events_persona_status ON events (persona_id, status, received_at)',
  ix_events_session: 'CREATE INDEX ix_events_session ON events (session_id, received_at)',
  ix_sessions_persona: 'CREATE INDEX ix_sessions_persona ON sessions (persona_id, opened_at DESC)',
  ix_tasks_persona_state:
    'CREATE INDEX ix_tasks_persona_state ON tasks (persona_id, state, scheduled_at)',
  personas:
    "CREATE TABLE personas ( id TEXT PRIMARY KEY, display_name TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('CREATED','STARTING','RUNNING','SUSPENDED','STOPPING','STOPPED','FAILED')), version INTEGER NOT NULL DEFAULT 0, epoch INTEGER NOT NULL DEFAULT 1, boot_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL )",
  runtime_state:
    'CREATE TABLE runtime_state ( persona_id TEXT PRIMARY KEY REFERENCES personas(id), state TEXT NOT NULL, boot_id TEXT, epoch INTEGER NOT NULL, checkpoint_json TEXT, updated_at INTEGER NOT NULL )',
  schema_migrations:
    'CREATE TABLE schema_migrations ( version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL )',
  sessions:
    'CREATE TABLE sessions ( id TEXT PRIMARY KEY, persona_id TEXT NOT NULL REFERENCES personas(id), adapter_id TEXT NOT NULL, external_id TEXT, opened_at INTEGER NOT NULL, closed_at INTEGER, meta_json TEXT )',
  tasks:
    "CREATE TABLE tasks ( id TEXT PRIMARY KEY, persona_id TEXT NOT NULL REFERENCES personas(id), kind TEXT NOT NULL, channel TEXT NOT NULL CHECK (channel IN ('external','inner','sleep','dream','audit')), state TEXT NOT NULL CHECK (state IN ('queued','running','paused','done','failed','cancelled')), priority INTEGER NOT NULL DEFAULT 0, run_id TEXT, payload_json TEXT, scheduled_at INTEGER, started_at INTEGER, finished_at INTEGER, attempt INTEGER NOT NULL DEFAULT 0 )",
  ux_events_dedupe:
    'CREATE UNIQUE INDEX ux_events_dedupe ON events (persona_id, adapter_id, source, adapter_event_ref)',
  ux_sessions_external:
    'CREATE UNIQUE INDEX ux_sessions_external ON sessions (persona_id, adapter_id, external_id) WHERE external_id IS NOT NULL AND closed_at IS NULL',
  event_notification_sequences:
    'CREATE TABLE event_notification_sequences ( persona_id TEXT PRIMARY KEY REFERENCES personas(id), last_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_sequence >= 0), updated_at INTEGER NOT NULL )',
  event_status_notifications:
    "CREATE TABLE event_status_notifications ( id INTEGER PRIMARY KEY AUTOINCREMENT, persona_id TEXT NOT NULL REFERENCES personas(id), event_id TEXT NOT NULL REFERENCES events(id), sequence INTEGER NOT NULL CHECK (sequence >= 1), status TEXT NOT NULL CHECK (status IN ('received','accepted','noticed','understood', 'response_committed','acted','rejected','expired')), status_reason TEXT, created_at INTEGER NOT NULL, CHECK ( (status IN ('expired','rejected') AND status_reason IS NOT NULL) OR (status NOT IN ('expired','rejected') AND status_reason IS NULL) ) )",
  event_notification_subscribers:
    "CREATE TABLE event_notification_subscribers ( subscriber_id TEXT PRIMARY KEY, state TEXT NOT NULL CHECK (state IN ('active','disabled','deleted')), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, disabled_at INTEGER, disabled_reason TEXT, disconnected_at INTEGER, CHECK (state = 'active' OR disabled_at IS NOT NULL) )",
  event_notification_cursors:
    'CREATE TABLE event_notification_cursors ( subscriber_id TEXT NOT NULL REFERENCES event_notification_subscribers(subscriber_id), persona_id TEXT NOT NULL REFERENCES personas(id), cursor_sequence INTEGER NOT NULL DEFAULT 0 CHECK (cursor_sequence >= 0), needs_resync INTEGER NOT NULL DEFAULT 0 CHECK (needs_resync IN (0, 1)), gap_from INTEGER, gap_through INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY (subscriber_id, persona_id), CHECK (needs_resync = 0 OR (gap_from IS NOT NULL AND gap_through IS NOT NULL)) )',
  event_notification_retention:
    'CREATE TABLE event_notification_retention ( persona_id TEXT PRIMARY KEY REFERENCES personas(id), pruned_through INTEGER NOT NULL DEFAULT 0 CHECK (pruned_through >= 0), updated_at INTEGER NOT NULL )',
  event_notification_attempts:
    "CREATE TABLE event_notification_attempts ( notification_id INTEGER NOT NULL REFERENCES event_status_notifications(id), subscriber_id TEXT NOT NULL REFERENCES event_notification_subscribers(subscriber_id), state TEXT NOT NULL CHECK (state IN ('pending','claimed','delivered','dead_letter')), attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0), lease_owner TEXT, lease_generation INTEGER NOT NULL DEFAULT 0 CHECK (lease_generation >= 0), lease_expires_at INTEGER, next_attempt_at INTEGER, last_error TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (notification_id, subscriber_id) )",
  event_notification_gaps:
    'CREATE TABLE event_notification_gaps ( id INTEGER PRIMARY KEY AUTOINCREMENT, subscriber_id TEXT NOT NULL REFERENCES event_notification_subscribers(subscriber_id), persona_id TEXT NOT NULL REFERENCES personas(id), gap_from INTEGER NOT NULL CHECK (gap_from >= 1), gap_through INTEGER NOT NULL CHECK (gap_through >= gap_from), detected_at INTEGER NOT NULL, resolved_at INTEGER, reason TEXT )',
  event_notification_totals:
    'CREATE TABLE event_notification_totals ( id INTEGER PRIMARY KEY CHECK (id = 1), total_rows INTEGER NOT NULL DEFAULT 0 CHECK (total_rows >= 0) )',
  ux_event_status_notifications_persona_sequence:
    'CREATE UNIQUE INDEX ux_event_status_notifications_persona_sequence ON event_status_notifications (persona_id, sequence)',
  ix_event_status_notifications_created_at:
    'CREATE INDEX ix_event_status_notifications_created_at ON event_status_notifications (created_at)',
  ix_event_status_notifications_event_id:
    'CREATE INDEX ix_event_status_notifications_event_id ON event_status_notifications (event_id)',
  ix_event_notification_attempts_subscriber_state:
    'CREATE INDEX ix_event_notification_attempts_subscriber_state ON event_notification_attempts (subscriber_id, state, notification_id)',
  ix_event_notification_gaps_subscriber:
    'CREATE INDEX ix_event_notification_gaps_subscriber ON event_notification_gaps (subscriber_id, detected_at)',
  event_notification_dispositions:
    "CREATE TABLE event_notification_dispositions ( notification_id INTEGER NOT NULL REFERENCES event_status_notifications(id), subscriber_id TEXT NOT NULL REFERENCES event_notification_subscribers(subscriber_id), persona_id TEXT NOT NULL REFERENCES personas(id), sequence INTEGER NOT NULL CHECK (sequence >= 1), disposition TEXT NOT NULL CHECK (disposition IN ('skipped')), actor TEXT NOT NULL, reason TEXT NOT NULL, disposed_at INTEGER NOT NULL, original_state TEXT NOT NULL CHECK (original_state = 'dead_letter'), operation_id TEXT, PRIMARY KEY (notification_id, subscriber_id) )",
  event_notification_subscriber_audits: `CREATE TABLE "event_notification_subscriber_audits" ( id INTEGER PRIMARY KEY AUTOINCREMENT, subscriber_id TEXT NOT NULL REFERENCES event_notification_subscribers(subscriber_id), persona_id TEXT REFERENCES personas(id), action TEXT NOT NULL CHECK (action IN ('resync','skip','delete','disable','enable')), actor TEXT NOT NULL, reason TEXT NOT NULL, happened_at INTEGER NOT NULL, operation_id TEXT, sequence INTEGER, original_state TEXT, cursor_before INTEGER, cursor_after INTEGER, gap_from INTEGER, gap_through INTEGER, grace_ms INTEGER CHECK (grace_ms IS NULL OR grace_ms >= 0), close_code TEXT, CHECK (action IN ('delete','disable','enable') OR persona_id IS NOT NULL) )`,
  ux_event_notification_dispositions_sequence:
    'CREATE UNIQUE INDEX ux_event_notification_dispositions_sequence ON event_notification_dispositions (subscriber_id, persona_id, sequence)',
  ix_event_notification_dispositions_subscriber:
    'CREATE INDEX ix_event_notification_dispositions_subscriber ON event_notification_dispositions (subscriber_id, disposed_at)',
  ix_event_notification_subscriber_audits_subscriber:
    'CREATE INDEX ix_event_notification_subscriber_audits_subscriber ON event_notification_subscriber_audits (subscriber_id, happened_at)',
} as const satisfies Record<string, string>;

/**
 * Repository set.
 *
 * One factory per table keeps the surface explicit; `createRepositories` is the
 * convenience entry point for callers that need several of them. Repositories
 * never expose the database handle, and every write goes through `withWrite`.
 */

import type { Store } from '../db/store.js';
import { createCheckpointRepository } from './checkpoint.js';
import { createAdapterRegistryRepository } from './adapter-registry.js';
import { createAdapterAuditRepository } from './adapter-audit.js';
import { createEventRepository } from './events.js';
import type { EventNotificationOptions } from './event-status-notifications.js';
export type { EventNotificationOptions } from './event-status-notifications.js';
import { createNotificationRepository } from './notifications.js';
import { createNotificationReadRepository } from './notification-reads.js';
import { createRetentionRepository } from './retention.js';
import { createDispositionRepository } from './dispositions.js';
import { pageEventSnapshot, readEventSnapshot } from './event-snapshot.js';
import { createPersonaRepository } from './personas.js';
import { createRuntimeStateRepository } from './runtime-state.js';
import { createSchemaMigrationsRepository } from './schema-migrations.js';
import { createSessionRepository } from './sessions.js';
import { createTaskRepository } from './tasks.js';

export { createCheckpointRepository } from './checkpoint.js';
export { createAdapterRegistryRepository } from './adapter-registry.js';
export { createAdapterAuditRepository } from './adapter-audit.js';
export type {
  AdapterAuditAction,
  AdapterAuditRecord,
  AdapterAuditRepository,
  InsertAdapterAuditInput,
} from './adapter-audit.js';
export type {
  AdapterRegistryRecord,
  AdapterRegistryRepository,
  AdapterRegistryStatus,
  InsertAdapterRegistryInput,
  RevokeAdapterRegistryInput,
  RotateAdapterRegistryInput,
} from './adapter-registry.js';
export type {
  CheckpointLoadResult,
  CheckpointRepository,
  SaveCheckpointInput,
  StoredCheckpoint,
} from './checkpoint.js';

export { createNotificationRepository } from './notifications.js';
export { createNotificationReadRepository } from './notification-reads.js';
export type {
  DeadLetterEntry,
  ListDlqInput,
  ListDlqResult,
  ListSubscribersInput,
  ListSubscribersResult,
  NotificationReadRepository,
} from './notification-reads.js';
export type {
  AcknowledgeNotificationInput,
  AcknowledgeNotificationResult,
  ClaimNextNotificationInput,
  ClaimNotificationResult,
  FailNotificationAttemptInput,
  FailNotificationAttemptResult,
  NotificationAttemptState,
  NotificationClaim,
  NotificationCursorRow,
  NotificationRepository,
  NotificationRow,
  NotificationSubscriberRow,
  NotificationSubscriberState,
  NotificationSubscriberStateValue,
  NotificationSubscriptionRef,
  RegisterNotificationSubscriberInput,
} from './notifications.js';

export { createRetentionRepository } from './retention.js';
export type {
  CleanupBlockReason,
  CleanupInput,
  CleanupPlan,
  CleanupReport,
  DisableSubscriberInput,
  DisconnectedActiveSubscriber,
  EnableSubscriberInput,
  EnableSubscriberResult,
  RecordSubscriberDisconnectInput,
  RetentionRepository,
} from './retention.js';

export { createDispositionRepository } from './dispositions.js';
export type {
  DeleteSubscriberInput,
  DeleteSubscriberResult,
  DispositionRepository,
  OperationAuthorization,
  ResyncSubscriberInput,
  ResyncSubscriberResult,
  SkipDlqInput,
  SkipDlqResult,
} from './dispositions.js';

export { createPersonaRepository } from './personas.js';
export type {
  CommitPersonaLifecycleInput,
  CommittedPersonaLifecycle,
  InsertPersonaInput,
  PersonaRepository,
  UpdatePersonaStateInput,
} from './personas.js';

export { ACTIVE_SESSION_EXTERNAL_ID_MAX_LENGTH, createSessionRepository } from './sessions.js';
export type {
  CloseSessionInput,
  InsertSessionInput,
  OpenActiveSessionInput,
  OpenActiveSessionResult,
  ScopedSessionId,
  SessionRepository,
} from './sessions.js';

export { createEventRepository } from './events.js';
export { pageEventSnapshot, readEventSnapshot } from './event-snapshot.js';
export type {
  EventSnapshot,
  EventSnapshotLimits,
  EventSnapshotPage,
  EventSnapshotPersona,
  EventSnapshotRow,
  EventSnapshotScope,
  PageEventSnapshotInput,
  ReadEventSnapshotInput,
} from './event-snapshot.js';
export type {
  CommitP1EventInput,
  EventRepository,
  ExpireActiveEventInput,
  RejectActiveEventInput,
  P1CommitOutcome,
  ScopedEventId,
} from './events.js';

export { createTaskRepository } from './tasks.js';
export type {
  ClaimNextTaskInput,
  CompleteTaskInput,
  FailExhaustedTaskInput,
  FailTaskInput,
  InsertQueuedTaskInput,
  ListTaskPageInput,
  NextDueTaskQuery,
  RecoverRunningTaskInput,
  ScopedTaskId,
  SetTaskStateInput,
  TaskAttemptFilter,
  TaskPayloadRefs,
  TaskRepository,
} from './tasks.js';

export { createRuntimeStateRepository } from './runtime-state.js';
export type { RuntimeStateRepository, UpsertRuntimeStateInput } from './runtime-state.js';

export { createSchemaMigrationsRepository } from './schema-migrations.js';
export type { SchemaMigrationsRepository } from './schema-migrations.js';

export { DEFAULT_LIST_LIMIT, JSON_SCHEMA_IDS, MAX_LIST_LIMIT } from './shared.js';

export function createRepositories(
  store: Store,
  eventNotificationOptions: EventNotificationOptions = {},
) {
  return {
    adapterRegistry: createAdapterRegistryRepository(store),
    adapterAudits: createAdapterAuditRepository(store),
    personas: createPersonaRepository(store),
    sessions: createSessionRepository(store),
    events: createEventRepository(store, eventNotificationOptions),
    eventSnapshot: { read: readEventSnapshot, page: pageEventSnapshot },
    notifications: createNotificationRepository(store),
    notificationReads: createNotificationReadRepository(store),
    retention: createRetentionRepository(store),
    dispositions: createDispositionRepository(store),
    tasks: createTaskRepository(store),
    runtimeState: createRuntimeStateRepository(store),
    checkpoints: createCheckpointRepository(store),
    schemaMigrations: createSchemaMigrationsRepository(store),
  };
}

export type Repositories = ReturnType<typeof createRepositories>;

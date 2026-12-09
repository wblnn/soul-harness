/**
 * Runtime assembly.
 *
 * RECOVERING creates the persona lifecycle, normalizes crashed personas, and
 * runs `recoverRuntime`. READY creates the in-process ingress and the
 * scheduler. Both phases reuse the daemon's store, clock, logger, and frozen
 * policy.
 *
 * No transport, no handler map retained by the daemon, no SQL, and no
 * test-only budget parameters. `maxScanQueries` and `maxProbeQueries` are
 * intentionally absent: recovery keeps the runtime defaults. The scheduler
 * handler map is an empty map created here and not stored.
 */

import type { Store } from '@soul-harness/persistence';
import {
  createNotificationConsumerRouter,
  createNotificationManagementReads,
  createNotificationDispatcher,
  createNotificationOperations,
  createNotificationSubscriberLifecycle,
  createRuntimeSnapshotService,
  createPersonaLifecycle,
  createProjectionConsumer,
  createRetentionCoordinator,
  createScheduler,
  createStimulusIngress,
  recoverRuntime,
  type NotificationConsumer,
  type NotificationConsumerRouter,
  type NotificationManagementReads,
  type NotificationDispatcher,
  type NotificationOperations,
  type NotificationSubscriberLifecycle,
  type PersonaLifecycle,
  type PersonaLifecycleOptions,
  type ProjectionConsumer,
  type RecoveryReport,
  type RetentionCoordinator,
  type RuntimeLogFields,
  type RuntimeLogger,
  type RuntimeSnapshotService,
  type StimulusIngress,
  type TaskHandler,
  type TaskScheduler,
} from '@soul-harness/runtime';

import type { EventSnapshotLimits } from '@soul-harness/persistence';

import type { DaemonConfig } from './config.js';
import type { WsV2Config } from './api/ws-v2.js';
import type { Logger } from './logger.js';

export function adaptRuntimeLogger(logger: Logger): RuntimeLogger {
  const forward =
    (level: 'debug' | 'info' | 'warn' | 'error') =>
    (event: string, fields?: RuntimeLogFields): void => {
      logger[level](event, fields);
    };

  return {
    debug: forward('debug'),
    info: forward('info'),
    warn: forward('warn'),
    error: forward('error'),
  };
}

/**
 * Same adapter, except Runtime's own `recovery_incomplete` warning is dropped.
 * The daemon emits that event only when it has decided the boot result is
 * `recovery_incomplete`. A stop during the scan must not be logged as one.
 */
export function adaptRecoveryLogger(logger: Logger): RuntimeLogger {
  const adapted = adaptRuntimeLogger(logger);
  return {
    debug: adapted.debug,
    info: adapted.info,
    error: adapted.error,
    warn: (event, fields) => {
      if (event === 'recovery_incomplete') {
        return;
      }
      adapted.warn(event, fields);
    },
  };
}

/** Daemon clocks return `Date`. Runtime clocks return unix milliseconds. */
export function toRuntimeNow(clock: () => Date): () => number {
  return () => clock().getTime();
}

/**
 * The lock token is passed through unchanged. `createPersonaLifecycle` rejects
 * it via `isBootId` when it does not match; this cast does not mint a new id.
 */
function bootIdFromLock(token: string): PersonaLifecycleOptions['bootId'] {
  return token as PersonaLifecycleOptions['bootId'];
}

export interface PersonaRecoveryOutcome {
  readonly lifecycle: PersonaLifecycle;
  readonly normalized: number;
}

export async function runPersonaRecovery(input: {
  readonly store: Store;
  readonly logger: RuntimeLogger;
  readonly bootId: string;
  readonly now: () => number;
}): Promise<PersonaRecoveryOutcome> {
  const lifecycle = createPersonaLifecycle({
    store: input.store,
    logger: input.logger,
    bootId: bootIdFromLock(input.bootId),
    now: input.now,
  });
  const changed = await lifecycle.normalizeCrashedPersonas();
  return { lifecycle, normalized: changed.length };
}

export function runRuntimeRecovery(input: {
  readonly store: Store;
  readonly logger: RuntimeLogger;
  /** The same frozen object E1 built for both Recovery and the Scheduler. */
  readonly policy: DaemonConfig['policy'];
  readonly now: () => number;
  readonly recovery: DaemonConfig['recovery'];
  readonly signal: AbortSignal;
}): Promise<RecoveryReport> {
  return recoverRuntime({
    store: input.store,
    logger: input.logger,
    policy: input.policy,
    now: input.now,
    batchSize: input.recovery.batchSize,
    maxRowsPerRun: input.recovery.maxRowsPerRun,
    maxPersonasPerRun: input.recovery.maxPersonasPerRun,
    signal: input.signal,
  });
}

/** In-process ingress. No transport, no adapter registry, no external entry. */
export function createDaemonIngress(input: {
  readonly store: Store;
  readonly logger: RuntimeLogger;
  readonly now: () => number;
  readonly ingress: DaemonConfig['ingress'];
}): StimulusIngress {
  return createStimulusIngress({
    store: input.store,
    logger: input.logger,
    now: input.now,
    config: input.ingress,
  });
}

/**
 * Scheduler over the same store and the same frozen policy Recovery used.
 * The handler map is empty and is not retained. Running does not dispatch.
 */
export function createDaemonScheduler(input: {
  readonly store: Store;
  readonly logger: RuntimeLogger;
  /** The same object passed to `recoverRuntime`. Not a copy. */
  readonly policy: DaemonConfig['policy'];
  readonly now: () => number;
  readonly scheduler: DaemonConfig['scheduler'];
}): TaskScheduler {
  return createScheduler({
    store: input.store,
    logger: input.logger,
    policy: input.policy,
    handlers: new Map<string, TaskHandler>(),
    now: input.now,
    config: input.scheduler,
  });
}

export interface DaemonNotificationComponents {
  readonly dispatcher: NotificationDispatcher;
  readonly retention: RetentionCoordinator;
  readonly operations: NotificationOperations;
  readonly projection: ProjectionConsumer;
  readonly router: NotificationConsumerRouter;
  readonly lifecycle: NotificationSubscriberLifecycle;
  readonly snapshotService: RuntimeSnapshotService;
  readonly v2Config: WsV2Config;
  readonly reads: NotificationManagementReads;
}

/** Owner defaults from P2-WSV2-PLAN §10.1. Configurable; not schema. */
export const DEFAULT_V2_SNAPSHOT_LIMITS: EventSnapshotLimits = Object.freeze({
  terminalMaxAgeMs: 86_400_000,
  terminalMaxItemsPerPersona: 100,
  pageSize: 50,
  maxItemsPerSnapshot: 5_000,
  maxBytesPerSnapshot: 4 * 1024 * 1024,
});

export const DEFAULT_V2_DISCONNECT_GRACE_MS = 30_000;
export const DEFAULT_V2_MEMBERSHIP_SWEEP_MS = 60_000;
export const DEFAULT_V2_PENDING_PUSH = Object.freeze({
  maxPendingPushMessages: 32,
  maxPendingPushBytes: 524_288,
});

/**
 * E4b assembles the notification subsystem and the per-subscriber router used
 * by WS v2. Claims route through the router; an unregistered subscriber fails
 * the attempt instead of being ACKed.
 */
export function createDaemonNotifications(input: {
  readonly store: Store;
  readonly logger: RuntimeLogger;
  readonly now: () => number;
  readonly notifications: DaemonConfig['notifications'];
  /** Test seam / future E6b wiring. Defaults to an explicit failure consumer. */
  readonly consumer?: NotificationConsumer;
}): DaemonNotificationComponents {
  const router = createNotificationConsumerRouter();
  const lifecycle = createNotificationSubscriberLifecycle({
    store: input.store,
    now: input.now,
  });
  const consumer = input.consumer ?? router.consumer;
  return {
    dispatcher: createNotificationDispatcher({
      store: input.store,
      logger: input.logger,
      consumer,
      now: input.now,
      config: input.notifications.dispatcher,
    }),
    retention: createRetentionCoordinator({
      store: input.store,
      logger: input.logger,
      now: input.now,
      config: input.notifications.retention,
    }),
    operations: createNotificationOperations(input.store),
    projection: createProjectionConsumer({
      config: input.notifications.projection,
    }),
    router,
    lifecycle,
    reads: createNotificationManagementReads({ store: input.store }),
    snapshotService: createRuntimeSnapshotService({ store: input.store }),
    v2Config: Object.freeze({
      snapshotLimits: DEFAULT_V2_SNAPSHOT_LIMITS,
      disconnectGraceMs: DEFAULT_V2_DISCONNECT_GRACE_MS,
      membershipSweepMs: DEFAULT_V2_MEMBERSHIP_SWEEP_MS,
      projection: input.notifications.projection,
      ...DEFAULT_V2_PENDING_PUSH,
    }),
  };
}

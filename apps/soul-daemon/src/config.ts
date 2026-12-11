/**
 * Daemon configuration.
 *
 * Rules (PLAN §5, RUNTIME-LIFECYCLE §2 step 1, SH-008E §9):
 *   - every critical value is explicit; a missing data directory fails the boot
 *     instead of silently falling back to a temp directory
 *   - validation happens once, up front; the daemon receives a frozen config and
 *     never re-reads `process.env`
 *   - the config carries no secrets today, and any future secret must stay out of
 *     the structured log (see `logger.ts` redaction)
 *   - errors name the variable and its allowed range, never the value that was supplied
 */

import { resolve } from 'node:path';

import { DaemonError } from './errors.js';

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export const CONFIG_ENV_VARS = {
  dataDir: 'SOUL_DATA_DIR',
  logLevel: 'SOUL_LOG_LEVEL',
  shutdownTimeoutMs: 'SOUL_SHUTDOWN_TIMEOUT_MS',
  taskMaxAttempts: 'SOUL_TASK_MAX_ATTEMPTS',
  taskRetryBackoffMs: 'SOUL_TASK_RETRY_BACKOFF_MS',
  recoveryBatchSize: 'SOUL_RECOVERY_BATCH_SIZE',
  recoveryMaxRows: 'SOUL_RECOVERY_MAX_ROWS',
  recoveryMaxPersonas: 'SOUL_RECOVERY_MAX_PERSONAS',
  schedulerMaxTotal: 'SOUL_SCHEDULER_MAX_TOTAL',
  schedulerPerUnit: 'SOUL_SCHEDULER_PER_UNIT',
  ingressQueueCapacity: 'SOUL_INGRESS_QUEUE_CAPACITY',
  ingressBufferTtlMs: 'SOUL_INGRESS_BUFFER_TTL_MS',
  ingressPersonaCapacity: 'SOUL_INGRESS_PERSONA_CAPACITY',
  notificationLeaseMs: 'SOUL_NOTIFICATION_LEASE_MS',
  notificationMaxAttempts: 'SOUL_NOTIFICATION_MAX_ATTEMPTS',
  notificationRetryBaseMs: 'SOUL_NOTIFICATION_RETRY_BASE_MS',
  notificationRetryMaxMs: 'SOUL_NOTIFICATION_RETRY_MAX_MS',
  notificationPollMs: 'SOUL_NOTIFICATION_POLL_MS',
  notificationTtlMs: 'SOUL_NOTIFICATION_TTL_MS',
  notificationRetentionMaxRows: 'SOUL_NOTIFICATION_RETENTION_MAX_ROWS',
  notificationRetentionPollMs: 'SOUL_NOTIFICATION_RETENTION_POLL_MS',
  notificationCapacityRows: 'SOUL_NOTIFICATION_CAPACITY_ROWS',
  notificationCapacityWarnPercent: 'SOUL_NOTIFICATION_CAPACITY_WARN_PERCENT',
  notificationCapacityCriticalPercent: 'SOUL_NOTIFICATION_CAPACITY_CRITICAL_PERCENT',
  notificationCapacityPollMs: 'SOUL_NOTIFICATION_CAPACITY_POLL_MS',
  notificationProjectionMaxPending: 'SOUL_NOTIFICATION_PROJECTION_MAX_PENDING',
  notificationProjectionMaxReorder: 'SOUL_NOTIFICATION_PROJECTION_MAX_REORDER',
  notificationV2TerminalMaxAgeMs: 'SOUL_NOTIFICATION_V2_TERMINAL_MAX_AGE_MS',
  notificationV2TerminalMaxItems: 'SOUL_NOTIFICATION_V2_TERMINAL_MAX_ITEMS_PER_PERSONA',
  notificationV2PageSize: 'SOUL_NOTIFICATION_V2_PAGE_SIZE',
  notificationV2MaxItems: 'SOUL_NOTIFICATION_V2_MAX_ITEMS_PER_SNAPSHOT',
  notificationV2MaxBytes: 'SOUL_NOTIFICATION_V2_MAX_BYTES_PER_SNAPSHOT',
  notificationV2PendingMessages: 'SOUL_NOTIFICATION_V2_MAX_PENDING_PUSH_MESSAGES',
  notificationV2PendingBytes: 'SOUL_NOTIFICATION_V2_MAX_PENDING_PUSH_BYTES',
  notificationV2DisconnectGraceMs: 'SOUL_NOTIFICATION_V2_DISCONNECT_GRACE_MS',
  notificationV2MembershipSweepMs: 'SOUL_NOTIFICATION_V2_MEMBERSHIP_SWEEP_MS',
  adapterRotationOverlapMs: 'SOUL_ADAPTER_ROTATION_OVERLAP_MS',
  adapterStimulusRatePerSecond: 'SOUL_ADAPTER_STIMULUS_RATE_PER_SECOND',
  adapterStimulusRateBurst: 'SOUL_ADAPTER_STIMULUS_RATE_BURST',
} as const;

export const CONFIG_LIMITS = {
  shutdownTimeoutMs: { min: 100, max: 600_000, fallback: 10_000 },
  taskMaxAttempts: { min: 1, max: 100 },
  taskRetryBackoffMs: { min: 0, max: 86_400_000 },
  recoveryBatchSize: { min: 1, max: 500, fallback: 200 },
  recoveryMaxRows: { min: 1, max: 1_000_000, fallback: 10_000 },
  recoveryMaxPersonas: { min: 1, max: 10_000, fallback: 200 },
  schedulerMaxTotal: { min: 1, max: 1_024, fallback: 8 },
  schedulerPerUnit: { min: 1, max: 64, fallback: 1 },
  ingressQueueCapacity: { min: 1, max: 1_000_000, fallback: 256 },
  ingressBufferTtlMs: { min: 1, max: 86_400_000, fallback: 300_000 },
  ingressPersonaCapacity: { min: 1, max: 1_024, fallback: 8 },
  notificationLeaseMs: { min: 100, max: 600_000, fallback: 30_000 },
  notificationMaxAttempts: { min: 1, max: 100, fallback: 5 },
  notificationRetryBaseMs: { min: 0, max: 86_400_000, fallback: 1_000 },
  notificationRetryMaxMs: { min: 0, max: 86_400_000, fallback: 60_000 },
  notificationPollMs: { min: 10, max: 60_000, fallback: 250 },
  notificationTtlMs: { min: 1_000, max: 2_147_483_647, fallback: 604_800_000 },
  notificationRetentionMaxRows: { min: 1, max: 100_000, fallback: 500 },
  notificationRetentionPollMs: { min: 1_000, max: 86_400_000, fallback: 60_000 },
  notificationCapacityRows: { min: 1, max: 10_000_000, fallback: 1_000_000 },
  notificationCapacityWarnPercent: { min: 1, max: 100, fallback: 70 },
  notificationCapacityCriticalPercent: { min: 1, max: 100, fallback: 85 },
  notificationCapacityPollMs: { min: 10, max: 600_000, fallback: 60_000 },
  notificationProjectionMaxPending: { min: 1, max: 100_000, fallback: 256 },
  notificationProjectionMaxReorder: { min: 0, max: 100_000, fallback: 32 },
  notificationV2TerminalMaxAgeMs: { min: 1, max: 2_147_483_647, fallback: 86_400_000 },
  notificationV2TerminalMaxItems: { min: 1, max: 1_000_000, fallback: 100 },
  notificationV2PageSize: { min: 1, max: 500, fallback: 50 },
  notificationV2MaxItems: { min: 1, max: 1_000_000, fallback: 5_000 },
  notificationV2MaxBytes: { min: 1, max: 67_108_864, fallback: 4_194_304 },
  notificationV2PendingMessages: { min: 1, max: 64, fallback: 32 },
  notificationV2PendingBytes: { min: 1, max: 1_048_576, fallback: 524_288 },
  notificationV2DisconnectGraceMs: { min: 1, max: 600_000, fallback: 30_000 },
  notificationV2MembershipSweepMs: { min: 100, max: 86_400_000, fallback: 60_000 },
  adapterRotationOverlapMs: { min: 0, max: 86_400_000, fallback: 86_400_000 },
  adapterStimulusRatePerSecond: { min: 1, max: 1_000, fallback: 10 },
  adapterStimulusRateBurst: { min: 1, max: 1_000, fallback: 20 },
} as const;

/**
 * The two fields Runtime's `RecoveryPolicy` and `SchedulerPolicy` both require.
 *
 * Checked against the exports on `d6048ba`: both interfaces are exactly
 * `{ maxAttempts, retryBackoffMs }`, and both factories only read those fields
 * before copying them. One frozen object of this shape can be passed to both.
 * This package does not import `@soul-harness/runtime`.
 */
export interface TaskPolicy {
  readonly maxAttempts: number;
  readonly retryBackoffMs: number;
}

export interface RecoveryConfig {
  readonly batchSize: number;
  readonly maxRowsPerRun: number;
  readonly maxPersonasPerRun: number;
}

export interface SchedulerConfig {
  readonly maxConcurrentTotal: number;
  readonly perPersonaChannelConcurrency: number;
}

export interface IngressConfig {
  readonly queueCapacity: number;
  readonly bufferTtlMs: number;
  readonly personaAdmissionCapacity: number;
}

export interface NotificationDispatcherConfig {
  readonly leaseMs: number;
  readonly maxAttempts: number;
  readonly retryBaseMs: number;
  readonly retryMaxMs: number;
  readonly pollIntervalMs: number;
}

export interface NotificationRetentionConfig {
  readonly ttlMs: number;
  readonly maxRows: number;
  readonly pollIntervalMs: number;
}

export interface NotificationProjectionConfig {
  readonly maxPendingPerPersona: number;
  readonly maxReorderPerPersona: number;
}

export interface AdapterConfig {
  /** Maximum time an old capability stays valid after rotation. */
  readonly rotationOverlapMs: number;
  /** Per-capability stimulus refill rate. */
  readonly stimulusRatePerSecond: number;
  /** Per-capability stimulus burst capacity. */
  readonly stimulusRateBurst: number;
}

export interface NotificationV2Config {
  readonly terminalMaxAgeMs: number;
  readonly terminalMaxItemsPerPersona: number;
  readonly pageSize: number;
  readonly maxItemsPerSnapshot: number;
  readonly maxBytesPerSnapshot: number;
  readonly maxPendingPushMessages: number;
  readonly maxPendingPushBytes: number;
  readonly disconnectGraceMs: number;
  readonly membershipSweepMs: number;
}

export interface NotificationConfig {
  readonly dispatcher: NotificationDispatcherConfig;
  readonly retention: NotificationRetentionConfig;
  readonly projection: NotificationProjectionConfig;
  readonly v2: NotificationV2Config;
  readonly capacityRows: number;
  readonly capacityWarnPercent: number;
  readonly capacityCriticalPercent: number;
  readonly capacityPollMs: number;
}

export interface DaemonConfig {
  /** Absolute path of the data directory; the instance lock is scoped to it. */
  readonly dataDir: string;
  readonly logLevel: LogLevel;
  /**
   * Parsed and stored only. E1 does not give this a shutdown meaning: it must
   * not abort `scheduler.stop()` or close the Store early.
   */
  readonly shutdownTimeoutMs: number;
  readonly policy: TaskPolicy;
  readonly recovery: RecoveryConfig;
  readonly scheduler: SchedulerConfig;
  readonly ingress: IngressConfig;
  readonly notifications: NotificationConfig;
  readonly adapters: AdapterConfig;
}

interface IntBound {
  readonly min: number;
  readonly max: number;
}

function readRaw(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function invalidInt(name: string, bound: IntBound): never {
  throw new DaemonError(
    'config_invalid',
    `${name} must be a safe integer between ${bound.min} and ${bound.max}`,
    { details: { variable: name, min: bound.min, max: bound.max } },
  );
}

function missingInt(name: string, bound: IntBound): never {
  throw new DaemonError('config_missing', `${name} is required`, {
    details: { variable: name, min: bound.min, max: bound.max },
  });
}

/** Digits only, so decimals, exponents and signs cannot pass as integers. */
function parseBoundedInt(raw: string, name: string, bound: IntBound): number {
  if (!/^\d+$/.test(raw)) {
    return invalidInt(name, bound);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < bound.min || parsed > bound.max) {
    return invalidInt(name, bound);
  }
  return parsed;
}

function readRequiredInt(env: NodeJS.ProcessEnv, name: string, bound: IntBound): number {
  const raw = readRaw(env, name);
  if (raw === undefined) {
    return missingInt(name, bound);
  }
  return parseBoundedInt(raw, name, bound);
}

function readOptionalInt(
  env: NodeJS.ProcessEnv,
  name: string,
  bound: IntBound & { readonly fallback: number },
): number {
  const raw = readRaw(env, name);
  if (raw === undefined) {
    return bound.fallback;
  }
  return parseBoundedInt(raw, name, bound);
}

/**
 * Legacy parser for `SOUL_SHUTDOWN_TIMEOUT_MS` only.
 * `Number()` plus `Number.isInteger()` keeps values such as `2500.0`, `2.5e3`
 * and `+2500`. The nine newer variables stay on `parseBoundedInt`.
 */
function readShutdownTimeout(env: NodeJS.ProcessEnv): number {
  const name = CONFIG_ENV_VARS.shutdownTimeoutMs;
  const bound = CONFIG_LIMITS.shutdownTimeoutMs;
  const raw = readRaw(env, name);
  if (raw === undefined) {
    return bound.fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < bound.min || parsed > bound.max) {
    throw new DaemonError(
      'config_invalid',
      `${name} must be an integer between ${bound.min} and ${bound.max}`,
      { details: { variable: name, min: bound.min, max: bound.max } },
    );
  }
  return parsed;
}

/** Parses and validates the daemon configuration from the environment. */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): DaemonConfig {
  const rawDataDir = readRaw(env, CONFIG_ENV_VARS.dataDir);
  if (rawDataDir === undefined) {
    throw new DaemonError(
      'config_missing',
      `${CONFIG_ENV_VARS.dataDir} is required; the daemon never falls back to a temp directory`,
      { details: { variable: CONFIG_ENV_VARS.dataDir } },
    );
  }

  const dataDir = resolve(cwd, rawDataDir);

  const rawLogLevel = readRaw(env, CONFIG_ENV_VARS.logLevel);
  const logLevel: LogLevel = rawLogLevel === undefined ? 'info' : (rawLogLevel as LogLevel);
  if (rawLogLevel !== undefined && !LOG_LEVELS.includes(logLevel)) {
    throw new DaemonError(
      'config_invalid',
      `${CONFIG_ENV_VARS.logLevel} must be one of the documented levels`,
      {
        details: { variable: CONFIG_ENV_VARS.logLevel },
      },
    );
  }

  const shutdownTimeoutMs = readShutdownTimeout(env);

  const policy: TaskPolicy = Object.freeze({
    maxAttempts: readRequiredInt(
      env,
      CONFIG_ENV_VARS.taskMaxAttempts,
      CONFIG_LIMITS.taskMaxAttempts,
    ),
    retryBackoffMs: readRequiredInt(
      env,
      CONFIG_ENV_VARS.taskRetryBackoffMs,
      CONFIG_LIMITS.taskRetryBackoffMs,
    ),
  });

  const recovery: RecoveryConfig = Object.freeze({
    batchSize: readOptionalInt(
      env,
      CONFIG_ENV_VARS.recoveryBatchSize,
      CONFIG_LIMITS.recoveryBatchSize,
    ),
    maxRowsPerRun: readOptionalInt(
      env,
      CONFIG_ENV_VARS.recoveryMaxRows,
      CONFIG_LIMITS.recoveryMaxRows,
    ),
    maxPersonasPerRun: readOptionalInt(
      env,
      CONFIG_ENV_VARS.recoveryMaxPersonas,
      CONFIG_LIMITS.recoveryMaxPersonas,
    ),
  });

  const scheduler: SchedulerConfig = Object.freeze({
    maxConcurrentTotal: readOptionalInt(
      env,
      CONFIG_ENV_VARS.schedulerMaxTotal,
      CONFIG_LIMITS.schedulerMaxTotal,
    ),
    perPersonaChannelConcurrency: readOptionalInt(
      env,
      CONFIG_ENV_VARS.schedulerPerUnit,
      CONFIG_LIMITS.schedulerPerUnit,
    ),
  });

  const adapters: AdapterConfig = Object.freeze({
    rotationOverlapMs: readOptionalInt(
      env,
      CONFIG_ENV_VARS.adapterRotationOverlapMs,
      CONFIG_LIMITS.adapterRotationOverlapMs,
    ),
    stimulusRatePerSecond: readOptionalInt(
      env,
      CONFIG_ENV_VARS.adapterStimulusRatePerSecond,
      CONFIG_LIMITS.adapterStimulusRatePerSecond,
    ),
    stimulusRateBurst: readOptionalInt(
      env,
      CONFIG_ENV_VARS.adapterStimulusRateBurst,
      CONFIG_LIMITS.adapterStimulusRateBurst,
    ),
  });

  const ingress: IngressConfig = Object.freeze({
    queueCapacity: readOptionalInt(
      env,
      CONFIG_ENV_VARS.ingressQueueCapacity,
      CONFIG_LIMITS.ingressQueueCapacity,
    ),
    bufferTtlMs: readOptionalInt(
      env,
      CONFIG_ENV_VARS.ingressBufferTtlMs,
      CONFIG_LIMITS.ingressBufferTtlMs,
    ),
    personaAdmissionCapacity: readOptionalInt(
      env,
      CONFIG_ENV_VARS.ingressPersonaCapacity,
      CONFIG_LIMITS.ingressPersonaCapacity,
    ),
  });

  const notifications: NotificationConfig = Object.freeze({
    dispatcher: Object.freeze({
      leaseMs: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationLeaseMs,
        CONFIG_LIMITS.notificationLeaseMs,
      ),
      maxAttempts: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationMaxAttempts,
        CONFIG_LIMITS.notificationMaxAttempts,
      ),
      retryBaseMs: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationRetryBaseMs,
        CONFIG_LIMITS.notificationRetryBaseMs,
      ),
      retryMaxMs: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationRetryMaxMs,
        CONFIG_LIMITS.notificationRetryMaxMs,
      ),
      pollIntervalMs: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationPollMs,
        CONFIG_LIMITS.notificationPollMs,
      ),
    }),
    retention: Object.freeze({
      ttlMs: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationTtlMs,
        CONFIG_LIMITS.notificationTtlMs,
      ),
      maxRows: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationRetentionMaxRows,
        CONFIG_LIMITS.notificationRetentionMaxRows,
      ),
      pollIntervalMs: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationRetentionPollMs,
        CONFIG_LIMITS.notificationRetentionPollMs,
      ),
    }),
    projection: Object.freeze({
      maxPendingPerPersona: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationProjectionMaxPending,
        CONFIG_LIMITS.notificationProjectionMaxPending,
      ),
      maxReorderPerPersona: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationProjectionMaxReorder,
        CONFIG_LIMITS.notificationProjectionMaxReorder,
      ),
    }),
    v2: Object.freeze({
      terminalMaxAgeMs: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationV2TerminalMaxAgeMs,
        CONFIG_LIMITS.notificationV2TerminalMaxAgeMs,
      ),
      terminalMaxItemsPerPersona: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationV2TerminalMaxItems,
        CONFIG_LIMITS.notificationV2TerminalMaxItems,
      ),
      pageSize: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationV2PageSize,
        CONFIG_LIMITS.notificationV2PageSize,
      ),
      maxItemsPerSnapshot: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationV2MaxItems,
        CONFIG_LIMITS.notificationV2MaxItems,
      ),
      maxBytesPerSnapshot: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationV2MaxBytes,
        CONFIG_LIMITS.notificationV2MaxBytes,
      ),
      maxPendingPushMessages: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationV2PendingMessages,
        CONFIG_LIMITS.notificationV2PendingMessages,
      ),
      maxPendingPushBytes: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationV2PendingBytes,
        CONFIG_LIMITS.notificationV2PendingBytes,
      ),
      disconnectGraceMs: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationV2DisconnectGraceMs,
        CONFIG_LIMITS.notificationV2DisconnectGraceMs,
      ),
      membershipSweepMs: readOptionalInt(
        env,
        CONFIG_ENV_VARS.notificationV2MembershipSweepMs,
        CONFIG_LIMITS.notificationV2MembershipSweepMs,
      ),
    }),
    capacityRows: readOptionalInt(
      env,
      CONFIG_ENV_VARS.notificationCapacityRows,
      CONFIG_LIMITS.notificationCapacityRows,
    ),
    capacityWarnPercent: readOptionalInt(
      env,
      CONFIG_ENV_VARS.notificationCapacityWarnPercent,
      CONFIG_LIMITS.notificationCapacityWarnPercent,
    ),
    capacityCriticalPercent: readOptionalInt(
      env,
      CONFIG_ENV_VARS.notificationCapacityCriticalPercent,
      CONFIG_LIMITS.notificationCapacityCriticalPercent,
    ),
    capacityPollMs: readOptionalInt(
      env,
      CONFIG_ENV_VARS.notificationCapacityPollMs,
      CONFIG_LIMITS.notificationCapacityPollMs,
    ),
  });
  if (notifications.capacityCriticalPercent <= notifications.capacityWarnPercent) {
    throw new DaemonError(
      'config_invalid',
      `${CONFIG_ENV_VARS.notificationCapacityCriticalPercent} must be greater than ${CONFIG_ENV_VARS.notificationCapacityWarnPercent}`,
      { details: { variable: CONFIG_ENV_VARS.notificationCapacityCriticalPercent } },
    );
  }
  if (notifications.dispatcher.retryMaxMs < notifications.dispatcher.retryBaseMs) {
    throw new DaemonError(
      'config_invalid',
      `${CONFIG_ENV_VARS.notificationRetryMaxMs} must be greater than or equal to ${CONFIG_ENV_VARS.notificationRetryBaseMs}`,
      { details: { variable: CONFIG_ENV_VARS.notificationRetryMaxMs } },
    );
  }
  if (notifications.v2.maxPendingPushMessages > 64) {
    throw new DaemonError(
      'config_invalid',
      `${CONFIG_ENV_VARS.notificationV2PendingMessages} must not exceed the 64-message connection budget`,
      { details: { variable: CONFIG_ENV_VARS.notificationV2PendingMessages } },
    );
  }
  if (notifications.v2.maxPendingPushBytes > 1024 * 1024) {
    throw new DaemonError(
      'config_invalid',
      `${CONFIG_ENV_VARS.notificationV2PendingBytes} must not exceed the 1 MiB connection budget`,
      { details: { variable: CONFIG_ENV_VARS.notificationV2PendingBytes } },
    );
  }

  return Object.freeze({
    dataDir,
    logLevel,
    shutdownTimeoutMs,
    policy,
    recovery,
    scheduler,
    ingress,
    notifications,
    adapters,
  });
}

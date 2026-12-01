/**
 * Retention coordinator (E3). It schedules bounded cleanup batches over all
 * Personas that still have notification rows. Persistence owns every atomic
 * boundary; this module only supplies time, batching and observability.
 */

import type { PersonaId } from '@soul-harness/contracts';
import {
  createRepositories,
  isPersistenceError,
  type CleanupReport,
  type Store,
} from '@soul-harness/persistence';

import { readClock } from '../clock.js';
import { RuntimeError } from '../errors.js';
import type { RuntimeLogger } from '../persona/lifecycle.js';

export type RetentionCoordinatorState = 'created' | 'running' | 'stopping' | 'stopped';

export interface RetentionCoordinatorTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface RetentionCoordinatorConfig {
  readonly ttlMs: number;
  readonly maxRows: number;
  readonly pollIntervalMs: number;
}

export interface RetentionCoordinatorOptions {
  readonly store: Store;
  readonly logger: RuntimeLogger;
  readonly config: RetentionCoordinatorConfig;
  readonly now?: () => number;
  readonly timers?: RetentionCoordinatorTimers;
}

export interface RetentionRunReport {
  readonly personasVisited: number;
  readonly deleted: number;
  readonly gapsMarked: number;
  readonly advancedPersonas: number;
  readonly reports: readonly CleanupReport[];
}

export interface RetentionCoordinatorStats {
  readonly state: RetentionCoordinatorState;
  readonly lastRun: RetentionRunReport | null;
}

export interface RetentionCoordinator {
  readonly state: RetentionCoordinatorState;
  start(): void;
  runOnce(): RetentionRunReport;
  stop(): void;
  stats(): RetentionCoordinatorStats;
}

function invalid(field: string, rule: string): never {
  throw new RuntimeError('invalid_argument', `${field} ${rule}`, { details: { field } });
}

function positiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    invalid(field, 'must be a positive safe integer');
  }
  return value;
}

function resolveConfig(input: RetentionCoordinatorConfig): RetentionCoordinatorConfig {
  if (input === null || typeof input !== 'object') {
    invalid('config', 'is required');
  }
  const ttlMs = positiveInt(input.ttlMs, 'config.ttlMs');
  const maxRows = positiveInt(input.maxRows, 'config.maxRows');
  const pollIntervalMs = positiveInt(input.pollIntervalMs, 'config.pollIntervalMs');
  if (pollIntervalMs > 2_147_483_647) {
    invalid('config.pollIntervalMs', 'must be <= 2147483647');
  }
  return { ttlMs, maxRows, pollIntervalMs };
}

function resolveTimers(input: RetentionCoordinatorTimers | undefined): RetentionCoordinatorTimers {
  if (input === undefined) {
    return {
      setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
  }
  if (typeof input.setTimeout !== 'function' || typeof input.clearTimeout !== 'function') {
    invalid('timers', 'must provide setTimeout and clearTimeout');
  }
  return input;
}

function errorCode(error: unknown): string {
  if (isPersistenceError(error)) {
    return error.code;
  }
  if (error instanceof Error && error.name.length > 0) {
    return error.name.slice(0, 64);
  }
  return 'retention_error';
}

function emptyReport(): RetentionRunReport {
  return { personasVisited: 0, deleted: 0, gapsMarked: 0, advancedPersonas: 0, reports: [] };
}

export function createRetentionCoordinator(
  options: RetentionCoordinatorOptions,
): RetentionCoordinator {
  if (options === null || typeof options !== 'object') {
    invalid('options', 'are required');
  }
  if (typeof options.logger !== 'object' || options.logger === null) {
    invalid('logger', 'is required');
  }
  const config = resolveConfig(options.config);
  const timers = resolveTimers(options.timers);
  const now = options.now ?? (() => Date.now());
  const retention = createRepositories(options.store).retention;

  let state: RetentionCoordinatorState = 'created';
  let timer: unknown = null;
  let lastRun: RetentionRunReport | null = null;

  function schedule(): void {
    if (state !== 'running' || timer !== null) {
      return;
    }
    timer = timers.setTimeout(() => {
      timer = null;
      try {
        runOnce();
      } catch (error) {
        options.logger.error('retention_run_failed', { code: errorCode(error) });
      }
      schedule();
    }, config.pollIntervalMs);
  }

  function runOnce(): RetentionRunReport {
    if (state === 'stopping' || state === 'stopped') {
      return emptyReport();
    }
    const reports: CleanupReport[] = [];
    let visited = 0;
    let deleted = 0;
    let gapsMarked = 0;
    let advancedPersonas = 0;

    let personas: PersonaId[];
    try {
      personas = retention.listCleanupPersonas();
    } catch (error) {
      options.logger.error('retention_persona_scan_failed', { code: errorCode(error) });
      return emptyReport();
    }

    for (const personaId of personas) {
      visited += 1;
      try {
        const report = retention.cleanupNotifications({
          personaId,
          now: readClock(now),
          ttlMs: config.ttlMs,
          maxRows: config.maxRows,
        });
        reports.push(report);
        deleted += report.deleted;
        gapsMarked += report.gapsMarked;
        if (report.advanced) advancedPersonas += 1;
        options.logger.info('retention_cleanup', {
          persona: personaId,
          candidate: report.plan.candidate,
          prunedThrough: report.plan.candidate,
          deleted: report.deleted,
          attemptsDeleted: report.attemptsDeleted,
          gapsMarked: report.gapsMarked,
          reasons: report.plan.reasons.join(','),
          totalRows: report.totalRows,
        });
      } catch (error) {
        options.logger.error('retention_cleanup_failed', {
          persona: personaId,
          code: errorCode(error),
        });
      }
    }

    const result = {
      personasVisited: visited,
      deleted,
      gapsMarked,
      advancedPersonas,
      reports,
    };
    lastRun = result;
    return result;
  }

  return {
    get state(): RetentionCoordinatorState {
      return state;
    },

    start(): void {
      if (state === 'running') {
        return;
      }
      if (state !== 'created') {
        throw new RuntimeError('illegal_transition', 'retention coordinator cannot start');
      }
      state = 'running';
      try {
        runOnce();
      } catch (error) {
        options.logger.error('retention_start_failed', { code: errorCode(error) });
      }
      schedule();
    },

    runOnce,

    stop(): void {
      if (state === 'stopped') {
        return;
      }
      state = 'stopping';
      if (timer !== null) {
        timers.clearTimeout(timer);
        timer = null;
      }
      state = 'stopped';
    },

    stats(): RetentionCoordinatorStats {
      return { state, lastRun };
    },
  };
}

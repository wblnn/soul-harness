/**
 * In-process Event status notification dispatcher (E2).
 *
 * Scope: claim -> await consumer -> ACK/fail over the Persistence notification
 * repositories. It has no SQL, no Scheduler Handler Map and no Store lease.
 * The consumer is called after the claim transaction has committed and before
 * the ACK/fail transaction starts, so a slow consumer never holds SQLite.
 */

import type { PersonaId } from '@soul-harness/contracts';
import {
  createRepositories,
  isPersistenceError,
  type AcknowledgeNotificationResult,
  type ClaimNotificationResult,
  type FailNotificationAttemptResult,
  type NotificationClaim,
  type NotificationSubscriberState,
  type Store,
} from '@soul-harness/persistence';

import { readClock } from '../clock.js';
import { RuntimeError } from '../errors.js';
import type { RuntimeLogger } from '../persona/lifecycle.js';

export type NotificationDispatcherState = 'created' | 'running' | 'stopping' | 'stopped';

export interface NotificationDispatcherTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface NotificationDispatcherConfig {
  /** Lease duration in milliseconds. Required; E6 supplies production values. */
  readonly leaseMs: number;
  /** Maximum claimed attempts before dead_letter. Required. */
  readonly maxAttempts: number;
  /** Exponential backoff base in milliseconds. Required. */
  readonly retryBaseMs: number;
  /** Exponential backoff ceiling in milliseconds. Required. */
  readonly retryMaxMs: number;
  /** Poll interval in milliseconds. Required. */
  readonly pollIntervalMs: number;
}

export interface NotificationDispatcherOptions {
  readonly store: Store;
  readonly logger: RuntimeLogger;
  readonly consumer: NotificationConsumer;
  readonly config: NotificationDispatcherConfig;
  readonly now?: () => number;
  readonly timers?: NotificationDispatcherTimers;
  /** Fencing owner string. Defaults to a process-local name. */
  readonly owner?: string;
}

export interface NotificationDeliveryContext {
  readonly subscriberId: string;
  readonly personaId: PersonaId;
  readonly sequence: number;
  readonly attempt: number;
  readonly generation: number;
  readonly logger: RuntimeLogger;
}

export type NotificationConsumer = (
  notification: NotificationClaim,
  context: NotificationDeliveryContext,
) => void | Promise<void>;

export interface RegisterSubscriberInput {
  readonly subscriberId: string;
  readonly personaIds: readonly PersonaId[];
}

export interface NotificationDispatcherStats {
  readonly state: NotificationDispatcherState;
  readonly activeClaims: number;
}

export interface NotificationDispatcher {
  readonly state: NotificationDispatcherState;
  start(): void;
  tick(): Promise<void>;
  stop(): Promise<void>;
  registerSubscriber(input: RegisterSubscriberInput): NotificationSubscriberState;
  getSubscriberState(subscriberId: string): NotificationSubscriberState | null;
  stats(): NotificationDispatcherStats;
}

const DEFAULT_OWNER = `notification-dispatcher-${process.pid}`;
const MAX_TIMER_DELAY = 2_147_483_647;

function invalid(field: string, rule: string): never {
  throw new RuntimeError('invalid_argument', `${field} ${rule}`, { details: { field } });
}

function positiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    invalid(field, 'must be a positive safe integer');
  }
  return value;
}

function nonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalid(field, 'must be a non-negative safe integer');
  }
  return value;
}

function errorCode(error: unknown): string {
  if (isPersistenceError(error)) {
    return error.code;
  }
  if (error instanceof Error && error.name.length > 0) {
    return error.name.slice(0, 64);
  }
  return 'consumer_error';
}

function resolveTimers(
  input: NotificationDispatcherTimers | undefined,
): NotificationDispatcherTimers {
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

function resolveConfig(input: NotificationDispatcherConfig): NotificationDispatcherConfig {
  if (input === null || typeof input !== 'object') {
    invalid('config', 'is required');
  }
  const leaseMs = positiveInt(input.leaseMs, 'config.leaseMs');
  const maxAttempts = positiveInt(input.maxAttempts, 'config.maxAttempts');
  const retryBaseMs = nonNegativeInt(input.retryBaseMs, 'config.retryBaseMs');
  const retryMaxMs = nonNegativeInt(input.retryMaxMs, 'config.retryMaxMs');
  const pollIntervalMs = positiveInt(input.pollIntervalMs, 'config.pollIntervalMs');
  if (retryMaxMs < retryBaseMs) {
    invalid('config.retryMaxMs', 'must be greater than or equal to config.retryBaseMs');
  }
  if (pollIntervalMs > MAX_TIMER_DELAY) {
    invalid('config.pollIntervalMs', `must be <= ${MAX_TIMER_DELAY}`);
  }
  return { leaseMs, maxAttempts, retryBaseMs, retryMaxMs, pollIntervalMs };
}

export function createNotificationDispatcher(
  options: NotificationDispatcherOptions,
): NotificationDispatcher {
  if (options === null || typeof options !== 'object') {
    invalid('options', 'are required');
  }
  if (typeof options.consumer !== 'function') {
    invalid('consumer', 'must be a function');
  }
  if (typeof options.logger !== 'object' || options.logger === null) {
    invalid('logger', 'is required');
  }
  const config = resolveConfig(options.config);
  const timers = resolveTimers(options.timers);
  const now = options.now ?? (() => Date.now());
  const owner = options.owner ?? DEFAULT_OWNER;
  if (!Number.isSafeInteger(owner.length) || owner.length < 1 || owner.length > 128) {
    invalid('owner', 'must be a non-empty string of at most 128 characters');
  }

  const repositories = createRepositories(options.store);
  const notifications = repositories.notifications;

  let state: NotificationDispatcherState = 'created';
  let pollTimer: unknown = null;
  let tickPromise: Promise<void> | null = null;
  const inFlight = new Map<string, Promise<void>>();

  function pairKey(subscriberId: string, personaId: PersonaId): string {
    return `${subscriberId}\u0000${personaId}`;
  }

  function schedule(): void {
    if (state !== 'running' || pollTimer !== null) {
      return;
    }
    pollTimer = timers.setTimeout(() => {
      pollTimer = null;
      void runTick().catch((error: unknown) => {
        options.logger.error('notification_dispatcher_tick_failed', {
          code: errorCode(error),
        });
      });
    }, config.pollIntervalMs);
  }

  function logDecision(
    event: string,
    claim: NotificationClaim,
    outcome:
      | AcknowledgeNotificationResult
      | FailNotificationAttemptResult
      | { readonly status: 'idle'; readonly reason: string },
  ): void {
    const fields: Record<string, string | number> = {
      subscriber: claim.subscriberId,
      persona: claim.personaId,
      sequence: claim.sequence,
      generation: claim.generation,
      attempt: claim.attempt,
      outcome: outcome.status,
    };
    if (outcome.status === 'rejected') {
      fields['reason'] = outcome.reason;
    }
    if (outcome.status === 'idle') {
      fields['reason'] = outcome.reason;
    }
    if (outcome.status === 'dead_letter') {
      options.logger.warn(event, fields);
      return;
    }
    if (outcome.status === 'rejected' || outcome.status === 'idle') {
      options.logger.warn(event, fields);
      return;
    }
    options.logger.debug(event, fields);
  }

  async function deliver(claim: NotificationClaim): Promise<void> {
    const context: NotificationDeliveryContext = {
      subscriberId: claim.subscriberId,
      personaId: claim.personaId,
      sequence: claim.sequence,
      attempt: claim.attempt,
      generation: claim.generation,
      logger: options.logger,
    };

    try {
      await options.consumer(claim, context);
    } catch (error) {
      try {
        const failed = notifications.failAttempt({
          subscriberId: claim.subscriberId,
          personaId: claim.personaId,
          sequence: claim.sequence,
          generation: claim.generation,
          owner,
          now: readClock(now),
          maxAttempts: config.maxAttempts,
          retryBaseMs: config.retryBaseMs,
          retryMaxMs: config.retryMaxMs,
          errorCode: errorCode(error),
        });
        logDecision('notification_consumer_failed', claim, failed);
      } catch (failure) {
        options.logger.error('notification_fail_write_failed', {
          subscriber: claim.subscriberId,
          persona: claim.personaId,
          sequence: claim.sequence,
          code: errorCode(failure),
        });
      }
      return;
    }

    try {
      const acked = notifications.acknowledge({
        subscriberId: claim.subscriberId,
        personaId: claim.personaId,
        sequence: claim.sequence,
        generation: claim.generation,
        owner,
        now: readClock(now),
      });
      logDecision('notification_acknowledged', claim, acked);
    } catch (error) {
      options.logger.error('notification_ack_write_failed', {
        subscriber: claim.subscriberId,
        persona: claim.personaId,
        sequence: claim.sequence,
        code: errorCode(error),
      });
    }
  }

  async function claimFor(subscriberId: string, personaId: PersonaId): Promise<void> {
    const key = pairKey(subscriberId, personaId);
    if (inFlight.has(key)) {
      return;
    }

    let claimed: ClaimNotificationResult;
    try {
      claimed = notifications.claimNext({
        subscriberId,
        personaId,
        owner,
        now: readClock(now),
        leaseMs: config.leaseMs,
        maxAttempts: config.maxAttempts,
      });
    } catch (error) {
      options.logger.error('notification_claim_failed', {
        subscriber: subscriberId,
        persona: personaId,
        code: errorCode(error),
      });
      return;
    }

    if (claimed.status !== 'claimed') {
      if (claimed.reason !== 'no_notification') {
        options.logger.debug('notification_claim_idle', {
          subscriber: subscriberId,
          persona: personaId,
          reason: claimed.reason,
        });
      }
      return;
    }

    const delivery = deliver(claimed.claim).finally(() => {
      inFlight.delete(key);
    });
    inFlight.set(key, delivery);
    await delivery;
  }

  async function runTick(): Promise<void> {
    if (state !== 'running') {
      return;
    }
    if (tickPromise !== null) {
      return tickPromise;
    }

    tickPromise = (async () => {
      let subscriptions: ReturnType<typeof notifications.listActiveSubscriptions>;
      try {
        subscriptions = notifications.listActiveSubscriptions();
      } catch (error) {
        options.logger.error('notification_subscription_scan_failed', {
          code: errorCode(error),
        });
        return;
      }

      const work: Promise<void>[] = [];
      for (const subscription of subscriptions) {
        if (state !== 'running') {
          break;
        }
        if (inFlight.has(pairKey(subscription.subscriberId, subscription.personaId))) {
          continue;
        }
        work.push(claimFor(subscription.subscriberId, subscription.personaId));
      }
      await Promise.all(work);
    })();

    try {
      await tickPromise;
    } finally {
      tickPromise = null;
      schedule();
    }
  }

  return {
    get state(): NotificationDispatcherState {
      return state;
    },

    start(): void {
      if (state === 'running') {
        return;
      }
      if (state !== 'created') {
        throw new RuntimeError('illegal_transition', 'notification dispatcher cannot start');
      }
      state = 'running';
      void runTick().catch((error: unknown) => {
        options.logger.error('notification_dispatcher_start_failed', {
          code: errorCode(error),
        });
      });
    },

    tick(): Promise<void> {
      return runTick();
    },

    async stop(): Promise<void> {
      if (state === 'stopped') {
        return;
      }
      if (state === 'created') {
        state = 'stopped';
        return;
      }
      state = 'stopping';
      if (pollTimer !== null) {
        timers.clearTimeout(pollTimer);
        pollTimer = null;
      }
      if (tickPromise !== null) {
        await tickPromise;
      }
      await Promise.all(Array.from(inFlight.values()));
      state = 'stopped';
    },

    registerSubscriber(input: RegisterSubscriberInput): NotificationSubscriberState {
      return notifications.registerSubscriber({
        subscriberId: input.subscriberId,
        personaIds: input.personaIds,
        registeredAt: readClock(now),
      });
    },

    getSubscriberState(subscriberId: string): NotificationSubscriberState | null {
      return notifications.getSubscriberState(subscriberId);
    },

    stats(): NotificationDispatcherStats {
      return { state, activeClaims: inFlight.size };
    },
  };
}

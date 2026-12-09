/**
 * E4b-ii — restart convergence for WS-bound subscriber grace.
 *
 * Runs before the dispatcher starts. Only subscribers created by the WS v2
 * transport (`ws_` prefix) are touched. A persisted disconnect time is honoured;
 * a missing one means the previous process crashed while the socket was still
 * live, so it is treated as disconnect-now and gets the full grace.
 */

import type { NotificationSubscriberLifecycle, RuntimeLogger } from '@soul-harness/runtime';

const WS_SUBSCRIBER_PREFIX = 'ws_';
const REASON = 'connection_closed';
const ACTOR = 'system';

export interface WsGraceTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface WsGraceConvergenceOptions {
  readonly lifecycle: NotificationSubscriberLifecycle;
  readonly now: number;
  readonly graceMs: number;
  readonly timers?: WsGraceTimers;
  readonly logger?: RuntimeLogger;
}

export interface WsGraceConvergence {
  /** Clears every pending grace timer. Idempotent. */
  clear(): void;
  /** Pending timers; used by tests and startup logging. */
  pending(): number;
}

const DEFAULT_TIMERS: WsGraceTimers = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function unrefTimer(handle: unknown): void {
  if (handle !== null && typeof handle === 'object' && 'unref' in handle) {
    const unref = (handle as { unref?: () => void }).unref;
    unref?.call(handle);
  }
}

export function convergeWsGrace(options: WsGraceConvergenceOptions): WsGraceConvergence {
  const timers = options.timers ?? DEFAULT_TIMERS;
  const pending = new Set<unknown>();

  const disable = (subscriberId: string, closeCode: string, disabledAt: number): void => {
    try {
      options.lifecycle.disable({
        subscriberId,
        actor: ACTOR,
        reason: REASON,
        graceMs: options.graceMs,
        closeCode,
        disabledAt,
      });
    } catch (error) {
      options.logger?.warn('ws_grace_disable_failed', {
        subscriberId,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  };

  const schedule = (subscriberId: string, delayMs: number, closeCode: string): void => {
    const safeDelay = Math.max(0, delayMs);
    const handle = timers.setTimeout(() => {
      pending.delete(handle);
      disable(subscriberId, closeCode, options.now + safeDelay);
    }, safeDelay);
    pending.add(handle);
    unrefTimer(handle);
  };

  const seen = new Set<string>();
  for (const subscription of options.lifecycle.listActive()) {
    const subscriberId = subscription.subscriberId;
    if (!subscriberId.startsWith(WS_SUBSCRIBER_PREFIX) || seen.has(subscriberId)) continue;
    seen.add(subscriberId);
    const state = options.lifecycle.get(subscriberId);
    if (state === null || state.subscriber.state !== 'active') continue;

    const disconnectedAt = state.subscriber.disconnectedAt;
    if (disconnectedAt === null) {
      // Crash while still connected: persist disconnect now, then use full grace.
      options.lifecycle.recordDisconnect({
        subscriberId,
        disconnectedAt: options.now,
      });
      schedule(subscriberId, options.graceMs, 'restart_orphan_reconciled');
      continue;
    }

    const elapsed = options.now - disconnectedAt;
    if (elapsed >= options.graceMs) {
      disable(subscriberId, 'restart_grace_expired', options.now);
    } else {
      schedule(
        subscriberId,
        Math.min(options.graceMs, options.graceMs - elapsed),
        'restart_grace_timer',
      );
    }
  }

  return {
    clear(): void {
      for (const handle of pending) {
        timers.clearTimeout(handle);
      }
      pending.clear();
    },
    pending(): number {
      return pending.size;
    },
  };
}

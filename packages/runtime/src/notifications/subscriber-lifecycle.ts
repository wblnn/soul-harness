/**
 * E4a — Runtime notification subscriber lifecycle facade.
 *
 * Public Runtime surface for the Daemon. It delegates to Persistence public
 * repositories only: no SQL, no direct table access, no D-C timer or automatic
 * disable policy.
 */

import type { PersonaId } from '@soul-harness/contracts';
import {
  createRepositories,
  type DisconnectedActiveSubscriber,
  type EnableSubscriberResult,
  type NotificationSubscriberState,
  type NotificationSubscriptionRef,
  type Store,
} from '@soul-harness/persistence';

import { RuntimeError } from '../errors.js';

export interface SubscriberLifecycleOptions {
  readonly store: Store;
  readonly now?: () => number;
}

export interface RegisterSubscriberLifecycleInput {
  readonly subscriberId: string;
  readonly personaIds: readonly PersonaId[];
}

export interface DisableSubscriberLifecycleInput {
  readonly subscriberId: string;
  readonly actor: string;
  readonly reason: string;
  readonly graceMs?: number;
  readonly closeCode?: string;
  readonly operationId?: string;
  /** Optional clock override; defaults to the facade clock. */
  readonly disabledAt?: number;
}

export interface EnableSubscriberLifecycleInput {
  readonly subscriberId: string;
  readonly actor: string;
  readonly reason: string;
  readonly operationId?: string;
  /** Optional clock override; defaults to the facade clock. */
  readonly enabledAt?: number;
}

export interface RecordSubscriberDisconnectLifecycleInput {
  readonly subscriberId: string;
  /** Optional clock override; defaults to the facade clock. */
  readonly disconnectedAt?: number;
}

export interface NotificationSubscriberLifecycle {
  register(input: RegisterSubscriberLifecycleInput): NotificationSubscriberState;
  get(subscriberId: string): NotificationSubscriberState | null;
  listActive(): readonly NotificationSubscriptionRef[];
  disable(input: DisableSubscriberLifecycleInput): NotificationSubscriberState;
  enable(input: EnableSubscriberLifecycleInput): EnableSubscriberResult;
  recordDisconnect(input: RecordSubscriberDisconnectLifecycleInput): NotificationSubscriberState;
  listRestartGrace(): readonly DisconnectedActiveSubscriber[];
}

function invalid(field: string, rule: string): never {
  throw new RuntimeError('invalid_argument', `${field} ${rule}`, { details: { field } });
}

function assertSubscriberId(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 128 ||
    value.trim() !== value
  ) {
    invalid('subscriberId', 'must be a non-empty trimmed string of at most 128 characters');
  }
}

function assertActor(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 128 ||
    value.trim() !== value
  ) {
    invalid('actor', 'must be a non-empty trimmed string of at most 128 characters');
  }
}

function assertReason(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 200) {
    invalid('reason', 'must be a non-empty string of at most 200 characters');
  }
}

function assertOptionalSafeInt(value: unknown, field: string): asserts value is number | undefined {
  if (
    value !== undefined &&
    (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
  ) {
    invalid(field, 'must be a non-negative safe integer');
  }
}

export function createNotificationSubscriberLifecycle(
  options: SubscriberLifecycleOptions,
): NotificationSubscriberLifecycle {
  if (options === null || typeof options !== 'object' || options.store === undefined) {
    invalid('options.store', 'is required');
  }
  const repositories = createRepositories(options.store);
  const now = options.now ?? ((): number => Date.now());

  return {
    register(input: RegisterSubscriberLifecycleInput): NotificationSubscriberState {
      if (input === null || typeof input !== 'object') invalid('input', 'is required');
      assertSubscriberId(input.subscriberId);
      if (!Array.isArray(input.personaIds) || input.personaIds.length === 0) {
        invalid('personaIds', 'must contain at least one PersonaId');
      }
      return repositories.notifications.registerSubscriber({
        subscriberId: input.subscriberId,
        personaIds: input.personaIds,
        registeredAt: now(),
      });
    },

    get(subscriberId: string): NotificationSubscriberState | null {
      assertSubscriberId(subscriberId);
      return repositories.notifications.getSubscriberState(subscriberId);
    },

    listActive(): readonly NotificationSubscriptionRef[] {
      return repositories.notifications.listActiveSubscriptions();
    },

    disable(input: DisableSubscriberLifecycleInput): NotificationSubscriberState {
      if (input === null || typeof input !== 'object') invalid('input', 'is required');
      assertSubscriberId(input.subscriberId);
      assertActor(input.actor);
      assertReason(input.reason);
      assertOptionalSafeInt(input.graceMs, 'graceMs');
      if (
        input.closeCode !== undefined &&
        (typeof input.closeCode !== 'string' ||
          input.closeCode.length < 1 ||
          input.closeCode.length > 128 ||
          input.closeCode.trim() !== input.closeCode)
      ) {
        invalid('closeCode', 'must be a non-empty trimmed string of at most 128 characters');
      }
      assertOptionalSafeInt(input.disabledAt, 'disabledAt');
      if (
        input.operationId !== undefined &&
        (typeof input.operationId !== 'string' ||
          input.operationId.length < 1 ||
          input.operationId.length > 128 ||
          input.operationId.trim() !== input.operationId)
      ) {
        invalid('operationId', 'must be a non-empty trimmed string of at most 128 characters');
      }
      return repositories.retention.disableSubscriber({
        subscriberId: input.subscriberId,
        disabledAt: input.disabledAt ?? now(),
        actor: input.actor,
        reason: input.reason,
        ...(input.graceMs === undefined ? {} : { graceMs: input.graceMs }),
        ...(input.closeCode === undefined ? {} : { closeCode: input.closeCode }),
        ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
      });
    },

    enable(input: EnableSubscriberLifecycleInput): EnableSubscriberResult {
      if (input === null || typeof input !== 'object') invalid('input', 'is required');
      assertSubscriberId(input.subscriberId);
      assertActor(input.actor);
      assertReason(input.reason);
      assertOptionalSafeInt(input.enabledAt, 'enabledAt');
      if (
        input.operationId !== undefined &&
        (typeof input.operationId !== 'string' ||
          input.operationId.length < 1 ||
          input.operationId.length > 128 ||
          input.operationId.trim() !== input.operationId)
      ) {
        invalid('operationId', 'must be a non-empty trimmed string of at most 128 characters');
      }
      return repositories.retention.enableSubscriber({
        subscriberId: input.subscriberId,
        enabledAt: input.enabledAt ?? now(),
        actor: input.actor,
        reason: input.reason,
        ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
      });
    },

    recordDisconnect(input: RecordSubscriberDisconnectLifecycleInput): NotificationSubscriberState {
      if (input === null || typeof input !== 'object') invalid('input', 'is required');
      assertSubscriberId(input.subscriberId);
      assertOptionalSafeInt(input.disconnectedAt, 'disconnectedAt');
      return repositories.retention.recordSubscriberDisconnect({
        subscriberId: input.subscriberId,
        disconnectedAt: input.disconnectedAt ?? now(),
      });
    },

    listRestartGrace(): readonly DisconnectedActiveSubscriber[] {
      return repositories.retention.listDisconnectedActiveSubscribers();
    },
  };
}

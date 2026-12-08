/**
 * E4a — per-subscriber notification consumer router.
 *
 * The E2 dispatcher owns claim/ACK/fail. This router is only its consumer: it
 * routes by `claim.subscriberId`; an unregistered or mismatched claim throws so
 * the dispatcher records a failure and never ACKs or fakes delivery.
 */

import type { NotificationClaim } from '@soul-harness/persistence';

import { RuntimeError } from '../errors.js';
import type { NotificationConsumer, NotificationDeliveryContext } from './dispatcher.js';

export interface NotificationConsumerRouter {
  readonly consumer: NotificationConsumer;
  register(subscriberId: string, consumer: NotificationConsumer): void;
  unregister(subscriberId: string): boolean;
  has(subscriberId: string): boolean;
  size(): number;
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

function assertConsumer(value: unknown): asserts value is NotificationConsumer {
  if (typeof value !== 'function') invalid('consumer', 'must be a function');
}

export function createNotificationConsumerRouter(): NotificationConsumerRouter {
  const consumers = new Map<string, NotificationConsumer>();

  const consumer: NotificationConsumer = async (
    claim: NotificationClaim,
    context: NotificationDeliveryContext,
  ): Promise<void> => {
    if (claim === null || typeof claim !== 'object') invalid('claim', 'is required');
    assertSubscriberId(claim.subscriberId);
    const target = consumers.get(claim.subscriberId);
    if (target === undefined) {
      throw new RuntimeError('invalid_argument', 'notification consumer is not registered', {
        details: { subscriberId: claim.subscriberId },
      });
    }
    await target(claim, context);
  };

  return {
    consumer,

    register(subscriberId: string, target: NotificationConsumer): void {
      assertSubscriberId(subscriberId);
      assertConsumer(target);
      if (consumers.has(subscriberId)) {
        invalid('subscriberId', 'already has a registered consumer');
      }
      consumers.set(subscriberId, target);
    },

    unregister(subscriberId: string): boolean {
      assertSubscriberId(subscriberId);
      return consumers.delete(subscriberId);
    },

    has(subscriberId: string): boolean {
      assertSubscriberId(subscriberId);
      return consumers.has(subscriberId);
    },

    size(): number {
      return consumers.size;
    },
  };
}

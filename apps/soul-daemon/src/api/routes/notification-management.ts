/**
 * E6 management HTTP routes for notification subscribers.
 *
 * Bearer/host/origin and rate limiting are enforced by the server-wide hook
 * before these handlers. This module only parses bodies, calls the Runtime
 * operations, and returns the Daemon-local response shape.
 */

import type { FastifyInstance } from 'fastify';
import { isPersonaId, type PersonaId } from '@soul-harness/contracts';
import { isPersistenceError } from '@soul-harness/persistence';
import {
  isRuntimeError,
  type NotificationManagementReads,
  type NotificationOperations,
  type NotificationSubscriberLifecycle,
} from '@soul-harness/runtime';

import { ApiError } from '../errors.js';
import {
  oneQueryValue,
  parseEnum,
  parseId,
  parseListLimit,
  parsePersonaId,
} from '../http/limits.js';

export interface NotificationManagementServices {
  readonly operations: NotificationOperations;
  readonly lifecycle: NotificationSubscriberLifecycle;
  readonly reads: NotificationManagementReads;
  readonly now: () => number;
}

function bodyOf(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ApiError('invalid_request');
  }
  return value as Record<string, unknown>;
}

function requiredActor(value: unknown): string {
  return requiredText(value, 'actor', 128);
}

function requiredReason(value: unknown): string {
  return requiredText(value, 'reason', 200);
}

function requiredText(value: unknown, field: string, max: number): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > max ||
    value.trim() !== value
  ) {
    throw new ApiError('invalid_request');
  }
  void field;
  return value;
}

function optionalOperationId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 128 ||
    value.trim() !== value
  ) {
    throw new ApiError('invalid_request');
  }
  return value;
}

function requiredPersona(value: unknown): PersonaId {
  if (!isPersonaId(value)) throw new ApiError('invalid_request');
  return value;
}

function requiredPositiveInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new ApiError('invalid_request');
  }
  return value;
}

function authorization(body: Record<string, unknown>): {
  actor: string;
  reason: string;
  operationId?: string;
} {
  const actor = requiredActor(body['actor']);
  const reason = requiredReason(body['reason']);
  const operationId = optionalOperationId(body['operationId']);
  return { actor, reason, ...(operationId === undefined ? {} : { operationId }) };
}

function mapError(error: unknown): unknown {
  if (error instanceof ApiError) return error;
  if (isRuntimeError(error)) {
    switch (error.code) {
      case 'invalid_argument':
      case 'schema_invalid':
        return new ApiError('invalid_request', { cause: error });
      case 'not_found':
        return new ApiError('not_found', { cause: error });
      case 'illegal_transition':
      case 'version_conflict':
        return new ApiError('conflict', { cause: error });
      case 'closed':
        return new ApiError('unavailable', { cause: error });
      default:
        return new ApiError('internal_error', { cause: error });
    }
  }
  if (isPersistenceError(error)) {
    switch (error.code) {
      case 'invalid_argument':
        return new ApiError('invalid_request', { cause: error });
      case 'subscriber_not_found':
      case 'not_found':
        return new ApiError('not_found', { cause: error });
      case 'unresolved_dlq':
      case 'no_gap':
      case 'gap_mismatch':
      case 'no_high_water':
      case 'out_of_order':
      case 'not_dead_letter':
      case 'already_disposed':
        return new ApiError('conflict', { cause: error });
      case 'sqlite_full':
        return new ApiError('unavailable', { cause: error });
      case 'db_error':
        return new ApiError('internal_error', { cause: error });
      default:
        return new ApiError('internal_error', { cause: error });
    }
  }
  return error;
}

function responseOf(
  state: {
    readonly subscriber: unknown;
    readonly cursors: unknown;
  },
  operationId: string | undefined,
): Record<string, unknown> {
  return {
    subscriber: state.subscriber,
    cursors: state.cursors,
    operationId: operationId ?? null,
    state: (state.subscriber as { readonly state: string }).state,
  };
}

export function registerNotificationManagementRoutes(
  app: FastifyInstance,
  services: NotificationManagementServices,
): void {
  const now = (): number => services.now();

  app.get('/v1/notification-subscribers', async (request) => {
    const query = request.query as Record<string, unknown>;
    const state = parseEnum(oneQueryValue(query['state']), [
      'active',
      'disabled',
      'deleted',
    ] as const);
    const personaId =
      oneQueryValue(query['personaId']) === undefined
        ? undefined
        : parsePersonaId(oneQueryValue(query['personaId']));
    const limit = parseListLimit(query['limit']);
    const after = oneQueryValue(query['after']);
    if (after !== undefined) parseId(after);
    return services.reads.listSubscribers({
      ...(state === undefined ? {} : { state }),
      ...(personaId === undefined ? {} : { personaId }),
      limit,
      ...(after === undefined ? {} : { after }),
    });
  });

  app.get('/v1/notification-subscribers/:subscriberId', async (request) => {
    const subscriberId = parseId((request.params as Record<string, unknown>)['subscriberId']);
    const state = services.lifecycle.get(subscriberId);
    if (state === null) throw new ApiError('not_found');
    return { subscriber: state.subscriber, cursors: state.cursors };
  });

  app.get('/v1/notification-subscribers/:subscriberId/dlq', async (request) => {
    const subscriberId = parseId((request.params as Record<string, unknown>)['subscriberId']);
    if (services.lifecycle.get(subscriberId) === null) throw new ApiError('not_found');
    const query = request.query as Record<string, unknown>;
    const limit = parseListLimit(query['limit']);
    return services.reads.listDlq({ subscriberId, limit });
  });

  app.post('/v1/notification-subscribers/:subscriberId/resync', async (request) => {
    const subscriberId = parseId((request.params as Record<string, unknown>)['subscriberId']);
    const body = bodyOf(request.body);
    try {
      const result = services.operations.resync({
        subscriberId,
        personaId: requiredPersona(body['personaId']),
        expectedGapThrough: requiredPositiveInt(body['expectedGapThrough']),
        authorization: authorization(body),
        now: now(),
      });
      return {
        ...responseOf(result.state, (body['operationId'] as string | undefined) ?? undefined),
        cursorBefore: result.cursorBefore,
        cursorAfter: result.cursorAfter,
        gapFrom: result.gapFrom,
        gapThrough: result.gapThrough,
      };
    } catch (error) {
      throw mapError(error);
    }
  });

  app.post('/v1/notification-subscribers/:subscriberId/skip-dlq', async (request) => {
    const subscriberId = parseId((request.params as Record<string, unknown>)['subscriberId']);
    const body = bodyOf(request.body);
    try {
      const result = services.operations.skipDlq({
        subscriberId,
        personaId: requiredPersona(body['personaId']),
        sequence: requiredPositiveInt(body['sequence']),
        authorization: authorization(body),
        now: now(),
      });
      return {
        ...responseOf(result.state, (body['operationId'] as string | undefined) ?? undefined),
        cursorAfter: result.cursorSequence,
      };
    } catch (error) {
      throw mapError(error);
    }
  });

  app.post('/v1/notification-subscribers/:subscriberId/disable', async (request) => {
    const subscriberId = parseId((request.params as Record<string, unknown>)['subscriberId']);
    const body = bodyOf(request.body);
    const auth = authorization(body);
    try {
      const state = services.lifecycle.disable({
        subscriberId,
        actor: auth.actor,
        reason: auth.reason,
        ...(auth.operationId === undefined ? {} : { operationId: auth.operationId }),
      });
      return responseOf(state, auth.operationId);
    } catch (error) {
      throw mapError(error);
    }
  });

  app.post('/v1/notification-subscribers/:subscriberId/enable', async (request) => {
    const subscriberId = parseId((request.params as Record<string, unknown>)['subscriberId']);
    const body = bodyOf(request.body);
    const auth = authorization(body);
    try {
      const result = services.lifecycle.enable({
        subscriberId,
        actor: auth.actor,
        reason: auth.reason,
        ...(auth.operationId === undefined ? {} : { operationId: auth.operationId }),
      });
      return {
        ...responseOf(result.state, auth.operationId),
        gaps: result.gaps,
      };
    } catch (error) {
      throw mapError(error);
    }
  });

  app.delete('/v1/notification-subscribers/:subscriberId', async (request) => {
    const subscriberId = parseId((request.params as Record<string, unknown>)['subscriberId']);
    const body = bodyOf(request.body);
    const auth = authorization(body);
    try {
      const result = services.operations.deleteSubscriber({
        subscriberId,
        authorization: auth,
        now: now(),
      });
      return responseOf(result.state, auth.operationId);
    } catch (error) {
      throw mapError(error);
    }
  });
}

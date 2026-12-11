/**
 * E3 external stimulus transport.
 *
 * Capability authentication and Registry scope happen before the existing
 * Ingress is called. The route does not validate or normalize the stimulus
 * itself: Ingress owns schema checks, receivedAt, dedupe, commit, TTL and
 * admission backpressure.
 */

import type { FastifyInstance } from 'fastify';
import { isAdapterId, isPersonaId, isSourceId, type EventStatus } from '@soul-harness/contracts';
import { isPersistenceError } from '@soul-harness/persistence';
import { isRuntimeError, type IngressResult, type StimulusIngress } from '@soul-harness/runtime';

import { ApiError, type ApiErrorCode } from '../errors.js';
import {
  AdapterAuthorizationError,
  type AdapterAuthentication,
  type AdapterRegistryService,
} from '../../adapters/registry.js';
import type { Logger } from '../../logger.js';
import type { AdapterRateLimiter } from '../../adapters/rate-limit.js';

export interface StimulusServices {
  readonly registry: AdapterRegistryService;
  readonly ingress: StimulusIngress;
  readonly rateLimiter: AdapterRateLimiter;
  readonly logger: Logger;
  readonly now: () => number;
}

const AUDIT_RETENTION_DAYS = 30;

function bodyOf(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ApiError('invalid_request');
  }
  return value as Record<string, unknown>;
}

function bearer(header: unknown): string | undefined {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return undefined;
  const token = header.slice('Bearer '.length);
  return token.length === 0 || token.includes(' ') ? undefined : token;
}

function identity(body: Record<string, unknown>): {
  adapterId: string;
  source: string;
  personaId: string;
} {
  const adapterId = body['adapterId'];
  const source = body['source'];
  const personaId = body['personaId'];
  if (!isAdapterId(adapterId) || !isSourceId(source) || !isPersonaId(personaId)) {
    throw new ApiError('invalid_request');
  }
  return { adapterId, source, personaId };
}

function audit(
  services: StimulusServices,
  level: 'info' | 'warn',
  event: 'adapter_stimulus_accepted' | 'adapter_stimulus_denied',
  fields: Record<string, string | number | boolean | null>,
): void {
  try {
    services.logger[level](event, { ...fields, retentionDays: AUDIT_RETENTION_DAYS });
  } catch {
    // Audit failure must not change the Ingress result or roll back a commit.
  }
}

function mapIngressError(error: unknown): never {
  if (error instanceof ApiError) throw error;
  if (isRuntimeError(error)) {
    const code: ApiErrorCode =
      error.code === 'schema_invalid' || error.code === 'invalid_argument'
        ? 'invalid_request'
        : error.code === 'not_found'
          ? 'not_found'
          : error.code === 'closed'
            ? 'unavailable'
            : 'internal_error';
    throw new ApiError(code, { cause: error });
  }
  if (isPersistenceError(error)) {
    throw new ApiError(error.code === 'sqlite_full' ? 'unavailable' : 'internal_error', {
      cause: error,
    });
  }
  throw new ApiError('internal_error', { cause: error });
}

export function registerStimulusRoutes(app: FastifyInstance, services: StimulusServices): void {
  app.post('/v1/stimuli', async (request, reply) => {
    const capability = bearer(request.headers.authorization);
    if (capability === undefined) {
      audit(services, 'warn', 'adapter_stimulus_denied', { reason: 'unauthorized' });
      throw new ApiError('unauthorized');
    }

    let entry: AdapterAuthentication;
    try {
      entry = services.registry.authenticate(capability);
    } catch (error) {
      if (error instanceof AdapterAuthorizationError) {
        audit(services, 'warn', 'adapter_stimulus_denied', { reason: 'unauthorized' });
        throw new ApiError('unauthorized', { cause: error });
      }
      throw error;
    }

    let body: Record<string, unknown>;
    let ids: { adapterId: string; source: string; personaId: string };
    try {
      body = bodyOf(request.body);
      ids = identity(body);
    } catch (error) {
      audit(services, 'warn', 'adapter_stimulus_denied', {
        reason: 'invalid_stimulus',
        adapterId: entry.entry.adapterId,
      });
      throw error;
    }

    try {
      services.registry.authorize(entry.entry, {
        adapterId: ids.adapterId as never,
        source: ids.source as never,
        personaId: ids.personaId as never,
      });
    } catch (error) {
      audit(services, 'warn', 'adapter_stimulus_denied', {
        reason: 'forbidden_scope',
        adapterId: entry.entry.adapterId,
        source: ids.source,
        personaId: ids.personaId,
      });
      if (error instanceof AdapterAuthorizationError) {
        throw new ApiError('forbidden', { cause: error });
      }
      throw error;
    }

    if (!services.rateLimiter.take(entry.entry.capabilityId)) {
      audit(services, 'warn', 'adapter_stimulus_denied', {
        reason: 'rate_limited',
        adapterId: entry.entry.adapterId,
        source: ids.source,
        personaId: ids.personaId,
      });
      throw new ApiError('rate_limited');
    }

    let result: IngressResult;
    try {
      result = await services.ingress.acceptStimulus({ stimulus: body });
    } catch (error) {
      audit(services, 'warn', 'adapter_stimulus_denied', {
        reason: 'ingress_rejected',
        adapterId: entry.entry.adapterId,
        source: ids.source,
        personaId: ids.personaId,
      });
      mapIngressError(error);
    }

    const base = {
      adapterId: entry.entry.adapterId,
      source: ids.source,
      personaId: ids.personaId,
    };

    switch (result.outcome) {
      case 'accepted':
      case 'duplicate':
      case 'expired':
      case 'rejected': {
        const ack = {
          eventId: result.eventId,
          status: result.status as EventStatus,
        };
        audit(services, 'info', 'adapter_stimulus_accepted', {
          ...base,
          eventId: ack.eventId,
          status: ack.status,
          duplicate: result.outcome === 'duplicate',
        });
        return reply.code(result.outcome === 'duplicate' ? 200 : 202).send(ack);
      }
      case 'backpressure':
        audit(services, 'warn', 'adapter_stimulus_denied', {
          ...base,
          reason: 'backpressure',
        });
        throw new ApiError('unavailable');
      case 'refused':
        audit(services, 'warn', 'adapter_stimulus_denied', {
          ...base,
          reason: 'queue_overflow',
        });
        throw new ApiError('unavailable');
    }
  });
}

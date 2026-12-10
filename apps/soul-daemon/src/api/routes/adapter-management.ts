/**
 * E2b management routes for the Adapter Registry.
 *
 * Management Bearer is enforced by the server-wide `/v1/*` hook. Adapter
 * capabilities are not accepted here.
 */

import type { FastifyInstance } from 'fastify';
import type { AdapterId } from '@soul-harness/contracts';

import { ApiError, type ApiErrorCode } from '../errors.js';
import { parseId } from '../http/limits.js';
import {
  AdapterAuthorizationError,
  type AdapterAdminAuthorization,
  type AdapterAdminService,
} from '../../adapters/index.js';

export interface AdapterManagementServices {
  readonly admin: AdapterAdminService;
}

function bodyOf(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ApiError('invalid_request');
  }
  return value as Record<string, unknown>;
}

function requiredText(value: unknown, max: number): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > max ||
    value.trim() !== value
  ) {
    throw new ApiError('invalid_request');
  }
  return value;
}

function authorization(body: Record<string, unknown>): AdapterAdminAuthorization {
  const actor = requiredText(body['actor'], 128);
  const reason = requiredText(body['reason'], 200);
  const operationId = body['operationId'];
  if (operationId !== undefined) requiredText(operationId, 128);
  return {
    actor,
    reason,
    ...(operationId === undefined ? {} : { operationId: operationId as string }),
  };
}

function optionalExpiresAt(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ApiError('invalid_request');
  }
  return value;
}

function mapError(error: unknown): never {
  if (error instanceof ApiError) throw error;
  if (error instanceof AdapterAuthorizationError) {
    const code: ApiErrorCode =
      error.code === 'invalid_input'
        ? 'invalid_request'
        : error.code === 'already_exists' || error.code === 'revoked'
          ? 'conflict'
          : error.code === 'not_found'
            ? 'not_found'
            : error.code === 'unauthorized'
              ? 'unauthorized'
              : error.code === 'forbidden'
                ? 'forbidden'
                : 'invalid_request';
    throw new ApiError(code, { cause: error });
  }
  throw error;
}

export function registerAdapterManagementRoutes(
  app: FastifyInstance,
  services: AdapterManagementServices,
): void {
  app.post('/v1/adapters', async (request, reply) => {
    const body = bodyOf(request.body);
    const auth = authorization(body);
    try {
      const issued = services.admin.issue(
        {
          adapterId: requiredText(body['adapterId'], 64) as AdapterId,
          sources: body['sources'] as never,
          personaIds: body['personaIds'] as never,
          ...(body['expiresAt'] === undefined
            ? {}
            : { expiresAt: optionalExpiresAt(body['expiresAt']) as number }),
        },
        auth,
      );
      return reply.code(201).send(issued);
    } catch (error) {
      mapError(error);
    }
  });

  app.post('/v1/adapters/:adapterId/rotate', async (request) => {
    const adapterId = parseId(
      (request.params as Record<string, unknown>)['adapterId'],
    ) as AdapterId;
    const body = bodyOf(request.body);
    const auth = authorization(body);
    try {
      return services.admin.rotate(adapterId, auth, optionalExpiresAt(body['expiresAt']));
    } catch (error) {
      mapError(error);
    }
  });

  app.delete('/v1/adapters/:adapterId', async (request) => {
    const adapterId = parseId(
      (request.params as Record<string, unknown>)['adapterId'],
    ) as AdapterId;
    const body = bodyOf(request.body);
    const auth = authorization(body);
    try {
      return { adapter: services.admin.revoke(adapterId, auth) };
    } catch (error) {
      mapError(error);
    }
  });
}

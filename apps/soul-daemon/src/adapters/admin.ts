/**
 * Adapter Registry admin facade (SH-010 E2b).
 *
 * Mutations commit in the Registry first, then write metadata-only audit. An
 * audit write failure is reported as a warning and never turns a committed
 * mutation into an error or rolls it back.
 */

import type { AdapterId, PersonaId, SourceId } from '@soul-harness/contracts';
import type {
  AdapterAuditAction,
  AdapterAuditRepository,
  AdapterRegistryRecord,
} from '@soul-harness/persistence';

import type { Logger } from '../logger.js';
import type { AdapterRegistryService, IssueAdapterInput } from './registry.js';

export interface AdapterAdminAuthorization {
  readonly actor: string;
  readonly reason: string;
  readonly operationId?: string;
}

export interface AdapterView {
  readonly adapterId: AdapterId;
  readonly status: 'active' | 'revoked';
  readonly sources: readonly SourceId[];
  readonly personaIds: readonly PersonaId[];
  readonly capabilityId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly rotatedAt: number | null;
  readonly revokedAt: number | null;
  readonly version: number;
}

export interface AdminIssuedAdapter {
  readonly adapter: AdapterView;
  readonly capability: string;
}

export interface AdapterAdminService {
  issue(input: IssueAdapterInput, authorization: AdapterAdminAuthorization): AdminIssuedAdapter;
  rotate(
    adapterId: AdapterId,
    authorization: AdapterAdminAuthorization,
    expiresAt?: number,
  ): AdminIssuedAdapter;
  revoke(adapterId: AdapterId, authorization: AdapterAdminAuthorization): AdapterView;
}

export interface AdapterAdminServiceOptions {
  readonly registry: AdapterRegistryService;
  readonly audits: AdapterAuditRepository;
  readonly logger: Logger;
  readonly now?: () => number;
}

function toView(entry: AdapterRegistryRecord): AdapterView {
  return Object.freeze({
    adapterId: entry.adapterId,
    status: entry.status,
    sources: Object.freeze([...entry.sources]),
    personaIds: Object.freeze([...entry.personaIds]),
    capabilityId: entry.capabilityId,
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt,
    rotatedAt: entry.rotatedAt,
    revokedAt: entry.revokedAt,
    version: entry.version,
  });
}

export function createAdapterAdminService(
  options: AdapterAdminServiceOptions,
): AdapterAdminService {
  const clock = options.now ?? Date.now;

  function writeAudit(
    action: AdapterAuditAction,
    entry: AdapterRegistryRecord,
    authorization: AdapterAdminAuthorization,
  ): void {
    try {
      options.audits.insert({
        adapterId: entry.adapterId,
        action,
        actor: authorization.actor,
        reason: authorization.reason,
        ...(authorization.operationId === undefined
          ? {}
          : { operationId: authorization.operationId }),
        happenedAt: clock(),
      });
    } catch {
      // A committed Registry mutation must not be reported as failed because
      // the audit sink failed. The warning is best-effort and carries no body.
      try {
        options.logger.warn('adapter_registry_audit_failed', {
          action,
          adapterId: entry.adapterId,
          ...(authorization.operationId === undefined
            ? {}
            : { operationId: authorization.operationId }),
        });
      } catch {
        // Logging failure must not escape either.
      }
    }
  }

  function issue(
    input: IssueAdapterInput,
    authorization: AdapterAdminAuthorization,
  ): AdminIssuedAdapter {
    const issued = options.registry.issue(input);
    writeAudit('issued', issued.entry, authorization);
    return { adapter: toView(issued.entry), capability: issued.capability };
  }

  function rotate(
    adapterId: AdapterId,
    authorization: AdapterAdminAuthorization,
    expiresAt?: number,
  ): AdminIssuedAdapter {
    const issued = options.registry.rotate(adapterId, expiresAt === undefined ? {} : { expiresAt });
    writeAudit('rotated', issued.entry, authorization);
    return { adapter: toView(issued.entry), capability: issued.capability };
  }

  function revoke(adapterId: AdapterId, authorization: AdapterAdminAuthorization): AdapterView {
    const revoked = options.registry.revoke(adapterId);
    writeAudit('revoked', revoked, authorization);
    return toView(revoked);
  }

  return { issue, rotate, revoke };
}

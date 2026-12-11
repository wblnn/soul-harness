/**
 * Daemon-owned Adapter Registry authorization core (SH-010 E2a).
 *
 * This service is deliberately not an HTTP route, does not audit, and does not
 * import adapter-sdk. Persistence is behind the repository port.
 */

import {
  isAdapterId,
  isPersonaId,
  isSourceId,
  type AdapterId,
  type PersonaId,
  type SourceId,
} from '@soul-harness/contracts';
import {
  isPersistenceError,
  type AdapterRegistryRecord,
  type AdapterRegistryRepository,
} from '@soul-harness/persistence';

import {
  ADAPTER_CAPABILITY_MAX_OVERLAP_MS,
  ADAPTER_CAPABILITY_TTL_MS,
  digestAdapterCapability,
  equalCapabilityDigest,
  isAdapterCapabilityToken,
  issueAdapterCapability,
  type CapabilityRandom,
} from './capability.js';

export type AdapterAuthorizationErrorCode =
  | 'invalid_input'
  | 'already_exists'
  | 'not_found'
  | 'revoked'
  | 'unauthorized'
  | 'forbidden'
  | 'expired';

export class AdapterAuthorizationError extends Error {
  readonly code: AdapterAuthorizationErrorCode;

  constructor(code: AdapterAuthorizationErrorCode, message: string) {
    super(message);
    this.name = 'AdapterAuthorizationError';
    this.code = code;
  }
}

export interface IssueAdapterInput {
  readonly adapterId: AdapterId;
  readonly sources: readonly SourceId[];
  readonly personaIds: readonly PersonaId[];
  /** Optional, must be after now and no later than now + 30d. */
  readonly expiresAt?: number;
}

export interface RotateAdapterOptions {
  readonly expiresAt?: number;
}

export interface IssuedAdapter {
  readonly entry: AdapterRegistryRecord;
  readonly capability: string;
}

export interface AdapterAuthentication {
  readonly entry: AdapterRegistryRecord;
  readonly capabilitySlot: 'current' | 'previous';
}

export interface AdapterScope {
  readonly adapterId: AdapterId;
  readonly source: SourceId;
  readonly personaId: PersonaId;
}

export interface AdapterRegistryService {
  issue(input: IssueAdapterInput): IssuedAdapter;
  rotate(adapterId: AdapterId, options?: RotateAdapterOptions): IssuedAdapter;
  revoke(adapterId: AdapterId): AdapterRegistryRecord;
  authenticate(capability: string): AdapterAuthentication;
  authorize(entry: AdapterRegistryRecord, scope: AdapterScope): void;
  get(adapterId: AdapterId): AdapterRegistryRecord | null;
  list(): readonly AdapterRegistryRecord[];
}

export interface AdapterRegistryServiceOptions {
  readonly repository: AdapterRegistryRepository;
  readonly now?: () => number;
  readonly rotationOverlapMs?: number;
  readonly randomBytes?: CapabilityRandom['randomBytes'];
}

function assertNow(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new AdapterAuthorizationError('invalid_input', 'clock must return a safe integer');
  }
}

function assertScopeInput(input: IssueAdapterInput): void {
  if (!isAdapterId(input.adapterId)) {
    throw new AdapterAuthorizationError('invalid_input', 'adapterId is invalid');
  }
  if (!Array.isArray(input.sources) || input.sources.length === 0) {
    throw new AdapterAuthorizationError('invalid_input', 'sources must not be empty');
  }
  if (!Array.isArray(input.personaIds) || input.personaIds.length === 0) {
    throw new AdapterAuthorizationError('invalid_input', 'personaIds must not be empty');
  }
  const sources = new Set<string>();
  for (const source of input.sources) {
    if (!isSourceId(source) || source === '*') {
      throw new AdapterAuthorizationError('invalid_input', 'source is not a controlled identifier');
    }
    if (sources.has(source))
      throw new AdapterAuthorizationError('invalid_input', 'sources must be unique');
    sources.add(source);
  }
  const personas = new Set<string>();
  for (const personaId of input.personaIds) {
    if (!isPersonaId(personaId) || personaId === '*') {
      throw new AdapterAuthorizationError(
        'invalid_input',
        'personaId is not a controlled identifier',
      );
    }
    if (personas.has(personaId)) {
      throw new AdapterAuthorizationError('invalid_input', 'personaIds must be unique');
    }
    personas.add(personaId);
  }
}

function mapPersistenceError(error: unknown): never {
  if (isPersistenceError(error)) {
    switch (error.code) {
      case 'unique_conflict':
        throw new AdapterAuthorizationError('already_exists', 'adapter already exists');
      case 'not_found':
        throw new AdapterAuthorizationError('not_found', 'adapter not found');
      case 'invalid_argument':
        throw new AdapterAuthorizationError('invalid_input', 'adapter input is invalid');
      default:
        break;
    }
  }
  throw error;
}

function overlapMs(value: number | undefined): number {
  if (value === undefined) return ADAPTER_CAPABILITY_MAX_OVERLAP_MS;
  if (!Number.isSafeInteger(value) || value < 0 || value > ADAPTER_CAPABILITY_MAX_OVERLAP_MS) {
    throw new AdapterAuthorizationError('invalid_input', 'rotation overlap is out of range');
  }
  return value;
}

export function createAdapterRegistryService(
  options: AdapterRegistryServiceOptions,
): AdapterRegistryService {
  const clock = options.now ?? Date.now;
  const maxOverlap = overlapMs(options.rotationOverlapMs);
  const random = options.randomBytes;

  function now(): number {
    const value = clock();
    assertNow(value);
    return value;
  }

  function expiryAt(at: number, requested: number | undefined): number {
    if (requested === undefined) return at + ADAPTER_CAPABILITY_TTL_MS;
    if (!Number.isSafeInteger(requested) || requested <= at) {
      throw new AdapterAuthorizationError('invalid_input', 'expiresAt must be after now');
    }
    if (requested > at + ADAPTER_CAPABILITY_TTL_MS) {
      throw new AdapterAuthorizationError('invalid_input', 'expiresAt must not exceed 30 days');
    }
    return requested;
  }

  function issue(input: IssueAdapterInput): IssuedAdapter {
    assertScopeInput(input);
    const issued = issueAdapterCapability(random === undefined ? {} : { randomBytes: random });
    const at = now();
    const expiresAt = expiryAt(at, input.expiresAt);
    try {
      const entry = options.repository.insert({
        adapterId: input.adapterId,
        sources: input.sources,
        personaIds: input.personaIds,
        capabilityId: issued.capabilityId,
        capabilityHash: issued.digest,
        createdAt: at,
        expiresAt,
      });
      return { entry, capability: issued.token };
    } catch (error) {
      mapPersistenceError(error);
    }
  }

  function rotate(adapterId: AdapterId, rotateOptions: RotateAdapterOptions = {}): IssuedAdapter {
    if (!isAdapterId(adapterId)) {
      throw new AdapterAuthorizationError('invalid_input', 'adapterId is invalid');
    }
    const current = options.repository.get(adapterId);
    if (current === null) throw new AdapterAuthorizationError('not_found', 'adapter not found');
    if (current.status === 'revoked') {
      throw new AdapterAuthorizationError('revoked', 'adapter is revoked');
    }
    const issued = issueAdapterCapability(random === undefined ? {} : { randomBytes: random });
    const at = now();
    const expiresAt = expiryAt(at, rotateOptions.expiresAt);
    const retention = Math.min(maxOverlap, Math.max(0, current.expiresAt - at));
    const previousExpiresAt = retention > 0 ? at + retention : null;
    try {
      const entry = options.repository.rotate({
        adapterId,
        capabilityId: issued.capabilityId,
        capabilityHash: issued.digest,
        rotatedAt: at,
        expiresAt,
        previousCapabilityId: previousExpiresAt === null ? null : current.capabilityId,
        previousCapabilityHash: previousExpiresAt === null ? null : current.capabilityHash,
        previousExpiresAt,
      });
      return { entry, capability: issued.token };
    } catch (error) {
      mapPersistenceError(error);
    }
  }

  function revoke(adapterId: AdapterId): AdapterRegistryRecord {
    if (!isAdapterId(adapterId)) {
      throw new AdapterAuthorizationError('invalid_input', 'adapterId is invalid');
    }
    try {
      return options.repository.revoke({ adapterId, revokedAt: now() });
    } catch (error) {
      mapPersistenceError(error);
    }
  }

  function authenticate(capability: string): AdapterAuthentication {
    if (!isAdapterCapabilityToken(capability)) {
      throw new AdapterAuthorizationError('unauthorized', 'capability is not valid');
    }
    const digest = digestAdapterCapability(capability);
    const entry = options.repository.findByCapabilityHash(digest);
    if (entry === null) {
      throw new AdapterAuthorizationError('unauthorized', 'capability is not valid');
    }
    if (entry.status === 'revoked') {
      throw new AdapterAuthorizationError('unauthorized', 'capability is not valid');
    }
    const at = now();
    if (equalCapabilityDigest(entry.capabilityHash, digest)) {
      if (entry.expiresAt <= at) {
        throw new AdapterAuthorizationError('expired', 'capability is expired');
      }
      return { entry, capabilitySlot: 'current' };
    }
    if (
      entry.previousCapabilityHash !== null &&
      entry.previousExpiresAt !== null &&
      equalCapabilityDigest(entry.previousCapabilityHash, digest) &&
      entry.previousExpiresAt > at
    ) {
      return { entry, capabilitySlot: 'previous' };
    }
    throw new AdapterAuthorizationError('unauthorized', 'capability is not valid');
  }

  function authorize(entry: AdapterRegistryRecord, scope: AdapterScope): void {
    if (entry.status !== 'active') {
      throw new AdapterAuthorizationError('revoked', 'adapter is revoked');
    }
    if (entry.adapterId !== scope.adapterId) {
      throw new AdapterAuthorizationError('forbidden', 'adapter scope mismatch');
    }
    if (!entry.sources.includes(scope.source)) {
      throw new AdapterAuthorizationError('forbidden', 'source scope mismatch');
    }
    if (!entry.personaIds.includes(scope.personaId)) {
      throw new AdapterAuthorizationError('forbidden', 'persona scope mismatch');
    }
  }

  return {
    issue,
    rotate,
    revoke,
    authenticate,
    authorize,
    get: (adapterId) => options.repository.get(adapterId),
    list: () => options.repository.list(),
  };
}

/** Separate verifier used by the later HTTP layer; never the management Bearer. */
export function createAdapterCapabilityVerifier(service: AdapterRegistryService): {
  verify(capability: string): boolean;
} {
  return {
    verify(capability) {
      try {
        service.authenticate(capability);
        return true;
      } catch {
        return false;
      }
    },
  };
}

/**
 * Registry port + in-memory test double (SH-010 E1).
 *
 * Placement decision: this is NOT a production Registry and it is NOT the
 * Daemon's authorization implementation. E0 §8.6 keeps Daemon independent of
 * adapter-sdk; E2 must implement its own Daemon-owned Registry adapter and may
 * align with this shape without importing it. This package only proves the
 * E0 §6.1 data shape and validation in memory. No persistence, no capability
 * verification, no issuance, no HTTP.
 */

import {
  isAdapterId,
  isPersonaId,
  isSourceId,
  type AdapterId,
  type PersonaId,
  type SourceId,
} from '@soul-harness/contracts';

export type AdapterRegistryStatus = 'active' | 'revoked';

export interface AdapterRegistryEntry {
  readonly adapterId: AdapterId;
  readonly status: AdapterRegistryStatus;
  readonly sources: readonly SourceId[];
  readonly personaIds: readonly PersonaId[];
  readonly capabilityId: string;
  readonly capabilityHash: string;
  readonly createdAt: number;
  readonly expiresAt: number | null;
  readonly rotatedAt: number | null;
  readonly revokedAt: number | null;
  readonly version: number;
}

export interface RegisterAdapterInput {
  readonly adapterId: AdapterId;
  readonly sources: readonly SourceId[];
  readonly personaIds: readonly PersonaId[];
  readonly capabilityId: string;
  readonly capabilityHash: string;
  readonly now: number;
  readonly expiresAt?: number;
}

export interface RotateAdapterInput {
  readonly adapterId: AdapterId;
  readonly capabilityId: string;
  readonly capabilityHash: string;
  readonly now: number;
  readonly expiresAt?: number;
}

export interface RevokeAdapterInput {
  readonly adapterId: AdapterId;
  readonly now: number;
}

export interface AdapterRegistry {
  register(input: RegisterAdapterInput): AdapterRegistryEntry;
  rotate(input: RotateAdapterInput): AdapterRegistryEntry;
  revoke(input: RevokeAdapterInput): AdapterRegistryEntry;
  get(adapterId: AdapterId): AdapterRegistryEntry | null;
  list(): readonly AdapterRegistryEntry[];
}

export type AdapterRegistryErrorCode = 'invalid_input' | 'already_exists' | 'not_found' | 'revoked';

export class AdapterRegistryError extends Error {
  readonly code: AdapterRegistryErrorCode;

  constructor(code: AdapterRegistryErrorCode, message: string) {
    super(message);
    this.name = 'AdapterRegistryError';
    this.code = code;
  }
}

const CAPABILITY_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/u;
const HASH_PATTERN = /^[A-Za-z0-9_+/=-]{16,256}$/u;

function assertNow(value: unknown, field: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new AdapterRegistryError('invalid_input', `${field} must be a non-negative safe integer`);
  }
}

function assertCapabilityId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !CAPABILITY_ID_PATTERN.test(value)) {
    throw new AdapterRegistryError('invalid_input', 'capabilityId is invalid');
  }
}

function assertCapabilityHash(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !HASH_PATTERN.test(value)) {
    throw new AdapterRegistryError('invalid_input', 'capabilityHash is invalid');
  }
}

function assertScope(entry: {
  readonly sources: readonly unknown[];
  readonly personaIds: readonly unknown[];
}): void {
  if (!Array.isArray(entry.sources) || entry.sources.length === 0) {
    throw new AdapterRegistryError('invalid_input', 'sources must be a non-empty array');
  }
  if (!Array.isArray(entry.personaIds) || entry.personaIds.length === 0) {
    throw new AdapterRegistryError('invalid_input', 'personaIds must be a non-empty array');
  }
  const sources = new Set<string>();
  for (const source of entry.sources) {
    if (!isSourceId(source) || source === '*') {
      throw new AdapterRegistryError('invalid_input', 'every source must be a controlled SourceId');
    }
    if (sources.has(source)) {
      throw new AdapterRegistryError('invalid_input', 'sources must be unique');
    }
    sources.add(source);
  }
  const personas = new Set<string>();
  for (const personaId of entry.personaIds) {
    if (!isPersonaId(personaId) || personaId === '*') {
      throw new AdapterRegistryError(
        'invalid_input',
        'every personaId must be a controlled PersonaId',
      );
    }
    if (personas.has(personaId)) {
      throw new AdapterRegistryError('invalid_input', 'personaIds must be unique');
    }
    personas.add(personaId);
  }
}

function freezeEntry(entry: AdapterRegistryEntry): AdapterRegistryEntry {
  return Object.freeze({
    ...entry,
    sources: Object.freeze([...entry.sources]),
    personaIds: Object.freeze([...entry.personaIds]),
  });
}

function copyEntry(entry: AdapterRegistryEntry): AdapterRegistryEntry {
  return freezeEntry({
    ...entry,
    sources: [...entry.sources],
    personaIds: [...entry.personaIds],
  });
}

export function createInMemoryAdapterRegistry(): AdapterRegistry {
  const entries = new Map<string, AdapterRegistryEntry>();

  return {
    register(input) {
      if (!isAdapterId(input.adapterId)) {
        throw new AdapterRegistryError('invalid_input', 'adapterId is invalid');
      }
      assertScope(input);
      assertCapabilityId(input.capabilityId);
      assertCapabilityHash(input.capabilityHash);
      assertNow(input.now, 'now');
      if (input.expiresAt !== undefined) {
        assertNow(input.expiresAt, 'expiresAt');
        if (input.expiresAt <= input.now) {
          throw new AdapterRegistryError('invalid_input', 'expiresAt must be after now');
        }
      }
      const key = input.adapterId as string;
      if (entries.has(key)) {
        throw new AdapterRegistryError('already_exists', 'adapter is already registered');
      }
      const entry: AdapterRegistryEntry = {
        adapterId: input.adapterId,
        status: 'active',
        sources: [...input.sources],
        personaIds: [...input.personaIds],
        capabilityId: input.capabilityId,
        capabilityHash: input.capabilityHash,
        createdAt: input.now,
        expiresAt: input.expiresAt ?? null,
        rotatedAt: null,
        revokedAt: null,
        version: 1,
      };
      const frozen = freezeEntry(entry);
      entries.set(key, frozen);
      return copyEntry(frozen);
    },

    rotate(input) {
      if (!isAdapterId(input.adapterId)) {
        throw new AdapterRegistryError('invalid_input', 'adapterId is invalid');
      }
      assertCapabilityId(input.capabilityId);
      assertCapabilityHash(input.capabilityHash);
      assertNow(input.now, 'now');
      if (input.expiresAt !== undefined) {
        assertNow(input.expiresAt, 'expiresAt');
        if (input.expiresAt <= input.now) {
          throw new AdapterRegistryError('invalid_input', 'expiresAt must be after now');
        }
      }
      const key = input.adapterId as string;
      const current = entries.get(key);
      if (current === undefined) {
        throw new AdapterRegistryError('not_found', 'adapter is not registered');
      }
      if (current.status === 'revoked') {
        throw new AdapterRegistryError('revoked', 'adapter is revoked');
      }
      const next = freezeEntry({
        ...current,
        capabilityId: input.capabilityId,
        capabilityHash: input.capabilityHash,
        expiresAt: input.expiresAt ?? current.expiresAt,
        rotatedAt: input.now,
        version: current.version + 1,
      });
      entries.set(key, next);
      return copyEntry(next);
    },

    revoke(input) {
      if (!isAdapterId(input.adapterId)) {
        throw new AdapterRegistryError('invalid_input', 'adapterId is invalid');
      }
      assertNow(input.now, 'now');
      const key = input.adapterId as string;
      const current = entries.get(key);
      if (current === undefined) {
        throw new AdapterRegistryError('not_found', 'adapter is not registered');
      }
      if (current.status === 'revoked') {
        return copyEntry(current);
      }
      const next = freezeEntry({
        ...current,
        status: 'revoked',
        revokedAt: input.now,
        version: current.version + 1,
      });
      entries.set(key, next);
      return copyEntry(next);
    },

    get(adapterId) {
      if (!isAdapterId(adapterId)) {
        throw new AdapterRegistryError('invalid_input', 'adapterId is invalid');
      }
      const entry = entries.get(adapterId as string);
      return entry === undefined ? null : copyEntry(entry);
    },

    list() {
      return Object.freeze(
        [...entries.values()]
          .sort((left, right) =>
            (left.adapterId as string).localeCompare(right.adapterId as string),
          )
          .map(copyEntry),
      );
    },
  };
}

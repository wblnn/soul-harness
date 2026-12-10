/**
 * Persistent Adapter Registry (CA-OPEN-16 / SH-010 E2a).
 *
 * The capability plaintext is never passed to this repository: callers provide
 * the irreversible digest only. Scope arrays are validated here as controlled
 * identifiers and stored as JSON arrays; SQLite CHECK constraints reject empty
 * arrays as a second line of defence.
 */

import {
  isAdapterId,
  isPersonaId,
  isSourceId,
  type AdapterId,
  type PersonaId,
  type SourceId,
} from '@soul-harness/contracts';

import { allRows, oneRow } from '../db/rows.js';
import { readDatabaseOf } from '../db/read.js';
import type { Store } from '../db/store.js';
import { PersistenceError } from '../errors.js';
import { withWrite } from '../tx/coordinator.js';

export const ADAPTER_REGISTRY_STATUSES = ['active', 'revoked'] as const;
export type AdapterRegistryStatus = (typeof ADAPTER_REGISTRY_STATUSES)[number];

const CAPABILITY_ID_PATTERN = /^apt_[A-Za-z0-9_-]{8,64}$/u;
const CAPABILITY_HASH_PATTERN = /^[0-9a-f]{64}$/u;

export interface AdapterRegistryRecord {
  readonly adapterId: AdapterId;
  readonly status: AdapterRegistryStatus;
  readonly sources: readonly SourceId[];
  readonly personaIds: readonly PersonaId[];
  readonly capabilityId: string;
  readonly capabilityHash: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly rotatedAt: number | null;
  readonly revokedAt: number | null;
  readonly version: number;
  readonly previousCapabilityId: string | null;
  readonly previousCapabilityHash: string | null;
  readonly previousExpiresAt: number | null;
}

export interface InsertAdapterRegistryInput {
  readonly adapterId: AdapterId;
  readonly sources: readonly SourceId[];
  readonly personaIds: readonly PersonaId[];
  readonly capabilityId: string;
  readonly capabilityHash: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface RotateAdapterRegistryInput {
  readonly adapterId: AdapterId;
  readonly capabilityId: string;
  readonly capabilityHash: string;
  readonly rotatedAt: number;
  readonly expiresAt: number;
  /** All null means the old credential is revoked immediately. */
  readonly previousCapabilityId: string | null;
  readonly previousCapabilityHash: string | null;
  readonly previousExpiresAt: number | null;
}

export interface RevokeAdapterRegistryInput {
  readonly adapterId: AdapterId;
  readonly revokedAt: number;
}

export interface AdapterRegistryRepository {
  insert(input: InsertAdapterRegistryInput): AdapterRegistryRecord;
  rotate(input: RotateAdapterRegistryInput): AdapterRegistryRecord;
  revoke(input: RevokeAdapterRegistryInput): AdapterRegistryRecord;
  get(adapterId: AdapterId): AdapterRegistryRecord | null;
  list(): readonly AdapterRegistryRecord[];
  findByCapabilityHash(hash: string): AdapterRegistryRecord | null;
}

function invalid(field: string, rule: string): never {
  throw new PersistenceError('invalid_argument', `${field} ${rule}`, { details: { field } });
}

function assertSafeInt(value: unknown, field: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalid(field, 'must be a non-negative safe integer');
  }
}

function assertCapabilityId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !CAPABILITY_ID_PATTERN.test(value)) {
    invalid('capabilityId', 'must match apt_<base64url>');
  }
}

function assertCapabilityHash(value: unknown, field = 'capabilityHash'): asserts value is string {
  if (typeof value !== 'string' || !CAPABILITY_HASH_PATTERN.test(value)) {
    invalid(field, 'must be a lowercase SHA-256 hex digest');
  }
}

function assertScope(input: {
  readonly sources: readonly unknown[];
  readonly personaIds: readonly unknown[];
}): void {
  if (!Array.isArray(input.sources) || input.sources.length === 0) {
    invalid('sources', 'must be a non-empty array');
  }
  if (!Array.isArray(input.personaIds) || input.personaIds.length === 0) {
    invalid('personaIds', 'must be a non-empty array');
  }
  const sources = new Set<string>();
  for (const source of input.sources) {
    if (!isSourceId(source) || source === '*') {
      invalid('sources', 'must contain only controlled SourceId values');
    }
    if (sources.has(source)) invalid('sources', 'must not contain duplicates');
    sources.add(source);
  }
  const personaIds = new Set<string>();
  for (const personaId of input.personaIds) {
    if (!isPersonaId(personaId) || personaId === '*') {
      invalid('personaIds', 'must contain only controlled PersonaId values');
    }
    if (personaIds.has(personaId)) invalid('personaIds', 'must not contain duplicates');
    personaIds.add(personaId);
  }
}

function mapRow(row: Record<string, unknown>): AdapterRegistryRecord {
  const sources = parseScopeJson(row['sources_json'], 'sources');
  const personaIds = parseScopeJson(row['persona_ids_json'], 'personaIds');
  for (const source of sources) {
    if (!isSourceId(source) || source === '*') invalid('sources', 'contains an invalid source');
  }
  for (const personaId of personaIds) {
    if (!isPersonaId(personaId) || personaId === '*') {
      invalid('personaIds', 'contains an invalid personaId');
    }
  }
  return {
    adapterId: String(row['adapter_id']) as AdapterId,
    status: String(row['status']) as AdapterRegistryStatus,
    sources: sources.map((value) => value as SourceId),
    personaIds: personaIds.map((value) => value as PersonaId),
    capabilityId: String(row['capability_id']),
    capabilityHash: String(row['capability_hash']),
    createdAt: Number(row['created_at']),
    expiresAt: Number(row['expires_at']),
    rotatedAt: row['rotated_at'] === null ? null : Number(row['rotated_at']),
    revokedAt: row['revoked_at'] === null ? null : Number(row['revoked_at']),
    version: Number(row['version']),
    previousCapabilityId:
      row['previous_capability_id'] === null ? null : String(row['previous_capability_id']),
    previousCapabilityHash:
      row['previous_capability_hash'] === null ? null : String(row['previous_capability_hash']),
    previousExpiresAt:
      row['previous_expires_at'] === null ? null : Number(row['previous_expires_at']),
  };
}

function parseScopeJson(value: unknown, field: string): readonly string[] {
  if (typeof value !== 'string') invalid(field, 'must be stored as JSON text');
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    invalid(field, 'must be valid JSON');
  }
  if (!Array.isArray(parsed) || parsed.length === 0) invalid(field, 'must be a non-empty array');
  for (const item of parsed) {
    if (typeof item !== 'string' || item === '*')
      invalid(field, 'must not contain wildcard values');
  }
  return parsed as string[];
}

function read(store: Store, adapterId: string): AdapterRegistryRecord | null {
  const row = oneRow<Record<string, unknown>>(
    readDatabaseOf(store).prepare('SELECT * FROM adapter_registry WHERE adapter_id = ?'),
    adapterId,
  );
  return row === undefined ? null : mapRow(row);
}

export function createAdapterRegistryRepository(store: Store): AdapterRegistryRepository {
  return {
    insert(input) {
      if (!isAdapterId(input.adapterId)) invalid('adapterId', 'must be a valid AdapterId');
      assertScope(input);
      assertCapabilityId(input.capabilityId);
      assertCapabilityHash(input.capabilityHash);
      assertSafeInt(input.createdAt, 'createdAt');
      assertSafeInt(input.expiresAt, 'expiresAt');
      if (input.expiresAt <= input.createdAt) invalid('expiresAt', 'must be after createdAt');
      withWrite(store, (tx) => {
        tx.prepare(
          `INSERT INTO adapter_registry
             (adapter_id, status, sources_json, persona_ids_json, capability_id, capability_hash,
              created_at, expires_at, rotated_at, revoked_at, version,
              previous_capability_id, previous_capability_hash, previous_expires_at)
           VALUES (?, 'active', ?, ?, ?, ?, ?, ?, NULL, NULL, 1, NULL, NULL, NULL)`,
        ).run(
          input.adapterId,
          JSON.stringify(input.sources),
          JSON.stringify(input.personaIds),
          input.capabilityId,
          input.capabilityHash,
          input.createdAt,
          input.expiresAt,
        );
      });
      const created = read(store, input.adapterId);
      if (created === null) throw new PersistenceError('not_found', 'adapter registry row missing');
      return created;
    },

    rotate(input) {
      if (!isAdapterId(input.adapterId)) invalid('adapterId', 'must be a valid AdapterId');
      assertCapabilityId(input.capabilityId);
      assertCapabilityHash(input.capabilityHash);
      assertSafeInt(input.rotatedAt, 'rotatedAt');
      assertSafeInt(input.expiresAt, 'expiresAt');
      if (input.expiresAt <= input.rotatedAt) invalid('expiresAt', 'must be after rotatedAt');
      const hasPrevious = input.previousCapabilityHash !== null;
      if (hasPrevious) {
        assertCapabilityId(input.previousCapabilityId);
        assertCapabilityHash(input.previousCapabilityHash, 'previousCapabilityHash');
        assertSafeInt(input.previousExpiresAt, 'previousExpiresAt');
      } else if (input.previousCapabilityId !== null || input.previousExpiresAt !== null) {
        invalid('previousCapabilityId', 'must be null together with previous hash');
      }
      withWrite(store, (tx) => {
        const current = oneRow<Record<string, unknown>>(
          tx.prepare('SELECT * FROM adapter_registry WHERE adapter_id = ?'),
          input.adapterId,
        );
        if (current === undefined)
          throw new PersistenceError('not_found', 'adapter is not registered');
        if (String(current['status']) === 'revoked') {
          throw new PersistenceError('invalid_argument', 'adapter is revoked');
        }
        const result = tx
          .prepare(
            `UPDATE adapter_registry SET
             capability_id = ?, capability_hash = ?, expires_at = ?, rotated_at = ?,
             version = version + 1,
             previous_capability_id = ?, previous_capability_hash = ?, previous_expires_at = ?
           WHERE adapter_id = ? AND version = ?`,
          )
          .run(
            input.capabilityId,
            input.capabilityHash,
            input.expiresAt,
            input.rotatedAt,
            input.previousCapabilityId,
            input.previousCapabilityHash,
            input.previousExpiresAt,
            input.adapterId,
            Number(current['version']),
          );
        if (Number(result.changes) !== 1) {
          throw new PersistenceError('not_found', 'adapter rotation lost a race');
        }
      });
      const rotated = read(store, input.adapterId);
      if (rotated === null) throw new PersistenceError('not_found', 'adapter registry row missing');
      return rotated;
    },

    revoke(input) {
      if (!isAdapterId(input.adapterId)) invalid('adapterId', 'must be a valid AdapterId');
      assertSafeInt(input.revokedAt, 'revokedAt');
      withWrite(store, (tx) => {
        const current = oneRow<Record<string, unknown>>(
          tx.prepare('SELECT * FROM adapter_registry WHERE adapter_id = ?'),
          input.adapterId,
        );
        if (current === undefined)
          throw new PersistenceError('not_found', 'adapter is not registered');
        if (String(current['status']) === 'revoked') return;
        const result = tx
          .prepare(
            `UPDATE adapter_registry
              SET status = 'revoked', revoked_at = ?, version = version + 1
            WHERE adapter_id = ? AND version = ?`,
          )
          .run(input.revokedAt, input.adapterId, Number(current['version']));
        if (Number(result.changes) !== 1) {
          throw new PersistenceError('not_found', 'adapter revoke lost a race');
        }
      });
      const revoked = read(store, input.adapterId);
      if (revoked === null) throw new PersistenceError('not_found', 'adapter registry row missing');
      return revoked;
    },

    get(adapterId) {
      if (!isAdapterId(adapterId)) invalid('adapterId', 'must be a valid AdapterId');
      return read(store, adapterId);
    },

    list() {
      return allRows<Record<string, unknown>>(
        readDatabaseOf(store).prepare('SELECT * FROM adapter_registry ORDER BY adapter_id'),
      ).map(mapRow);
    },

    findByCapabilityHash(hash) {
      assertCapabilityHash(hash);
      const row = oneRow<Record<string, unknown>>(
        readDatabaseOf(store).prepare(
          `SELECT * FROM adapter_registry
            WHERE capability_hash = ? OR previous_capability_hash = ?
            LIMIT 1`,
        ),
        hash,
        hash,
      );
      return row === undefined ? null : mapRow(row);
    },
  };
}

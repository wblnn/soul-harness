import type { AdapterId, PersonaId, SourceId } from '@soul-harness/contracts';
import { afterAll, describe, expect, it } from 'vitest';

import { createRepositories, type AdapterRegistryRecord, type Store } from '../src/index.js';
import { closeAll, openMigratedStore } from './helpers/fixture.js';

const NOW = 1_731_700_000_000;
const ADAPTER = 'cli' as AdapterId;
const PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC' as PersonaId;
const SOURCE = 'cli.chat' as SourceId;
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

afterAll(() => closeAll());

function setup(): Store {
  return openMigratedStore();
}

function insert(store: Store): AdapterRegistryRecord {
  return createRepositories(store).adapterRegistry.insert({
    adapterId: ADAPTER,
    sources: [SOURCE],
    personaIds: [PERSONA],
    capabilityId: 'apt_test_0001',
    capabilityHash: HASH_A,
    createdAt: NOW,
    expiresAt: NOW + 30 * 24 * 60 * 60 * 1000,
  });
}

describe('adapter registry repository', () => {
  it('round-trips the E0 shape and stores no plaintext capability', () => {
    const store = setup();
    const created = insert(store);
    expect(created).toMatchObject({
      adapterId: ADAPTER,
      status: 'active',
      sources: [SOURCE],
      personaIds: [PERSONA],
      capabilityId: 'apt_test_0001',
      capabilityHash: HASH_A,
      createdAt: NOW,
      rotatedAt: null,
      revokedAt: null,
      version: 1,
      previousCapabilityId: null,
      previousCapabilityHash: null,
      previousExpiresAt: null,
    });
    expect(JSON.stringify(created)).not.toContain('soul_apt_');
    expect(createRepositories(store).adapterRegistry.get(ADAPTER)).toStrictEqual(created);
    expect(createRepositories(store).adapterRegistry.list()).toStrictEqual([created]);
  });

  it('rejects invalid scope, hashes, identifiers and expiry', () => {
    const store = setup();
    const repo = createRepositories(store).adapterRegistry;
    expect(() =>
      repo.insert({
        adapterId: 'bad id' as AdapterId,
        sources: [SOURCE],
        personaIds: [PERSONA],
        capabilityId: 'apt_test_0001',
        capabilityHash: HASH_A,
        createdAt: NOW,
        expiresAt: NOW + 1,
      }),
    ).toThrow();
    expect(() =>
      repo.insert({
        adapterId: ADAPTER,
        sources: [],
        personaIds: [PERSONA],
        capabilityId: 'apt_test_0001',
        capabilityHash: HASH_A,
        createdAt: NOW,
        expiresAt: NOW + 1,
      }),
    ).toThrow();
    expect(() =>
      repo.insert({
        adapterId: ADAPTER,
        sources: [SOURCE],
        personaIds: [],
        capabilityId: 'apt_test_0001',
        capabilityHash: HASH_A,
        createdAt: NOW,
        expiresAt: NOW + 1,
      }),
    ).toThrow();
    expect(() =>
      repo.insert({
        adapterId: ADAPTER,
        sources: ['*' as SourceId],
        personaIds: [PERSONA],
        capabilityId: 'apt_test_0001',
        capabilityHash: HASH_A,
        createdAt: NOW,
        expiresAt: NOW + 1,
      }),
    ).toThrow();
    expect(() =>
      repo.insert({
        adapterId: ADAPTER,
        sources: [SOURCE],
        personaIds: [PERSONA],
        capabilityId: 'apt_test_0001',
        capabilityHash: 'not-a-digest',
        createdAt: NOW,
        expiresAt: NOW + 1,
      }),
    ).toThrow();
    expect(() =>
      repo.insert({
        adapterId: ADAPTER,
        sources: [SOURCE],
        personaIds: [PERSONA],
        capabilityId: 'apt_test_0001',
        capabilityHash: HASH_A,
        createdAt: NOW,
        expiresAt: NOW,
      }),
    ).toThrow();
  });

  it('rejects duplicate registry rows and capabilities', () => {
    const store = setup();
    const repo = createRepositories(store).adapterRegistry;
    insert(store);
    expect(() =>
      repo.insert({
        adapterId: ADAPTER,
        sources: [SOURCE],
        personaIds: [PERSONA],
        capabilityId: 'apt_test_0002',
        capabilityHash: HASH_B,
        createdAt: NOW,
        expiresAt: NOW + 1,
      }),
    ).toThrow();
    expect(() =>
      repo.insert({
        adapterId: 'other' as AdapterId,
        sources: [SOURCE],
        personaIds: [PERSONA],
        capabilityId: 'apt_test_0003',
        capabilityHash: HASH_A,
        createdAt: NOW,
        expiresAt: NOW + 1,
      }),
    ).toThrow();
  });

  it('rotates one current capability and finds the previous digest', () => {
    const store = setup();
    const repo = createRepositories(store).adapterRegistry;
    insert(store);
    const rotated = repo.rotate({
      adapterId: ADAPTER,
      capabilityId: 'apt_test_0002',
      capabilityHash: HASH_B,
      rotatedAt: NOW + 1000,
      expiresAt: NOW + 30 * 24 * 60 * 60 * 1000,
      previousCapabilityId: 'apt_test_0001',
      previousCapabilityHash: HASH_A,
      previousExpiresAt: NOW + 1000 + 24 * 60 * 60 * 1000,
    });
    expect(rotated).toMatchObject({
      capabilityId: 'apt_test_0002',
      capabilityHash: HASH_B,
      previousCapabilityId: 'apt_test_0001',
      previousCapabilityHash: HASH_A,
      rotatedAt: NOW + 1000,
      version: 2,
    });
    expect(repo.findByCapabilityHash(HASH_B)?.adapterId).toBe(ADAPTER);
    expect(repo.findByCapabilityHash(HASH_A)?.adapterId).toBe(ADAPTER);
  });

  it('revokes immediately and keeps the row readable', () => {
    const store = setup();
    const repo = createRepositories(store).adapterRegistry;
    insert(store);
    const revoked = repo.revoke({ adapterId: ADAPTER, revokedAt: NOW + 2000 });
    expect(revoked).toMatchObject({ status: 'revoked', revokedAt: NOW + 2000, version: 2 });
    expect(repo.revoke({ adapterId: ADAPTER, revokedAt: NOW + 3000 })).toStrictEqual(revoked);
    expect(repo.findByCapabilityHash(HASH_A)?.status).toBe('revoked');
    expect(() =>
      repo.rotate({
        adapterId: ADAPTER,
        capabilityId: 'apt_test_0002',
        capabilityHash: HASH_B,
        rotatedAt: NOW + 4000,
        expiresAt: NOW + 5000,
        previousCapabilityId: null,
        previousCapabilityHash: null,
        previousExpiresAt: null,
      }),
    ).toThrow();
  });
});

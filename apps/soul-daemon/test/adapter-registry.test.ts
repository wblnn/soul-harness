import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AdapterId, PersonaId, SourceId } from '@soul-harness/contracts';
import { createRepositories, migrate, openStore, type Store } from '@soul-harness/persistence';
import { afterEach, describe, expect, it } from 'vitest';

import { assertBearer } from '../src/api/http/auth.js';
import type { ApiTokenVerifier } from '../src/api/token.js';
import {
  ADAPTER_CAPABILITY_TTL_MS,
  equalCapabilityDigest,
  isAdapterCapabilityToken,
} from '../src/adapters/capability.js';
import {
  AdapterAuthorizationError,
  createAdapterCapabilityVerifier,
  createAdapterRegistryService,
} from '../src/adapters/registry.js';

const PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC' as PersonaId;
const OTHER_PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABD' as PersonaId;
const ADAPTER = 'cli' as AdapterId;
const OTHER_ADAPTER = 'mock' as AdapterId;
const SOURCE = 'cli.chat' as SourceId;
const OTHER_SOURCE = 'cli.other' as SourceId;
const MANAGEMENT = 'm'.repeat(43);
const NOW = 1_731_700_000_000;

const stores: Store[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'sh-e2a-'));
  dirs.push(dir);
  const store = openStore({ file: join(dir, 'soul.db') });
  migrate(store);
  stores.push(store);
  return store;
}

function deterministicRandom(): (size: number) => Uint8Array {
  let counter = 0;
  return (size: number) => {
    counter += 1;
    return new Uint8Array(size).fill(counter);
  };
}

function serviceFor(store: Store, clock: () => number, rotationOverlapMs?: number) {
  const repository = createRepositories(store).adapterRegistry;
  return createAdapterRegistryService({
    repository,
    now: clock,
    ...(rotationOverlapMs === undefined ? {} : { rotationOverlapMs }),
    randomBytes: deterministicRandom(),
  });
}

function issue(service: ReturnType<typeof serviceFor>) {
  return service.issue({
    adapterId: ADAPTER,
    sources: [SOURCE],
    personaIds: [PERSONA],
  });
}

describe('adapter registry authorization core', () => {
  it('issues a capability once and stores only its irreversible digest', () => {
    const store = makeStore();
    const service = serviceFor(store, () => NOW);
    const issued = issue(service);
    expect(issued.capability).toMatch(/^soul_apt_[A-Za-z0-9_-]{43}$/u);
    expect(issued.entry.capabilityHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(issued.entry.expiresAt).toBe(NOW + ADAPTER_CAPABILITY_TTL_MS);
    expect(issued.entry.capabilityHash).not.toContain(issued.capability);
    expect(JSON.stringify(createRepositories(store).adapterRegistry.list())).not.toContain(
      issued.capability,
    );
    expect(service.authenticate(issued.capability).capabilitySlot).toBe('current');
    expect(isAdapterCapabilityToken(issued.capability)).toBe(true);
  });

  it('enforces a 30-day TTL and rejects expiry', () => {
    const store = makeStore();
    let now = NOW;
    const service = serviceFor(store, () => now);
    const issued = issue(service);
    now = NOW + ADAPTER_CAPABILITY_TTL_MS;
    expect(() => service.authenticate(issued.capability)).toThrow(AdapterAuthorizationError);
    now = NOW + ADAPTER_CAPABILITY_TTL_MS - 1;
    expect(service.authenticate(issued.capability).capabilitySlot).toBe('current');
  });

  it('keeps exactly one previous capability for a bounded overlap', () => {
    const store = makeStore();
    let now = NOW;
    const service = serviceFor(store, () => now, 24 * 60 * 60 * 1000);
    const first = issue(service);
    now = NOW + 60 * 60 * 1000;
    const second = service.rotate(ADAPTER);
    expect(second.entry.previousCapabilityHash).toBe(first.entry.capabilityHash);
    expect(service.authenticate(first.capability).capabilitySlot).toBe('previous');
    now = NOW + 25 * 60 * 60 * 1000;
    expect(() => service.authenticate(first.capability)).toThrow(AdapterAuthorizationError);
    expect(service.authenticate(second.capability).capabilitySlot).toBe('current');
  });

  it('allows zero overlap and invalidates the old capability immediately', () => {
    const store = makeStore();
    let now = NOW;
    const service = serviceFor(store, () => now, 0);
    const first = issue(service);
    now = NOW + 1;
    service.rotate(ADAPTER);
    expect(() => service.authenticate(first.capability)).toThrow(AdapterAuthorizationError);
  });

  it('revokes immediately and never authenticates again', () => {
    const store = makeStore();
    const service = serviceFor(store, () => NOW);
    const issued = issue(service);
    const revoked = service.revoke(ADAPTER);
    expect(revoked).toMatchObject({ status: 'revoked', revokedAt: NOW });
    expect(() => service.authenticate(issued.capability)).toThrow(AdapterAuthorizationError);
    expect(service.get(ADAPTER)?.status).toBe('revoked');
  });

  it('rejects adapter/source/persona scope violations', () => {
    const store = makeStore();
    const service = serviceFor(store, () => NOW);
    const issued = issue(service);
    expect(() =>
      service.authorize(issued.entry, {
        adapterId: OTHER_ADAPTER,
        source: SOURCE,
        personaId: PERSONA,
      }),
    ).toThrow(AdapterAuthorizationError);
    expect(() =>
      service.authorize(issued.entry, {
        adapterId: ADAPTER,
        source: OTHER_SOURCE,
        personaId: PERSONA,
      }),
    ).toThrow(AdapterAuthorizationError);
    expect(() =>
      service.authorize(issued.entry, {
        adapterId: ADAPTER,
        source: SOURCE,
        personaId: OTHER_PERSONA,
      }),
    ).toThrow(AdapterAuthorizationError);
    expect(() =>
      service.authorize(issued.entry, {
        adapterId: ADAPTER,
        source: SOURCE,
        personaId: PERSONA,
      }),
    ).not.toThrow();
  });

  it('rejects management Bearer and adapter capability at the wrong verifier', () => {
    const store = makeStore();
    const service = serviceFor(store, () => NOW);
    const issued = issue(service);
    const managementVerifier: ApiTokenVerifier = { verify: (token) => token === MANAGEMENT };
    expect(() => assertBearer(`Bearer ${MANAGEMENT}`, managementVerifier)).not.toThrow();
    expect(() => assertBearer(`Bearer ${issued.capability}`, managementVerifier)).toThrow();
    expect(createAdapterCapabilityVerifier(service).verify(MANAGEMENT)).toBe(false);
    expect(createAdapterCapabilityVerifier(service).verify(issued.capability)).toBe(true);
  });

  it('compares digests in constant time and rejects malformed or duplicate values', () => {
    const store = makeStore();
    const service = serviceFor(store, () => NOW);
    const issued = issue(service);
    expect(equalCapabilityDigest(issued.entry.capabilityHash, issued.entry.capabilityHash)).toBe(
      true,
    );
    expect(equalCapabilityDigest(issued.entry.capabilityHash, 'b'.repeat(64))).toBe(false);
    expect(equalCapabilityDigest('short', 'b'.repeat(64))).toBe(false);
    expect(() =>
      service.issue({
        adapterId: ADAPTER,
        sources: [SOURCE],
        personaIds: [PERSONA],
      }),
    ).toThrow(AdapterAuthorizationError);
    expect(() => service.authenticate('not-a-capability')).toThrow(AdapterAuthorizationError);
  });
});

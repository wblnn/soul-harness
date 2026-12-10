import type { AdapterId, PersonaId, SourceId } from '@soul-harness/contracts';
import { describe, expect, it } from 'vitest';

import {
  AdapterRegistryError,
  createInMemoryAdapterRegistry,
  type RegisterAdapterInput,
} from '../src/index.js';

const ADAPTER = 'cli' as AdapterId;
const PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC' as PersonaId;
const SOURCE = 'cli.chat' as SourceId;

function input(overrides: Partial<RegisterAdapterInput> = {}): RegisterAdapterInput {
  return {
    adapterId: ADAPTER,
    sources: [SOURCE],
    personaIds: [PERSONA],
    capabilityId: 'apt_test_0001',
    capabilityHash: 'hash_0123456789abcdef',
    now: 1000,
    ...overrides,
  };
}

describe('in-memory adapter registry', () => {
  it('registers, reads and lists a frozen entry', () => {
    const registry = createInMemoryAdapterRegistry();
    const entry = registry.register(input());
    expect(entry).toMatchObject({
      adapterId: ADAPTER,
      status: 'active',
      sources: [SOURCE],
      personaIds: [PERSONA],
      capabilityId: 'apt_test_0001',
      capabilityHash: 'hash_0123456789abcdef',
      createdAt: 1000,
      expiresAt: null,
      rotatedAt: null,
      revokedAt: null,
      version: 1,
    });
    expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.isFrozen(entry.sources)).toBe(true);
    expect(registry.get(ADAPTER)).toStrictEqual(entry);
    expect(registry.list()).toHaveLength(1);
    expect(registry.list()[0]).toStrictEqual(entry);
  });

  it('freezes returned entries and arrays', () => {
    const registry = createInMemoryAdapterRegistry();
    const entry = registry.register(input());
    expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.isFrozen(entry.sources)).toBe(true);
    expect(Object.isFrozen(entry.personaIds)).toBe(true);
    expect(registry.get(ADAPTER)).toStrictEqual(entry);
  });

  it('rejects empty scopes and wildcard scope', () => {
    const registry = createInMemoryAdapterRegistry();
    expect(() => registry.register(input({ sources: [] }))).toThrow(AdapterRegistryError);
    expect(() => registry.register(input({ personaIds: [] }))).toThrow(AdapterRegistryError);
    expect(() => registry.register(input({ sources: ['*' as SourceId] }))).toThrow(
      AdapterRegistryError,
    );
    expect(() => registry.register(input({ personaIds: ['*' as PersonaId] }))).toThrow(
      AdapterRegistryError,
    );
  });

  it('rejects invalid and duplicate identifiers', () => {
    const registry = createInMemoryAdapterRegistry();
    expect(() => registry.register(input({ adapterId: 'bad id' as AdapterId }))).toThrow(
      AdapterRegistryError,
    );
    expect(() => registry.register(input({ sources: ['Bad Source' as SourceId] }))).toThrow(
      AdapterRegistryError,
    );
    expect(() => registry.register(input({ personaIds: ['bad' as PersonaId] }))).toThrow(
      AdapterRegistryError,
    );
    expect(() => registry.register(input({ capabilityId: 'bad id' }))).toThrow(
      AdapterRegistryError,
    );
    expect(() => registry.register(input({ capabilityHash: '' }))).toThrow(AdapterRegistryError);
    registry.register(input());
    expect(() => registry.register(input())).toThrow(AdapterRegistryError);
  });

  it('rotates capability metadata and revokes without losing scope', () => {
    const registry = createInMemoryAdapterRegistry();
    registry.register(input());
    const rotated = registry.rotate({
      adapterId: ADAPTER,
      capabilityId: 'apt_test_0002',
      capabilityHash: 'hash_0123456789abcdea',
      now: 2000,
    });
    expect(rotated).toMatchObject({
      capabilityId: 'apt_test_0002',
      capabilityHash: 'hash_0123456789abcdea',
      rotatedAt: 2000,
      version: 2,
      sources: [SOURCE],
      personaIds: [PERSONA],
    });
    const revoked = registry.revoke({ adapterId: ADAPTER, now: 3000 });
    expect(revoked).toMatchObject({
      status: 'revoked',
      revokedAt: 3000,
      version: 3,
    });
    expect(registry.revoke({ adapterId: ADAPTER, now: 4000 })).toStrictEqual(revoked);
    expect(() =>
      registry.rotate({
        adapterId: ADAPTER,
        capabilityId: 'apt_test_0003',
        capabilityHash: 'hash_0123456789abcdeb',
        now: 5000,
      }),
    ).toThrow(AdapterRegistryError);
  });

  it('rejects unknown adapters and invalid expiry', () => {
    const registry = createInMemoryAdapterRegistry();
    expect(() =>
      registry.rotate({
        adapterId: ADAPTER,
        capabilityId: 'apt_test_0002',
        capabilityHash: 'hash_0123456789abcdea',
        now: 2000,
      }),
    ).toThrow(AdapterRegistryError);
    expect(() => registry.revoke({ adapterId: ADAPTER, now: 2000 })).toThrow(AdapterRegistryError);
    expect(() => registry.register(input({ expiresAt: 1000 }))).toThrow(AdapterRegistryError);
  });
});

import type { AdapterEventRef, AdapterId, PersonaId, SourceId } from '@soul-harness/contracts';
import { describe, expect, it } from 'vitest';

import type { AdapterFetch, AdapterFetchResponse } from '../src/index.js';
import { createMockAdapter } from '../src/testing/index.js';

const PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC' as PersonaId;
const ADAPTER = 'mock' as AdapterId;
const SOURCE = 'mock.chat' as SourceId;
const REF = 'mock-e5-1' as AdapterEventRef;

function response(): AdapterFetchResponse {
  return {
    status: 202,
    async json() {
      return { eventId: 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABC', status: 'accepted' };
    },
  };
}

function random(): (size: number) => Uint8Array {
  let counter = 0;
  return (size) => {
    counter += 1;
    return new Uint8Array(size).fill(counter);
  };
}

describe('mock adapter', () => {
  it('uses the SDK delivery and client with an injectable marker/fetch/clock', async () => {
    const bodies: string[] = [];
    const fetchImpl: AdapterFetch = async (_url, init) => {
      bodies.push(init.body);
      return response();
    };
    const mock = createMockAdapter({
      endpoint: 'http://127.0.0.1:18700/v1/stimuli',
      capability: 'cap_test_0123456789',
      personaId: PERSONA,
      adapterId: ADAPTER,
      source: SOURCE,
      adapterEventRef: REF,
      fetch: fetchImpl,
      clock: () => 1234,
      randomBytes: random(),
    });
    expect(mock.marker).toMatch(/^mock_marker_/);
    await mock.send();
    await mock.send();
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toBe(bodies[1]);
    expect(bodies[0]).toContain(mock.marker);
    expect(JSON.parse(bodies[0] ?? '{}')['receivedAt']).toBeUndefined();
  });

  it('generates a distinct marker per instance', () => {
    const one = createMockAdapter({
      endpoint: 'http://127.0.0.1:18700/v1/stimuli',
      capability: 'cap_test_0123456789',
      personaId: PERSONA,
      adapterId: ADAPTER,
      source: SOURCE,
      adapterEventRef: REF,
      fetch: async () => response(),
    });
    const two = createMockAdapter({
      endpoint: 'http://127.0.0.1:18700/v1/stimuli',
      capability: 'cap_test_0123456789',
      personaId: PERSONA,
      adapterId: ADAPTER,
      source: SOURCE,
      adapterEventRef: REF,
      fetch: async () => response(),
    });
    expect(one.marker).not.toBe(two.marker);
  });

  it('does not expose the testing module from the main SDK index', async () => {
    const main = (await import('../src/index.js')) as Record<string, unknown>;
    expect(main['createMockAdapter']).toBeUndefined();
  });
});

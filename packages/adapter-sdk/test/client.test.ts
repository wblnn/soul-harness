import type { AdapterEventRef, AdapterId, PersonaId, SourceId } from '@soul-harness/contracts';
import { describe, expect, it } from 'vitest';

import {
  AdapterSdkError,
  createAdapterClient,
  createDelivery,
  type AdapterFetch,
  type AdapterFetchResponse,
} from '../src/index.js';

const PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC' as PersonaId;
const ADAPTER = 'cli' as AdapterId;
const SOURCE = 'cli.chat' as SourceId;
const REF = 'cli-0002' as AdapterEventRef;

function delivery() {
  return createDelivery({
    personaId: PERSONA,
    adapterId: ADAPTER,
    source: SOURCE,
    adapterEventRef: REF,
    payload: { kind: 'text.plain', version: 1, text: 'hello' },
  });
}

function response(status: number, body: unknown): AdapterFetchResponse {
  return {
    status,
    async json() {
      return body;
    },
  };
}

describe('adapter client', () => {
  it('sends one POST with the capability and a closed stimulus body', async () => {
    const calls: Array<{
      url: string;
      init: { method: string; headers: Record<string, string>; body: string };
    }> = [];
    const fetch: AdapterFetch = async (url, init) => {
      calls.push({ url, init });
      return response(202, { eventId: 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABC', status: 'accepted' });
    };
    const client = createAdapterClient({
      endpoint: 'http://127.0.0.1:18700/v1/stimuli',
      capability: 'soul_apt_test_capability',
      fetch,
      clock: () => 1234,
    });
    const sent = await client.send(delivery().stimulus);
    expect(sent).toMatchObject({
      status: 202,
      sentAt: 1234,
      ack: { eventId: 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABC', status: 'accepted' },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://127.0.0.1:18700/v1/stimuli');
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.headers['authorization']).toBe('Bearer soul_apt_test_capability');
    const body = JSON.parse(calls[0]?.init.body ?? '{}') as Record<string, unknown>;
    expect(body['schema']).toBe('soul.stimulus.input.v1');
    expect(body['receivedAt']).toBeUndefined();
  });

  it('accepts a duplicate ACK and preserves the same nonce on retry', async () => {
    const bodies: string[] = [];
    const fetch: AdapterFetch = async (_url, init) => {
      bodies.push(init.body);
      return response(200, { eventId: 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABC', status: 'accepted' });
    };
    const client = createAdapterClient({
      endpoint: 'http://127.0.0.1:18700/v1/stimuli',
      capability: 'soul_apt_test_capability',
      fetch,
    });
    const one = delivery();
    await client.send(one.stimulus);
    await client.send(one.stimulus);
    expect(bodies[0]).toBe(bodies[1]);
  });

  it('does not read an error response body and reports only the status', async () => {
    const fetch: AdapterFetch = async () => ({
      status: 403,
      async json() {
        throw new Error('must not be called');
      },
    });
    const client = createAdapterClient({
      endpoint: 'http://127.0.0.1:18700/v1/stimuli',
      capability: 'soul_apt_test_capability',
      fetch,
    });
    await expect(client.send(delivery().stimulus)).rejects.toMatchObject({
      code: 'http',
      status: 403,
    });
  });

  it('rejects a non-ACK response', async () => {
    const fetch: AdapterFetch = async () => response(202, { ok: true });
    const client = createAdapterClient({
      endpoint: 'http://127.0.0.1:18700/v1/stimuli',
      capability: 'soul_apt_test_capability',
      fetch,
    });
    await expect(client.send(delivery().stimulus)).rejects.toBeInstanceOf(AdapterSdkError);
    await expect(client.send(delivery().stimulus)).rejects.toMatchObject({
      code: 'invalid_response',
    });
  });

  it('rejects an invalid endpoint or capability at construction', () => {
    expect(() =>
      createAdapterClient({
        endpoint: 'file:///tmp/x',
        capability: 'soul_apt_test_capability',
        fetch: async () => response(202, {}),
      }),
    ).toThrow(AdapterSdkError);
    expect(() =>
      createAdapterClient({
        endpoint: 'http://127.0.0.1:18700/v1/stimuli',
        capability: 'bad token',
        fetch: async () => response(202, {}),
      }),
    ).toThrow(AdapterSdkError);
  });
});

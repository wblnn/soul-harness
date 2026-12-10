import type {
  AdapterEventRef,
  AdapterId,
  PersonaId,
  SourceId,
  StimulusInputV1,
} from '@soul-harness/contracts';
import { describe, expect, it } from 'vitest';

import {
  AdapterSdkError,
  buildStimulusInput,
  createDelivery,
  generateRequestNonce,
  validateStimulusInput,
} from '../src/index.js';

const PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC' as PersonaId;
const ADAPTER = 'cli' as AdapterId;
const SOURCE = 'cli.chat' as SourceId;
const REF = 'cli-0001' as AdapterEventRef;

function payload(): { kind: string; version: number; text: string } {
  return { kind: 'text.plain', version: 1, text: 'hello' };
}

function draft() {
  return {
    personaId: PERSONA,
    adapterId: ADAPTER,
    source: SOURCE,
    adapterEventRef: REF,
    payload: payload(),
  };
}

describe('stimulus input', () => {
  it('builds a closed soul.stimulus.input.v1 and freezes it', () => {
    const stimulus = buildStimulusInput(draft());
    expect(stimulus.schema).toBe('soul.stimulus.input.v1');
    expect(stimulus.personaId).toBe(PERSONA);
    expect(stimulus.adapterId).toBe(ADAPTER);
    expect(stimulus.source).toBe(SOURCE);
    expect(stimulus.adapterEventRef).toBe(REF);
    expect(Object.isFrozen(stimulus)).toBe(true);
    expect(Object.isFrozen(stimulus.payload)).toBe(true);
  });

  it('rejects a receivedAt field instead of trusting or overwriting it', () => {
    const stimulus = buildStimulusInput(draft()) as StimulusInputV1 & { receivedAt?: number };
    expect(() => validateStimulusInput({ ...stimulus, receivedAt: 1 })).toThrow(AdapterSdkError);
  });

  it('rejects unknown top-level fields', () => {
    const stimulus = buildStimulusInput(draft());
    expect(() => validateStimulusInput({ ...stimulus, extra: true })).toThrow(AdapterSdkError);
  });

  it('rejects an invalid payload shape', () => {
    expect(() =>
      validateStimulusInput({
        ...buildStimulusInput(draft()),
        payload: { kind: 'text.plain' },
      }),
    ).toThrow(AdapterSdkError);
  });

  it('rejects an invalid adapterEventRef or persona', () => {
    expect(() =>
      buildStimulusInput({ ...draft(), adapterEventRef: 'bad ref' as AdapterEventRef }),
    ).toThrow(AdapterSdkError);
    expect(() =>
      buildStimulusInput({ ...draft(), personaId: 'not-a-persona' as PersonaId }),
    ).toThrow(AdapterSdkError);
  });
});

describe('request nonce', () => {
  it('is at least 96 bits and matches the contract pattern', () => {
    const nonce = generateRequestNonce();
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{16,64}$/u);
    expect(Buffer.from(nonce, 'base64url').byteLength).toBeGreaterThanOrEqual(12);
  });

  it('is not body-derived and differs between logical deliveries', () => {
    const one = buildStimulusInput(draft());
    const two = buildStimulusInput({ ...draft(), payload: payload() });
    expect(one.requestNonce).not.toBe(two.requestNonce);
  });

  it('can be deterministic when randomBytes is injected', () => {
    const fixed = (): Uint8Array => new Uint8Array(16).fill(7);
    const one = buildStimulusInput(draft(), { randomBytes: fixed });
    const two = buildStimulusInput({ ...draft(), payload: payload() }, { randomBytes: fixed });
    expect(one.requestNonce).toBe(two.requestNonce);
  });

  it('reuses the same nonce and ref when the same delivery is sent twice', () => {
    const delivery = createDelivery(draft());
    const first = delivery.stimulus;
    const retry = delivery.stimulus;
    expect(retry.requestNonce).toBe(first.requestNonce);
    expect(retry.adapterEventRef).toBe(first.adapterEventRef);
  });
});

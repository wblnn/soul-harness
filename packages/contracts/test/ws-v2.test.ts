import { describe, expect, it } from 'vitest';

import { ERROR_CODES } from '../src/errors/codes.js';
import { SCHEMAS, SCHEMA_IDS, type SchemaId } from '../src/schemas/index.js';
import {
  WS_V1_SUBPROTOCOL,
  WS_V2_SUBPROTOCOL,
  selectWsSubprotocol,
} from '../src/ws/subprotocol.js';
import { WS_V2_ERROR_CODES } from '../src/ws/v2.js';

const V2_SCHEMA_IDS = [
  'soul.ws.v2.auth',
  'soul.ws.v2.pull',
  'soul.ws.v2.hello',
  'soul.ws.v2.snapshot',
  'soul.ws.v2.event_snapshot',
  'soul.ws.v2.snapshot_complete',
  'soul.ws.v2.event_status',
  'soul.ws.v2.projection_membership',
  'soul.ws.v2.projection_invalidation',
  'soul.ws.v2.error',
  'soul.ws.v2.shutting_down',
] as const satisfies readonly SchemaId[];

const FORBIDDEN_CONTENT_FIELDS = [
  'body',
  'candidateBody',
  'content',
  'contentEnc',
  'content_enc',
  'ciphertext',
  'fingerprint',
  'contentFingerprint',
  'content_fingerprint',
  'plaintext',
  'summary',
  'archiveRef',
  'outboxId',
  'notificationId',
];

describe('soul.ws.v2 registry', () => {
  it('registers all eleven v2 messages', () => {
    for (const id of V2_SCHEMA_IDS) {
      expect(SCHEMA_IDS, id).toContain(id);
      expect(SCHEMAS[id]).toBeDefined();
    }
    expect(SCHEMA_IDS.filter((id) => id.startsWith('soul.ws.v2.')).sort()).toEqual(
      [...V2_SCHEMA_IDS].sort(),
    );
  });

  it('keeps v2 error codes separate from the v1 ErrorCode catalog', () => {
    for (const code of WS_V2_ERROR_CODES) {
      expect(ERROR_CODES).not.toContain(code);
    }
  });

  it('event_status has no content-bearing or internal fields', () => {
    const branches = SCHEMAS['soul.ws.v2.event_status']['oneOf'] as ReadonlyArray<
      Record<string, unknown>
    >;
    const propertyNames = new Set<string>();
    for (const branch of branches) {
      for (const name of Object.keys(branch['properties'] as Record<string, unknown>)) {
        propertyNames.add(name);
      }
    }
    expect([...propertyNames].sort()).toEqual([
      'eventId',
      'personaId',
      'sequence',
      'status',
      'statusReason',
      'type',
    ]);
    for (const forbidden of FORBIDDEN_CONTENT_FIELDS) {
      expect(propertyNames.has(forbidden), forbidden).toBe(false);
    }
  });

  it('event_snapshot events do not carry content or internal IDs', () => {
    const properties = SCHEMAS['soul.ws.v2.event_snapshot']['properties'] as Record<
      string,
      unknown
    >;
    const events = properties['events'] as Record<string, unknown>;
    const items = events['items'] as Record<string, unknown>;
    const branches = items['oneOf'] as ReadonlyArray<Record<string, unknown>>;
    for (const branch of branches) {
      const propertyNames = Object.keys(branch['properties'] as Record<string, unknown>);
      for (const forbidden of FORBIDDEN_CONTENT_FIELDS) {
        expect(propertyNames, forbidden).not.toContain(forbidden);
      }
    }
  });

  it('v2 fixture-bearing schemas remain closed at the message boundary', () => {
    for (const id of V2_SCHEMA_IDS) {
      const schema = SCHEMAS[id];
      if (id === 'soul.ws.v2.event_status') {
        const branches = schema['oneOf'] as ReadonlyArray<Record<string, unknown>>;
        expect(branches.every((branch) => branch['additionalProperties'] === false)).toBe(true);
      } else {
        expect(schema['additionalProperties'], id).toBe(false);
      }
    }
  });
});

describe('v2 subprotocol selection', () => {
  it('prefers v2 when both protocols are offered', () => {
    expect(selectWsSubprotocol(`${WS_V1_SUBPROTOCOL}, ${WS_V2_SUBPROTOCOL}`)).toBe(
      WS_V2_SUBPROTOCOL,
    );
    expect(selectWsSubprotocol(`${WS_V2_SUBPROTOCOL}, ${WS_V1_SUBPROTOCOL}`)).toBe(
      WS_V2_SUBPROTOCOL,
    );
  });

  it('keeps v1-only clients on v1', () => {
    expect(selectWsSubprotocol(WS_V1_SUBPROTOCOL)).toBe(WS_V1_SUBPROTOCOL);
    expect(selectWsSubprotocol(` ${WS_V1_SUBPROTOCOL} `)).toBe(WS_V1_SUBPROTOCOL);
  });

  it('returns the reject signal when no supported protocol is offered', () => {
    expect(selectWsSubprotocol(undefined)).toBeNull();
    expect(selectWsSubprotocol(null)).toBeNull();
    expect(selectWsSubprotocol('')).toBeNull();
    expect(selectWsSubprotocol('other')).toBeNull();
    expect(selectWsSubprotocol('soul.ws.v2x')).toBeNull();
  });
});

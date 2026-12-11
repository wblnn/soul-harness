/**
 * Mock adapter for SH-010 E5.
 *
 * Exported only from `@soul-harness/adapter-sdk/testing`; never from the main
 * index and never imported by Daemon production code.
 */

import { randomBytes as nodeRandomBytes } from 'node:crypto';

import type {
  AdapterEventRef,
  AdapterId,
  PersonaId,
  SourceId,
  StimulusPayload,
} from '@soul-harness/contracts';

import {
  createAdapterClient,
  createDelivery,
  type AdapterFetch,
  type AdapterSendResult,
} from '../index.js';

export interface MockAdapterOptions {
  readonly endpoint: string;
  readonly capability: string;
  readonly personaId: PersonaId;
  readonly adapterId: AdapterId;
  readonly source: SourceId;
  readonly adapterEventRef: AdapterEventRef;
  readonly payload?: StimulusPayload;
  readonly occurredAt?: number;
  /** Optional deterministic marker; generated when omitted. */
  readonly marker?: string;
  readonly fetch?: AdapterFetch;
  readonly clock?: () => number;
  readonly randomBytes?: (size: number) => Uint8Array;
}

export interface MockAdapter {
  /** Unique per mock instance unless explicitly supplied. */
  readonly marker: string;
  /** The exact delivery that every send/retry reuses. */
  readonly stimulus: ReturnType<typeof createDelivery>['stimulus'];
  send(): Promise<AdapterSendResult>;
}

function markerFrom(bytes: Uint8Array): string {
  return `mock_marker_${Buffer.from(bytes).toString('base64url')}`;
}

export function createMockAdapter(options: MockAdapterOptions): MockAdapter {
  const random = options.randomBytes ?? nodeRandomBytes;
  let marker = options.marker;
  if (marker === undefined) {
    const bytes = random(16);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 16) {
      throw new Error('mock marker random source must return 16 bytes');
    }
    marker = markerFrom(bytes);
  }
  const payload = options.payload ?? {
    kind: 'text.plain',
    version: 1,
    text: marker,
  };
  const delivery = createDelivery(
    {
      personaId: options.personaId,
      adapterId: options.adapterId,
      source: options.source,
      adapterEventRef: options.adapterEventRef,
      payload,
      ...(options.occurredAt === undefined ? {} : { occurredAt: options.occurredAt }),
    },
    options.randomBytes === undefined ? {} : { randomBytes: options.randomBytes },
  );
  const client = createAdapterClient({
    endpoint: options.endpoint,
    capability: options.capability,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  return Object.freeze({
    marker,
    stimulus: delivery.stimulus,
    send: () => client.send(delivery.stimulus),
  });
}

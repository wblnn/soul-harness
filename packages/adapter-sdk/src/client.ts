/**
 * Client-side capability transport (SH-010 E1 only).
 *
 * This is an HTTP client for one logical delivery. It does not issue or verify
 * capabilities, does not retry automatically, and does not know about Daemon
 * routes beyond the E0 endpoint shape. Real HTTP integration belongs to E3.
 */

import {
  isEventId,
  isEventStatus,
  type AckResponse,
  type StimulusInputV1,
} from '@soul-harness/contracts';

import { AdapterSdkError } from './errors.js';
import { validateStimulusInput } from './stimulus.js';

export interface AdapterFetchResponse {
  readonly status: number;
  json(): Promise<unknown>;
}

export type AdapterFetch = (
  url: string,
  init: {
    readonly method: 'POST';
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
  },
) => Promise<AdapterFetchResponse>;

export interface AdapterClientOptions {
  /** Loopback endpoint, e.g. `http://127.0.0.1:18700/v1/stimuli`. */
  readonly endpoint: string;
  /** Per-adapter capability; never a management Bearer. */
  readonly capability: string;
  /** Injectable for tests. Defaults to global fetch. */
  readonly fetch?: AdapterFetch;
  /** Observable send time; injectable for tests. */
  readonly clock?: () => number;
}

export interface AdapterSendResult {
  readonly status: 200 | 202;
  readonly ack: AckResponse;
  readonly sentAt: number;
}

const CAPABILITY_MIN_LENGTH = 8;

export function createAdapterClient(options: AdapterClientOptions): {
  send(stimulus: StimulusInputV1): Promise<AdapterSendResult>;
} {
  if (options === null || typeof options !== 'object') {
    throw new AdapterSdkError('invalid_endpoint', 'client options are required');
  }
  if (typeof options.capability !== 'string' || options.capability.length < CAPABILITY_MIN_LENGTH) {
    throw new AdapterSdkError('invalid_capability', 'capability must be a non-empty token');
  }
  for (let index = 0; index < options.capability.length; index += 1) {
    const code = options.capability.charCodeAt(index);
    if (code <= 32 || code === 127) {
      throw new AdapterSdkError('invalid_capability', 'capability must not contain whitespace');
    }
  }
  let endpoint: URL;
  try {
    endpoint = new URL(options.endpoint);
  } catch {
    throw new AdapterSdkError('invalid_endpoint', 'endpoint must be a valid URL');
  }
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
    throw new AdapterSdkError('invalid_endpoint', 'endpoint must use http or https');
  }
  const fetchImpl = options.fetch ?? (globalThis.fetch as AdapterFetch | undefined);
  if (typeof fetchImpl !== 'function') {
    throw new AdapterSdkError('network', 'fetch is not available');
  }
  const clock = options.clock ?? Date.now;
  const url = endpoint.toString();
  const capability = options.capability;

  return {
    async send(stimulus: StimulusInputV1): Promise<AdapterSendResult> {
      const validated = validateStimulusInput(stimulus);
      let sentAt: number;
      try {
        sentAt = clock();
      } catch (error) {
        throw new AdapterSdkError('network', 'clock failed', { cause: error });
      }
      let response: AdapterFetchResponse;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${capability}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify(validated),
        });
      } catch (error) {
        throw new AdapterSdkError('network', 'stimulus request failed', { cause: error });
      }
      if (response.status !== 200 && response.status !== 202) {
        throw new AdapterSdkError('http', 'stimulus request was rejected', {
          status: response.status,
        });
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        throw new AdapterSdkError('invalid_response', 'response was not JSON', {
          cause: error,
          status: response.status,
        });
      }
      if (
        typeof body !== 'object' ||
        body === null ||
        !isEventId((body as { readonly eventId?: unknown }).eventId) ||
        !isEventStatus((body as { readonly status?: unknown }).status)
      ) {
        throw new AdapterSdkError('invalid_response', 'response was not an ACK', {
          status: response.status,
        });
      }
      return Object.freeze({
        status: response.status,
        ack: Object.freeze({
          eventId: (body as { readonly eventId: AckResponse['eventId'] }).eventId,
          status: (body as { readonly status: AckResponse['status'] }).status,
        }),
        sentAt,
      });
    },
  };
}

/**
 * `requestNonce` generation (SH-010 E1).
 *
 * The nonce is independent of the payload: this module has no payload
 * parameter, and callers cannot derive it from body content. Sixteen random
 * bytes = 128 bits, above the 96-bit floor. A caller retrying one logical
 * delivery must reuse the returned string; a new logical delivery must call
 * this function again.
 */

import { randomBytes as nodeRandomBytes } from 'node:crypto';

import { isRequestNonce, parseRequestNonce, type RequestNonce } from '@soul-harness/contracts';

import { AdapterSdkError } from './errors.js';

const NONCE_BYTES = 16;
const MIN_NONCE_BYTES = 12; // 96 bits

export interface NonceOptions {
  /** Injectable for deterministic tests. Must return at least 96 bits. */
  readonly randomBytes?: (size: number) => Uint8Array;
}

export function generateRequestNonce(options: NonceOptions = {}): RequestNonce {
  const random = options.randomBytes ?? nodeRandomBytes;
  let bytes: Uint8Array;
  try {
    bytes = random(NONCE_BYTES);
  } catch (error) {
    throw new AdapterSdkError('invalid_nonce', 'nonce source failed', { cause: error });
  }
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < MIN_NONCE_BYTES) {
    throw new AdapterSdkError('invalid_nonce', 'nonce source returned fewer than 96 bits');
  }
  const value = Buffer.from(bytes).toString('base64url');
  if (!isRequestNonce(value)) {
    throw new AdapterSdkError('invalid_nonce', 'generated nonce is not a valid request nonce');
  }
  const parsed = parseRequestNonce(value);
  if (parsed === null) {
    throw new AdapterSdkError('invalid_nonce', 'nonce is not valid');
  }
  return parsed;
}

/** Validates a caller-supplied nonce without generating a different value. */
export function requireRequestNonce(value: unknown): RequestNonce {
  if (!isRequestNonce(value)) {
    throw new AdapterSdkError('invalid_nonce', 'requestNonce must match the contracts pattern');
  }
  const parsed = parseRequestNonce(value);
  if (parsed === null) {
    throw new AdapterSdkError('invalid_nonce', 'nonce is not valid');
  }
  return parsed;
}

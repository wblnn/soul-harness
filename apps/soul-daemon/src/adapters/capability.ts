/**
 * Adapter capability primitives (CA-OPEN-16 / SH-010 E2a).
 *
 * Plaintext capability exists only in the caller's return value. The Registry
 * stores the irreversible SHA-256 digest. Comparison uses `timingSafeEqual`.
 * This module is not an HTTP verifier and is never used for the management
 * Bearer.
 */

import { createHash, randomBytes as nodeRandomBytes, timingSafeEqual } from 'node:crypto';

export const ADAPTER_CAPABILITY_PREFIX = 'soul_apt_';
export const ADAPTER_CAPABILITY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const ADAPTER_CAPABILITY_MAX_OVERLAP_MS = 24 * 60 * 60 * 1000;
export const ADAPTER_CAPABILITY_PATTERN = /^soul_apt_[A-Za-z0-9_-]{43}$/u;
const CAPABILITY_ID_PATTERN = /^apt_[A-Za-z0-9_-]{22}$/u;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/u;

export interface IssuedCapability {
  readonly token: string;
  readonly capabilityId: string;
  readonly digest: string;
}

export interface CapabilityRandom {
  readonly randomBytes?: (size: number) => Uint8Array;
}

function randomBytes(size: number): Uint8Array {
  return nodeRandomBytes(size);
}

export function isAdapterCapabilityToken(value: unknown): value is string {
  return typeof value === 'string' && ADAPTER_CAPABILITY_PATTERN.test(value);
}

export function isCapabilityDigest(value: unknown): value is string {
  return typeof value === 'string' && DIGEST_PATTERN.test(value);
}

export function issueAdapterCapability(options: CapabilityRandom = {}): IssuedCapability {
  const random = options.randomBytes ?? randomBytes;
  let tokenBytes: Uint8Array;
  let idBytes: Uint8Array;
  try {
    tokenBytes = random(32);
    idBytes = random(16);
  } catch (error) {
    throw new Error('capability random source failed', { cause: error });
  }
  if (!(tokenBytes instanceof Uint8Array) || tokenBytes.byteLength !== 32) {
    throw new Error('capability random source must return 32 bytes');
  }
  if (!(idBytes instanceof Uint8Array) || idBytes.byteLength !== 16) {
    throw new Error('capability id random source must return 16 bytes');
  }
  const token = `${ADAPTER_CAPABILITY_PREFIX}${Buffer.from(tokenBytes).toString('base64url')}`;
  const capabilityId = `apt_${Buffer.from(idBytes).toString('base64url')}`;
  if (!isAdapterCapabilityToken(token) || !CAPABILITY_ID_PATTERN.test(capabilityId)) {
    throw new Error('generated capability is not well formed');
  }
  return { token, capabilityId, digest: digestAdapterCapability(token) };
}

/** SHA-256 hex digest. The plaintext never reaches storage or logs. */
export function digestAdapterCapability(token: string): string {
  if (!isAdapterCapabilityToken(token)) {
    throw new Error('capability token is not well formed');
  }
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Constant-time comparison of two lowercase SHA-256 hex digests. */
export function equalCapabilityDigest(left: string, right: string): boolean {
  if (!isCapabilityDigest(left) || !isCapabilityDigest(right)) return false;
  const leftBytes = Buffer.from(left, 'hex');
  const rightBytes = Buffer.from(right, 'hex');
  if (leftBytes.byteLength !== rightBytes.byteLength) return false;
  return timingSafeEqual(leftBytes, rightBytes);
}

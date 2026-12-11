/** Per-capability stimulus rate limiting (SH-010 E3). */

import { TokenBucket } from '../api/http/limits.js';

export interface AdapterRateLimiterOptions {
  readonly refillPerSecond: number;
  readonly burst: number;
  /** Monotonic clock. Tests inject one; production defaults to performance.now(). */
  readonly clock?: () => number;
}

export interface AdapterRateLimiter {
  /** Returns false without writing or buffering when this capability is over budget. */
  take(capabilityId: string): boolean;
}

export function createAdapterRateLimiter(options: AdapterRateLimiterOptions): AdapterRateLimiter {
  const buckets = new Map<string, TokenBucket>();
  return {
    take(capabilityId) {
      let bucket = buckets.get(capabilityId);
      if (bucket === undefined) {
        bucket = new TokenBucket({
          capacity: options.burst,
          refillPerSecond: options.refillPerSecond,
          ...(options.clock === undefined ? {} : { clock: options.clock }),
        });
        buckets.set(capabilityId, bucket);
      }
      return bucket.take();
    },
  };
}

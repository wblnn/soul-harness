/**
 * Stimulus construction/validation for adapters (SH-010 E1).
 *
 * Only `soul.stimulus.input.v1` is accepted: the schema is closed, has no
 * `receivedAt`, and rejects an adapter that tries to claim it. The SDK never
 * stamps receipt time and never emits `soul.stimulus.v1`; that is Ingress-only.
 */

import {
  STIMULUS_INPUT_VERSION,
  isAdapterEventRef,
  isAdapterId,
  isPersonaId,
  isSourceId,
  stimulusInputV1Schema,
  type AdapterEventRef,
  type AdapterId,
  type PersonaId,
  type RequestNonce,
  type SourceId,
  type StimulusInputV1,
  type StimulusPayload,
} from '@soul-harness/contracts';
import { Ajv, type ValidateFunction } from 'ajv';

import { AdapterSdkError } from './errors.js';
import { generateRequestNonce, requireRequestNonce, type NonceOptions } from './nonce.js';

const ajv = new Ajv({ allErrors: false, strict: true });
const validateInput: ValidateFunction = ajv.compile(
  stimulusInputV1Schema as unknown as Record<string, unknown>,
);

function matches(value: unknown): boolean {
  const ok = validateInput(value) === true;
  // Ajv errors can point into payload; drop them immediately.
  validateInput.errors = null;
  return ok;
}

function cloneAndFreeze<T>(value: T): T {
  let cloned: T;
  try {
    cloned = structuredClone(value);
  } catch (error) {
    throw new AdapterSdkError('invalid_stimulus', 'stimulus could not be snapshotted', {
      cause: error,
    });
  }
  return freezeDeep(cloned);
}

function freezeDeep<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (const item of value) freezeDeep(item);
    return value;
  }
  for (const key of Object.keys(value)) {
    freezeDeep((value as Record<string, unknown>)[key]);
  }
  return value;
}

/**
 * Validates a complete adapter-submitted envelope.
 *
 * The returned value is a frozen deep copy. `receivedAt` is rejected because
 * the input schema is closed; the SDK never trusts a caller-supplied receipt
 * time.
 */
export function validateStimulusInput(value: unknown): StimulusInputV1 {
  if (!matches(value)) {
    throw new AdapterSdkError(
      'invalid_stimulus',
      'stimulus must be a closed soul.stimulus.input.v1 document',
    );
  }
  return cloneAndFreeze(value as StimulusInputV1);
}

export interface StimulusDraft {
  readonly personaId: PersonaId;
  readonly adapterId: AdapterId;
  readonly source: SourceId;
  readonly adapterEventRef: AdapterEventRef;
  readonly payload: StimulusPayload;
  readonly occurredAt?: number;
  readonly requestNonce?: RequestNonce;
}

export type StimulusBuildOptions = NonceOptions;

/**
 * Builds one logical delivery.
 *
 * If `requestNonce` is omitted it is generated once here. Callers must reuse
 * the returned stimulus for retries; calling this builder again is a new
 * logical delivery and produces a new nonce.
 */
export function buildStimulusInput(
  draft: StimulusDraft,
  options: StimulusBuildOptions = {},
): StimulusInputV1 {
  if (draft === null || typeof draft !== 'object') {
    throw new AdapterSdkError('invalid_stimulus', 'stimulus draft must be an object');
  }
  if (
    !isPersonaId(draft.personaId) ||
    !isAdapterId(draft.adapterId) ||
    !isSourceId(draft.source) ||
    !isAdapterEventRef(draft.adapterEventRef)
  ) {
    throw new AdapterSdkError('invalid_stimulus', 'stimulus identity fields are invalid');
  }
  if (
    draft.occurredAt !== undefined &&
    (!Number.isSafeInteger(draft.occurredAt) || draft.occurredAt < 0)
  ) {
    throw new AdapterSdkError('invalid_stimulus', 'occurredAt must be a non-negative safe integer');
  }
  const requestNonce =
    draft.requestNonce === undefined
      ? generateRequestNonce(options)
      : requireRequestNonce(draft.requestNonce);

  const candidate: StimulusInputV1 = {
    schema: STIMULUS_INPUT_VERSION,
    personaId: draft.personaId,
    adapterId: draft.adapterId,
    source: draft.source,
    adapterEventRef: draft.adapterEventRef,
    requestNonce,
    payload: draft.payload,
    ...(draft.occurredAt === undefined ? {} : { occurredAt: draft.occurredAt }),
  };
  return validateStimulusInput(candidate);
}

/**
 * A delivery is the unit that may be retried. The SDK deliberately does not
 * expose a "retry" that re-builds the stimulus; pass the same stimulus back.
 */
export interface AdapterDelivery {
  readonly stimulus: StimulusInputV1;
}

export function createDelivery(
  draft: StimulusDraft,
  options: StimulusBuildOptions = {},
): AdapterDelivery {
  return Object.freeze({ stimulus: buildStimulusInput(draft, options) });
}

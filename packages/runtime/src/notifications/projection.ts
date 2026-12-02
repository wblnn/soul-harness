/**
 * E5 — per-consumer, volatile WS v2 projection boundary.
 *
 * This component consumes the E2 internal notification contract. It never
 * reads Persistence/Outbox and never writes a database. A reconnect rebuilds
 * all state through an explicit snapshot calibration.
 */

import type { EventId, EventStatus, PersonaId } from '@soul-harness/contracts';
import { isEventId, isPersonaId } from '@soul-harness/contracts';
import type { NotificationClaim } from '@soul-harness/persistence';

import { RuntimeError } from '../errors.js';

export interface ProjectionConsumerConfig {
  /** Maximum queued notifications per Persona. Required, no production default. */
  readonly maxPendingPerPersona: number;
  /** Maximum forward distance tolerated before a gap is declared. Required. */
  readonly maxReorderPerPersona: number;
}

export interface ProjectionConsumerOptions {
  readonly config: ProjectionConsumerConfig;
  readonly onDelivery?: (notification: ProjectionNotification) => void;
  readonly onRecoveryRequired?: (signal: ProjectionRecoverySignal) => void;
}

export interface ProjectionNotification {
  readonly personaId: PersonaId;
  readonly sequence: number;
  readonly eventId: EventId;
  readonly status: EventStatus;
}

export interface ProjectionSubscription {
  readonly personaId: PersonaId;
  /** Subscription activation high-water S. */
  readonly s: number;
}

export interface C6ProjectionBoundary {
  /** Projection-membership version; independent of Event status sequence. */
  readonly version: number;
  /** Projection epoch; independent of Event status sequence. */
  readonly epoch: number;
  /** Optional invalidation identity; never an Event status sequence. */
  readonly invalidationToken?: string;
}

export interface ProjectionCalibration {
  readonly personaId: PersonaId;
  readonly h: number;
  readonly c6: C6ProjectionBoundary;
  readonly members: readonly string[];
  /** Optional explicit tombstones carried by this calibration. */
  readonly tombstones?: readonly string[];
}

export type ProjectionMemberState = 'present' | 'tombstone';

export interface PersonaProjectionState {
  readonly personaId: PersonaId;
  readonly subscribed: boolean;
  readonly s: number | null;
  readonly h: number | null;
  readonly calibrated: boolean;
  readonly paused: boolean;
  readonly nextSequence: number | null;
  readonly deliveredThrough: number | null;
  readonly pending: number;
  readonly c6: C6ProjectionBoundary | null;
  readonly members: Readonly<Record<string, ProjectionMemberState>>;
  readonly gap: { readonly expectedSequence: number; readonly receivedSequence: number } | null;
}

export type ProjectionAcceptResult =
  | { readonly status: 'delivered'; readonly sequence: number }
  | { readonly status: 'buffered'; readonly sequence: number }
  | {
      readonly status: 'ignored';
      readonly sequence: number;
      readonly reason: 'before_s' | 'covered' | 'duplicate';
    }
  | {
      readonly status: 'paused';
      readonly sequence: number;
      readonly reason: 'gap' | 'overflow' | 'uncalibrated';
    }
  | { readonly status: 'uncalibrated'; readonly sequence: number };

export type ProjectionCalibrationResult =
  | {
      readonly status: 'applied';
      readonly dropped: number;
      readonly retained: number;
      readonly delivered: number;
    }
  | {
      readonly status: 'rejected';
      readonly reason:
        | 'not_subscribed'
        | 's_ahead_of_h'
        | 'missing_c6'
        | 'stale_h'
        | 'invalid_members'
        | 'invalid_boundary';
    };

export type ProjectionMembershipResult =
  | {
      readonly status: 'applied';
      readonly kind: 'enter' | 'exit';
      readonly memberId: string;
    }
  | {
      readonly status: 'ignored';
      readonly reason: 'stale_boundary' | 'not_calibrated';
    }
  | {
      readonly status: 'recalibrate_required';
      readonly reason: 'version_jump' | 'epoch_changed' | 'missing_member';
    };

export interface ProjectionMembershipChange {
  readonly personaId: PersonaId;
  readonly c6: C6ProjectionBoundary;
  readonly kind: 'enter' | 'exit';
  readonly memberId: string;
}

export interface ProjectionInvalidation {
  readonly personaId: PersonaId;
  readonly c6: C6ProjectionBoundary;
}

export interface ProjectionRecoverySignal {
  readonly personaId: PersonaId;
  readonly expectedSequence: number;
  readonly receivedSequence: number;
  readonly reason: 'gap' | 'overflow' | 'membership_inconsistent';
}

interface PersonaState {
  personaId: PersonaId;
  subscribed: boolean;
  s: number | null;
  h: number | null;
  calibrated: boolean;
  paused: boolean;
  nextSequence: number | null;
  deliveredThrough: number | null;
  pending: Map<number, ProjectionNotification>;
  c6: C6ProjectionBoundary | null;
  members: Map<string, ProjectionMemberState>;
  gap: { expectedSequence: number; receivedSequence: number } | null;
}

export interface ProjectionConsumer {
  readonly consumer: (claim: NotificationClaim) => void;
  subscribe(input: ProjectionSubscription): PersonaProjectionState;
  calibrate(input: ProjectionCalibration): ProjectionCalibrationResult;
  accept(input: ProjectionNotification): ProjectionAcceptResult;
  applyMembership(input: ProjectionMembershipChange): ProjectionMembershipResult;
  invalidate(input: ProjectionInvalidation): void;
  getState(personaId: PersonaId): PersonaProjectionState | null;
}

const MAX_TIMESTAMP = Number.MAX_SAFE_INTEGER;

function invalid(field: string, rule: string): never {
  throw new RuntimeError('invalid_argument', `${field} ${rule}`, { details: { field } });
}

function assertPersona(value: unknown): asserts value is PersonaId {
  if (!isPersonaId(value)) {
    invalid('personaId', 'must be a PersonaId');
  }
}

function assertSafeInt(value: unknown, field: string, min: number): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    invalid(field, `must be a safe integer >= ${min}`);
  }
}

function assertBoundary(value: unknown): asserts value is C6ProjectionBoundary {
  if (value === null || typeof value !== 'object') {
    invalid('c6', 'is required');
  }
  const c6 = value as C6ProjectionBoundary;
  assertSafeInt(c6.version, 'c6.version', 0);
  assertSafeInt(c6.epoch, 'c6.epoch', 0);
  if (c6.invalidationToken !== undefined) {
    if (typeof c6.invalidationToken !== 'string' || c6.invalidationToken.length === 0) {
      invalid('c6.invalidationToken', 'must be a non-empty string');
    }
  }
}

function resolveConfig(input: ProjectionConsumerConfig): ProjectionConsumerConfig {
  if (input === null || typeof input !== 'object') {
    invalid('config', 'is required');
  }
  const maxPendingPerPersona = input.maxPendingPerPersona;
  const maxReorderPerPersona = input.maxReorderPerPersona;
  assertSafeInt(maxPendingPerPersona, 'config.maxPendingPerPersona', 1);
  assertSafeInt(maxReorderPerPersona, 'config.maxReorderPerPersona', 0);
  if (maxPendingPerPersona > MAX_TIMESTAMP) invalid('config.maxPendingPerPersona', 'is too large');
  return { maxPendingPerPersona, maxReorderPerPersona };
}

function newState(personaId: PersonaId): PersonaState {
  return {
    personaId,
    subscribed: false,
    s: null,
    h: null,
    calibrated: false,
    paused: false,
    nextSequence: null,
    deliveredThrough: null,
    pending: new Map(),
    c6: null,
    members: new Map(),
    gap: null,
  };
}

function toPublic(state: PersonaState): PersonaProjectionState {
  const members: Record<string, ProjectionMemberState> = {};
  for (const [key, value] of state.members) members[key] = value;
  return {
    personaId: state.personaId,
    subscribed: state.subscribed,
    s: state.s,
    h: state.h,
    calibrated: state.calibrated,
    paused: state.paused,
    nextSequence: state.nextSequence,
    deliveredThrough: state.deliveredThrough,
    pending: state.pending.size,
    c6: state.c6,
    members,
    gap: state.gap,
  };
}

export function createProjectionConsumer(options: ProjectionConsumerOptions): ProjectionConsumer {
  if (options === null || typeof options !== 'object') invalid('options', 'are required');
  const config = resolveConfig(options.config);
  if (options.onDelivery !== undefined && typeof options.onDelivery !== 'function') {
    invalid('onDelivery', 'must be a function');
  }
  if (
    options.onRecoveryRequired !== undefined &&
    typeof options.onRecoveryRequired !== 'function'
  ) {
    invalid('onRecoveryRequired', 'must be a function');
  }

  const states = new Map<PersonaId, PersonaState>();

  function stateOf(personaId: PersonaId): PersonaState {
    let state = states.get(personaId);
    if (state === undefined) {
      state = newState(personaId);
      states.set(personaId, state);
    }
    return state;
  }

  function emitRecovery(state: PersonaState, signal: ProjectionRecoverySignal): void {
    state.paused = true;
    state.gap = {
      expectedSequence: signal.expectedSequence,
      receivedSequence: signal.receivedSequence,
    };
    options.onRecoveryRequired?.(signal);
  }

  function deliverContiguous(state: PersonaState): number {
    if (!state.calibrated || state.paused || state.nextSequence === null) return 0;
    let delivered = 0;
    while (true) {
      const next: number = state.nextSequence as number;
      const notification = state.pending.get(next);
      if (notification === undefined) break;
      state.pending.delete(next);
      state.deliveredThrough = next;
      state.nextSequence = next + 1;
      options.onDelivery?.(notification);
      delivered += 1;
    }
    return delivered;
  }

  function accept(input: ProjectionNotification): ProjectionAcceptResult {
    assertPersona(input?.personaId);
    assertSafeInt(input?.sequence, 'sequence', 1);
    if (!isEventId(input.eventId)) invalid('eventId', 'must be an EventId');
    if (typeof input.status !== 'string') invalid('status', 'must be an Event status');

    const state = stateOf(input.personaId);
    if (!state.subscribed) {
      return { status: 'uncalibrated', sequence: input.sequence };
    }
    if (state.s !== null && input.sequence <= state.s) {
      return { status: 'ignored', sequence: input.sequence, reason: 'before_s' };
    }
    if (state.calibrated && state.h !== null && input.sequence <= state.h) {
      return { status: 'ignored', sequence: input.sequence, reason: 'covered' };
    }
    if (
      state.calibrated &&
      state.deliveredThrough !== null &&
      input.sequence <= state.deliveredThrough
    ) {
      return { status: 'ignored', sequence: input.sequence, reason: 'duplicate' };
    }
    if (state.pending.has(input.sequence)) {
      return { status: 'ignored', sequence: input.sequence, reason: 'duplicate' };
    }
    if (!state.calibrated) {
      if (state.pending.size >= config.maxPendingPerPersona) {
        emitRecovery(state, {
          personaId: state.personaId,
          expectedSequence: state.nextSequence ?? state.s ?? 1,
          receivedSequence: input.sequence,
          reason: 'overflow',
        });
        return { status: 'paused', sequence: input.sequence, reason: 'overflow' };
      }
      state.pending.set(input.sequence, input);
      return { status: 'buffered', sequence: input.sequence };
    }

    const next = state.nextSequence;
    if (next === null) {
      return { status: 'uncalibrated', sequence: input.sequence };
    }
    if (input.sequence > next && input.sequence - next > config.maxReorderPerPersona) {
      if (state.pending.size < config.maxPendingPerPersona)
        state.pending.set(input.sequence, input);
      emitRecovery(state, {
        personaId: state.personaId,
        expectedSequence: next,
        receivedSequence: input.sequence,
        reason: 'gap',
      });
      return { status: 'paused', sequence: input.sequence, reason: 'gap' };
    }
    if (state.pending.size >= config.maxPendingPerPersona) {
      emitRecovery(state, {
        personaId: state.personaId,
        expectedSequence: next,
        receivedSequence: input.sequence,
        reason: 'overflow',
      });
      return { status: 'paused', sequence: input.sequence, reason: 'overflow' };
    }

    state.pending.set(input.sequence, input);
    if (state.paused) {
      deliverContiguous(state);
      return { status: 'paused', sequence: input.sequence, reason: 'gap' };
    }
    if (input.sequence === next) {
      deliverContiguous(state);
      return { status: 'delivered', sequence: input.sequence };
    }
    return { status: 'buffered', sequence: input.sequence };
  }

  return {
    consumer: (claim: NotificationClaim) => {
      accept({
        personaId: claim.personaId,
        sequence: claim.sequence,
        eventId: claim.eventId,
        status: claim.status,
      });
    },

    subscribe(input: ProjectionSubscription): PersonaProjectionState {
      assertPersona(input?.personaId);
      assertSafeInt(input?.s, 's', 0);
      const state = stateOf(input.personaId);
      if (state.subscribed) {
        invalid('subscription', 'already active');
      }
      state.subscribed = true;
      state.s = input.s;
      return toPublic(state);
    },

    calibrate(input: ProjectionCalibration): ProjectionCalibrationResult {
      assertPersona(input?.personaId);
      assertSafeInt(input?.h, 'h', 0);
      if (input?.c6 === undefined) {
        return { status: 'rejected', reason: 'missing_c6' };
      }
      assertBoundary(input.c6);
      if (!Array.isArray(input.members)) {
        return { status: 'rejected', reason: 'invalid_members' };
      }
      if (new Set(input.members).size !== input.members.length) {
        return { status: 'rejected', reason: 'invalid_members' };
      }
      for (const member of input.members) {
        if (typeof member !== 'string' || member.length === 0) {
          return { status: 'rejected', reason: 'invalid_members' };
        }
      }
      if (input.tombstones !== undefined) {
        if (
          !Array.isArray(input.tombstones) ||
          new Set(input.tombstones).size !== input.tombstones.length
        ) {
          return { status: 'rejected', reason: 'invalid_members' };
        }
      }

      const state = stateOf(input.personaId);
      if (!state.subscribed || state.s === null) {
        return { status: 'rejected', reason: 'not_subscribed' };
      }
      if (state.s > input.h) {
        return { status: 'rejected', reason: 's_ahead_of_h' };
      }
      if (state.h !== null && input.h < state.h) {
        return { status: 'rejected', reason: 'stale_h' };
      }

      const nextPending = new Map<number, ProjectionNotification>();
      let dropped = 0;
      for (const [sequence, notification] of state.pending) {
        if (sequence <= input.h) dropped += 1;
        else nextPending.set(sequence, notification);
      }
      const members = new Map<string, ProjectionMemberState>();
      for (const member of input.members) members.set(member, 'present');
      for (const member of input.tombstones ?? []) members.set(member, 'tombstone');

      state.h = input.h;
      state.calibrated = true;
      state.paused = false;
      state.gap = null;
      state.nextSequence = input.h + 1;
      state.deliveredThrough = input.h;
      state.pending = nextPending;
      state.c6 = input.c6;
      state.members = members;

      const delivered = deliverContiguous(state);
      return {
        status: 'applied',
        dropped,
        retained: nextPending.size,
        delivered,
      };
    },

    accept,

    applyMembership(input: ProjectionMembershipChange): ProjectionMembershipResult {
      assertPersona(input?.personaId);
      if (input?.kind !== 'enter' && input?.kind !== 'exit') {
        invalid('kind', 'must be enter or exit');
      }
      if (typeof input.memberId !== 'string' || input.memberId.length === 0) {
        invalid('memberId', 'must be non-empty');
      }
      assertBoundary(input.c6);
      const state = stateOf(input.personaId);
      if (!state.calibrated || state.c6 === null) {
        return { status: 'ignored', reason: 'not_calibrated' };
      }
      const current = state.c6;
      if (input.c6.version <= current.version) {
        return { status: 'ignored', reason: 'stale_boundary' };
      }
      if (input.c6.version > current.version + 1) {
        state.calibrated = false;
        state.paused = true;
        return { status: 'recalibrate_required', reason: 'version_jump' };
      }
      if (input.c6.epoch !== current.epoch) {
        state.calibrated = false;
        state.paused = true;
        return { status: 'recalibrate_required', reason: 'epoch_changed' };
      }
      if (input.kind === 'exit') {
        if (state.members.get(input.memberId) !== 'present') {
          state.calibrated = false;
          state.paused = true;
          return { status: 'recalibrate_required', reason: 'missing_member' };
        }
        state.members.set(input.memberId, 'tombstone');
      } else {
        state.members.set(input.memberId, 'present');
      }
      state.c6 = input.c6;
      return { status: 'applied', kind: input.kind, memberId: input.memberId };
    },

    invalidate(input: ProjectionInvalidation): void {
      assertPersona(input?.personaId);
      assertBoundary(input.c6);
      const state = stateOf(input.personaId);
      state.calibrated = false;
      state.paused = true;
      state.c6 = input.c6;
    },

    getState(personaId: PersonaId): PersonaProjectionState | null {
      assertPersona(personaId);
      const state = states.get(personaId);
      return state === undefined ? null : toPublic(state);
    },
  };
}

/**
 * E3 — C6 projection-membership coordinator.
 *
 * One instance per WS v2 connection. It owns the projection-membership
 * version/epoch and emits membership messages. It performs no SQL and does not
 * reimplement E5 projection state: callers pass its messages to E5
 * `applyMembership`.
 */

import type { EventId, EventStatus, PersonaId } from '@soul-harness/contracts';
import { isEventId, isEventStatus, isPersonaId } from '@soul-harness/contracts';

import { RuntimeError } from '../errors.js';
import type { C6ProjectionBoundary } from './projection.js';
import type { RuntimeSnapshot } from './snapshot.js';

export interface RuntimeMembershipMessage {
  readonly personaId: PersonaId;
  readonly c6: C6ProjectionBoundary;
  readonly kind: 'enter' | 'exit';
  readonly memberId: EventId;
  readonly tombstone: boolean;
}

export interface RuntimeMembershipState {
  readonly personaId: PersonaId;
  readonly epoch: number;
  readonly version: number;
  readonly h: number;
  readonly members: readonly EventId[];
}

export interface MembershipTimers {
  setInterval(handler: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface ProjectionMembershipCoordinatorOptions {
  readonly epoch: number;
  readonly snapshotId: string;
  readonly membershipSweepMs: number;
  readonly timers?: MembershipTimers;
}

export interface ProjectionMembershipCoordinator {
  initialize(snapshot: RuntimeSnapshot): ReadonlyMap<PersonaId, C6ProjectionBoundary>;
  boundary(personaId: PersonaId): C6ProjectionBoundary;
  /** Narrow local-Pull reset for one Persona; all other Personas are untouched. */
  recalibratePersona(input: {
    readonly personaId: PersonaId;
    readonly snapshotId: string;
    readonly h: number;
    readonly members: readonly EventId[];
  }): C6ProjectionBoundary;
  onEvent(input: {
    readonly personaId: PersonaId;
    readonly eventId: EventId;
    readonly status: EventStatus;
    readonly sequence: number;
  }): RuntimeMembershipMessage | null;
  sweep(input: {
    readonly personaId: PersonaId;
    readonly members: readonly EventId[];
  }): readonly RuntimeMembershipMessage[];
  getState(personaId: PersonaId): RuntimeMembershipState | null;
  start(onSweepDue: () => void): void;
  stop(): void;
}

interface PersonaMembership {
  readonly personaId: PersonaId;
  h: number;
  readonly members: Set<EventId>;
  version: number;
  token: string;
}

const DEFAULT_TIMERS: MembershipTimers = {
  setInterval: (handler, ms) => setInterval(handler, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

function invalid(field: string, rule: string): never {
  throw new RuntimeError('invalid_argument', `${field} ${rule}`, { details: { field } });
}

function assertNonNegativeInt(value: unknown, field: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalid(field, 'must be a non-negative safe integer');
  }
}

function assertOptions(options: ProjectionMembershipCoordinatorOptions): void {
  if (options === null || typeof options !== 'object') invalid('options', 'are required');
  assertNonNegativeInt(options.epoch, 'epoch');
  if (typeof options.snapshotId !== 'string' || options.snapshotId.length === 0) {
    invalid('snapshotId', 'must be a non-empty string');
  }
  if (
    typeof options.membershipSweepMs !== 'number' ||
    !Number.isSafeInteger(options.membershipSweepMs) ||
    options.membershipSweepMs < 1
  ) {
    invalid('membershipSweepMs', 'must be a positive safe integer');
  }
}

function terminal(status: EventStatus): boolean {
  return status === 'expired' || status === 'rejected';
}

function cloneBoundary(
  epoch: number,
  version: number,
  invalidationToken: string,
): C6ProjectionBoundary {
  return { epoch, version, invalidationToken };
}

function assertSnapshotId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    invalid('snapshotId', 'must be a non-empty string of at most 128 characters');
  }
}

export function createProjectionMembershipCoordinator(
  options: ProjectionMembershipCoordinatorOptions,
): ProjectionMembershipCoordinator {
  assertOptions(options);
  const epoch = options.epoch;
  const snapshotId = options.snapshotId;
  const timers = options.timers ?? DEFAULT_TIMERS;
  const states = new Map<PersonaId, PersonaMembership>();
  let initialized = false;
  let timer: unknown = null;

  const stateOf = (personaId: PersonaId): PersonaMembership => {
    const state = states.get(personaId);
    if (state === undefined) invalid('personaId', 'is not part of this snapshot');
    return state;
  };

  const boundaryOf = (state: PersonaMembership): C6ProjectionBoundary =>
    cloneBoundary(epoch, state.version, state.token);

  const message = (
    state: PersonaMembership,
    kind: 'enter' | 'exit',
    memberId: EventId,
  ): RuntimeMembershipMessage => ({
    personaId: state.personaId,
    c6: boundaryOf(state),
    kind,
    memberId,
    tombstone: kind === 'exit',
  });

  return {
    initialize(snapshot: RuntimeSnapshot): ReadonlyMap<PersonaId, C6ProjectionBoundary> {
      if (initialized) invalid('snapshot', 'is already initialized');
      if (snapshot === null || typeof snapshot !== 'object') invalid('snapshot', 'is required');
      if (snapshot.snapshotId !== snapshotId) {
        invalid('snapshotId', 'does not match this coordinator');
      }
      const boundaries = new Map<PersonaId, C6ProjectionBoundary>();
      for (const persona of snapshot.personas) {
        const members = new Set<EventId>();
        for (const member of persona.members) {
          if (!isEventId(member)) invalid('members', 'must contain EventIds');
          if (members.has(member)) invalid('members', 'must not contain duplicates');
          members.add(member);
        }
        const state: PersonaMembership = {
          personaId: persona.personaId,
          h: persona.h,
          members,
          version: 0,
          token: snapshotId,
        };
        states.set(persona.personaId, state);
        boundaries.set(persona.personaId, boundaryOf(state));
      }
      initialized = true;
      return boundaries;
    },

    boundary(personaId: PersonaId): C6ProjectionBoundary {
      if (!isPersonaId(personaId)) invalid('personaId', 'must be a PersonaId');
      return boundaryOf(stateOf(personaId));
    },

    recalibratePersona(input): C6ProjectionBoundary {
      if (input === null || typeof input !== 'object') invalid('input', 'is required');
      if (!isPersonaId(input.personaId)) invalid('personaId', 'must be a PersonaId');
      assertSnapshotId(input.snapshotId);
      assertNonNegativeInt(input.h, 'h');
      if (!Array.isArray(input.members)) invalid('members', 'must be an array');
      const members = new Set<EventId>();
      for (const member of input.members) {
        if (!isEventId(member)) invalid('members', 'must contain EventIds');
        if (members.has(member)) invalid('members', 'must not contain duplicates');
        members.add(member);
      }
      const state = stateOf(input.personaId);
      state.h = input.h;
      state.members.clear();
      for (const member of members) state.members.add(member);
      state.version = 0;
      state.token = input.snapshotId;
      return boundaryOf(state);
    },

    onEvent(input): RuntimeMembershipMessage | null {
      if (input === null || typeof input !== 'object') invalid('input', 'is required');
      if (!isPersonaId(input.personaId)) invalid('personaId', 'must be a PersonaId');
      if (!isEventId(input.eventId)) invalid('eventId', 'must be an EventId');
      if (!isEventStatus(input.status)) invalid('status', 'must be an Event status');
      assertNonNegativeInt(input.sequence, 'sequence');
      const state = stateOf(input.personaId);
      if (input.sequence <= state.h) return null;
      if (state.members.has(input.eventId)) return null;
      // A Push for an event outside P(t) must not silently add it. Only an
      // active event is safe to enter from the event stream; terminal entries
      // are established by an authoritative sweep/calibration.
      if (terminal(input.status)) return null;
      state.members.add(input.eventId);
      state.version += 1;
      return message(state, 'enter', input.eventId);
    },

    sweep(input): readonly RuntimeMembershipMessage[] {
      if (input === null || typeof input !== 'object') invalid('input', 'is required');
      if (!isPersonaId(input.personaId)) invalid('personaId', 'must be a PersonaId');
      if (!Array.isArray(input.members)) invalid('members', 'must be an array');
      const state = stateOf(input.personaId);
      const authoritative = new Set<EventId>();
      for (const member of input.members) {
        if (!isEventId(member)) invalid('members', 'must contain EventIds');
        if (authoritative.has(member)) invalid('members', 'must not contain duplicates');
        authoritative.add(member);
      }
      const messages: RuntimeMembershipMessage[] = [];
      // Reconcile in both directions. The sweep receives the authoritative
      // P(t), so a terminal-only event that never appeared in the event stream
      // as active must still become a member. Each change is a separate
      // message and a separate version increment.
      for (const member of authoritative) {
        if (state.members.has(member)) continue;
        state.members.add(member);
        state.version += 1;
        messages.push(message(state, 'enter', member));
      }
      for (const member of [...state.members]) {
        if (authoritative.has(member)) continue;
        state.members.delete(member);
        state.version += 1;
        messages.push(message(state, 'exit', member));
      }
      return messages;
    },

    getState(personaId: PersonaId): RuntimeMembershipState | null {
      if (!isPersonaId(personaId)) invalid('personaId', 'must be a PersonaId');
      const state = states.get(personaId);
      if (state === undefined) return null;
      return {
        personaId: state.personaId,
        epoch,
        version: state.version,
        h: state.h,
        members: [...state.members],
      };
    },

    start(onSweepDue: () => void): void {
      if (typeof onSweepDue !== 'function') invalid('onSweepDue', 'must be a function');
      if (timer !== null) invalid('timer', 'is already running');
      const handle = timers.setInterval(onSweepDue, options.membershipSweepMs);
      if (handle !== null && typeof handle === 'object' && 'unref' in handle) {
        const unref = (handle as { unref?: () => void }).unref;
        unref?.call(handle);
      }
      timer = handle;
    },

    stop(): void {
      if (timer === null) return;
      timers.clearInterval(timer);
      timer = null;
    },
  };
}

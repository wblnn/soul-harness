/**
 * E3 — Runtime snapshot service.
 *
 * Wraps the E2 read-only Persistence snapshot. It owns wire projection only:
 * H/members/scope come from one E2 read; event rows become the minimal wire
 * shape. It performs no SQL and writes nothing.
 */

import type { EventId, EventStatus, PersonaId, StatusReason } from '@soul-harness/contracts';
import { isPersonaId } from '@soul-harness/contracts';
import {
  pageEventSnapshot,
  readEventSnapshot,
  type EventSnapshot,
  type EventSnapshotLimits,
  type EventSnapshotScope,
  type EventSnapshotRow,
} from '@soul-harness/persistence';

import { RuntimeError } from '../errors.js';

export interface RuntimeSnapshotSubscription {
  readonly personaId: PersonaId;
  readonly s: number;
}

export interface RuntimeSnapshotReadInput {
  readonly snapshotId: string;
  readonly personaIds: readonly PersonaId[];
  readonly subscriptions: readonly RuntimeSnapshotSubscription[];
  readonly snapshotLimits: EventSnapshotLimits;
  readonly now: number;
}

export interface RuntimeSnapshotEventRow {
  readonly eventId: EventId;
  readonly status: EventStatus;
  readonly statusReason: StatusReason | null;
  readonly sequence: number;
}

export interface RuntimeSnapshotPersona {
  readonly personaId: PersonaId;
  readonly s: number;
  readonly h: number;
  readonly members: readonly EventId[];
  readonly active: readonly RuntimeSnapshotEventRow[];
  readonly terminal: readonly RuntimeSnapshotEventRow[];
  readonly scope: EventSnapshotScope;
}

export interface RuntimeSnapshot {
  readonly snapshotId: string;
  readonly personas: readonly RuntimeSnapshotPersona[];
  readonly totalItems: number;
  readonly totalBytes: number;
}

export interface RuntimeSnapshotPage {
  readonly personaId: PersonaId;
  readonly rows: readonly RuntimeSnapshotEventRow[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

export interface RuntimeAuthoritativeMembershipReadInput {
  readonly personaIds: readonly PersonaId[];
  readonly snapshotLimits: EventSnapshotLimits;
  readonly now: number;
}

export interface RuntimeAuthoritativeMembershipPersona {
  readonly personaId: PersonaId;
  readonly h: number;
  readonly members: readonly EventId[];
  readonly scope: EventSnapshotScope;
}

/**
 * Sweep-only view of authoritative membership.
 *
 * Deliberately has no snapshotId and no page source: it is a new single E2 read,
 * not a client snapshot. A `snapshot_too_large` error is propagated unchanged.
 */
export interface RuntimeAuthoritativeMembership {
  readonly personas: readonly RuntimeAuthoritativeMembershipPersona[];
  readonly totalItems: number;
  readonly totalBytes: number;
}

export interface RuntimeSnapshotService {
  read(input: RuntimeSnapshotReadInput): RuntimeSnapshot;
  readAuthoritativeMembership(
    input: RuntimeAuthoritativeMembershipReadInput,
  ): RuntimeAuthoritativeMembership;
  page(
    snapshot: RuntimeSnapshot,
    input: { readonly personaId: PersonaId; readonly cursor?: string; readonly pageSize: number },
  ): RuntimeSnapshotPage;
}

export interface RuntimeSnapshotServiceOptions {
  readonly store: Parameters<typeof readEventSnapshot>[0];
}

const sourceBySnapshot = new WeakMap<RuntimeSnapshot, EventSnapshot>();

function invalid(field: string, rule: string): never {
  throw new RuntimeError('invalid_argument', `${field} ${rule}`, { details: { field } });
}

function assertSnapshotId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    invalid('snapshotId', 'must be a non-empty string of at most 128 characters');
  }
}

function wireRow(row: EventSnapshotRow): RuntimeSnapshotEventRow {
  return {
    eventId: row.eventId,
    status: row.status,
    statusReason: row.statusReason,
    sequence: row.sequence,
  };
}

function sFor(
  subscriptions: readonly RuntimeSnapshotSubscription[],
  personaIds: readonly PersonaId[],
): Map<PersonaId, number> {
  if (!Array.isArray(subscriptions)) invalid('subscriptions', 'must be an array');
  const byPersona = new Map<PersonaId, number>();
  for (const item of subscriptions) {
    if (item === null || typeof item !== 'object')
      invalid('subscriptions', 'contains invalid item');
    if (!isPersonaId(item.personaId)) invalid('subscriptions.personaId', 'must be a PersonaId');
    if (!Number.isSafeInteger(item.s) || item.s < 0) {
      invalid('subscriptions.s', 'must be a non-negative safe integer');
    }
    if (byPersona.has(item.personaId)) invalid('subscriptions', 'must not contain duplicates');
    byPersona.set(item.personaId, item.s);
  }
  for (const personaId of personaIds) {
    if (!byPersona.has(personaId)) invalid('subscriptions', 'must cover every personaId');
  }
  if (byPersona.size !== personaIds.length) {
    invalid('subscriptions', 'must not contain extra personaIds');
  }
  return byPersona;
}

function assertReadInput(input: RuntimeSnapshotReadInput): void {
  if (input === null || typeof input !== 'object') invalid('input', 'is required');
  assertSnapshotId(input.snapshotId);
  if (!Array.isArray(input.personaIds) || input.personaIds.length === 0) {
    invalid('personaIds', 'must contain at least one PersonaId');
  }
  for (const personaId of input.personaIds) {
    if (!isPersonaId(personaId)) invalid('personaIds', 'must contain PersonaIds');
  }
  sFor(input.subscriptions, input.personaIds);
}

export function createRuntimeSnapshotService(
  options: RuntimeSnapshotServiceOptions,
): RuntimeSnapshotService {
  if (options === null || typeof options !== 'object' || options.store === undefined) {
    invalid('options.store', 'is required');
  }

  return {
    readAuthoritativeMembership(
      input: RuntimeAuthoritativeMembershipReadInput,
    ): RuntimeAuthoritativeMembership {
      if (input === null || typeof input !== 'object') invalid('input', 'is required');
      if (!Array.isArray(input.personaIds) || input.personaIds.length === 0) {
        invalid('personaIds', 'must contain at least one PersonaId');
      }
      for (const personaId of input.personaIds) {
        if (!isPersonaId(personaId)) invalid('personaIds', 'must contain PersonaIds');
      }
      const persisted = readEventSnapshot(options.store, {
        personaIds: input.personaIds,
        snapshotLimits: input.snapshotLimits,
        now: input.now,
      });
      return {
        personas: persisted.personas.map((persona) => ({
          personaId: persona.personaId,
          h: persona.h,
          members: persona.members,
          scope: persona.scope,
        })),
        totalItems: persisted.totalItems,
        totalBytes: persisted.totalBytes,
      };
    },

    read(input: RuntimeSnapshotReadInput): RuntimeSnapshot {
      assertReadInput(input);
      const sByPersona = sFor(input.subscriptions, input.personaIds);
      const persisted = readEventSnapshot(options.store, {
        personaIds: input.personaIds,
        snapshotLimits: input.snapshotLimits,
        now: input.now,
      });

      const personas: RuntimeSnapshotPersona[] = persisted.personas.map((persona) => {
        const s = sByPersona.get(persona.personaId) as number;
        if (s > persona.h) {
          throw new RuntimeError('invalid_argument', 'subscription S must not exceed snapshot H', {
            details: { field: 'subscriptions.s' },
          });
        }
        return {
          personaId: persona.personaId,
          s,
          h: persona.h,
          members: persona.members,
          active: persona.active.map(wireRow),
          terminal: persona.terminal.map(wireRow),
          scope: persona.scope,
        };
      });

      const snapshot: RuntimeSnapshot = {
        snapshotId: input.snapshotId,
        personas,
        totalItems: persisted.totalItems,
        totalBytes: persisted.totalBytes,
      };
      sourceBySnapshot.set(snapshot, persisted);
      return snapshot;
    },

    page(snapshot, input): RuntimeSnapshotPage {
      const source = sourceBySnapshot.get(snapshot);
      if (source === undefined) invalid('snapshot', 'was not produced by this service');
      if (!isPersonaId(input.personaId)) invalid('personaId', 'must be a PersonaId');
      if (!Number.isSafeInteger(input.pageSize) || input.pageSize < 1) {
        invalid('pageSize', 'must be a positive safe integer');
      }
      const page = pageEventSnapshot(source, input);
      return {
        personaId: page.personaId,
        rows: page.rows.map(wireRow),
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      };
    },
  };
}

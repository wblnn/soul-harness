import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AdapterId, EventId, PersonaId, SourceId } from '@soul-harness/contracts';
import type { EventSnapshotLimits } from '@soul-harness/persistence';
import { createRepositories, migrate, openStore, type Store } from '@soul-harness/persistence';
import { afterAll, describe, expect, it } from 'vitest';

import {
  createProjectionConsumer,
  createProjectionMembershipCoordinator,
  createRuntimeSnapshotService,
  type ProjectionConsumer,
} from '../src/index.js';

const PERSONA_A = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC' as PersonaId;
const PERSONA_B = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABD' as PersonaId;
const EVENT_A1 = 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABE' as EventId;
const EVENT_A2 = 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABF' as EventId;
const EVENT_A3 = 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABG' as EventId;
const EVENT_B1 = 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABH' as EventId;
const SOURCE = 'mc.chat' as SourceId;
const ADAPTER = 'mc' as AdapterId;
const SNAPSHOT_ID = 'snp_test';

const LIMITS: EventSnapshotLimits = {
  terminalMaxAgeMs: 1_000,
  terminalMaxItemsPerPersona: 10,
  pageSize: 1,
  maxItemsPerSnapshot: 100,
  maxBytesPerSnapshot: 1_000_000,
};

const stores: Store[] = [];
const dirs: string[] = [];

afterAll(() => {
  while (stores.length > 0) stores.pop()?.close();
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function fixture(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'sh-e3-'));
  dirs.push(dir);
  const store = openStore({ file: join(dir, 'soul.db') });
  migrate(store);
  stores.push(store);
  return store;
}

function seedPersona(store: Store, personaId: PersonaId): void {
  createRepositories(store).personas.insert({
    id: personaId,
    displayName: personaId,
    state: 'RUNNING',
    createdAt: 0,
    updatedAt: 0,
  });
}

function accept(store: Store, personaId: PersonaId, id: EventId, at: number, ref: string): void {
  createRepositories(store).events.commitP1Envelope({
    id,
    personaId,
    source: SOURCE,
    adapterId: ADAPTER,
    adapterEventRef: ref,
    receivedAt: at,
    updatedAt: at,
    outcome: { status: 'accepted' },
  });
}

function expire(store: Store, personaId: PersonaId, id: EventId, at: number): void {
  createRepositories(store).events.expireActive({
    id,
    personaId,
    updatedAt: at,
    reason: 'ttl_expired',
  });
}

function setup(): { store: Store; service: ReturnType<typeof createRuntimeSnapshotService> } {
  const store = fixture();
  seedPersona(store, PERSONA_A);
  seedPersona(store, PERSONA_B);
  accept(store, PERSONA_A, EVENT_A1, 800, 'a1');
  accept(store, PERSONA_A, EVENT_A2, 850, 'a2');
  accept(store, PERSONA_A, EVENT_A3, 900, 'a3');
  expire(store, PERSONA_A, EVENT_A2, 950);
  expire(store, PERSONA_A, EVENT_A3, 960);
  accept(store, PERSONA_B, EVENT_B1, 900, 'b1');
  return { store, service: createRuntimeSnapshotService({ store }) };
}

function read(service: ReturnType<typeof createRuntimeSnapshotService>, sA = 0, sB = 0) {
  return service.read({
    snapshotId: SNAPSHOT_ID,
    personaIds: [PERSONA_A, PERSONA_B],
    subscriptions: [
      { personaId: PERSONA_A, s: sA },
      { personaId: PERSONA_B, s: sB },
    ],
    snapshotLimits: LIMITS,
    now: 1_000,
  });
}

function makeConsumer(): { consumer: ProjectionConsumer; delivered: number[] } {
  const delivered: number[] = [];
  const consumer = createProjectionConsumer({
    config: { maxPendingPerPersona: 8, maxReorderPerPersona: 4 },
    onDelivery: (notification) => delivered.push(notification.sequence),
  });
  return { consumer, delivered };
}

describe('runtime snapshot service', () => {
  it('projects only the wire event row fields and binds H/members/scope', () => {
    const { service } = setup();
    const snapshot = read(service);
    const a = snapshot.personas.find((persona) => persona.personaId === PERSONA_A);
    expect(a?.h).toBe(5);
    expect(a?.members).toEqual([EVENT_A1, EVENT_A3, EVENT_A2]);
    expect(a?.active.map((row) => row.eventId)).toEqual([EVENT_A1]);
    // terminal max 10: A2 and A3 are both in the window
    expect(a?.terminal.map((row) => row.eventId)).toEqual([EVENT_A3, EVENT_A2]);
    for (const row of [...(a?.active ?? []), ...(a?.terminal ?? [])]) {
      expect(Object.keys(row).sort()).toEqual(['eventId', 'sequence', 'status', 'statusReason']);
    }
    expect(a?.scope.complete).toBe(true);
  });

  it('enforces S <= H before returning a snapshot', () => {
    const { service } = setup();
    expect(() => read(service, 6)).toThrowError(
      expect.objectContaining({ code: 'invalid_argument' }),
    );
  });

  it('pages a projected Persona with the opaque E2 cursor', () => {
    const { service } = setup();
    const snapshot = read(service);
    const first = service.page(snapshot, { personaId: PERSONA_A, pageSize: 1 });
    expect(first.rows.map((row) => row.eventId)).toEqual([EVENT_A1]);
    expect(first.hasMore).toBe(true);
    const next = service.page(snapshot, {
      personaId: PERSONA_A,
      cursor: first.nextCursor as string,
      pageSize: 1,
    });
    expect(next.rows.map((row) => row.eventId)).toEqual([EVENT_A3]);
  });
});

describe('C6 projection membership coordinator', () => {
  function coordinator(
    epoch = 7,
    timers?: Parameters<typeof createProjectionMembershipCoordinator>[0]['timers'],
  ) {
    return createProjectionMembershipCoordinator({
      epoch,
      snapshotId: SNAPSHOT_ID,
      membershipSweepMs: 1_000,
      ...(timers === undefined ? {} : { timers }),
    });
  }

  it('emits active-event enter and keeps active->terminal membership stable', () => {
    const { service } = setup();
    const snapshot = read(service);
    const c6 = coordinator();
    const boundaries = c6.initialize(snapshot);
    expect(boundaries.get(PERSONA_A)).toMatchObject({
      version: 0,
      epoch: 7,
      invalidationToken: SNAPSHOT_ID,
    });

    const enter = c6.onEvent({
      personaId: PERSONA_A,
      eventId: EVENT_A1,
      status: 'accepted',
      sequence: 6,
    });
    // A1 is already in P(H); no enter.
    expect(enter).toBeNull();

    const newActive = c6.onEvent({
      personaId: PERSONA_A,
      eventId: 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABJ' as EventId,
      status: 'accepted',
      sequence: 6,
    });
    expect(newActive).toMatchObject({
      kind: 'enter',
      tombstone: false,
      c6: { version: 1, epoch: 7, invalidationToken: SNAPSHOT_ID },
    });

    const terminal = c6.onEvent({
      personaId: PERSONA_A,
      eventId: newActive?.memberId as EventId,
      status: 'expired',
      sequence: 7,
    });
    expect(terminal).toBeNull();
  });

  it('emits one exit message and one version increment per member', () => {
    const { service } = setup();
    const snapshot = read(service);
    const c6 = coordinator();
    c6.initialize(snapshot);

    const exits = c6.sweep({
      personaId: PERSONA_A,
      members: [],
    });
    expect(exits).toHaveLength(3);
    expect(exits.map((message) => message.c6.version)).toEqual([1, 2, 3]);
    expect(exits.every((message) => message.kind === 'exit' && message.tombstone)).toBe(true);
    expect(c6.getState(PERSONA_A)?.members).toEqual([]);
  });

  it('enters a terminal-only event from the authoritative sweep', () => {
    const { service } = setup();
    const snapshot = read(service);
    const c6 = coordinator();
    c6.initialize(snapshot);
    const terminalOnly = 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABM' as EventId;
    const messages = c6.sweep({
      personaId: PERSONA_A,
      members: [
        ...(snapshot.personas.find((p) => p.personaId === PERSONA_A)?.members ?? []),
        terminalOnly,
      ],
    });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      kind: 'enter',
      memberId: terminalOnly,
      tombstone: false,
      c6: { version: 1, epoch: 7, invalidationToken: SNAPSHOT_ID },
    });
    expect(c6.getState(PERSONA_A)?.members).toContain(terminalOnly);
  });

  it('keeps Personas independent', () => {
    const { service } = setup();
    const snapshot = read(service);
    const c6 = coordinator();
    c6.initialize(snapshot);
    const exits = c6.sweep({ personaId: PERSONA_B, members: [] });
    expect(exits).toHaveLength(1);
    expect(exits[0]?.personaId).toBe(PERSONA_B);
    expect(c6.getState(PERSONA_A)?.members).toEqual([EVENT_A1, EVENT_A3, EVENT_A2]);
  });

  it('recalibrates only the requested Persona for a local Pull', () => {
    const { service } = setup();
    const snapshot = read(service);
    const c6 = coordinator();
    c6.initialize(snapshot);
    const beforeB = c6.boundary(PERSONA_B);
    const localId = 'snp_local_a';
    const boundary = c6.recalibratePersona({
      personaId: PERSONA_A,
      snapshotId: localId,
      h: 6,
      members: [EVENT_A1],
    });
    expect(boundary).toMatchObject({
      version: 0,
      epoch: 7,
      invalidationToken: localId,
    });
    expect(c6.getState(PERSONA_A)).toMatchObject({ h: 6, members: [EVENT_A1] });
    expect(c6.boundary(PERSONA_B)).toStrictEqual(beforeB);

    const aEnter = c6.onEvent({
      personaId: PERSONA_A,
      eventId: 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABN' as EventId,
      status: 'accepted',
      sequence: 7,
    });
    expect(aEnter).toMatchObject({
      kind: 'enter',
      c6: { version: 1, epoch: 7, invalidationToken: localId },
    });
    expect(c6.boundary(PERSONA_B)).toStrictEqual(beforeB);
  });

  it('uses the injected sweep period and stops cleanly', () => {
    let handler: (() => void) | null = null;
    let cleared = false;
    const timers = {
      setInterval: (fn: () => void) => {
        handler = fn;
        return 1;
      },
      clearInterval: () => {
        cleared = true;
      },
    };
    let due = 0;
    const c6 = coordinator(7, timers);
    c6.start(() => {
      due += 1;
    });
    (handler as (() => void) | null)?.();
    expect(due).toBe(1);
    c6.stop();
    expect(cleared).toBe(true);
  });
});

describe('E3/E5 integration', () => {
  it('feeds calibration, pending watermark and C6 membership into E5', () => {
    const { service } = setup();
    const snapshot = read(service);
    const a = snapshot.personas.find((persona) => persona.personaId === PERSONA_A);
    if (a === undefined) throw new Error('missing A');

    const { consumer, delivered } = makeConsumer();
    consumer.subscribe({ personaId: PERSONA_A, s: a.s });
    consumer.accept({ personaId: PERSONA_A, sequence: 4, eventId: EVENT_A3, status: 'expired' });
    consumer.accept({ personaId: PERSONA_A, sequence: 5, eventId: EVENT_A3, status: 'accepted' });
    consumer.accept({ personaId: PERSONA_A, sequence: 6, eventId: EVENT_A3, status: 'expired' });
    consumer.accept({ personaId: PERSONA_A, sequence: 7, eventId: EVENT_A3, status: 'accepted' });

    const c6 = createProjectionMembershipCoordinator({
      epoch: 9,
      snapshotId: SNAPSHOT_ID,
      membershipSweepMs: 1_000,
    });
    const boundary = c6.initialize(snapshot).get(PERSONA_A);
    if (boundary === undefined) throw new Error('missing boundary');
    const calibrated = consumer.calibrate({
      personaId: PERSONA_A,
      h: a.h,
      c6: boundary,
      members: a.members,
    });
    expect(calibrated).toMatchObject({ status: 'applied', retained: 0, delivered: 2 });

    const enter = c6.onEvent({
      personaId: PERSONA_A,
      eventId: 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABK' as EventId,
      status: 'accepted',
      sequence: 8,
    });
    if (enter === null) throw new Error('missing enter');
    expect(
      consumer.applyMembership({
        personaId: enter.personaId,
        c6: enter.c6,
        kind: enter.kind,
        memberId: enter.memberId,
      }),
    ).toMatchObject({ status: 'applied', kind: 'enter' });

    expect(consumer.getState(PERSONA_A)?.c6).toMatchObject({ version: 1, epoch: 9 });
    expect(consumer.getState(PERSONA_A)?.members[enter.memberId]).toBe('present');
    expect(delivered).toEqual([6, 7]);
  });

  it('preserves per-Persona contiguous delivery through E5 after calibration', () => {
    const { service } = setup();
    const snapshot = read(service);
    const a = snapshot.personas.find((persona) => persona.personaId === PERSONA_A);
    if (a === undefined) throw new Error('missing A');
    const { consumer, delivered } = makeConsumer();
    consumer.subscribe({ personaId: PERSONA_A, s: 0 });
    consumer.calibrate({
      personaId: PERSONA_A,
      h: a.h,
      c6: { version: 0, epoch: 1, invalidationToken: SNAPSHOT_ID },
      members: a.members,
    });
    expect(
      consumer.accept({ personaId: PERSONA_A, sequence: 7, eventId: EVENT_A1, status: 'accepted' }),
    ).toMatchObject({ status: 'buffered' });
    expect(
      consumer.accept({ personaId: PERSONA_A, sequence: 6, eventId: EVENT_A1, status: 'accepted' }),
    ).toMatchObject({ status: 'delivered' });
    expect(delivered).toEqual([6, 7]);
  });

  it('marks a C6 version jump for recalibration through E5', () => {
    const { service } = setup();
    const snapshot = read(service);
    const a = snapshot.personas.find((persona) => persona.personaId === PERSONA_A);
    if (a === undefined) throw new Error('missing A');
    const { consumer } = makeConsumer();
    consumer.subscribe({ personaId: PERSONA_A, s: 0 });
    consumer.calibrate({
      personaId: PERSONA_A,
      h: a.h,
      c6: { version: 0, epoch: 1, invalidationToken: SNAPSHOT_ID },
      members: a.members,
    });
    expect(
      consumer.applyMembership({
        personaId: PERSONA_A,
        c6: { version: 2, epoch: 1, invalidationToken: SNAPSHOT_ID },
        kind: 'enter',
        memberId: EVENT_A1,
      }),
    ).toMatchObject({ status: 'recalibrate_required', reason: 'version_jump' });
    expect(consumer.getState(PERSONA_A)?.calibrated).toBe(false);
  });
});
describe('E4b-0 authoritative membership read', () => {
  it('returns current P(t) members with H and scope from one E2 read', () => {
    const { service } = setup();
    const membership = service.readAuthoritativeMembership({
      personaIds: [PERSONA_A, PERSONA_B],
      snapshotLimits: LIMITS,
      now: 1_000,
    });
    const a = membership.personas.find((persona) => persona.personaId === PERSONA_A);
    const b = membership.personas.find((persona) => persona.personaId === PERSONA_B);
    expect(a).toMatchObject({
      h: 5,
      members: [EVENT_A1, EVENT_A3, EVENT_A2],
      scope: { complete: true },
    });
    expect(b).toMatchObject({ h: 1, members: [EVENT_B1] });
    expect(membership.totalItems).toBe(4);
    expect('snapshotId' in membership).toBe(false);
    expect('page' in membership).toBe(false);
  });

  it('re-evaluates the terminal window at the supplied now', () => {
    const { service } = setup();
    const membership = service.readAuthoritativeMembership({
      personaIds: [PERSONA_A, PERSONA_B],
      snapshotLimits: LIMITS,
      now: 2_000,
    });
    const a = membership.personas.find((persona) => persona.personaId === PERSONA_A);
    const b = membership.personas.find((persona) => persona.personaId === PERSONA_B);
    expect(a?.members).toEqual([EVENT_A1]);
    // B1 is still accepted/active, not a terminal row; active rows never age out.
    expect(b?.members).toEqual([EVENT_B1]);
  });

  it('does not replace or invalidate a client snapshot', () => {
    const { service } = setup();
    const snapshot = read(service);
    service.readAuthoritativeMembership({
      personaIds: [PERSONA_A, PERSONA_B],
      snapshotLimits: LIMITS,
      now: 2_000,
    });
    const page = service.page(snapshot, { personaId: PERSONA_A, pageSize: 1 });
    expect(page.rows.map((row) => row.eventId)).toEqual([EVENT_A1]);
  });

  it('propagates snapshot_too_large instead of inventing membership', () => {
    const { service } = setup();
    expect(() =>
      service.readAuthoritativeMembership({
        personaIds: [PERSONA_A, PERSONA_B],
        snapshotLimits: { ...LIMITS, maxItemsPerSnapshot: 1 },
        now: 1_000,
      }),
    ).toThrowError(expect.objectContaining({ code: 'snapshot_too_large' }));
  });
});

import { afterAll, describe, expect, it } from 'vitest';

import type { AdapterId, EventId, PersonaId, SourceId } from '@soul-harness/contracts';

import { allRows } from '../src/db/rows.js';
import { databaseOf } from '../src/db/store.js';
import { createRepositories, type Store } from '../src/index.js';
import { pageEventSnapshot, readEventSnapshot, type EventSnapshotLimits } from '../src/index.js';
import { closeAll, openMigratedStore } from './helpers/fixture.js';

const PERSONA_A = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC' as PersonaId;
const PERSONA_B = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABD' as PersonaId;
const EVENT_A1 = 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABE' as EventId;
const EVENT_A2 = 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABF' as EventId;
const EVENT_A3 = 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABG' as EventId;
const EVENT_B1 = 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABH' as EventId;
const SOURCE = 'mc.chat' as SourceId;
const ADAPTER = 'mc' as AdapterId;

const LIMITS: EventSnapshotLimits = {
  terminalMaxAgeMs: 1_000,
  terminalMaxItemsPerPersona: 1,
  pageSize: 2,
  maxItemsPerSnapshot: 100,
  maxBytesPerSnapshot: 1_000_000,
};

afterAll(() => closeAll());

function createStore(): Store {
  return openMigratedStore();
}

function seedPersona(store: Store, id: PersonaId): void {
  createRepositories(store).personas.insert({
    id,
    displayName: id,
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

function fingerprint(store: Store): string {
  const db = databaseOf(store);
  const tables = allRows<{ name: string }>(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"),
  );
  return JSON.stringify(
    tables.map((table) => ({
      name: table.name,
      rows: allRows(db.prepare(`SELECT * FROM "${table.name}"`)),
    })),
  );
}

function buildSnapshotStore(): { store: Store; limits: EventSnapshotLimits } {
  const store = createStore();
  seedPersona(store, PERSONA_A);
  seedPersona(store, PERSONA_B);

  accept(store, PERSONA_A, EVENT_A1, 900, 'ref-a1');
  accept(store, PERSONA_A, EVENT_A2, 950, 'ref-a2');
  accept(store, PERSONA_A, EVENT_A3, 100, 'ref-a3');
  expire(store, PERSONA_A, EVENT_A2, 950);
  expire(store, PERSONA_A, EVENT_A3, 100);
  accept(store, PERSONA_B, EVENT_B1, 800, 'ref-b1');

  return { store, limits: { ...LIMITS } };
}

describe('readEventSnapshot', () => {
  it('materializes H, members, active rows, terminal rows and per-event sequence', () => {
    const { store, limits } = buildSnapshotStore();
    const snapshot = readEventSnapshot(store, {
      personaIds: [PERSONA_A, PERSONA_B],
      snapshotLimits: limits,
      now: 1_000,
    });

    const a = snapshot.personas.find((p) => p.personaId === PERSONA_A);
    const b = snapshot.personas.find((p) => p.personaId === PERSONA_B);
    expect(a?.h).toBe(5);
    expect(b?.h).toBe(1);
    expect(a?.members).toEqual([EVENT_A1, EVENT_A2]);
    expect(a?.active.map((row) => row.eventId)).toEqual([EVENT_A1]);
    expect(a?.terminal.map((row) => row.eventId)).toEqual([EVENT_A2]);
    expect(a?.active[0]?.sequence).toBe(1);
    expect(a?.terminal[0]?.sequence).toBe(4);
    expect(a?.scope).toMatchObject({
      complete: true,
      terminalCutoffAt: 0,
      terminalItems: 1,
      olderTerminalOmitted: true,
    });
    expect(b?.members).toEqual([EVENT_B1]);
  });

  it('applies the time window and reports actual scope', () => {
    const { store, limits } = buildSnapshotStore();
    const snapshot = readEventSnapshot(store, {
      personaIds: [PERSONA_A],
      snapshotLimits: { ...limits, terminalMaxAgeMs: 500, terminalMaxItemsPerPersona: 10 },
      now: 1_000,
    });
    const a = snapshot.personas[0]!;
    expect(a.terminal.map((row) => row.eventId)).toEqual([EVENT_A2]);
    expect(a.scope.terminalCutoffAt).toBe(500);
    expect(a.scope.terminalItems).toBe(1);
    expect(a.scope.olderTerminalOmitted).toBe(true);
  });

  it('shrinks the terminal side under the global item cap and reports it', () => {
    const { store, limits } = buildSnapshotStore();
    const snapshot = readEventSnapshot(store, {
      personaIds: [PERSONA_A],
      snapshotLimits: { ...limits, maxItemsPerSnapshot: 1 },
      now: 1_000,
    });
    const a = snapshot.personas[0]!;
    expect(snapshot.totalItems).toBe(1);
    expect(a.active.map((row) => row.eventId)).toEqual([EVENT_A1]);
    expect(a.terminal).toEqual([]);
    expect(a.scope).toMatchObject({
      complete: true,
      terminalItems: 0,
      olderTerminalOmitted: true,
    });
  });

  it('rejects an active set above maxItemsPerSnapshot', () => {
    const store = createStore();
    seedPersona(store, PERSONA_A);
    accept(store, PERSONA_A, EVENT_A1, 900, 'ref-a1');
    accept(store, PERSONA_A, EVENT_A2, 950, 'ref-a2');
    expect(() =>
      readEventSnapshot(store, {
        personaIds: [PERSONA_A],
        snapshotLimits: { ...LIMITS, maxItemsPerSnapshot: 1 },
        now: 1_000,
      }),
    ).toThrowError(expect.objectContaining({ code: 'snapshot_too_large' }));
  });

  it('rejects active rows above maxBytesPerSnapshot', () => {
    const store = createStore();
    seedPersona(store, PERSONA_A);
    accept(store, PERSONA_A, EVENT_A1, 900, 'ref-a1');
    expect(() =>
      readEventSnapshot(store, {
        personaIds: [PERSONA_A],
        snapshotLimits: { ...LIMITS, maxBytesPerSnapshot: 1 },
        now: 1_000,
      }),
    ).toThrowError(expect.objectContaining({ code: 'snapshot_too_large' }));
  });

  it('pages one Persona independently over the same materialized rows', () => {
    const { store, limits } = buildSnapshotStore();
    const snapshot = readEventSnapshot(store, {
      personaIds: [PERSONA_A],
      snapshotLimits: { ...limits, pageSize: 1 },
      now: 1_000,
    });

    const first = pageEventSnapshot(snapshot, {
      personaId: PERSONA_A,
      pageSize: 1,
    });
    expect(first.rows.map((row) => row.eventId)).toEqual([EVENT_A1]);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).not.toBeNull();

    const second = pageEventSnapshot(snapshot, {
      personaId: PERSONA_A,
      cursor: first.nextCursor as string,
      pageSize: 1,
    });
    expect(second.rows.map((row) => row.eventId)).toEqual([EVENT_A2]);
    expect(second.hasMore).toBe(false);
    expect(second.nextCursor).toBeNull();
  });

  it('has no write side effects', () => {
    const { store, limits } = buildSnapshotStore();
    const before = fingerprint(store);
    readEventSnapshot(store, {
      personaIds: [PERSONA_A, PERSONA_B],
      snapshotLimits: limits,
      now: 1_000,
    });
    expect(fingerprint(store)).toBe(before);
  });

  it('returns an empty complete scope for a Persona with no events', () => {
    const store = createStore();
    seedPersona(store, PERSONA_A);
    const snapshot = readEventSnapshot(store, {
      personaIds: [PERSONA_A],
      snapshotLimits: LIMITS,
      now: 1_000,
    });
    expect(snapshot.personas[0]).toMatchObject({
      personaId: PERSONA_A,
      h: 0,
      members: [],
      active: [],
      terminal: [],
      scope: {
        complete: true,
        terminalCutoffAt: 0,
        terminalItems: 0,
        olderTerminalOmitted: false,
      },
    });
  });

  it('rejects a cursor from another Persona', () => {
    const { store, limits } = buildSnapshotStore();
    const snapshot = readEventSnapshot(store, {
      personaIds: [PERSONA_A],
      snapshotLimits: limits,
      now: 1_000,
    });
    const first = pageEventSnapshot(snapshot, { personaId: PERSONA_A, pageSize: 1 });
    expect(() =>
      pageEventSnapshot(snapshot, {
        personaId: PERSONA_B,
        cursor: first.nextCursor as string,
        pageSize: 1,
      }),
    ).toThrowError(expect.objectContaining({ code: 'invalid_argument' }));
  });
});

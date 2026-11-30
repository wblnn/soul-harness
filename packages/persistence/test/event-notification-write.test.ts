import type { AdapterId, EventId, PersonaId, SourceId } from '@soul-harness/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { databaseOf } from '../src/db/store.js';
import { allRows } from '../src/db/rows.js';
import { classifyDatabaseError } from '../src/db/classify.js';
import {
  createRepositories,
  isPersistenceError,
  migrate,
  openStore,
  type Store,
} from '../src/index.js';
import { dbPathIn, makeTempDir, removeTempDir } from './helpers/temp.js';

const NOW = 1_731_700_000_000;
const BODY = '000000000000000000000000';
const PERSONA = `psn_${BODY}01` as PersonaId;
const OTHER = `psn_${BODY}02` as PersonaId;
const EVENT = `evt_${BODY}01` as EventId;
const OTHER_EVENT = `evt_${BODY}02` as EventId;
const ADAPTER = 'mc' as AdapterId;
const SOURCE = 'mc.chat' as SourceId;

const fixtures: Array<{ dir: string; store: Store }> = [];

function openFixture(): Store {
  const dir = makeTempDir('sh-notification-write-');
  const store = openStore({ file: dbPathIn(dir) });
  migrate(store);
  fixtures.push({ dir, store });
  return store;
}

afterEach(() => {
  while (fixtures.length > 0) {
    const fixture = fixtures.pop();
    if (fixture === undefined) continue;
    try {
      fixture.store.close();
    } catch {
      /* already closed */
    }
    removeTempDir(fixture.dir);
  }
});

function repos(store: Store, options?: { readonly maxNotificationRows?: number }) {
  return createRepositories(store, options);
}

function seedPersonas(store: Store): void {
  for (const [id, name] of [
    [PERSONA, 'P'],
    [OTHER, 'O'],
  ] as const) {
    repos(store).personas.insert({
      id,
      displayName: name,
      state: 'RUNNING',
      createdAt: NOW,
      updatedAt: NOW,
    });
  }
}

function commit(
  store: Store,
  id: EventId = EVENT,
  personaId: PersonaId = PERSONA,
  options?: { readonly maxNotificationRows?: number },
) {
  return repos(store, options).events.commitP1Envelope({
    id,
    personaId,
    source: SOURCE,
    adapterId: ADAPTER,
    adapterEventRef: `ref-${id}`,
    receivedAt: NOW,
    updatedAt: NOW,
    outcome: { status: 'accepted' },
  });
}

function codeOf(run: () => unknown): string {
  try {
    run();
    return 'no-throw';
  } catch (error) {
    return isPersistenceError(error) ? error.code : 'not-a-persistence-error';
  }
}

function rows(store: Store, sql: string): ReadonlyArray<Record<string, unknown>> {
  return allRows<Record<string, unknown>>(databaseOf(store).prepare(sql));
}

describe('event status notification atomic write', () => {
  it('writes the final status, sequence and notification in one commit', () => {
    const store = openFixture();
    seedPersonas(store);

    const row = commit(store);

    expect(row.status).toBe('accepted');
    expect(rows(store, 'SELECT * FROM event_status_notifications ORDER BY sequence')).toMatchObject(
      [
        {
          persona_id: PERSONA,
          event_id: EVENT,
          sequence: 1,
          status: 'accepted',
          status_reason: null,
        },
      ],
    );
    expect(rows(store, 'SELECT * FROM event_notification_sequences')).toMatchObject([
      { persona_id: PERSONA, last_sequence: 1 },
    ]);
    expect(rows(store, 'SELECT * FROM event_notification_totals')).toMatchObject([
      { id: 1, total_rows: 1 },
    ]);
  });

  it('does not create a notification for a terminal CAS miss or duplicate', () => {
    const store = openFixture();
    seedPersonas(store);
    commit(store);
    const notifications = repos(store).events;

    expect(
      notifications.expireActive({
        id: EVENT,
        personaId: PERSONA,
        updatedAt: NOW + 1,
        reason: 'ttl_expired',
      })?.status,
    ).toBe('expired');

    expect(
      notifications.expireActive({
        id: EVENT,
        personaId: PERSONA,
        updatedAt: NOW + 2,
        reason: 'ttl_expired',
      }),
    ).toBeNull();

    expect(codeOf(() => commit(store))).toBe('unique_conflict');
    expect(
      rows(store, 'SELECT status FROM event_status_notifications ORDER BY sequence'),
    ).toMatchObject([{ status: 'accepted' }, { status: 'expired' }]);
    expect(rows(store, 'SELECT last_sequence FROM event_notification_sequences')).toMatchObject([
      { last_sequence: 2 },
    ]);
  });

  it('keeps sequence isolated per persona', () => {
    const store = openFixture();
    seedPersonas(store);

    commit(store, EVENT, PERSONA);
    commit(store, OTHER_EVENT, OTHER);

    expect(
      rows(
        store,
        'SELECT persona_id, sequence FROM event_status_notifications ORDER BY persona_id',
      ),
    ).toMatchObject([
      { persona_id: PERSONA, sequence: 1 },
      { persona_id: OTHER, sequence: 1 },
    ]);
    expect(
      rows(
        store,
        'SELECT persona_id, last_sequence FROM event_notification_sequences ORDER BY persona_id',
      ),
    ).toMatchObject([
      { persona_id: PERSONA, last_sequence: 1 },
      { persona_id: OTHER, last_sequence: 1 },
    ]);
  });

  it('rolls the Event write back when notification insertion throws', () => {
    const store = openFixture();
    seedPersonas(store);

    databaseOf(store).exec(
      'CREATE TRIGGER fail_notification AFTER INSERT ON event_status_notifications ' +
        "BEGIN SELECT RAISE(ABORT, 'injected-notification-failure'); END",
    );

    expect(() => commit(store)).toThrow();
    expect(rows(store, 'SELECT * FROM events')).toHaveLength(0);
    expect(rows(store, 'SELECT * FROM event_status_notifications')).toHaveLength(0);
    expect(rows(store, 'SELECT * FROM event_notification_sequences')).toHaveLength(0);
    expect(rows(store, 'SELECT total_rows FROM event_notification_totals')).toMatchObject([
      { total_rows: 0 },
    ]);
  });

  it('rolls the Event write back when COMMIT fails', () => {
    const store = openFixture();
    seedPersonas(store);

    const db = databaseOf(store);
    const originalExec = db.exec.bind(db);
    let failCommit = true;
    db.exec = ((sql: string) => {
      if (failCommit && sql === 'COMMIT') {
        throw Object.assign(new Error('injected-commit-full'), { errcode: 13 });
      }
      return originalExec(sql);
    }) as typeof db.exec;

    try {
      expect(codeOf(() => commit(store))).toBe('sqlite_full');
      expect(rows(store, 'SELECT * FROM events')).toHaveLength(0);
      expect(rows(store, 'SELECT * FROM event_status_notifications')).toHaveLength(0);
      expect(rows(store, 'SELECT * FROM event_notification_sequences')).toHaveLength(0);
    } finally {
      failCommit = false;
      db.exec = originalExec as typeof db.exec;
    }
  });

  it('rejects the Event write at the configured notification capacity', () => {
    const store = openFixture();
    seedPersonas(store);

    commit(store, EVENT, PERSONA, { maxNotificationRows: 1 });
    expect(codeOf(() => commit(store, OTHER_EVENT, PERSONA, { maxNotificationRows: 1 }))).toBe(
      'notification_capacity_exceeded',
    );

    expect(rows(store, 'SELECT id FROM events')).toMatchObject([{ id: EVENT }]);
    expect(rows(store, 'SELECT sequence FROM event_status_notifications')).toMatchObject([
      { sequence: 1 },
    ]);
    expect(rows(store, 'SELECT last_sequence FROM event_notification_sequences')).toMatchObject([
      { last_sequence: 1 },
    ]);
    expect(rows(store, 'SELECT total_rows FROM event_notification_totals')).toMatchObject([
      { total_rows: 1 },
    ]);
  });

  it('classifies SQLITE_FULL explicitly', () => {
    const error = classifyDatabaseError(
      Object.assign(new Error('database or disk is full'), { errcode: 13 }),
      'event notification write',
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: string }).code).toBe('sqlite_full');
  });
});

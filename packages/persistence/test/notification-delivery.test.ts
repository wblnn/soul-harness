import type { AdapterId, EventId, PersonaId, SourceId } from '@soul-harness/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { allRows } from '../src/db/rows.js';
import { databaseOf } from '../src/db/store.js';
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
const EVENT_1 = `evt_${BODY}01` as EventId;
const EVENT_2 = `evt_${BODY}02` as EventId;
const ADAPTER = 'mc' as AdapterId;
const SOURCE = 'mc.chat' as SourceId;

const fixtures: Array<{ dir: string; store: Store }> = [];

function openFixture(): Store {
  const dir = makeTempDir('sh-notify-delivery-');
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

function repos(store: Store) {
  return createRepositories(store);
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

function commit(store: Store, id: EventId = EVENT_1, personaId: PersonaId = PERSONA) {
  return repos(store).events.commitP1Envelope({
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

function register(store: Store, subscriberId = 'sub-one', personaIds: PersonaId[] = [PERSONA]) {
  return repos(store).notifications.registerSubscriber({
    subscriberId,
    personaIds,
    registeredAt: NOW,
  });
}

function claim(store: Store, subscriberId = 'sub-one', personaId: PersonaId = PERSONA, now = NOW) {
  return repos(store).notifications.claimNext({
    subscriberId,
    personaId,
    owner: 'worker-a',
    now,
    leaseMs: 30_000,
    maxAttempts: 3,
  });
}

function ack(
  store: Store,
  generation: number,
  subscriberId = 'sub-one',
  sequence = 1,
  now = NOW,
  personaId: PersonaId = PERSONA,
) {
  return repos(store).notifications.acknowledge({
    subscriberId,
    personaId,
    sequence,
    generation,
    owner: 'worker-a',
    now,
  });
}

function count(store: Store, table: string): number {
  const rows = allRows<{ n: number }>(
    databaseOf(store).prepare(`SELECT count(*) AS n FROM ${table}`),
  );
  return Number(rows[0]?.n ?? 0);
}

function codeOf(run: () => unknown): string {
  try {
    run();
    return 'no-throw';
  } catch (error) {
    return isPersistenceError(error) ? error.code : 'not-a-persistence-error';
  }
}

describe('notification subscription registration', () => {
  it('reads the current high-water atomically and does not replay older notifications', () => {
    const store = openFixture();
    seedPersonas(store);
    commit(store);

    const state = register(store);
    expect(state.subscriber.state).toBe('active');
    expect(state.cursors).toMatchObject([{ personaId: PERSONA, cursorSequence: 1 }]);
    expect(claim(store)).toMatchObject({ status: 'idle', reason: 'no_notification' });
  });

  it('registers only explicitly named Personas', () => {
    const store = openFixture();
    seedPersonas(store);
    commit(store, EVENT_1, PERSONA);
    commit(store, EVENT_2, OTHER);

    register(store, 'sub-one', [PERSONA]);
    expect(repos(store).notifications.listActiveSubscriptions()).toMatchObject([
      { subscriberId: 'sub-one', personaId: PERSONA, cursorSequence: 1 },
    ]);
  });

  it('leaves no partial state when one Persona does not exist', () => {
    const store = openFixture();
    seedPersonas(store);
    const missing = `psn_${BODY}99` as PersonaId;

    expect(codeOf(() => register(store, 'sub-bad', [PERSONA, missing]))).toBe(
      'foreign_key_violation',
    );
    expect(repos(store).notifications.getSubscriberState('sub-bad')).toBeNull();
    expect(count(store, 'event_notification_subscribers')).toBe(0);
    expect(count(store, 'event_notification_cursors')).toBe(0);
  });

  it('does not treat registration as a re-enable/reset', () => {
    const store = openFixture();
    seedPersonas(store);
    register(store);

    expect(codeOf(() => register(store))).toBe('subscriber_exists');
    expect(repos(store).notifications.getSubscriberState('sub-one')?.cursors).toMatchObject([
      { personaId: PERSONA, cursorSequence: 0 },
    ]);
  });
});

describe('notification claim and ACK', () => {
  it('claims only cursor+1 and advances the cursor only on ACK', () => {
    const store = openFixture();
    seedPersonas(store);
    register(store);
    commit(store);
    commit(store, EVENT_2);

    const first = claim(store);
    expect(first.status).toBe('claimed');
    if (first.status !== 'claimed') throw new Error('unreachable');
    expect(first.claim.sequence).toBe(1);
    expect(first.claim.generation).toBe(1);

    expect(claim(store)).toMatchObject({ status: 'idle', reason: 'lease_active' });
    expect(ack(store, 1)).toMatchObject({ status: 'acked', cursorSequence: 1 });
    expect(ack(store, 1)).toMatchObject({ status: 'already_acked', cursorSequence: 1 });

    const second = claim(store);
    expect(second.status).toBe('claimed');
    if (second.status !== 'claimed') throw new Error('unreachable');
    expect(second.claim.sequence).toBe(2);
  });

  it('skips a disconnected subscriber without claiming or dead-lettering', () => {
    const store = openFixture();
    seedPersonas(store);
    register(store);
    commit(store);
    repos(store).retention.recordSubscriberDisconnect({
      subscriberId: 'sub-one',
      disconnectedAt: NOW,
    });

    expect(claim(store)).toStrictEqual({ status: 'idle', reason: 'disconnected' });
    expect(repos(store).notifications.getSubscriberState('sub-one')?.cursors[0]).toMatchObject({
      cursorSequence: 0,
    });
    expect(count(store, 'event_notification_attempts')).toBe(0);
  });

  it('rejects an old generation after an expired lease is reclaimed', () => {
    const store = openFixture();
    seedPersonas(store);
    register(store);
    commit(store);

    const first = claim(store, 'sub-one', PERSONA, NOW);
    expect(first.status).toBe('claimed');
    if (first.status !== 'claimed') throw new Error('unreachable');

    const second = claim(store, 'sub-one', PERSONA, NOW + 30_000);
    expect(second.status).toBe('claimed');
    if (second.status !== 'claimed') throw new Error('unreachable');
    expect(second.claim.generation).toBe(2);

    expect(ack(store, first.claim.generation)).toMatchObject({
      status: 'rejected',
      reason: 'stale_generation',
    });
    expect(ack(store, second.claim.generation)).toMatchObject({
      status: 'acked',
      cursorSequence: 1,
    });
  });

  it('keeps subscribers and Personas independent', () => {
    const store = openFixture();
    seedPersonas(store);
    register(store, 'sub-a', [PERSONA]);
    register(store, 'sub-b', [OTHER]);
    commit(store, EVENT_1, PERSONA);
    commit(store, EVENT_2, OTHER);

    const one = claim(store, 'sub-a', PERSONA);
    const two = claim(store, 'sub-b', OTHER);
    expect(one.status).toBe('claimed');
    expect(two.status).toBe('claimed');

    if (one.status !== 'claimed' || two.status !== 'claimed') throw new Error('unreachable');
    expect(ack(store, one.claim.generation, 'sub-a', 1)).toMatchObject({ status: 'acked' });
    expect(ack(store, two.claim.generation, 'sub-b', 1, NOW, OTHER)).toMatchObject({
      status: 'acked',
    });
  });

  it('does not delete notifications or change total_rows', () => {
    const store = openFixture();
    seedPersonas(store);
    register(store);
    commit(store);
    const before = count(store, 'event_status_notifications');
    const totalBefore = allRows<{ total_rows: number }>(
      databaseOf(store).prepare('SELECT total_rows FROM event_notification_totals'),
    )[0]?.total_rows;

    const claimed = claim(store);
    if (claimed.status !== 'claimed') throw new Error('unreachable');
    ack(store, claimed.claim.generation);

    expect(count(store, 'event_status_notifications')).toBe(before);
    expect(
      allRows<{ total_rows: number }>(
        databaseOf(store).prepare('SELECT total_rows FROM event_notification_totals'),
      )[0]?.total_rows,
    ).toBe(totalBefore);
  });
});

describe('notification retry and dead letter', () => {
  it('applies bounded backoff and stops at dead_letter without advancing cursor', () => {
    const store = openFixture();
    seedPersonas(store);
    register(store);
    commit(store);

    const first = claim(store, 'sub-one', PERSONA, NOW);
    if (first.status !== 'claimed') throw new Error('unreachable');
    const failed1 = repos(store).notifications.failAttempt({
      subscriberId: 'sub-one',
      personaId: PERSONA,
      sequence: 1,
      generation: first.claim.generation,
      owner: 'worker-a',
      now: NOW,
      maxAttempts: 3,
      retryBaseMs: 100,
      retryMaxMs: 1_000,
      errorCode: 'consumer_error',
    });
    expect(failed1).toMatchObject({
      status: 'retry_scheduled',
      attempts: 1,
      nextAttemptAt: NOW + 100,
    });
    expect(claim(store, 'sub-one', PERSONA, NOW)).toMatchObject({
      status: 'idle',
      reason: 'backoff',
    });

    const second = claim(store, 'sub-one', PERSONA, NOW + 100);
    if (second.status !== 'claimed') throw new Error('unreachable');
    expect(second.claim.attempt).toBe(2);
    repos(store).notifications.failAttempt({
      subscriberId: 'sub-one',
      personaId: PERSONA,
      sequence: 1,
      generation: second.claim.generation,
      owner: 'worker-a',
      now: NOW + 100,
      maxAttempts: 3,
      retryBaseMs: 100,
      retryMaxMs: 1_000,
    });

    const third = claim(store, 'sub-one', PERSONA, NOW + 300);
    if (third.status !== 'claimed') throw new Error('unreachable');
    expect(third.claim.attempt).toBe(3);
    const dead = repos(store).notifications.failAttempt({
      subscriberId: 'sub-one',
      personaId: PERSONA,
      sequence: 1,
      generation: third.claim.generation,
      owner: 'worker-a',
      now: NOW + 300,
      maxAttempts: 3,
      retryBaseMs: 100,
      retryMaxMs: 1_000,
    });
    expect(dead).toMatchObject({ status: 'dead_letter', attempts: 3 });
    expect(claim(store, 'sub-one', PERSONA, NOW + 10_000)).toMatchObject({
      status: 'idle',
      reason: 'dead_letter',
    });
    expect(repos(store).notifications.getSubscriberState('sub-one')?.cursors).toMatchObject([
      { personaId: PERSONA, cursorSequence: 0 },
    ]);
  });

  it('does not let one subscriber dead letter block another', () => {
    const store = openFixture();
    seedPersonas(store);
    register(store, 'sub-a', [PERSONA]);
    register(store, 'sub-b', [PERSONA]);
    commit(store);

    const one = claim(store, 'sub-a', PERSONA);
    if (one.status !== 'claimed') throw new Error('unreachable');
    repos(store).notifications.failAttempt({
      subscriberId: 'sub-a',
      personaId: PERSONA,
      sequence: 1,
      generation: one.claim.generation,
      owner: 'worker-a',
      now: NOW,
      maxAttempts: 1,
      retryBaseMs: 100,
      retryMaxMs: 100,
    });
    expect(claim(store, 'sub-a', PERSONA, NOW + 1)).toMatchObject({
      status: 'idle',
      reason: 'dead_letter',
    });

    expect(claim(store, 'sub-b', PERSONA, NOW + 1)).toMatchObject({ status: 'claimed' });
  });
});

import type { AdapterId, EventId, PersonaId, SourceId } from '@soul-harness/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { allRows } from '../src/db/rows.js';
import { databaseOf } from '../src/db/store.js';
import { createRepositories, migrate, openStore, type Store } from '../src/index.js';
import { dbPathIn, makeTempDir, removeTempDir } from './helpers/temp.js';

const NOW = 1_731_700_000_000;
const TTL = 1_000;
const BODY = '000000000000000000000000';
const PERSONA = `psn_${BODY}01` as PersonaId;
const OTHER = `psn_${BODY}02` as PersonaId;
const ADAPTER = 'mc' as AdapterId;
const SOURCE = 'mc.chat' as SourceId;

const fixtures: Array<{ dir: string; store: Store }> = [];

function openFixture(): Store {
  const dir = makeTempDir('sh-retention-');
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

function seed(store: Store): void {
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

function commit(store: Store, n: number, personaId: PersonaId = PERSONA) {
  const id = `evt_${BODY}${String(n).padStart(2, '0')}` as EventId;
  repos(store).events.commitP1Envelope({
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

function register(store: Store, subscriberId = 'sub-one', personaIds = [PERSONA]) {
  return repos(store).notifications.registerSubscriber({
    subscriberId,
    personaIds,
    registeredAt: NOW,
  });
}

function cleanup(
  store: Store,
  input: { now?: number; ttlMs?: number; maxRows?: number; candidate?: number } = {},
) {
  return repos(store).retention.cleanupNotifications({
    personaId: PERSONA,
    now: input.now ?? NOW + TTL,
    ttlMs: input.ttlMs ?? TTL,
    maxRows: input.maxRows ?? 100,
    ...(input.candidate === undefined ? {} : { candidate: input.candidate }),
  });
}

function claim(store: Store, subscriberId = 'sub-one') {
  return repos(store).notifications.claimNext({
    subscriberId,
    personaId: PERSONA,
    owner: 'worker-a',
    now: NOW,
    leaseMs: 30_000,
    maxAttempts: 3,
  });
}

function ack(store: Store, generation: number, subscriberId = 'sub-one', sequence = 1) {
  return repos(store).notifications.acknowledge({
    subscriberId,
    personaId: PERSONA,
    sequence,
    generation,
    owner: 'worker-a',
    now: NOW,
  });
}

function count(store: Store, table: string): number {
  const rows = allRows<{ n: number }>(
    databaseOf(store).prepare(`SELECT count(*) AS n FROM ${table}`),
  );
  return Number(rows[0]?.n ?? 0);
}

function total(store: Store): number {
  const rows = allRows<{ total_rows: number }>(
    databaseOf(store).prepare('SELECT total_rows FROM event_notification_totals'),
  );
  return Number(rows[0]?.total_rows);
}

function assertTotals(store: Store): void {
  expect(total(store)).toBe(count(store, 'event_status_notifications'));
}

describe('retention cleanup', () => {
  it('deletes a bounded TTL prefix and keeps total_rows exact', () => {
    const store = openFixture();
    seed(store);
    register(store);
    for (let n = 1; n <= 3; n += 1) commit(store, n);
    repos(store).retention.disableSubscriber({
      subscriberId: 'sub-one',
      disabledAt: NOW,
      actor: 'tester',
      reason: 'ttl-test',
    });

    const report = cleanup(store, { maxRows: 2 });
    expect(report).toMatchObject({ advanced: true, deleted: 2, totalRows: 1 });
    expect(count(store, 'event_status_notifications')).toBe(1);
    assertTotals(store);

    const again = cleanup(store, { maxRows: 2 });
    expect(again).toMatchObject({ advanced: true, deleted: 1, totalRows: 0 });
    assertTotals(store);
  });

  it('does not cross an active cursor and does not create a gap', () => {
    const store = openFixture();
    seed(store);
    register(store);
    for (let n = 1; n <= 3; n += 1) commit(store, n);
    const first = claim(store);
    if (first.status !== 'claimed') throw new Error('unreachable');
    ack(store, first.claim.generation);

    const report = cleanup(store);
    expect(report.deleted).toBe(1);
    expect(report.gapsMarked).toBe(0);
    expect(repos(store).notifications.getSubscriberState('sub-one')?.cursors).toMatchObject([
      { personaId: PERSONA, cursorSequence: 1, needsResync: false },
    ]);
    expect(claim(store)).toMatchObject({ status: 'claimed' });
  });

  it('pins the floor at an unresolved DLQ even when the subscriber is disabled', () => {
    const store = openFixture();
    seed(store);
    register(store);
    commit(store, 1);
    commit(store, 2);
    const one = claim(store);
    if (one.status !== 'claimed') throw new Error('unreachable');
    const failed = repos(store).notifications.failAttempt({
      subscriberId: 'sub-one',
      personaId: PERSONA,
      sequence: 1,
      generation: one.claim.generation,
      owner: 'worker-a',
      now: NOW,
      maxAttempts: 1,
      retryBaseMs: 100,
      retryMaxMs: 100,
    });
    expect(failed.status).toBe('dead_letter');

    expect(cleanup(store).deleted).toBe(0);
    repos(store).retention.disableSubscriber({
      subscriberId: 'sub-one',
      disabledAt: NOW,
      actor: 'tester',
      reason: 'test',
    });
    expect(cleanup(store).deleted).toBe(0);
    expect(count(store, 'event_status_notifications')).toBe(2);
  });

  it('marks a disabled subscriber gap and re-enables to needs_resync without moving cursor', () => {
    const store = openFixture();
    seed(store);
    register(store);
    for (let n = 1; n <= 3; n += 1) commit(store, n);
    repos(store).retention.disableSubscriber({
      subscriberId: 'sub-one',
      disabledAt: NOW,
      actor: 'tester',
      reason: 'test',
    });

    const report = cleanup(store);
    expect(report.deleted).toBe(3);
    expect(report.gapsMarked).toBe(1);
    expect(count(store, 'event_notification_gaps')).toBe(1);
    expect(repos(store).notifications.getSubscriberState('sub-one')?.cursors).toMatchObject([
      { personaId: PERSONA, cursorSequence: 0, needsResync: true, gapFrom: 1, gapThrough: 3 },
    ]);

    const enabled = repos(store).retention.enableSubscriber({
      subscriberId: 'sub-one',
      enabledAt: NOW + 1,
      actor: 'tester',
      reason: 're-enable',
    });
    expect(enabled.state.subscriber.state).toBe('active');
    expect(enabled.gaps).toHaveLength(1);
    expect(enabled.state.cursors[0]).toMatchObject({
      cursorSequence: 0,
      needsResync: true,
      gapFrom: 1,
      gapThrough: 3,
    });
  });

  it('re-enables without a gap when the cursor already reached pruned_through', () => {
    const store = openFixture();
    seed(store);
    register(store);
    for (let n = 1; n <= 3; n += 1) {
      commit(store, n);
      const claimed = claim(store);
      if (claimed.status !== 'claimed') throw new Error('unreachable');
      ack(store, claimed.claim.generation, 'sub-one', n);
    }
    repos(store).retention.disableSubscriber({
      subscriberId: 'sub-one',
      disabledAt: NOW,
      actor: 'tester',
      reason: 'test',
    });
    expect(cleanup(store).deleted).toBe(3);

    const enabled = repos(store).retention.enableSubscriber({
      subscriberId: 'sub-one',
      enabledAt: NOW + 1,
      actor: 'tester',
      reason: 're-enable',
    });
    expect(enabled.gaps).toHaveLength(0);
    expect(enabled.state.cursors[0]).toMatchObject({
      cursorSequence: 3,
      needsResync: false,
    });
    expect(count(store, 'event_notification_attempts')).toBe(0);
    expect(count(store, 'event_status_notifications')).toBe(0);
  });

  it('revalidates a previously planned candidate against a newly active cursor', () => {
    const store = openFixture();
    seed(store);
    register(store);
    for (let n = 1; n <= 3; n += 1) commit(store, n);
    repos(store).retention.disableSubscriber({
      subscriberId: 'sub-one',
      disabledAt: NOW,
      actor: 'tester',
      reason: 'test',
    });
    const plan = repos(store).retention.planCleanup({
      personaId: PERSONA,
      now: NOW + TTL,
      ttlMs: TTL,
      maxRows: 100,
    });
    expect(plan.candidate).toBe(3);

    repos(store).retention.enableSubscriber({
      subscriberId: 'sub-one',
      enabledAt: NOW + 1,
      actor: 'tester',
      reason: 're-enable',
    });
    const report = cleanup(store, { candidate: plan.candidate });
    expect(report.deleted).toBe(0);
    expect(count(store, 'event_status_notifications')).toBe(3);
  });

  it('never disables an active subscriber or creates a gap by itself', () => {
    const store = openFixture();
    seed(store);
    register(store);
    commit(store, 1);
    const report = cleanup(store);
    expect(report.deleted).toBe(0);
    expect(report.gapsMarked).toBe(0);
    expect(repos(store).notifications.getSubscriberState('sub-one')?.subscriber.state).toBe(
      'active',
    );
  });

  it('is atomic when notification deletion fails after attempt deletion', () => {
    const store = openFixture();
    seed(store);
    register(store);
    commit(store, 1);
    const one = claim(store);
    if (one.status !== 'claimed') throw new Error('unreachable');
    ack(store, one.claim.generation);

    databaseOf(store).exec(
      'CREATE TRIGGER fail_cleanup BEFORE DELETE ON event_status_notifications ' +
        "BEGIN SELECT RAISE(ABORT, 'injected-cleanup-failure'); END",
    );

    expect(() => cleanup(store)).toThrow();
    expect(count(store, 'event_status_notifications')).toBe(1);
    expect(count(store, 'event_notification_attempts')).toBe(1);
    assertTotals(store);
    expect(
      allRows<{ pruned_through: number }>(
        databaseOf(store).prepare('SELECT pruned_through FROM event_notification_retention'),
      ),
    ).toHaveLength(0);
  });

  it('keeps Personas independent and candidate monotonic across batches', () => {
    const store = openFixture();
    seed(store);
    register(store, 'sub-p', [PERSONA]);
    register(store, 'sub-o', [OTHER]);
    for (let n = 1; n <= 3; n += 1) commit(store, n, PERSONA);
    for (let n = 4; n <= 6; n += 1) commit(store, n, OTHER);
    repos(store).retention.disableSubscriber({
      subscriberId: 'sub-p',
      disabledAt: NOW,
      actor: 'tester',
      reason: 'batch-test',
    });
    repos(store).retention.disableSubscriber({
      subscriberId: 'sub-o',
      disabledAt: NOW,
      actor: 'tester',
      reason: 'batch-test',
    });

    const first = cleanup(store, { maxRows: 1 });
    expect(first.deleted).toBe(1);
    const second = cleanup(store, { maxRows: 1 });
    expect(second.plan.candidate).toBeGreaterThanOrEqual(first.plan.candidate);
    expect(second.deleted).toBe(1);
    expect(count(store, 'event_status_notifications')).toBe(4);
    assertTotals(store);
  });
});

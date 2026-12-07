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
const TTL = 1_000;
const BODY = '000000000000000000000000';
const PERSONA = `psn_${BODY}01` as PersonaId;
const ADAPTER = 'mc' as AdapterId;
const SOURCE = 'mc.chat' as SourceId;
const AUTH = { actor: 'operator-1', reason: 'reviewed', operationId: 'op-1' };

const fixtures: Array<{ dir: string; store: Store }> = [];

function openFixture(): Store {
  const dir = makeTempDir('sh-disposition-');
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
  repos(store).personas.insert({
    id: PERSONA,
    displayName: 'P',
    state: 'RUNNING',
    createdAt: NOW,
    updatedAt: NOW,
  });
  repos(store).notifications.registerSubscriber({
    subscriberId: 'sub-one',
    personaIds: [PERSONA],
    registeredAt: NOW,
  });
}

function commit(store: Store, n: number): void {
  const id = `evt_${BODY}${String(n).padStart(2, '0')}` as EventId;
  repos(store).events.commitP1Envelope({
    id,
    personaId: PERSONA,
    source: SOURCE,
    adapterId: ADAPTER,
    adapterEventRef: `ref-${id}`,
    receivedAt: NOW,
    updatedAt: NOW,
    outcome: { status: 'accepted' },
  });
}

function claim(store: Store) {
  return repos(store).notifications.claimNext({
    subscriberId: 'sub-one',
    personaId: PERSONA,
    owner: 'worker-a',
    now: NOW,
    leaseMs: 30_000,
    maxAttempts: 3,
  });
}

function deadLetter(store: Store, sequence: number): void {
  const claimed = claim(store);
  if (claimed.status !== 'claimed' || claimed.claim.sequence !== sequence) {
    throw new Error('claim did not produce the expected sequence');
  }
  const failed = repos(store).notifications.failAttempt({
    subscriberId: 'sub-one',
    personaId: PERSONA,
    sequence,
    generation: claimed.claim.generation,
    owner: 'worker-a',
    now: NOW,
    maxAttempts: 1,
    retryBaseMs: 100,
    retryMaxMs: 100,
  });
  if (failed.status !== 'dead_letter') throw new Error('expected dead_letter');
}

function cleanup(store: Store) {
  return repos(store).retention.cleanupNotifications({
    personaId: PERSONA,
    now: NOW + TTL,
    ttlMs: TTL,
    maxRows: 100,
  });
}

function rows(store: Store, sql: string): ReadonlyArray<Record<string, unknown>> {
  return allRows<Record<string, unknown>>(databaseOf(store).prepare(sql));
}

function codeOf(run: () => unknown): string {
  try {
    run();
    return 'no-throw';
  } catch (error) {
    return isPersistenceError(error) ? error.code : 'not-a-persistence-error';
  }
}

describe('resync calibration', () => {
  it('atomically moves a gap cursor to the authoritative high-water and audits it', () => {
    const store = openFixture();
    seed(store);
    for (let n = 1; n <= 3; n += 1) commit(store, n);
    repos(store).retention.disableSubscriber({
      subscriberId: 'sub-one',
      disabledAt: NOW,
      actor: 'tester',
      reason: 'offline',
    });
    cleanup(store);

    const result = repos(store).dispositions.resyncSubscriber({
      subscriberId: 'sub-one',
      personaId: PERSONA,
      expectedGapThrough: 3,
      authorization: AUTH,
      now: NOW + 2,
    });
    expect(result).toMatchObject({ cursorBefore: 0, cursorAfter: 3, gapFrom: 1, gapThrough: 3 });
    expect(result.state.subscriber.state).toBe('active');
    expect(result.state.cursors[0]).toMatchObject({
      cursorSequence: 3,
      needsResync: false,
      gapFrom: null,
      gapThrough: null,
    });
    expect(
      rows(
        store,
        "SELECT action, actor, reason, operation_id, cursor_before, cursor_after FROM event_notification_subscriber_audits WHERE action = 'resync'",
      ),
    ).toMatchObject([
      {
        action: 'resync',
        actor: 'operator-1',
        reason: 'reviewed',
        operation_id: 'op-1',
        cursor_before: 0,
        cursor_after: 3,
      },
    ]);
    expect(rows(store, 'SELECT resolved_at FROM event_notification_gaps')).toMatchObject([
      { resolved_at: NOW + 2 },
    ]);
  });

  it('rejects a mismatch and never partially advances the cursor', () => {
    const store = openFixture();
    seed(store);
    for (let n = 1; n <= 3; n += 1) commit(store, n);
    repos(store).retention.disableSubscriber({
      subscriberId: 'sub-one',
      disabledAt: NOW,
      actor: 'tester',
      reason: 'x',
    });
    cleanup(store);

    expect(
      codeOf(() =>
        repos(store).dispositions.resyncSubscriber({
          subscriberId: 'sub-one',
          personaId: PERSONA,
          expectedGapThrough: 2,
          authorization: AUTH,
          now: NOW + 2,
        }),
      ),
    ).toBe('gap_mismatch');
    expect(repos(store).notifications.getSubscriberState('sub-one')?.cursors[0]).toMatchObject({
      cursorSequence: 0,
      needsResync: true,
    });
    expect(
      rows(
        store,
        "SELECT count(*) AS n FROM event_notification_subscriber_audits WHERE action = 'resync'",
      )[0]?.['n'],
    ).toBe(0);
  });

  it('rejects resync when there is no gap', () => {
    const store = openFixture();
    seed(store);
    commit(store, 1);
    expect(
      codeOf(() =>
        repos(store).dispositions.resyncSubscriber({
          subscriberId: 'sub-one',
          personaId: PERSONA,
          expectedGapThrough: 1,
          authorization: AUTH,
          now: NOW,
        }),
      ),
    ).toBe('no_gap');
  });

  it('does not allow cleanup to cross the resynced active cursor', () => {
    const store = openFixture();
    seed(store);
    for (let n = 1; n <= 3; n += 1) commit(store, n);
    repos(store).retention.disableSubscriber({
      subscriberId: 'sub-one',
      disabledAt: NOW,
      actor: 'tester',
      reason: 'x',
    });
    cleanup(store);
    repos(store).dispositions.resyncSubscriber({
      subscriberId: 'sub-one',
      personaId: PERSONA,
      expectedGapThrough: 3,
      authorization: AUTH,
      now: NOW + 2,
    });
    expect(cleanup(store).deleted).toBe(0);
  });
});

describe('DLQ disposition and delete', () => {
  it('skips exactly the dead-letter sequence, releases the pin and preserves audit', () => {
    const store = openFixture();
    seed(store);
    commit(store, 1);
    commit(store, 2);
    deadLetter(store, 1);
    expect(cleanup(store).deleted).toBe(0);

    const skipped = repos(store).dispositions.skipDlq({
      subscriberId: 'sub-one',
      personaId: PERSONA,
      sequence: 1,
      authorization: AUTH,
      now: NOW + 1,
    });
    expect(skipped).toMatchObject({
      cursorSequence: 1,
      disposition: 'skipped',
      originalState: 'dead_letter',
    });
    expect(repos(store).notifications.getSubscriberState('sub-one')?.cursors[0]).toMatchObject({
      cursorSequence: 1,
      needsResync: false,
    });
    expect(
      rows(
        store,
        'SELECT state, disposition, actor, reason FROM event_notification_attempts a JOIN event_notification_dispositions d ON d.notification_id = a.notification_id',
      ),
    ).toMatchObject([
      { state: 'dead_letter', disposition: 'skipped', actor: 'operator-1', reason: 'reviewed' },
    ]);

    const report = cleanup(store);
    expect(report.deleted).toBe(1);
    expect(
      rows(
        store,
        "SELECT action, actor, reason FROM event_notification_subscriber_audits WHERE action = 'skip'",
      ),
    ).toMatchObject([{ action: 'skip', actor: 'operator-1', reason: 'reviewed' }]);
    expect(rows(store, 'SELECT count(*) AS n FROM event_notification_dispositions')[0]?.['n']).toBe(
      0,
    );
  });

  it('rejects skipping an arbitrary or non-dead sequence and never auto-skips', () => {
    const store = openFixture();
    seed(store);
    commit(store, 1);
    commit(store, 2);
    expect(
      codeOf(() =>
        repos(store).dispositions.skipDlq({
          subscriberId: 'sub-one',
          personaId: PERSONA,
          sequence: 2,
          authorization: AUTH,
          now: NOW,
        }),
      ),
    ).toBe('out_of_order');

    const claimed = claim(store);
    if (claimed.status !== 'claimed') throw new Error('unreachable');
    expect(
      codeOf(() =>
        repos(store).dispositions.skipDlq({
          subscriberId: 'sub-one',
          personaId: PERSONA,
          sequence: 1,
          authorization: AUTH,
          now: NOW,
        }),
      ),
    ).toBe('not_dead_letter');
    expect(
      repos(store).notifications.getSubscriberState('sub-one')?.cursors[0]?.cursorSequence,
    ).toBe(0);
  });

  it('refuses delete while a DLQ is unresolved, then allows it after disposition', () => {
    const store = openFixture();
    seed(store);
    commit(store, 1);
    deadLetter(store, 1);

    expect(
      codeOf(() =>
        repos(store).dispositions.deleteSubscriber({
          subscriberId: 'sub-one',
          authorization: AUTH,
          now: NOW + 1,
        }),
      ),
    ).toBe('unresolved_dlq');
    expect(repos(store).notifications.getSubscriberState('sub-one')?.subscriber.state).toBe(
      'active',
    );

    repos(store).dispositions.skipDlq({
      subscriberId: 'sub-one',
      personaId: PERSONA,
      sequence: 1,
      authorization: AUTH,
      now: NOW + 2,
    });
    const deleted = repos(store).dispositions.deleteSubscriber({
      subscriberId: 'sub-one',
      authorization: AUTH,
      now: NOW + 3,
    });
    expect(deleted.state.subscriber.state).toBe('deleted');
    expect(
      rows(
        store,
        "SELECT action, actor, reason FROM event_notification_subscriber_audits WHERE action = 'delete'",
      ),
    ).toMatchObject([{ action: 'delete', actor: 'operator-1', reason: 'reviewed' }]);
  });

  it('requires explicit actor and reason for every operation', () => {
    const store = openFixture();
    seed(store);
    commit(store, 1);
    for (const operation of [
      () =>
        repos(store).dispositions.resyncSubscriber({
          subscriberId: 'sub-one',
          personaId: PERSONA,
          expectedGapThrough: 1,
          authorization: { actor: '', reason: 'x' },
          now: NOW,
        }),
      () =>
        repos(store).dispositions.skipDlq({
          subscriberId: 'sub-one',
          personaId: PERSONA,
          sequence: 1,
          authorization: { actor: 'x', reason: '' },
          now: NOW,
        }),
      () =>
        repos(store).dispositions.deleteSubscriber({
          subscriberId: 'sub-one',
          authorization: { actor: 'x', reason: '' },
          now: NOW,
        }),
    ]) {
      expect(codeOf(operation)).toBe('invalid_argument');
    }
  });
});

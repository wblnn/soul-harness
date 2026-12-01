import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AdapterId, EventId, PersonaId, SourceId } from '@soul-harness/contracts';
import { createRepositories, migrate, openStore, type Store } from '@soul-harness/persistence';
import { afterEach, describe, expect, it } from 'vitest';

import { createRetentionCoordinator } from '../src/index.js';

const NOW = 1_731_700_000_000;
const TTL = 1_000;
const BODY = '000000000000000000000000';
const PERSONA = `psn_${BODY}01` as PersonaId;
const ADAPTER = 'mc' as AdapterId;
const SOURCE = 'mc.chat' as SourceId;

const fixtures: Array<{ dir: string; store: Store }> = [];

function openFixture(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'sh-runtime-retention-'));
  const store = openStore({ file: join(dir, 'soul.db') });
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
    rmSync(fixture.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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

const noop = { debug() {}, info() {}, warn() {}, error() {} };
const timers = { setTimeout: () => 0, clearTimeout: () => {} };

function coordinator(store: Store) {
  return createRetentionCoordinator({
    store,
    logger: noop,
    now: () => NOW + TTL,
    timers,
    config: { ttlMs: TTL, maxRows: 100, pollIntervalMs: 250 },
  });
}

describe('retention coordinator', () => {
  it('reports a cleanup and marks a disabled subscriber gap', () => {
    const store = openFixture();
    seed(store);
    for (let n = 1; n <= 3; n += 1) commit(store, n);
    repos(store).retention.disableSubscriber({
      subscriberId: 'sub-one',
      disabledAt: NOW,
      reason: 'test',
    });

    const run = coordinator(store).runOnce();
    expect(run).toMatchObject({ personasVisited: 1, deleted: 3, advancedPersonas: 1 });
    expect(repos(store).notifications.getSubscriberState('sub-one')?.cursors).toMatchObject([
      { cursorSequence: 0, needsResync: true, gapFrom: 1, gapThrough: 3 },
    ]);
  });

  it('does not clean an Active cursor and is stop-idempotent', () => {
    const store = openFixture();
    seed(store);
    commit(store, 1);
    const retention = coordinator(store);
    const run = retention.runOnce();
    expect(run.deleted).toBe(0);
    expect(run.reports[0]?.plan.reasons).toContain('active_pin');

    retention.start();
    retention.stop();
    retention.stop();
    expect(retention.state).toBe('stopped');
    expect(retention.stats().lastRun).not.toBeNull();
  });

  it('reports no_notifications for an empty Persona set', () => {
    const store = openFixture();
    seed(store);
    const run = coordinator(store).runOnce();
    expect(run).toMatchObject({ personasVisited: 0, deleted: 0 });
    expect(run.reports).toHaveLength(0);
  });
});

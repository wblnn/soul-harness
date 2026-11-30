import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AdapterId, EventId, PersonaId, SourceId } from '@soul-harness/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createRepositories,
  migrate,
  openStore,
  withWrite,
  type Store,
} from '@soul-harness/persistence';
import { createNotificationDispatcher, type NotificationDispatcher } from '../src/index.js';

const NOW = 1_731_700_000_000;
const BODY = '000000000000000000000000';
const PERSONA = `psn_${BODY}01` as PersonaId;
const EVENT = `evt_${BODY}01` as EventId;
const EVENT_2 = `evt_${BODY}02` as EventId;
const ADAPTER = 'mc' as AdapterId;
const SOURCE = 'mc.chat' as SourceId;

const fixtures: Array<{ dir: string; store: Store }> = [];

function openFixture(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'sh-dispatcher-'));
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
}

function commit(store: Store, id: EventId = EVENT): void {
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
const timers = {
  setTimeout: () => 0,
  clearTimeout: () => {},
};

function makeDispatcher(
  store: Store,
  consumer: Parameters<typeof createNotificationDispatcher>[0]['consumer'],
  overrides: Partial<Parameters<typeof createNotificationDispatcher>[0]> = {},
): NotificationDispatcher {
  return createNotificationDispatcher({
    store,
    logger: noop,
    consumer,
    now: () => NOW,
    timers,
    owner: 'worker-a',
    config: {
      leaseMs: 30_000,
      maxAttempts: 3,
      retryBaseMs: 100,
      retryMaxMs: 1_000,
      pollIntervalMs: 250,
    },
    ...overrides,
  });
}

describe('notification dispatcher', () => {
  it('registers at the current high-water and delivers only new notifications', async () => {
    const store = openFixture();
    seed(store);
    commit(store);
    const delivered: number[] = [];
    const dispatcher = makeDispatcher(store, (claim) => {
      delivered.push(claim.sequence);
    });

    const state = dispatcher.registerSubscriber({ subscriberId: 'sub-one', personaIds: [PERSONA] });
    expect(state.cursors).toMatchObject([{ personaId: PERSONA, cursorSequence: 1 }]);

    dispatcher.start();
    await dispatcher.tick();
    expect(delivered).toStrictEqual([]);

    commit(store, EVENT_2);
    await dispatcher.tick();
    expect(delivered).toStrictEqual([2]);
    expect(dispatcher.stats().activeClaims).toBe(0);
    await dispatcher.stop();
  });

  it('calls the consumer outside the SQLite write transaction', async () => {
    const store = openFixture();
    seed(store);
    const dispatcher = makeDispatcher(store, async () => {
      // A nested write here would throw nested_write if the claim transaction
      // were still open.
      withWrite(store, (tx) => {
        tx.prepare('SELECT 1').get();
      });
    });
    dispatcher.registerSubscriber({ subscriberId: 'sub-one', personaIds: [PERSONA] });
    commit(store);

    dispatcher.start();
    await dispatcher.tick();
    expect(dispatcher.getSubscriberState('sub-one')?.cursors).toMatchObject([
      { personaId: PERSONA, cursorSequence: 1 },
    ]);
    await dispatcher.stop();
  });

  it('retries a failed consumer with backoff and dead-letters at the cap', async () => {
    const store = openFixture();
    seed(store);
    let clock = NOW;
    let calls = 0;
    const dispatcher = makeDispatcher(
      store,
      () => {
        calls += 1;
        throw new Error('consumer failed');
      },
      {
        now: () => clock,
        config: {
          leaseMs: 30_000,
          maxAttempts: 2,
          retryBaseMs: 100,
          retryMaxMs: 100,
          pollIntervalMs: 250,
        },
      },
    );
    dispatcher.registerSubscriber({ subscriberId: 'sub-one', personaIds: [PERSONA] });
    commit(store);

    dispatcher.start();
    await dispatcher.tick();
    expect(calls).toBe(1);
    expect(dispatcher.getSubscriberState('sub-one')?.cursors).toMatchObject([
      { personaId: PERSONA, cursorSequence: 0 },
    ]);

    await dispatcher.tick();
    expect(calls).toBe(1);

    clock = NOW + 100;
    await dispatcher.tick();
    expect(calls).toBe(2);
    expect(dispatcher.getSubscriberState('sub-one')?.cursors).toMatchObject([
      { personaId: PERSONA, cursorSequence: 0 },
    ]);
    await dispatcher.tick();
    expect(calls).toBe(2);
    await dispatcher.stop();
  });

  it('keeps the committed Event after consumer failure (D9)', async () => {
    const store = openFixture();
    seed(store);
    const dispatcher = makeDispatcher(store, () => {
      throw new Error('consumer failed');
    });
    dispatcher.registerSubscriber({ subscriberId: 'sub-one', personaIds: [PERSONA] });
    commit(store);

    dispatcher.start();
    await dispatcher.tick();
    expect(repos(store).events.getById({ personaId: PERSONA, id: EVENT })?.status).toBe('accepted');
    await dispatcher.stop();
  });

  it('drains an in-flight consumer before stop resolves', async () => {
    const store = openFixture();
    seed(store);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    const dispatcher = makeDispatcher(store, async () => {
      entered = true;
      await gate;
    });
    dispatcher.registerSubscriber({ subscriberId: 'sub-one', personaIds: [PERSONA] });
    commit(store);

    dispatcher.start();
    while (!entered) {
      await Promise.resolve();
    }
    const stopping = dispatcher.stop();
    expect(dispatcher.state).toBe('stopping');
    release();
    await stopping;
    expect(dispatcher.state).toBe('stopped');
    expect(dispatcher.stats().activeClaims).toBe(0);
  });

  it('is stop-idempotent and does not start after stop', async () => {
    const store = openFixture();
    const dispatcher = makeDispatcher(store, () => undefined);
    await dispatcher.stop();
    await dispatcher.stop();
    expect(dispatcher.state).toBe('stopped');
    expect(() => dispatcher.start()).toThrow();
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AdapterId, EventId, PersonaId, SourceId } from '@soul-harness/contracts';
import type { NotificationClaim } from '@soul-harness/persistence';
import { createRepositories, migrate, openStore, type Store } from '@soul-harness/persistence';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createNotificationConsumerRouter,
  createNotificationDispatcher,
  createNotificationManagementReads,
  createNotificationSubscriberLifecycle,
} from '../src/index.js';

const NOW = 1_731_700_000_000;
const BODY = '000000000000000000000000';
const PERSONA = `psn_${BODY}01` as PersonaId;
const EVENT = `evt_${BODY}01` as EventId;
const ADAPTER = 'mc' as AdapterId;
const SOURCE = 'mc.chat' as SourceId;

const fixtures: Array<{ dir: string; store: Store }> = [];
const noop = { debug() {}, info() {}, warn() {}, error() {} };
const timers = { setTimeout: () => 0, clearTimeout: () => {} };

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

function fixture(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'sh-e4a-'));
  const store = openStore({ file: join(dir, 'soul.db') });
  migrate(store);
  fixtures.push({ dir, store });
  return store;
}

function seed(store: Store): void {
  createRepositories(store).personas.insert({
    id: PERSONA,
    displayName: 'P',
    state: 'RUNNING',
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function commit(store: Store): void {
  createRepositories(store).events.commitP1Envelope({
    id: EVENT,
    personaId: PERSONA,
    source: SOURCE,
    adapterId: ADAPTER,
    adapterEventRef: 'ref-e4a',
    receivedAt: NOW,
    updatedAt: NOW,
    outcome: { status: 'accepted' },
  });
}

function claim(subscriberId: string): NotificationClaim {
  return {
    notificationId: 1,
    subscriberId,
    personaId: PERSONA,
    eventId: EVENT,
    sequence: 1,
    status: 'accepted',
    statusReason: null,
    createdAt: NOW,
    attempt: 1,
    generation: 1,
    leaseExpiresAt: NOW + 30_000,
  };
}

const context = {
  subscriberId: 'sub-a',
  personaId: PERSONA,
  sequence: 1,
  attempt: 1,
  generation: 1,
  logger: noop,
};

describe('subscriber lifecycle facade', () => {
  it('registers, reads, lists, disables and enables through public persistence', () => {
    const store = fixture();
    seed(store);
    const lifecycle = createNotificationSubscriberLifecycle({ store, now: () => NOW });

    const registered = lifecycle.register({ subscriberId: 'sub-a', personaIds: [PERSONA] });
    expect(registered.subscriber).toMatchObject({ state: 'active' });
    expect(lifecycle.get('sub-a')?.subscriber.state).toBe('active');
    expect(lifecycle.listActive()).toMatchObject([
      { subscriberId: 'sub-a', personaId: PERSONA, cursorSequence: 0 },
    ]);

    const disabled = lifecycle.disable({
      subscriberId: 'sub-a',
      actor: 'system',
      reason: 'connection_closed',
      graceMs: 30_000,
      closeCode: '1001',
    });
    expect(disabled.subscriber).toMatchObject({
      state: 'disabled',
      disabledReason: 'connection_closed',
    });
    expect(lifecycle.listActive()).toStrictEqual([]);

    const enabled = lifecycle.enable({
      subscriberId: 'sub-a',
      actor: 'wblnn',
      reason: 'manual_reenable',
    });
    expect(enabled.state.subscriber.state).toBe('active');
  });

  it('exposes the management reads facade without SQL in the caller', () => {
    const store = fixture();
    seed(store);
    const lifecycle = createNotificationSubscriberLifecycle({ store, now: () => NOW });
    lifecycle.register({ subscriberId: 'sub-a', personaIds: [PERSONA] });
    const reads = createNotificationManagementReads({ store });
    expect(reads.listSubscribers({ limit: 1 }).subscribers).toMatchObject([
      { subscriberId: 'sub-a', state: 'active' },
    ]);
    expect(reads.listDlq({ subscriberId: 'sub-a' }).entries).toEqual([]);
  });

  it('records disconnect and exposes restart-grace rows', () => {
    const store = fixture();
    seed(store);
    const lifecycle = createNotificationSubscriberLifecycle({ store, now: () => NOW });
    lifecycle.register({ subscriberId: 'sub-a', personaIds: [PERSONA] });
    const state = lifecycle.recordDisconnect({ subscriberId: 'sub-a' });
    expect(state.subscriber).toMatchObject({ state: 'active', disconnectedAt: NOW });
    expect(lifecycle.listRestartGrace()).toStrictEqual([
      { subscriberId: 'sub-a', disconnectedAt: NOW },
    ]);
  });
});

describe('notification consumer router', () => {
  it('routes only to the registered subscriber and never crosses subscribers', async () => {
    const router = createNotificationConsumerRouter();
    const seen: string[] = [];
    router.register('sub-a', (incoming) => {
      seen.push(incoming.subscriberId);
    });
    await router.consumer(claim('sub-a'), context);
    expect(seen).toStrictEqual(['sub-a']);

    await expect(router.consumer(claim('sub-b'), context)).rejects.toMatchObject({
      code: 'invalid_argument',
    });
    expect(seen).toStrictEqual(['sub-a']);
  });

  it('rejects duplicate registration and unregistered routing', async () => {
    const router = createNotificationConsumerRouter();
    router.register('sub-a', () => {});
    expect(() => router.register('sub-a', () => {})).toThrowError(
      expect.objectContaining({ code: 'invalid_argument' }),
    );
    expect(router.unregister('sub-a')).toBe(true);
    await expect(router.consumer(claim('sub-a'), context)).rejects.toMatchObject({
      code: 'invalid_argument',
    });
  });
});

describe('E4a dispatcher integration', () => {
  function dispatcher(store: Store, router: ReturnType<typeof createNotificationConsumerRouter>) {
    return createNotificationDispatcher({
      store,
      logger: noop,
      consumer: router.consumer,
      now: () => NOW,
      timers,
      owner: 'e4a-worker',
      config: {
        leaseMs: 30_000,
        maxAttempts: 3,
        retryBaseMs: 100,
        retryMaxMs: 1_000,
        pollIntervalMs: 250,
      },
    });
  }

  it('routes a claimed notification to the owner consumer and ACKs it', async () => {
    const store = fixture();
    seed(store);
    const router = createNotificationConsumerRouter();
    const dispatcherInstance = dispatcher(store, router);
    dispatcherInstance.registerSubscriber({ subscriberId: 'sub-a', personaIds: [PERSONA] });
    const delivered: number[] = [];
    router.register('sub-a', (incoming) => {
      delivered.push(incoming.sequence);
    });
    dispatcherInstance.start();
    await dispatcherInstance.tick();
    commit(store);
    await dispatcherInstance.tick();
    expect(delivered).toStrictEqual([1]);
    expect(dispatcherInstance.getSubscriberState('sub-a')?.cursors).toMatchObject([
      { personaId: PERSONA, cursorSequence: 1 },
    ]);
    await dispatcherInstance.stop();
  });

  it('does not ACK or fake delivered when the owner consumer is missing', async () => {
    const store = fixture();
    seed(store);
    const router = createNotificationConsumerRouter();
    const dispatcherInstance = dispatcher(store, router);
    dispatcherInstance.registerSubscriber({ subscriberId: 'sub-a', personaIds: [PERSONA] });
    dispatcherInstance.start();
    await dispatcherInstance.tick();
    commit(store);
    await dispatcherInstance.tick();
    expect(dispatcherInstance.getSubscriberState('sub-a')?.cursors).toMatchObject([
      { personaId: PERSONA, cursorSequence: 0 },
    ]);
    await dispatcherInstance.stop();
  });
});

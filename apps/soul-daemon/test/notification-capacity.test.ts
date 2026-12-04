import { rmSync } from 'node:fs';
import { join } from 'node:path';

import type { AdapterId, EventId, PersonaId, SourceId } from '@soul-harness/contracts';
import { createRepositories, isPersistenceError, type Store } from '@soul-harness/persistence';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDaemonNotifications } from '../src/components.js';
import { loadConfig } from '../src/config.js';
import { SoulDaemon } from '../src/daemon.js';
import type { DaemonNotificationComponents } from '../src/components.js';
import { LOCK_FILE_NAME } from '../src/lock.js';
import {
  createRecordingLogger,
  makeTempDir,
  removeTempDir,
  TEST_POLICY_ENV,
} from './helpers/harness.js';

vi.mock('../src/api/server.js', () => {
  return {
    createLocalApiServer: () => {
      let state: 'assembled' | 'running' | 'draining' | 'stopped' = 'assembled';
      return {
        get state() {
          return state;
        },
        get listening() {
          return state === 'running' || state === 'draining';
        },
        app: {} as never,
        async listen(): Promise<void> {
          state = 'running';
        },
        async beginDrain(): Promise<void> {
          state = 'draining';
        },
        async close(): Promise<void> {
          state = 'stopped';
        },
      };
    },
  };
});

const BODY = '000000000000000000000000';
const PERSONA = `psn_${BODY}01` as PersonaId;
const EVENT_1 = `evt_${BODY}01` as EventId;
const EVENT_2 = `evt_${BODY}02` as EventId;
const ADAPTER = 'mc' as AdapterId;
const SOURCE = 'mc.chat' as SourceId;

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    removeTempDir(dirs.pop() as string);
  }
});

type NotificationFactory = typeof createDaemonNotifications;

function makeFactory(options: {
  rows?: () => number | null;
  failDispatcherStop?: boolean;
  failRetentionStop?: boolean;
}): { factory: NotificationFactory; stores: Store[] } {
  const stores: Store[] = [];
  const factory: NotificationFactory = (input) => {
    stores.push(input.store);
    const actual = createDaemonNotifications(input);
    const readLastRun = () => {
      const rows = options.rows?.() ?? null;
      return rows === null
        ? null
        : {
            personasVisited: 1,
            deleted: 0,
            gapsMarked: 0,
            advancedPersonas: 0,
            reports: [{ totalRows: rows }],
          };
    };
    const retention = {
      get state() {
        return 'running' as const;
      },
      start() {},
      runOnce() {
        return readLastRun();
      },
      stop() {
        if (options.failRetentionStop === true) {
          throw new Error('retention stop failed');
        }
      },
      stats() {
        return { state: 'running' as const, lastRun: readLastRun() };
      },
    } as unknown as DaemonNotificationComponents['retention'];
    const dispatcher = options.failDispatcherStop
      ? ({
          ...actual.dispatcher,
          stop: async (): Promise<void> => {
            throw new Error('dispatcher stop failed');
          },
        } as DaemonNotificationComponents['dispatcher'])
      : actual.dispatcher;
    return { ...actual, dispatcher, retention };
  };
  return { factory, stores };
}

function makeDaemon(dir: string, factory?: NotificationFactory, env: Record<string, string> = {}) {
  const config = loadConfig({ SOUL_DATA_DIR: dir, ...TEST_POLICY_ENV, ...env }, process.cwd());
  const { logger, records } = createRecordingLogger();
  return {
    daemon: new SoulDaemon({
      config,
      logger,
      ...(factory === undefined ? {} : { createNotifications: factory }),
    }),
    config,
    records,
  };
}

function tempDir(): string {
  const dir = makeTempDir('sh-e6b-');
  dirs.push(dir);
  return dir;
}

function closeRetainedStore(store: Store, dir: string): void {
  try {
    store.close();
  } catch {
    // best-effort test cleanup
  }
  rmSync(join(dir, LOCK_FILE_NAME), { force: true });
}

describe('soft notification capacity alerts', () => {
  it('emits a capacity alert without a status query', async () => {
    const dir = tempDir();
    let rows = 1;
    const { factory } = makeFactory({ rows: () => rows });
    const { daemon, records } = makeDaemon(dir, factory, {
      SOUL_NOTIFICATION_CAPACITY_ROWS: '10',
      SOUL_NOTIFICATION_CAPACITY_POLL_MS: '10',
    });
    await daemon.start();
    rows = 9;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(records.some((record) => record['event'] === 'notification_capacity_critical')).toBe(
      true,
    );
    await daemon.stop('active-capacity-test');
  }, 20_000);

  it('reports warn, critical and recovery transitions without dropping anything', async () => {
    const dir = tempDir();
    let rows = 8;
    const { factory } = makeFactory({ rows: () => rows });
    const { daemon, config, records } = makeDaemon(dir, factory, {
      SOUL_NOTIFICATION_CAPACITY_ROWS: '10',
    });
    await daemon.start();

    expect(daemon.status.notifications.capacity).toMatchObject({
      configuredMaxRows: 10,
      lastObservedRows: 8,
      level: 'warn',
      warnPercent: 70,
      criticalPercent: 85,
    });
    expect(records.some((record) => record['event'] === 'notification_capacity_warn')).toBe(true);

    rows = 9;
    expect(daemon.status.notifications.capacity.level).toBe('critical');
    expect(records.some((record) => record['event'] === 'notification_capacity_critical')).toBe(
      true,
    );

    rows = 1;
    expect(daemon.status.notifications.capacity.level).toBe('normal');
    expect(records.some((record) => record['event'] === 'notification_capacity_recovered')).toBe(
      true,
    );
    await daemon.stop('capacity-test');
    expect(config.notifications.capacityRows).toBe(10);
  }, 20_000);
});

describe('notification shutdown failure protection', () => {
  it('keeps Store and Lock when the dispatcher stop rejects', async () => {
    const dir = tempDir();
    const { factory, stores } = makeFactory({ failDispatcherStop: true });
    const { daemon } = makeDaemon(dir, factory);
    await daemon.start();

    await expect(daemon.stop('dispatcher-fail')).rejects.toMatchObject({
      code: 'shutdown_failed',
    });
    expect(daemon.status.storeOpen).toBe(true);
    expect(daemon.status.lockHeld).toBe(true);
    closeRetainedStore(stores[0] as Store, dir);
  });

  it('keeps Store and Lock when retention stop throws', async () => {
    const dir = tempDir();
    const { factory, stores } = makeFactory({ failRetentionStop: true });
    const { daemon } = makeDaemon(dir, factory);
    await daemon.start();

    await expect(daemon.stop('retention-fail')).rejects.toMatchObject({
      code: 'shutdown_failed',
    });
    expect(daemon.status.storeOpen).toBe(true);
    expect(daemon.status.lockHeld).toBe(true);
    closeRetainedStore(stores[0] as Store, dir);
  });
});

describe('G1 capacity rollback at the daemon-owned store', () => {
  it('rolls the Event back when the configured notification capacity is exhausted', async () => {
    const dir = tempDir();
    const { factory, stores } = makeFactory({});
    const { daemon, config } = makeDaemon(dir, factory, {
      SOUL_NOTIFICATION_CAPACITY_ROWS: '1',
    });
    await daemon.start();

    const repos = createRepositories(stores[0] as Store, {
      maxNotificationRows: config.notifications.capacityRows,
    });
    repos.personas.insert({
      id: PERSONA,
      displayName: 'Capacity',
      state: 'RUNNING',
      createdAt: 1,
      updatedAt: 1,
    });
    expect(() =>
      repos.events.commitP1Envelope({
        id: EVENT_1,
        personaId: PERSONA,
        source: SOURCE,
        adapterId: ADAPTER,
        adapterEventRef: 'capacity-1',
        receivedAt: 1,
        updatedAt: 1,
        outcome: { status: 'accepted' },
      }),
    ).not.toThrow();

    let caught: unknown;
    try {
      repos.events.commitP1Envelope({
        id: EVENT_2,
        personaId: PERSONA,
        source: SOURCE,
        adapterId: ADAPTER,
        adapterEventRef: 'capacity-2',
        receivedAt: 2,
        updatedAt: 2,
        outcome: { status: 'accepted' },
      });
    } catch (error) {
      caught = error;
    }
    expect(isPersistenceError(caught) && caught.code).toBe('notification_capacity_exceeded');
    expect(repos.events.getById({ personaId: PERSONA, id: EVENT_2 })).toBeNull();
    await daemon.stop('g1-test');
  });
});

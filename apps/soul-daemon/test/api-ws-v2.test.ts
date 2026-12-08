import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AdapterId, EventId, PersonaId, SourceId } from '@soul-harness/contracts';
import { createRepositories, migrate, openStore, type Store } from '@soul-harness/persistence';
import {
  createNotificationConsumerRouter,
  createNotificationDispatcher,
  createNotificationSubscriberLifecycle,
  createRuntimeSnapshotService,
} from '@soul-harness/runtime';
import { afterEach, describe, expect, it } from 'vitest';

import type { DaemonApi, StatusView } from '../src/api/daemon-api.js';
import { createLocalApiServer, type LocalApiServer } from '../src/api/server.js';
import type { ApiTokenVerifier } from '../src/api/token.js';
import type { WsV2Services } from '../src/api/ws-v2.js';

type PersonaView = ReturnType<DaemonApi['listPersonas']>[number];

const TOKEN = 'v'.repeat(43);
const PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC' as PersonaId;
const EVENT = 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABD' as EventId;
const SOURCE = 'mc.chat' as SourceId;
const ADAPTER = 'mc' as AdapterId;
const PORT = 18700;
const URL = `ws://127.0.0.1:${PORT}/v1/ws`;
const noop = { debug() {}, info() {}, warn() {}, error() {} };
const timers = { setTimeout: () => 0, clearTimeout: () => {} };
const verifier: ApiTokenVerifier = { verify: (candidate) => candidate === TOKEN };

const stores: Store[] = [];
const dirs: string[] = [];
const servers: LocalApiServer[] = [];
const clients: WebSocket[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) {
    try {
      client.close();
    } catch {
      /* already closed */
    }
  }
  for (const server of servers.splice(0)) {
    try {
      await server.close();
    } catch {
      /* test cleanup */
    }
  }
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'sh-ws-v2-'));
  dirs.push(dir);
  const store = openStore({ file: join(dir, 'soul.db') });
  migrate(store);
  stores.push(store);
  createRepositories(store).personas.insert({
    id: PERSONA,
    displayName: 'P',
    state: 'RUNNING',
    createdAt: 0,
    updatedAt: 0,
  });
  return store;
}

function status(): StatusView {
  return {
    phase: 'RUNNING',
    pid: 1,
    startedAt: null,
    bootId: 'boot',
    storeOpen: true,
    lockHeld: true,
    personaLifecycleAssembled: true,
    recovery: null,
    scheduler: null,
    components: {},
    capabilities: {},
  } as unknown as StatusView;
}

function personaView(): PersonaView {
  return {
    id: PERSONA,
    displayName: 'P',
    state: 'RUNNING',
    version: 1,
    createdAt: 0,
    updatedAt: 0,
  } as PersonaView;
}

function makeApi(): DaemonApi {
  return {
    getStatus: () => status(),
    getReadiness: () => ({ ready: true, reason: null }),
    listPersonas: () => [personaView()],
    getPersona: (id) => (id === PERSONA ? personaView() : null),
    createPersona: async () => personaView(),
    startPersona: async () => personaView(),
    suspendPersona: async () => personaView(),
    resumePersona: async () => personaView(),
    stopPersona: async () => personaView(),
    listEvents: () => [],
    getEvent: () => null,
    listTasks: () => [],
    listSessions: () => [],
  };
}

function commit(store: Store, id: EventId = EVENT): void {
  createRepositories(store).events.commitP1Envelope({
    id,
    personaId: PERSONA,
    source: SOURCE,
    adapterId: ADAPTER,
    adapterEventRef: `ref-${id}`,
    receivedAt: Date.now(),
    updatedAt: Date.now(),
    outcome: { status: 'accepted' },
  });
}

async function makeServices(
  store: Store,
  options: { graceMs?: number; terminalMaxAgeMs?: number; sweepMs?: number } = {},
): Promise<{
  api: DaemonApi;
  services: WsV2Services;
  router: ReturnType<typeof createNotificationConsumerRouter>;
}> {
  const api = makeApi();
  const router = createNotificationConsumerRouter();
  const lifecycle = createNotificationSubscriberLifecycle({ store });
  const services: WsV2Services = {
    api,
    now: () => Date.now(),
    lifecycle,
    router,
    snapshotService: createRuntimeSnapshotService({ store }),
    config: {
      snapshotLimits: {
        terminalMaxAgeMs: options.terminalMaxAgeMs ?? 60_000,
        terminalMaxItemsPerPersona: 100,
        pageSize: 2,
        maxItemsPerSnapshot: 5_000,
        maxBytesPerSnapshot: 4 * 1024 * 1024,
      },
      disconnectGraceMs: options.graceMs ?? 80,
      membershipSweepMs: options.sweepMs ?? 20_000,
      projection: { maxPendingPerPersona: 8, maxReorderPerPersona: 4 },
    },
    logger: noop,
  };
  return { api, services, router };
}

async function makeServer(services: WsV2Services): Promise<LocalApiServer> {
  const server = createLocalApiServer({
    api: services.api,
    token: verifier,
    readiness: () => ({ ready: true, reason: null }),
    port: PORT,
    v2: services,
  });
  await server.listen();
  servers.push(server);
  return server;
}

interface Messages {
  next(timeoutMs?: number): Promise<Record<string, unknown>>;
  all(): readonly Record<string, unknown>[];
}

function collect(socket: WebSocket): Messages {
  const messages: Record<string, unknown>[] = [];
  const waiters: Array<{
    resolve: (value: Record<string, unknown>) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as Record<string, unknown>;
    const waiter = waiters.shift();
    if (waiter === undefined) messages.push(message);
    else {
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  });
  return {
    next(timeoutMs = 3000): Promise<Record<string, unknown>> {
      if (messages.length > 0) return Promise.resolve(messages.shift() as Record<string, unknown>);
      return new Promise((resolve, reject) => {
        const waiter = {
          resolve,
          reject,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            reject(new Error('message timeout'));
          }, timeoutMs),
        };
        waiters.push(waiter);
      });
    },
    all: () => messages,
  };
}

async function openV2(): Promise<{ socket: WebSocket; messages: Messages }> {
  const socket = new WebSocket(URL, ['soul.ws.v2']);
  clients.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('open failed')), { once: true });
  });
  return { socket, messages: collect(socket) };
}

async function authenticate(
  socket: WebSocket,
  messages: Messages,
): Promise<{ subscriberId: string; complete: Record<string, unknown> }> {
  socket.send(JSON.stringify({ type: 'auth', token: TOKEN }));
  const hello = await messages.next();
  expect(hello['type']).toBe('hello');
  expect(hello['protocol']).toBe('soul.ws.v2');
  expect(typeof hello['subscriberId']).toBe('string');
  expect((await messages.next())['type']).toBe('snapshot');
  for (;;) {
    const message = await messages.next();
    if (message['type'] === 'snapshot_complete') {
      return { subscriberId: hello['subscriberId'] as string, complete: message };
    }
    expect(message['type']).toBe('event_snapshot');
  }
}

function nextClose(socket: WebSocket): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('close timeout')), 3000);
    socket.addEventListener(
      'close',
      (event) => {
        clearTimeout(timer);
        resolve(event.code);
      },
      { once: true },
    );
  });
}

describe('soul.ws.v2', () => {
  it('keeps v1/v2 coexistence and sends a complete empty snapshot', async () => {
    const store = makeStore();
    const { services } = await makeServices(store);
    await makeServer(services);

    const v1 = new WebSocket(URL, ['soul.ws.v1']);
    clients.push(v1);
    await new Promise<void>((resolve) =>
      v1.addEventListener('open', () => resolve(), { once: true }),
    );
    const v1Messages = collect(v1);
    v1.send(JSON.stringify({ type: 'auth', token: TOKEN }));
    expect((await v1Messages.next())['type']).toBe('hello');
    expect((await v1Messages.next())['type']).toBe('snapshot');

    const { socket, messages } = await openV2();
    const auth = await authenticate(socket, messages);
    expect(auth.complete['type']).toBe('snapshot_complete');
  });

  it('routes live Push and disables the subscriber after the D-C grace', async () => {
    const store = makeStore();
    const { services, router } = await makeServices(store, { graceMs: 80 });
    await makeServer(services);
    const { socket, messages } = await openV2();
    const { subscriberId } = await authenticate(socket, messages);

    const dispatcher = createNotificationDispatcher({
      store,
      logger: noop,
      consumer: router.consumer,
      now: () => Date.now(),
      timers,
      owner: 'ws-v2-test',
      config: {
        leaseMs: 5_000,
        maxAttempts: 3,
        retryBaseMs: 10,
        retryMaxMs: 100,
        pollIntervalMs: 100,
      },
    });
    dispatcher.start();
    await dispatcher.tick();
    commit(store);
    await dispatcher.tick();
    const eventStatus = await messages.next();
    expect(eventStatus['type']).toBe('event_status');
    expect(eventStatus['sequence']).toBe(1);

    const closed = nextClose(socket);
    socket.close();
    expect(await closed).toBe(1005);
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(services.lifecycle.get(subscriberId)?.subscriber.state).toBe('disabled');
    await dispatcher.stop();
  });

  it('sends no data and closes 1011 when registration cannot start', async () => {
    const store = makeStore();
    const { services } = await makeServices(store);
    await makeServer(services);
    const { socket, messages } = await openV2();
    socket.send(
      JSON.stringify({
        type: 'auth',
        token: TOKEN,
        subscription: { personaIds: ['psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABZ'] },
      }),
    );
    expect(await nextClose(socket)).toBe(1011);
    expect(messages.all()).toStrictEqual([]);
  });

  it('sweeps C6 exits using authoritative membership', async () => {
    const store = makeStore();
    const { services } = await makeServices(store, {
      graceMs: 200,
      terminalMaxAgeMs: 10,
      sweepMs: 20,
    });
    await makeServer(services);
    commit(store);
    const { socket, messages } = await openV2();
    await authenticate(socket, messages);
    await new Promise((resolve) => setTimeout(resolve, 5));
    createRepositories(store).events.expireActive({
      id: EVENT,
      personaId: PERSONA,
      updatedAt: Date.now(),
      reason: 'ttl_expired',
    });
    const deadline = Date.now() + 2_000;
    let exit: Record<string, unknown> | null = null;
    while (Date.now() < deadline) {
      const message = await messages.next(1_000).catch(() => null);
      if (message === null) break;
      if (
        message['type'] === 'projection_membership' &&
        message['kind'] === 'exit' &&
        message['memberId'] === EVENT
      ) {
        exit = message;
        break;
      }
    }
    expect(exit).not.toBeNull();
    expect(exit?.['tombstone']).toBe(true);
    socket.close();
  });
});

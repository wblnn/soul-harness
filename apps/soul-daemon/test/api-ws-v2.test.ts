import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  AdapterId,
  EventId,
  PersonaId,
  SourceId,
  StatusReason,
} from '@soul-harness/contracts';
import type { NotificationClaim } from '@soul-harness/persistence';
import {
  PersistenceError,
  createRepositories,
  migrate,
  openStore,
  type Store,
} from '@soul-harness/persistence';
import {
  createNotificationConsumerRouter,
  createNotificationDispatcher,
  createNotificationSubscriberLifecycle,
  createRuntimeSnapshotService,
  type RuntimeSnapshotService,
} from '@soul-harness/runtime';
import { afterEach, describe, expect, it } from 'vitest';

import type { DaemonApi, StatusView } from '../src/api/daemon-api.js';
import { createLocalApiServer, type LocalApiServer } from '../src/api/server.js';
import type { ApiTokenVerifier } from '../src/api/token.js';
import type { WsV2Services } from '../src/api/ws-v2.js';

type PersonaView = ReturnType<DaemonApi['listPersonas']>[number];

const TOKEN = 'v'.repeat(43);
const PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC' as PersonaId;
const PERSONA_B = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABD' as PersonaId;
const EVENT = 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABD' as EventId;
const EVENT_2 = 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABE' as EventId;
const EVENT_3 = 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABF' as EventId;
const EVENT_B2 = 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABH' as EventId;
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
  for (const personaId of [PERSONA, PERSONA_B]) {
    createRepositories(store).personas.insert({
      id: personaId,
      displayName: personaId,
      state: 'RUNNING',
      createdAt: 0,
      updatedAt: 0,
    });
  }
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

function personaView(personaId: PersonaId = PERSONA): PersonaView {
  return {
    id: personaId,
    displayName: personaId,
    state: 'RUNNING',
    version: 1,
    createdAt: 0,
    updatedAt: 0,
  } as PersonaView;
}

function makeApi(personaIds: readonly PersonaId[] = [PERSONA]): DaemonApi {
  const views = new Map<PersonaId, PersonaView>(
    personaIds.map((personaId): [PersonaId, PersonaView] => [personaId, personaView(personaId)]),
  );
  return {
    getStatus: () => status(),
    getReadiness: () => ({ ready: true, reason: null }),
    listPersonas: () => [...views.values()],
    getPersona: (id) => views.get(id as PersonaId) ?? null,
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

function commit(store: Store, id: EventId = EVENT, personaId: PersonaId = PERSONA): void {
  createRepositories(store).events.commitP1Envelope({
    id,
    personaId,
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
  options: {
    graceMs?: number;
    terminalMaxAgeMs?: number;
    sweepMs?: number;
    maxPendingPushMessages?: number;
    maxPendingPushBytes?: number;
    projectionMaxPending?: number;
    projectionMaxReorder?: number;
    api?: DaemonApi;
  } = {},
): Promise<{
  api: DaemonApi;
  services: WsV2Services;
  router: ReturnType<typeof createNotificationConsumerRouter>;
}> {
  const api = options.api ?? makeApi();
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
      projection: {
        maxPendingPerPersona: options.projectionMaxPending ?? 8,
        maxReorderPerPersona: options.projectionMaxReorder ?? 4,
      },
      maxPendingPushMessages: options.maxPendingPushMessages ?? 32,
      maxPendingPushBytes: options.maxPendingPushBytes ?? 524_288,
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

function claimFor(
  subscriberId: string,
  sequence: number,
  statusReason: StatusReason | null = null,
  personaId: PersonaId = PERSONA,
  eventId: EventId = EVENT,
): NotificationClaim {
  return {
    notificationId: sequence,
    subscriberId,
    personaId,
    eventId,
    sequence,
    status: 'accepted',
    statusReason,
    createdAt: Date.now(),
    attempt: 1,
    generation: 1,
    leaseExpiresAt: Date.now() + 30_000,
  };
}

function fakeSnapshotService(
  real: RuntimeSnapshotService,
  services: WsV2Services,
  count: number,
  statusReason: StatusReason | null = null,
): RuntimeSnapshotService {
  return {
    ...real,
    read(input) {
      const subscriberId = services.lifecycle.listActive()[0]?.subscriberId;
      if (subscriberId !== undefined) {
        for (let sequence = 1; sequence <= count; sequence += 1) {
          void services.router.consumer(claimFor(subscriberId, sequence, statusReason), {
            subscriberId,
            personaId: PERSONA,
            sequence,
            attempt: 1,
            generation: 1,
            logger: noop,
          });
        }
      }
      return real.read(input);
    },
  };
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

interface AuthResult {
  readonly subscriberId: string;
  readonly complete: Record<string, unknown>;
  readonly snapshotId: string;
  readonly pages: readonly Record<string, unknown>[];
}

async function authenticate(
  socket: WebSocket,
  messages: Messages,
  personaIds?: readonly PersonaId[],
): Promise<AuthResult> {
  socket.send(
    JSON.stringify({
      type: 'auth',
      token: TOKEN,
      ...(personaIds === undefined ? {} : { subscription: { personaIds } }),
    }),
  );
  const hello = await messages.next();
  expect(hello['type']).toBe('hello');
  expect(hello['protocol']).toBe('soul.ws.v2');
  expect(typeof hello['subscriberId']).toBe('string');
  expect((await messages.next())['type']).toBe('snapshot');
  const pages: Record<string, unknown>[] = [];
  for (;;) {
    const message = await messages.next();
    if (message['type'] === 'snapshot_complete') {
      return {
        subscriberId: hello['subscriberId'] as string,
        complete: message,
        snapshotId: pages[0]?.['snapshotId'] as string,
        pages,
      };
    }
    expect(message['type']).toBe('event_snapshot');
    pages.push(message);
  }
}

function nextClose(socket: WebSocket): Promise<number> {
  return nextCloseInfo(socket).then((closed) => closed.code);
}

function nextCloseInfo(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('close timeout')), 3000);
    socket.addEventListener(
      'close',
      (event) => {
        clearTimeout(timer);
        resolve({ code: event.code, reason: event.reason });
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

  it('uses the Owner pre-live limits and closes 1013 on count overflow without a snapshot_complete', async () => {
    const store = makeStore();
    const base = await makeServices(store, { projectionMaxPending: 64 });
    expect(base.services.config.maxPendingPushMessages).toBe(32);
    expect(base.services.config.maxPendingPushBytes).toBe(524_288);
    const services: WsV2Services = {
      ...base.services,
      snapshotService: fakeSnapshotService(base.services.snapshotService, base.services, 33),
    };
    await makeServer(services);
    const { socket, messages } = await openV2();
    socket.send(JSON.stringify({ type: 'auth', token: TOKEN }));
    expect(await nextClose(socket)).toBe(1013);
    expect(messages.all().some((message) => message['type'] === 'snapshot_complete')).toBe(false);
  });

  it('closes 1013 when the pre-live byte budget is exceeded without a snapshot_complete', async () => {
    const store = makeStore();
    const base = await makeServices(store, {
      projectionMaxPending: 64,
    });
    const services: WsV2Services = {
      ...base.services,
      snapshotService: fakeSnapshotService(
        base.services.snapshotService,
        base.services,
        1,
        'x'.repeat(600_000) as StatusReason,
      ),
    };
    await makeServer(services);
    const { socket, messages } = await openV2();
    socket.send(JSON.stringify({ type: 'auth', token: TOKEN }));
    expect(await nextClose(socket)).toBe(1013);
    expect(messages.all().some((message) => message['type'] === 'snapshot_complete')).toBe(false);
  });

  it('pauses one Persona and recovers it with a local Pull without closing', async () => {
    const store = makeStore();
    const { services } = await makeServices(store, { projectionMaxReorder: 0 });
    await makeServer(services);
    const { socket, messages } = await openV2();
    const { subscriberId } = await authenticate(socket, messages);
    await services.router.consumer(claimFor(subscriberId, 3), {
      subscriberId,
      personaId: PERSONA,
      sequence: 3,
      attempt: 1,
      generation: 1,
      logger: noop,
    });
    const invalidation = await messages.next();
    expect(invalidation).toMatchObject({
      type: 'projection_invalidation',
      personaId: PERSONA,
      reason: 'gap',
    });

    socket.send(JSON.stringify({ type: 'pull', personaIds: [PERSONA] }));
    expect((await messages.next())['type']).toBe('snapshot');
    expect((await messages.next())['type']).toBe('event_snapshot');
    expect((await messages.next())['type']).toBe('snapshot_complete');

    await services.router.consumer(claimFor(subscriberId, 1), {
      subscriberId,
      personaId: PERSONA,
      sequence: 1,
      attempt: 1,
      generation: 1,
      logger: noop,
    });
    const recovered = await messages.next();
    expect(recovered).toMatchObject({ type: 'event_status', sequence: 1 });
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  it('keeps another Persona live while one Persona is locally recalibrated', async () => {
    const store = makeStore();
    const { services } = await makeServices(store, {
      api: makeApi([PERSONA, PERSONA_B]),
      projectionMaxReorder: 0,
    });
    await makeServer(services);
    const { socket, messages } = await openV2();
    const { subscriberId } = await authenticate(socket, messages, [PERSONA, PERSONA_B]);

    await services.router.consumer(claimFor(subscriberId, 3), {
      subscriberId,
      personaId: PERSONA,
      sequence: 3,
      attempt: 1,
      generation: 1,
      logger: noop,
    });
    expect((await messages.next())['type']).toBe('projection_invalidation');

    socket.send(JSON.stringify({ type: 'pull', personaIds: [PERSONA] }));
    expect((await messages.next())['type']).toBe('snapshot');
    for (;;) {
      const message = await messages.next();
      if (message['type'] === 'snapshot_complete') break;
      expect(message['type']).toBe('event_snapshot');
    }

    commit(store, EVENT_B2, PERSONA_B);
    await services.router.consumer(claimFor(subscriberId, 1, null, PERSONA_B, EVENT_B2), {
      subscriberId,
      personaId: PERSONA_B,
      sequence: 1,
      attempt: 1,
      generation: 1,
      logger: noop,
    });
    expect(await messages.next()).toMatchObject({
      type: 'event_status',
      personaId: PERSONA_B,
      eventId: EVENT_B2,
      sequence: 1,
    });
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  it('maps capacity and non-capacity Pull read errors separately', async () => {
    const store = makeStore();
    const { services } = await makeServices(store);
    await makeServer(services);
    const { socket, messages } = await openV2();
    await authenticate(socket, messages);
    const mutable = services.snapshotService as unknown as { read: () => never };

    mutable.read = () => {
      throw new Error('db_error');
    };
    socket.send(JSON.stringify({ type: 'pull' }));
    expect(await messages.next()).toMatchObject({
      type: 'error',
      code: 'notification_unavailable',
    });

    mutable.read = () => {
      throw new PersistenceError('snapshot_too_large', 'snapshot too large');
    };
    socket.send(JSON.stringify({ type: 'pull' }));
    expect(await messages.next()).toMatchObject({
      type: 'error',
      code: 'snapshot_too_large',
    });
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  it('supports full Pull, local Pull and stale cursor errors without closing', async () => {
    const store = makeStore();
    const { services } = await makeServices(store);
    await makeServer(services);
    commit(store, EVENT);
    commit(store, EVENT_2);
    commit(store, EVENT_3);
    const { socket, messages } = await openV2();
    const auth = await authenticate(socket, messages);
    expect(auth.pages).toHaveLength(2);

    socket.send(JSON.stringify({ type: 'pull', personaIds: [PERSONA] }));
    expect((await messages.next())['type']).toBe('snapshot');
    const localPages: Record<string, unknown>[] = [];
    for (;;) {
      const message = await messages.next();
      if (message['type'] === 'snapshot_complete') break;
      expect(message['type']).toBe('event_snapshot');
      localPages.push(message);
    }
    expect(localPages.length).toBeGreaterThan(0);
    expect(localPages[0]?.['snapshotId']).not.toBe(auth.snapshotId);

    socket.send(JSON.stringify({ type: 'pull' }));
    expect((await messages.next())['type']).toBe('snapshot');
    let fullSnapshotId = '';
    for (;;) {
      const message = await messages.next();
      if (message['type'] === 'snapshot_complete') break;
      expect(message['type']).toBe('event_snapshot');
      fullSnapshotId = String(message['snapshotId']);
    }
    expect(fullSnapshotId).not.toBe(auth.snapshotId);

    const staleCursor = (auth.pages[0]?.['page'] as { cursor: string }).cursor;
    socket.send(
      JSON.stringify({
        type: 'pull',
        snapshotId: auth.snapshotId,
        cursor: staleCursor,
      }),
    );
    expect(await messages.next()).toMatchObject({
      type: 'error',
      code: 'stale_snapshot',
    });
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  it('continues the same snapshot from an opaque cursor', async () => {
    const store = makeStore();
    const { services } = await makeServices(store);
    await makeServer(services);
    commit(store, EVENT);
    commit(store, EVENT_2);
    commit(store, EVENT_3);
    const { socket, messages } = await openV2();
    const auth = await authenticate(socket, messages);
    const firstCursor = (auth.pages[0]?.['page'] as { cursor: string }).cursor;
    socket.send(JSON.stringify({ type: 'pull', snapshotId: auth.snapshotId, cursor: firstCursor }));
    const page = await messages.next();
    expect(page).toMatchObject({
      type: 'event_snapshot',
      snapshotId: auth.snapshotId,
    });
    expect((page['events'] as unknown[]).length).toBeGreaterThan(0);
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });
});

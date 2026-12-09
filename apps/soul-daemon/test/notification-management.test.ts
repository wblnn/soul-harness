import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { AdapterId, EventId, PersonaId, SourceId } from '@soul-harness/contracts';
import {
  PersistenceError,
  createRepositories,
  migrate,
  openStore,
  type Store,
} from '@soul-harness/persistence';
import {
  createNotificationManagementReads,
  createNotificationOperations,
  createNotificationSubscriberLifecycle,
  type NotificationOperations,
} from '@soul-harness/runtime';
import { afterEach, describe, expect, it } from 'vitest';

import type { DaemonApi } from '../src/api/daemon-api.js';
import { createLocalApiServer, type LocalApiServer } from '../src/api/server.js';
import type { ApiTokenVerifier } from '../src/api/token.js';

const TOKEN = 'm'.repeat(43);
const NOW = 1_731_700_000_000;
const PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC' as PersonaId;
const EVENT = 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABD' as EventId;
const SOURCE = 'mc.chat' as SourceId;
const ADAPTER = 'mc' as AdapterId;
const PORT = 18700;
const BASE = `http://127.0.0.1:${PORT}`;
const verifier: ApiTokenVerifier = { verify: (candidate) => candidate === TOKEN };

const stores: Store[] = [];
const dirs: string[] = [];
const servers: LocalApiServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    try {
      await server.close();
    } catch {
      /* already closed */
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
  const dir = mkdtempSync(join(tmpdir(), 'sh-e6-'));
  dirs.push(dir);
  const store = openStore({ file: join(dir, 'soul.db') });
  stores.push(store);
  migrate(store);
  createRepositories(store).personas.insert({
    id: PERSONA,
    displayName: 'P',
    state: 'RUNNING',
    createdAt: NOW,
    updatedAt: NOW,
  });
  createRepositories(store).notifications.registerSubscriber({
    subscriberId: 'sub-a',
    personaIds: [PERSONA],
    registeredAt: NOW,
  });
  return store;
}

function apiFacade(): DaemonApi {
  return {
    getStatus: () => ({ phase: 'RUNNING' }) as never,
    getReadiness: () => ({ ready: true, reason: null }),
    listPersonas: () => [],
    getPersona: () => null,
    createPersona: async () => ({}) as never,
    startPersona: async () => ({}) as never,
    suspendPersona: async () => ({}) as never,
    resumePersona: async () => ({}) as never,
    stopPersona: async () => ({}) as never,
    listEvents: () => [],
    getEvent: () => null,
    listTasks: () => [],
    listSessions: () => [],
  };
}

async function makeServer(
  store: Store,
  operations: NotificationOperations = createNotificationOperations(store),
): Promise<LocalApiServer> {
  const server = createLocalApiServer({
    api: apiFacade(),
    token: verifier,
    readiness: () => ({ ready: true, reason: null }),
    port: PORT,
    management: {
      operations,
      lifecycle: createNotificationSubscriberLifecycle({ store, now: () => NOW }),
      reads: createNotificationManagementReads({ store }),
      now: () => NOW,
    },
  });
  await server.listen();
  servers.push(server);
  return server;
}

interface HttpResult {
  status: number;
  body: Record<string, unknown>;
}

async function call(
  method: string,
  path: string,
  options: { body?: unknown; token?: string | null } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = {
    origin: BASE,
    'content-type': 'application/json',
    connection: 'close',
  };
  const token = options.token === undefined ? TOKEN : options.token;
  if (token !== null) headers['authorization'] = `Bearer ${token}`;
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function commit(store: Store, id: EventId): void {
  createRepositories(store).events.commitP1Envelope({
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

function query(store: Store, sql: string): readonly Record<string, unknown>[] {
  const db = new DatabaseSync(store.file);
  try {
    return db.prepare(sql).all() as readonly Record<string, unknown>[];
  } finally {
    db.close();
  }
}

function makeDlq(store: Store): void {
  commit(store, EVENT);
  const repos = createRepositories(store);
  const claim = repos.notifications.claimNext({
    subscriberId: 'sub-a',
    personaId: PERSONA,
    owner: 'worker',
    now: NOW,
    leaseMs: 1_000,
    maxAttempts: 1,
  });
  if (claim.status !== 'claimed') throw new Error('claim failed');
  repos.notifications.failAttempt({
    subscriberId: 'sub-a',
    personaId: PERSONA,
    sequence: claim.claim.sequence,
    generation: claim.claim.generation,
    owner: 'worker',
    now: NOW + 1,
    maxAttempts: 1,
    retryBaseMs: 1,
    retryMaxMs: 2,
    errorCode: 'consumer_error',
  });
}

describe('E6 notification management API', () => {
  it('requires Bearer and returns bounded subscriber list/get', async () => {
    const store = makeStore();
    await makeServer(store);
    const unauthorized = await call('GET', '/v1/notification-subscribers', { token: null });
    expect(unauthorized.status).toBe(401);
    expect(JSON.stringify(unauthorized.body)).not.toContain('sub-a');

    const list = await call('GET', '/v1/notification-subscribers?limit=1');
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ nextCursor: null });
    expect(list.body['subscribers'] as unknown[]).toHaveLength(1);

    const missing = await call('GET', '/v1/notification-subscribers/nope');
    expect(missing.status).toBe(404);
  });

  it('audits disable/enable operationId and exposes state', async () => {
    const store = makeStore();
    await makeServer(store);
    const disabled = await call('POST', '/v1/notification-subscribers/sub-a/disable', {
      body: { actor: 'operator', reason: 'maintenance', operationId: 'op-disable-e6' },
    });
    expect(disabled.status).toBe(200);
    expect(disabled.body).toMatchObject({ operationId: 'op-disable-e6', state: 'disabled' });

    const enabled = await call('POST', '/v1/notification-subscribers/sub-a/enable', {
      body: { actor: 'operator', reason: 'maintenance_done', operationId: 'op-enable-e6' },
    });
    expect(enabled.status).toBe(200);
    expect(enabled.body).toMatchObject({ operationId: 'op-enable-e6', state: 'active' });

    expect(
      query(
        store,
        'SELECT action, actor, reason, operation_id FROM event_notification_subscriber_audits ORDER BY id',
      ),
    ).toMatchObject([
      {
        action: 'disable',
        actor: 'operator',
        reason: 'maintenance',
        operation_id: 'op-disable-e6',
      },
      {
        action: 'enable',
        actor: 'operator',
        reason: 'maintenance_done',
        operation_id: 'op-enable-e6',
      },
    ]);
  });

  it('resyncs through the E4 full-calibration operation with audit', async () => {
    const store = makeStore();
    commit(store, 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABE' as EventId);
    commit(store, 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABF' as EventId);
    const db = new DatabaseSync(store.file);
    try {
      db.prepare(
        'INSERT INTO event_notification_retention (persona_id, pruned_through, updated_at) VALUES (?, 2, ?)',
      ).run(PERSONA, NOW);
    } finally {
      db.close();
    }
    await makeServer(store);
    const result = await call('POST', '/v1/notification-subscribers/sub-a/resync', {
      body: {
        personaId: PERSONA,
        expectedGapThrough: 2,
        actor: 'operator',
        reason: 'repair',
        operationId: 'op-resync-e6',
      },
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      operationId: 'op-resync-e6',
      cursorBefore: 0,
      cursorAfter: 2,
      gapFrom: 1,
      gapThrough: 2,
    });
    expect(
      query(
        store,
        "SELECT action, actor, reason, operation_id FROM event_notification_subscriber_audits WHERE action = 'resync'",
      )[0],
    ).toMatchObject({ actor: 'operator', reason: 'repair', operation_id: 'op-resync-e6' });
  });

  it('lists unresolved DLQ, rejects delete, then skips and deletes', async () => {
    const store = makeStore();
    makeDlq(store);
    await makeServer(store);

    const dlq = await call('GET', '/v1/notification-subscribers/sub-a/dlq');
    expect(dlq.status).toBe(200);
    expect(dlq.body['entries'] as unknown[]).toHaveLength(1);
    expect(JSON.stringify(dlq.body)).not.toContain('summary');
    expect(JSON.stringify(dlq.body)).not.toContain('payload');

    const blocked = await call('DELETE', '/v1/notification-subscribers/sub-a', {
      body: { actor: 'operator', reason: 'cleanup' },
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body).toMatchObject({ error: { code: 'conflict' } });

    const skipped = await call('POST', '/v1/notification-subscribers/sub-a/skip-dlq', {
      body: {
        personaId: PERSONA,
        sequence: 1,
        actor: 'operator',
        reason: 'manual_skip',
        operationId: 'op-skip-e6',
      },
    });
    expect(skipped.status).toBe(200);
    expect(skipped.body).toMatchObject({ operationId: 'op-skip-e6' });

    const deleted = await call('DELETE', '/v1/notification-subscribers/sub-a', {
      body: { actor: 'operator', reason: 'cleanup', operationId: 'op-delete-e6' },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body).toMatchObject({ operationId: 'op-delete-e6', state: 'deleted' });
  });

  it('rejects mutations without actor/reason', async () => {
    const store = makeStore();
    await makeServer(store);
    const result = await call('POST', '/v1/notification-subscribers/sub-a/disable', {
      body: { actor: 'operator' },
    });
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: { code: 'invalid_request' } });
  });

  it('surfaces SQLITE_FULL as unavailable without a success or mutation', async () => {
    const store = makeStore();
    const actual = createNotificationOperations(store);
    await makeServer(store, {
      ...actual,
      deleteSubscriber: () => {
        throw new PersistenceError('sqlite_full', 'database is full');
      },
    });
    const result = await call('DELETE', '/v1/notification-subscribers/sub-a', {
      body: { actor: 'operator', reason: 'cleanup' },
    });
    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({ error: { code: 'unavailable' } });
    expect(
      createRepositories(store).notifications.getSubscriberState('sub-a')?.subscriber.state,
    ).toBe('active');
  });
});

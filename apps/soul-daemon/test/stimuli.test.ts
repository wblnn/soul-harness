import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AdapterId, PersonaId, SourceId } from '@soul-harness/contracts';
import { createRepositories, migrate, openStore, type Store } from '@soul-harness/persistence';
import { createStimulusIngress, type StimulusIngress } from '@soul-harness/runtime';
import { afterEach, describe, expect, it } from 'vitest';

import { createAdapterRateLimiter } from '../src/adapters/rate-limit.js';
import { createAdapterRegistryService } from '../src/adapters/registry.js';
import type { DaemonApi } from '../src/api/daemon-api.js';
import { createLocalApiServer, type LocalApiServer } from '../src/api/server.js';
import type { ApiTokenVerifier } from '../src/api/token.js';
import type { Logger } from '../src/logger.js';

const TOKEN = 'm'.repeat(43);
const PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC' as PersonaId;
const OTHER_PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABD' as PersonaId;
const MISSING_PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABE' as PersonaId;
const ADAPTER = 'cli' as AdapterId;
const OTHER_ADAPTER = 'mock' as AdapterId;
const SOURCE = 'cli.chat' as SourceId;
const OTHER_SOURCE = 'mock.chat' as SourceId;
const NOW = 1_731_700_000_000;
const PORT = 18700;
const BASE = `http://127.0.0.1:${PORT}`;
const verifier: ApiTokenVerifier = { verify: (candidate) => candidate === TOKEN };

const stores: Store[] = [];
const dirs: string[] = [];
const servers: LocalApiServer[] = [];
const ingresses: StimulusIngress[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    try {
      await server.close();
    } catch {
      /* already closed */
    }
  }
  for (const ingress of ingresses.splice(0)) {
    try {
      ingress.close();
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
  const dir = mkdtempSync(join(tmpdir(), 'sh-e3-'));
  dirs.push(dir);
  const store = openStore({ file: join(dir, 'soul.db') });
  migrate(store);
  stores.push(store);
  for (const [id, name] of [
    [PERSONA, 'A'],
    [OTHER_PERSONA, 'B'],
  ] as const) {
    createRepositories(store).personas.insert({
      id,
      displayName: name,
      state: 'RUNNING',
      createdAt: NOW,
      updatedAt: NOW,
    });
  }
  return store;
}

const noopRuntimeLogger = { debug() {}, info() {}, warn() {}, error() {} };

function makeIngress(store: Store): StimulusIngress {
  const ingress = createStimulusIngress({
    store,
    logger: noopRuntimeLogger,
    now: () => NOW,
    config: { queueCapacity: 100, bufferTtlMs: 300_000, personaAdmissionCapacity: 10 },
  });
  ingresses.push(ingress);
  return ingress;
}

function logger(logs: string[]): Logger {
  const write = (level: string, event: string, fields?: unknown): void => {
    logs.push(JSON.stringify({ level, event, fields }));
  };
  return {
    level: 'debug',
    child: () => logger(logs),
    debug(event: string, fields?: unknown) {
      write('debug', event, fields);
    },
    info(event: string, fields?: unknown) {
      write('info', event, fields);
    },
    warn(event: string, fields?: unknown) {
      write('warn', event, fields);
    },
    error(event: string, fields?: unknown) {
      write('error', event, fields);
    },
  } as unknown as Logger;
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

interface Harness {
  readonly store: Store;
  readonly registry: ReturnType<typeof createAdapterRegistryService>;
  readonly ingress: StimulusIngress;
  readonly logs: string[];
}

async function makeServer(
  options: {
    readonly burst?: number;
    readonly rate?: number;
    readonly fakeIngress?: StimulusIngress;
    readonly throwOnInfo?: boolean;
  } = {},
): Promise<Harness> {
  const store = makeStore();
  const registry = createAdapterRegistryService({
    repository: createRepositories(store).adapterRegistry,
    now: () => NOW,
    rotationOverlapMs: 0,
    randomBytes: (() => {
      let counter = 0;
      return (size: number) => {
        counter += 1;
        return new Uint8Array(size).fill(counter);
      };
    })(),
  });
  const ingress = options.fakeIngress ?? makeIngress(store);
  const logs: string[] = [];
  const appLogger = logger(logs);
  if (options.throwOnInfo === true) {
    appLogger.info = () => {
      throw new Error('audit logger failed');
    };
  }
  const server = createLocalApiServer({
    api: apiFacade(),
    token: verifier,
    readiness: () => ({ ready: true, reason: null }),
    port: PORT,
    stimuli: {
      registry,
      ingress,
      rateLimiter: createAdapterRateLimiter({
        refillPerSecond: options.rate ?? 100,
        burst: options.burst ?? 100,
      }),
      logger: appLogger,
      now: () => NOW,
    },
  });
  await server.listen();
  servers.push(server);
  return { store, registry, ingress, logs };
}

interface HttpResult {
  status: number;
  text: string;
  body: Record<string, unknown>;
}

async function call(
  method: string,
  path: string,
  options: { body?: unknown; token?: string | null; origin?: string | null } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    connection: 'close',
  };
  if (options.origin !== null) headers['origin'] = options.origin ?? BASE;
  const token = options.token === undefined ? TOKEN : options.token;
  if (token !== null) headers['authorization'] = `Bearer ${token}`;
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* text is enough for the assertion */
  }
  return { status: response.status, text, body };
}

function issue(
  registry: Harness['registry'],
  adapterId: AdapterId = ADAPTER,
  source: SourceId = SOURCE,
  personaId: PersonaId = PERSONA,
): string {
  return registry.issue({ adapterId, sources: [source], personaIds: [personaId] }).capability;
}

function stimulus(overrides: Record<string, unknown> = {}) {
  return {
    schema: 'soul.stimulus.input.v1',
    personaId: PERSONA,
    adapterId: ADAPTER,
    source: SOURCE,
    adapterEventRef: 'cli-e3-1',
    requestNonce: randomBytes(16).toString('base64url'),
    payload: { kind: 'text.plain', version: 1, text: 'hello' },
    ...overrides,
  };
}

function eventCount(store: Store): number {
  const db = new DatabaseSync(store.file);
  try {
    const row = db.prepare('SELECT count(*) AS n FROM events').get() as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

function dbContains(store: Store, marker: string): boolean {
  const db = new DatabaseSync(store.file);
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    for (const table of tables) {
      const rows = db.prepare(`SELECT * FROM ${table.name}`).all();
      if (JSON.stringify(rows).includes(marker)) return true;
    }
    return false;
  } finally {
    db.close();
  }
}

describe('E3 stimulus transport', () => {
  it('accepts through Ingress, stamps receivedAt, and dedupes the same ref', async () => {
    const h = await makeServer();
    const capability = issue(h.registry);
    const first = await call('POST', '/v1/stimuli', {
      body: stimulus(),
      token: capability,
      origin: null,
    });
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ status: 'accepted' });
    expect(Object.keys(first.body).sort()).toStrictEqual(['eventId', 'status']);
    const second = await call('POST', '/v1/stimuli', { body: stimulus(), token: capability });
    expect(second.status).toBe(200);
    expect(second.body['eventId']).toBe(first.body['eventId']);
    const db = new DatabaseSync(h.store.file);
    const rows = db.prepare('SELECT received_at, status FROM events').all() as Array<{
      received_at: number;
      status: string;
    }>;
    db.close();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.received_at).toBe(NOW);
    expect(rows[0]?.status).toBe('accepted');
  });

  it('rejects management Bearer, missing capability and out-of-scope identities', async () => {
    const h = await makeServer();
    const capability = issue(h.registry);
    expect((await call('POST', '/v1/stimuli', { body: stimulus(), token: TOKEN })).status).toBe(
      401,
    );
    expect((await call('POST', '/v1/stimuli', { body: stimulus(), token: null })).status).toBe(401);
    expect(
      (
        await call('POST', '/v1/stimuli', {
          body: stimulus({ adapterId: OTHER_ADAPTER }),
          token: capability,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call('POST', '/v1/stimuli', {
          body: stimulus({ source: OTHER_SOURCE }),
          token: capability,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call('POST', '/v1/stimuli', {
          body: stimulus({ personaId: OTHER_PERSONA }),
          token: capability,
        })
      ).status,
    ).toBe(403);
  });

  it('returns 400 for receivedAt and invalid envelopes without writing', async () => {
    const h = await makeServer();
    const capability = issue(h.registry);
    const withReceivedAt = await call('POST', '/v1/stimuli', {
      body: stimulus({ receivedAt: NOW }),
      token: capability,
    });
    expect(withReceivedAt.status).toBe(400);
    expect(withReceivedAt.text).not.toContain('receivedAt');
    const bad = await call('POST', '/v1/stimuli', {
      body: { ...stimulus(), unexpected: true },
      token: capability,
    });
    expect(bad.status).toBe(400);
    expect(eventCount(h.store)).toBe(0);
  });

  it('returns 429 at the per-capability limit and isolates another adapter', async () => {
    const h = await makeServer({ rate: 1, burst: 1 });
    const firstCapability = issue(h.registry);
    const secondCapability = issue(h.registry, OTHER_ADAPTER, OTHER_SOURCE, PERSONA);
    expect(
      (
        await call('POST', '/v1/stimuli', {
          body: stimulus(),
          token: firstCapability,
        })
      ).status,
    ).toBe(202);
    const limited = await call('POST', '/v1/stimuli', {
      body: stimulus({
        adapterEventRef: 'cli-e3-2',
        requestNonce: randomBytes(16).toString('base64url'),
      }),
      token: firstCapability,
    });
    expect(limited.status).toBe(429);
    const isolated = await call('POST', '/v1/stimuli', {
      body: stimulus({
        adapterId: OTHER_ADAPTER,
        source: OTHER_SOURCE,
        adapterEventRef: 'mock-e3-1',
      }),
      token: secondCapability,
    });
    expect(isolated.status).toBe(202);
    expect(eventCount(h.store)).toBe(2);
  });

  it('maps backpressure to 503 with no eventId', async () => {
    const fakeIngress = {
      acceptStimulus: async () => ({
        outcome: 'backpressure',
        reason: 'queue_overflow',
        eventId: null,
      }),
    } as unknown as StimulusIngress;
    const h = await makeServer({ fakeIngress });
    const capability = issue(h.registry);
    const result = await call('POST', '/v1/stimuli', { body: stimulus(), token: capability });
    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({ error: { code: 'unavailable' } });
    expect(result.text).not.toContain('eventId');
  });

  it('maps a refused admission to 503 with no eventId', async () => {
    const fakeIngress = {
      acceptStimulus: async () => ({
        outcome: 'refused',
        eventId: 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABC',
        status: 'expired',
        reason: 'queue_overflow',
        sessionId: null,
      }),
    } as unknown as StimulusIngress;
    const h = await makeServer({ fakeIngress });
    const capability = issue(h.registry);
    const result = await call('POST', '/v1/stimuli', { body: stimulus(), token: capability });
    expect(result.status).toBe(503);
    expect(result.text).not.toContain('eventId');
  });

  it('maps a missing Persona to 404 after authorization', async () => {
    const h = await makeServer();
    const capability = issue(h.registry, ADAPTER, SOURCE, MISSING_PERSONA);
    const result = await call('POST', '/v1/stimuli', {
      body: stimulus({ personaId: MISSING_PERSONA }),
      token: capability,
    });
    expect(result.status).toBe(404);
  });

  it('maps oversized bodies to 413', async () => {
    const h = await makeServer();
    const capability = issue(h.registry);
    const result = await call('POST', '/v1/stimuli', {
      body: stimulus({ payload: { kind: 'text.plain', version: 1, text: 'x'.repeat(70 * 1024) } }),
      token: capability,
    });
    expect(result.status).toBe(413);
  });

  it('does not leak a canary into DB, logs, or error bodies; buffer closes', async () => {
    const h = await makeServer();
    const capability = issue(h.registry);
    const marker = 'CANARY-E3-UNIQUE-MARKER';
    const accepted = await call('POST', '/v1/stimuli', {
      body: stimulus({ payload: { kind: 'text.plain', version: 1, text: marker } }),
      token: capability,
    });
    expect(accepted.status).toBe(202);
    expect(dbContains(h.store, marker)).toBe(false);
    expect(h.logs.join('\n')).not.toContain(marker);
    const error = await call('POST', '/v1/stimuli', {
      body: stimulus({
        receivedAt: NOW,
        payload: { kind: 'text.plain', version: 1, text: marker },
      }),
      token: capability,
    });
    expect(error.status).toBe(400);
    expect(error.text).not.toContain(marker);
    h.ingress.close();
    expect(h.ingress.readBuffered(PERSONA, accepted.body['eventId'] as never)).toBeNull();
  });

  it('does not turn a committed acceptance into a failure when audit logging throws', async () => {
    const h = await makeServer({ throwOnInfo: true });
    const capability = issue(h.registry);
    const result = await call('POST', '/v1/stimuli', { body: stimulus(), token: capability });
    expect(result.status).toBe(202);
    expect(eventCount(h.store)).toBe(1);
  });
});

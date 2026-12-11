import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { AdapterId, PersonaId, SourceId } from '@soul-harness/contracts';
import { createMockAdapter } from '@soul-harness/adapter-sdk/testing';
import { AdapterSdkError } from '@soul-harness/adapter-sdk';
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
const ADAPTER = 'mock' as AdapterId;
const OTHER_ADAPTER = 'mock2' as AdapterId;
const SOURCE = 'mock.chat' as SourceId;
const OTHER_SOURCE = 'mock.other' as SourceId;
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
  const dir = mkdtempSync(join(tmpdir(), 'sh-e5-'));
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
  options: { readonly burst?: number; readonly rate?: number } = {},
): Promise<Harness> {
  const store = makeStore();
  const registry = createAdapterRegistryService({
    repository: createRepositories(store).adapterRegistry,
    now: () => NOW,
    rotationOverlapMs: 0,
  });
  const ingress = makeIngress(store);
  const logs: string[] = [];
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
      logger: logger(logs),
      now: () => NOW,
    },
  });
  await server.listen();
  servers.push(server);
  return { store, registry, ingress, logs };
}

function issue(
  registry: Harness['registry'],
  adapterId: AdapterId = ADAPTER,
  source: SourceId = SOURCE,
  personaId: PersonaId = PERSONA,
): string {
  return registry.issue({ adapterId, sources: [source], personaIds: [personaId] }).capability;
}

function mock(
  capability: string,
  options: {
    readonly adapterId?: AdapterId;
    readonly source?: SourceId;
    readonly personaId?: PersonaId;
    readonly adapterEventRef?: string;
    readonly payload?: { readonly kind: string; readonly version: number; readonly text: string };
  } = {},
) {
  return createMockAdapter({
    endpoint: `${BASE}/v1/stimuli`,
    capability,
    personaId: options.personaId ?? PERSONA,
    adapterId: options.adapterId ?? ADAPTER,
    source: options.source ?? SOURCE,
    adapterEventRef: (options.adapterEventRef ?? 'e5-ref-1') as never,
    fetch: async (url, init) =>
      fetch(url, {
        ...init,
        headers: { ...init.headers, connection: 'close' },
      }),
    ...(options.payload === undefined ? {} : { payload: options.payload }),
  });
}

function dbContains(store: Store, marker: string): boolean {
  const db = new DatabaseSync(store.file);
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    for (const table of tables) {
      if (JSON.stringify(db.prepare(`SELECT * FROM ${table.name}`).all()).includes(marker))
        return true;
    }
    return false;
  } finally {
    db.close();
  }
}

function count(store: Store): number {
  const db = new DatabaseSync(store.file);
  try {
    return (db.prepare('SELECT count(*) AS n FROM events').get() as { n: number }).n;
  } finally {
    db.close();
  }
}

async function statusOf(send: () => Promise<{ status: number }>): Promise<number> {
  try {
    return (await send()).status;
  } catch (error) {
    if (error instanceof AdapterSdkError) return error.status ?? 0;
    throw error;
  }
}

describe('E5 mock adapter E2E', () => {
  it('dedupes the same adapterEventRef to the same eventId (200)', async () => {
    const h = await makeServer();
    const adapter = mock(issue(h.registry));
    const first = await adapter.send();
    expect(first.status).toBe(202);
    // The second call is the same delivery; the mock reports the duplicate.
    const second = await adapter.send();
    expect(second.status).toBe(200);
    expect(second.ack.eventId).toBe(first.ack.eventId);
    expect(count(h.store)).toBe(1);
    expect(h.logs.join('')).toContain('adapter_stimulus_accepted');
  });

  it('rejects source and persona scope, with denied metadata audit', async () => {
    const h = await makeServer();
    const capability = issue(h.registry);
    expect(await statusOf(() => mock(capability, { source: OTHER_SOURCE }).send())).toBe(403);
    expect(await statusOf(() => mock(capability, { personaId: OTHER_PERSONA }).send())).toBe(403);
    expect(await statusOf(() => mock(capability, { adapterId: OTHER_ADAPTER }).send())).toBe(403);
    expect(count(h.store)).toBe(0);
    expect(h.logs.join('')).toContain('adapter_stimulus_denied');
  });

  it('limits per capability without blocking another adapter', async () => {
    const h = await makeServer({ rate: 1, burst: 1 });
    const first = mock(issue(h.registry));
    const second = mock(issue(h.registry, OTHER_ADAPTER, OTHER_SOURCE, PERSONA), {
      adapterId: OTHER_ADAPTER,
      source: OTHER_SOURCE,
      adapterEventRef: 'e5-ref-2',
    });
    expect(await statusOf(() => first.send())).toBe(202);
    expect(await statusOf(() => first.send())).toBe(429);
    expect(await statusOf(() => second.send())).toBe(202);
    expect(count(h.store)).toBe(2);
  });

  it('audits metadata, keeps canary out of DB/logs/errors, and clears the TTL buffer', async () => {
    const h = await makeServer();
    const capability = issue(h.registry);
    const adapter = mock(capability);
    const result = await adapter.send();
    expect(result.status).toBe(202);
    expect(adapter.marker).toMatch(/^mock_marker_/);
    expect(dbContains(h.store, adapter.marker)).toBe(false);
    expect(h.logs.join('')).not.toContain(adapter.marker);
    expect(h.logs.join('')).not.toContain('capabilityHash');

    const errorBody = JSON.stringify({ ...adapter.stimulus, receivedAt: NOW });
    const response = await fetch(`${BASE}/v1/stimuli`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${capability}`,
        'content-type': 'application/json',
        origin: BASE,
        connection: 'close',
      },
      body: errorBody,
    });
    const text = await response.text();
    expect(response.status).toBe(400);
    expect(text).not.toContain(adapter.marker);

    expect(h.ingress.readBuffered(PERSONA, result.ack.eventId)).not.toBeNull();
    h.ingress.close();
    expect(h.ingress.readBuffered(PERSONA, result.ack.eventId)).toBeNull();
  });
});

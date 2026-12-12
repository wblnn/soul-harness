import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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
const ADAPTER = 'cli' as AdapterId;
const SOURCE = 'cli.chat' as SourceId;
const OTHER_SOURCE = 'cli.other' as SourceId;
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
  const dir = mkdtempSync(join(tmpdir(), 'sh-e6-'));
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

function makeIngress(
  store: Store,
  beforePersist?: (view: { readonly personaId: PersonaId }) => void | Promise<void>,
): StimulusIngress {
  const ingress = createStimulusIngress({
    store,
    logger: noopRuntimeLogger,
    now: () => NOW,
    config: { queueCapacity: 1, bufferTtlMs: 300_000, personaAdmissionCapacity: 1 },
    ...(beforePersist === undefined ? {} : { beforePersist }),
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
    readonly store?: Store;
    readonly ingress?: StimulusIngress;
    readonly registry?: ReturnType<typeof createAdapterRegistryService>;
  } = {},
): Promise<Harness> {
  const store = options.store ?? makeStore();
  const registry =
    options.registry ??
    createAdapterRegistryService({
      repository: createRepositories(store).adapterRegistry,
      now: () => NOW,
      rotationOverlapMs: 0,
    });
  const ingress = options.ingress ?? makeIngress(store);
  const logs: string[] = [];
  const server = createLocalApiServer({
    api: apiFacade(),
    token: verifier,
    readiness: () => ({ ready: true, reason: null }),
    port: PORT,
    stimuli: {
      registry,
      ingress,
      rateLimiter: createAdapterRateLimiter({ refillPerSecond: 100, burst: 100 }),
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
  personaIds: readonly PersonaId[] = [PERSONA],
): string {
  return registry.issue({ adapterId, sources: [source], personaIds }).capability;
}

function stimulus(overrides: Record<string, unknown> = {}) {
  return {
    schema: 'soul.stimulus.input.v1',
    personaId: PERSONA,
    adapterId: ADAPTER,
    source: SOURCE,
    adapterEventRef: 'e6-ref-1',
    requestNonce: 'e6nonce0123456789abcdef',
    payload: { kind: 'text.plain', version: 1, text: 'hello' },
    ...overrides,
  };
}

interface HttpResult {
  readonly status: number;
  readonly text: string;
  readonly body: Record<string, unknown>;
}

async function call(
  method: string,
  path: string,
  options: {
    body?: unknown;
    text?: string;
    token?: string | null;
    contentType?: string;
    origin?: string | null;
  } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = {
    'content-type': options.contentType ?? 'application/json',
    connection: 'close',
  };
  if (options.origin !== null) headers['origin'] = options.origin ?? BASE;
  const token = options.token === undefined ? TOKEN : options.token;
  if (token !== null) headers['authorization'] = `Bearer ${token}`;
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    ...(options.body === undefined && options.text === undefined
      ? {}
      : { body: options.text ?? JSON.stringify(options.body) }),
  });
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* text is enough */
  }
  return { status: response.status, text, body };
}

function eventCount(store: Store): number {
  const db = new DatabaseSync(store.file);
  try {
    return (db.prepare('SELECT count(*) AS n FROM events').get() as { n: number }).n;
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
      if (JSON.stringify(db.prepare(`SELECT * FROM ${table.name}`).all()).includes(marker))
        return true;
    }
    return false;
  } finally {
    db.close();
  }
}

function archiveTables(store: Store): readonly string[] {
  const db = new DatabaseSync(store.file);
  try {
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'archive_%'")
      .all() as Array<{ name: string }>;
    return rows.map((row) => row.name);
  } finally {
    db.close();
  }
}

describe('E6 fault and security closure', () => {
  it('does not let a slow Persona/adapter block another, and full admission returns 503', async () => {
    const store = makeStore();
    let enteredResolve: (() => void) | undefined;
    let releaseResolve: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    let held = false;
    const ingress = makeIngress(store, async (view) => {
      if (view.personaId === PERSONA && !held) {
        held = true;
        enteredResolve?.();
        await release;
      }
    });
    const h = await makeServer({ store, ingress });
    const slowCap = issue(h.registry);
    const fastCap = issue(h.registry, 'mock' as AdapterId, 'mock.chat' as SourceId, [
      OTHER_PERSONA,
    ]);

    const slow = call('POST', '/v1/stimuli', {
      body: stimulus({ adapterId: 'cli', source: 'cli.chat', personaId: PERSONA }),
      token: slowCap,
    });
    await entered;
    const fast = await call('POST', '/v1/stimuli', {
      body: stimulus({
        adapterId: 'mock',
        source: 'mock.chat',
        personaId: OTHER_PERSONA,
        adapterEventRef: 'e6-ref-fast',
      }),
      token: fastCap,
    });
    expect(fast.status).toBe(202);
    // The same slow capability/persona now has an in-flight admission.
    const full = await call('POST', '/v1/stimuli', {
      body: stimulus({ adapterEventRef: 'e6-ref-full' }),
      token: slowCap,
    });
    expect(full.status).toBe(503);
    expect(full.text).not.toContain('eventId');
    releaseResolve?.();
    const slowResult = await slow;
    expect(slowResult.status).toBe(202);
    expect(eventCount(h.store)).toBe(2);
  });

  it('revokes a capability immediately at the HTTP boundary', async () => {
    const h = await makeServer();
    const capability = issue(h.registry);
    expect(
      (await call('POST', '/v1/stimuli', { body: stimulus(), token: capability })).status,
    ).toBe(202);
    h.registry.revoke(ADAPTER);
    const denied = await call('POST', '/v1/stimuli', {
      body: stimulus({ adapterEventRef: 'e6-ref-2' }),
      token: capability,
    });
    expect(denied.status).toBe(401);
    expect(eventCount(h.store)).toBe(1);
  });

  it('returns a fixed 500 when the Registry cannot be read, with no event', async () => {
    const h = await makeServer({
      registry: {
        authenticate: () => {
          throw new Error('registry-marker');
        },
        authorize: () => {},
        issue: () => {
          throw new Error('unused');
        },
        rotate: () => {
          throw new Error('unused');
        },
        revoke: () => {
          throw new Error('unused');
        },
        get: () => null,
        list: () => [],
      } as never,
    });
    const result = await call('POST', '/v1/stimuli', {
      body: stimulus(),
      token: 'cap_test_0123456789',
    });
    expect(result.status).toBe(500);
    expect(result.text).toBe('{"error":{"code":"internal_error","message":"internal error"}}');
    expect(result.text).not.toContain('registry-marker');
    expect(eventCount(h.store)).toBe(0);
  });

  it('fills the matrix gaps: non-JSON, wrong media type, same ref across Personas, 403 marker, 500 marker', async () => {
    const h = await makeServer();
    const capability = issue(h.registry, ADAPTER, SOURCE, [PERSONA, OTHER_PERSONA]);
    expect(
      (await call('POST', '/v1/stimuli', { text: '{not json', token: capability })).status,
    ).toBe(400);
    expect(
      (
        await call('POST', '/v1/stimuli', {
          text: JSON.stringify(stimulus()),
          token: capability,
          contentType: 'text/plain',
        })
      ).status,
    ).toBe(400);

    const a = await call('POST', '/v1/stimuli', { body: stimulus(), token: capability });
    const b = await call('POST', '/v1/stimuli', {
      body: stimulus({ personaId: OTHER_PERSONA }),
      token: capability,
    });
    expect(a.status).toBe(202);
    expect(b.status).toBe(202);
    expect(a.body['eventId']).not.toBe(b.body['eventId']);
    expect(eventCount(h.store)).toBe(2);

    const forbidden = await call('POST', '/v1/stimuli', {
      body: stimulus({
        source: OTHER_SOURCE,
        payload: { kind: 'text.plain', version: 1, text: 'FORBIDDEN-MARKER' },
      }),
      token: capability,
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.text).not.toContain('FORBIDDEN-MARKER');
  });

  it('returns a fixed 500 for an Ingress failure without echoing its marker', async () => {
    const failingIngress = {
      acceptStimulus: async () => {
        throw new Error('FAIL-MARKER');
      },
    } as unknown as StimulusIngress;
    const failing = await makeServer({ ingress: failingIngress });
    const capability = issue(failing.registry);
    const error = await call('POST', '/v1/stimuli', {
      body: stimulus({ payload: { kind: 'text.plain', version: 1, text: 'FAIL-MARKER' } }),
      token: capability,
    });
    expect(error.status).toBe(500);
    expect(error.text).not.toContain('FAIL-MARKER');
    expect(eventCount(failing.store)).toBe(0);
  });

  it('keeps the full canary out of DB/logs/error bodies and has no archive tables; buffer closes', async () => {
    const h = await makeServer();
    const capability = issue(h.registry);
    const marker = 'E6-CANARY-UNIQUE-MARKER';
    const accepted = await call('POST', '/v1/stimuli', {
      body: stimulus({ payload: { kind: 'text.plain', version: 1, text: marker } }),
      token: capability,
    });
    expect(accepted.status).toBe(202);
    expect(dbContains(h.store, marker)).toBe(false);
    expect(h.logs.join('')).not.toContain(marker);
    expect(archiveTables(h.store)).toStrictEqual([]);

    const bad = await call('POST', '/v1/stimuli', {
      body: stimulus({
        source: OTHER_SOURCE,
        payload: { kind: 'text.plain', version: 1, text: marker },
      }),
      token: capability,
    });
    expect(bad.status).toBe(403);
    expect(bad.text).not.toContain(marker);

    expect(h.ingress.readBuffered(PERSONA, accepted.body['eventId'] as never)).not.toBeNull();
    h.ingress.close();
    expect(h.ingress.readBuffered(PERSONA, accepted.body['eventId'] as never)).toBeNull();
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AdapterId, PersonaId, SourceId } from '@soul-harness/contracts';
import {
  createRepositories,
  migrate,
  openStore,
  type AdapterAuditRepository,
  type Store,
} from '@soul-harness/persistence';
import { afterEach, describe, expect, it } from 'vitest';

import { createAdapterAdminService } from '../src/adapters/admin.js';
import { createAdapterRegistryService } from '../src/adapters/registry.js';
import type { DaemonApi } from '../src/api/daemon-api.js';
import { createLocalApiServer, type LocalApiServer } from '../src/api/server.js';
import type { ApiTokenVerifier } from '../src/api/token.js';
import type { Logger } from '../src/logger.js';

const TOKEN = 'm'.repeat(43);
const PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC' as PersonaId;
const ADAPTER = 'cli' as AdapterId;
const SOURCE = 'cli.chat' as SourceId;
const NOW = 1_731_700_000_000;
const DAY = 24 * 60 * 60 * 1000;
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
  const dir = mkdtempSync(join(tmpdir(), 'sh-e2b-'));
  dirs.push(dir);
  const store = openStore({ file: join(dir, 'soul.db') });
  stores.push(store);
  migrate(store);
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

function logger(): Logger {
  return {
    level: 'error',
    child: () => logger(),
    debug() {},
    info() {},
    warn() {},
    error() {},
  } as unknown as Logger;
}

async function makeServer(
  store: Store,
  audits?: AdapterAuditRepository,
  options: { readonly logger?: Logger } = {},
): Promise<LocalApiServer> {
  const repositories = createRepositories(store);
  const registry = createAdapterRegistryService({
    repository: repositories.adapterRegistry,
    rotationOverlapMs: DAY,
    now: () => NOW,
  });
  const admin = createAdapterAdminService({
    registry,
    audits: audits ?? repositories.adapterAudits,
    logger: options.logger ?? logger(),
    now: () => NOW,
  });
  const server = createLocalApiServer({
    api: apiFacade(),
    token: verifier,
    readiness: () => ({ ready: true, reason: null }),
    port: PORT,
    adapters: { admin },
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

function registration() {
  return {
    adapterId: ADAPTER,
    sources: [SOURCE],
    personaIds: [PERSONA],
    actor: 'operator',
    reason: 'register',
    operationId: 'op-issue-1',
  };
}

describe('E2b adapter management routes', () => {
  it('requires management Bearer and rejects an adapter capability', async () => {
    const store = makeStore();
    await makeServer(store);
    const unauthorized = await call('POST', '/v1/adapters', {
      body: registration(),
      token: null,
    });
    expect(unauthorized.status).toBe(401);
    const issued = await call('POST', '/v1/adapters', { body: registration() });
    expect(issued.status).toBe(201);
    const capability = issued.body['capability'] as string;
    const wrong = await call('POST', '/v1/adapters', {
      body: registration(),
      token: capability,
    });
    expect(wrong.status).toBe(401);
  });

  it('issues one capability, stores no plaintext, and writes metadata audit', async () => {
    const store = makeStore();
    await makeServer(store);
    const issued = await call('POST', '/v1/adapters', { body: registration() });
    expect(issued.status).toBe(201);
    expect(issued.body['capability']).toMatch(/^soul_apt_/);
    expect(issued.body['adapter']).toMatchObject({
      adapterId: ADAPTER,
      status: 'active',
      sources: [SOURCE],
      personaIds: [PERSONA],
      expiresAt: NOW + 30 * DAY,
    });
    expect(JSON.stringify(issued.body['adapter'])).not.toContain('capabilityHash');
    const audits = createRepositories(store).adapterAudits.list();
    expect(audits).toMatchObject([
      {
        adapterId: ADAPTER,
        action: 'issued',
        actor: 'operator',
        reason: 'register',
        operationId: 'op-issue-1',
      },
    ]);
    expect(JSON.stringify(audits)).not.toContain(issued.body['capability'] as string);
    expect(JSON.stringify(audits)).not.toContain('capabilityHash');
  });

  it('rotates and revokes with metadata audit', async () => {
    const store = makeStore();
    await makeServer(store);
    const issued = await call('POST', '/v1/adapters', { body: registration() });
    const capability = issued.body['capability'] as string;
    const rotated = await call('POST', `/v1/adapters/${ADAPTER}/rotate`, {
      body: { actor: 'operator', reason: 'rotation', operationId: 'op-rotate-1' },
    });
    expect(rotated.status).toBe(200);
    expect(rotated.body['capability']).not.toBe(capability);
    const revoked = await call('DELETE', `/v1/adapters/${ADAPTER}`, {
      body: { actor: 'operator', reason: 'retire', operationId: 'op-revoke-1' },
    });
    expect(revoked.status).toBe(200);
    expect(revoked.body['adapter']).toMatchObject({ status: 'revoked' });
    expect(
      createRepositories(store)
        .adapterAudits.list()
        .map((row) => row.action),
    ).toStrictEqual(['issued', 'rotated', 'revoked']);
  });

  it('rejects missing actor/reason and expiresAt beyond 30 days', async () => {
    const store = makeStore();
    await makeServer(store);
    const missing = await call('POST', '/v1/adapters', {
      body: { ...registration(), actor: undefined },
    });
    expect(missing.status).toBe(400);
    const tooLong = await call('POST', '/v1/adapters', {
      body: { ...registration(), expiresAt: NOW + 30 * DAY + 1 },
    });
    expect(tooLong.status).toBe(400);
  });

  it('keeps a committed mutation successful when audit write fails', async () => {
    const store = makeStore();
    const warnings: string[] = [];
    const auditFailure: AdapterAuditRepository = {
      insert() {
        throw new Error('audit sink unavailable');
      },
      list: () => [],
    };
    const customLogger = {
      ...logger(),
      warn(event: string) {
        warnings.push(event);
      },
    } as unknown as Logger;
    await makeServer(store, auditFailure, { logger: customLogger });
    const issued = await call('POST', '/v1/adapters', { body: registration() });
    expect(issued.status).toBe(201);
    expect(createRepositories(store).adapterRegistry.get(ADAPTER)?.status).toBe('active');
    expect(warnings).toContain('adapter_registry_audit_failed');
  });

  it('does not expose /v1/stimuli in E2b', async () => {
    const store = makeStore();
    await makeServer(store);
    const result = await call('POST', '/v1/stimuli', { body: {} });
    expect(result.status).toBe(404);
  });
});

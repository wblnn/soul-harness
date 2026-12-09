import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PersonaId } from '@soul-harness/contracts';
import { createRepositories, migrate, openStore, type Store } from '@soul-harness/persistence';
import { DatabaseSync } from 'node:sqlite';
import {
  createNotificationSubscriberLifecycle,
  type NotificationSubscriberLifecycle,
} from '@soul-harness/runtime';
import { afterEach, describe, expect, it } from 'vitest';

import { convergeWsGrace, type WsGraceTimers } from '../src/ws-grace.js';

const NOW = 1_731_700_000_000;
const PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC' as PersonaId;
const noop = { debug() {}, info() {}, warn() {}, error() {} };

const stores: Store[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(): { store: Store; lifecycle: NotificationSubscriberLifecycle } {
  const dir = mkdtempSync(join(tmpdir(), 'sh-ws-grace-'));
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
  const lifecycle = createNotificationSubscriberLifecycle({ store, now: () => NOW });
  for (const subscriberId of ['ws_expired', 'ws_restart', 'ws_orphan', 'sub_other']) {
    lifecycle.register({ subscriberId, personaIds: [PERSONA] });
  }
  lifecycle.recordDisconnect({ subscriberId: 'ws_expired', disconnectedAt: NOW - 40_000 });
  lifecycle.recordDisconnect({ subscriberId: 'ws_restart', disconnectedAt: NOW - 10_000 });
  return { store, lifecycle };
}

interface Scheduled {
  readonly handle: { cleared: boolean };
  readonly fn: () => void;
  readonly ms: number;
}

function fakeTimers(): { timers: WsGraceTimers; scheduled: Scheduled[] } {
  const scheduled: Scheduled[] = [];
  return {
    scheduled,
    timers: {
      setTimeout(fn, ms) {
        const handle = { fn, ms, cleared: false };
        scheduled.push({ handle, fn, ms });
        return handle;
      },
      clearTimeout(handle) {
        (handle as { cleared: boolean }).cleared = true;
      },
    },
  };
}

function query(store: Store, sql: string): readonly Record<string, unknown>[] {
  const db = new DatabaseSync(store.file);
  try {
    return db.prepare(sql).all() as readonly Record<string, unknown>[];
  } finally {
    db.close();
  }
}

function auditRows(store: Store): readonly Record<string, unknown>[] {
  return query(
    store,
    `SELECT subscriber_id, action, actor, reason, grace_ms, close_code
       FROM event_notification_subscriber_audits
      ORDER BY id`,
  );
}

describe('WS grace restart convergence', () => {
  it('disables expired, schedules remaining grace, and reconciles an orphan', () => {
    const { store, lifecycle } = setup();
    const { timers, scheduled } = fakeTimers();
    const convergence = convergeWsGrace({
      lifecycle,
      now: NOW,
      graceMs: 30_000,
      timers,
      logger: noop,
    });

    expect(lifecycle.get('ws_expired')?.subscriber.state).toBe('disabled');
    expect(lifecycle.get('ws_restart')?.subscriber.state).toBe('active');
    expect(lifecycle.get('ws_orphan')?.subscriber).toMatchObject({
      state: 'active',
      disconnectedAt: NOW,
    });
    expect(lifecycle.get('sub_other')?.subscriber.state).toBe('active');
    expect(scheduled.map((item) => item.ms).sort((a, b) => a - b)).toEqual([20_000, 30_000]);
    expect(convergence.pending()).toBe(2);

    for (const item of scheduled) item.fn();
    expect(lifecycle.get('ws_restart')?.subscriber.state).toBe('disabled');
    expect(lifecycle.get('ws_orphan')?.subscriber.state).toBe('disabled');
    expect(convergence.pending()).toBe(0);

    const audits = auditRows(store).filter((row) => row['action'] === 'disable');
    expect(audits).toHaveLength(3);
    for (const row of audits) {
      expect(row).toMatchObject({
        actor: 'system',
        reason: 'connection_closed',
        grace_ms: 30_000,
      });
    }
    expect(audits.map((row) => row['close_code']).sort()).toEqual([
      'restart_grace_expired',
      'restart_grace_timer',
      'restart_orphan_reconciled',
    ]);
  });

  it('clears timers and is idempotent across a second convergence', () => {
    const { lifecycle } = setup();
    const { timers, scheduled } = fakeTimers();
    const first = convergeWsGrace({ lifecycle, now: NOW, graceMs: 30_000, timers });
    expect(first.pending()).toBe(2);
    first.clear();
    expect(first.pending()).toBe(0);
    expect(scheduled.every((item) => item.handle.cleared)).toBe(true);

    const second = convergeWsGrace({ lifecycle, now: NOW, graceMs: 30_000, timers });
    expect(second.pending()).toBe(2);
    second.clear();
  });

  it('skips disconnected claims so an orphan cannot dead-letter', () => {
    const { store, lifecycle } = setup();
    const { timers, scheduled } = fakeTimers();
    convergeWsGrace({ lifecycle, now: NOW, graceMs: 30_000, timers });
    const claim = createRepositories(store).notifications.claimNext({
      subscriberId: 'ws_orphan',
      personaId: PERSONA,
      owner: 'worker',
      now: NOW,
      leaseMs: 30_000,
      maxAttempts: 3,
    });
    expect(claim).toStrictEqual({ status: 'idle', reason: 'disconnected' });
    expect(
      query(
        store,
        "SELECT count(*) AS n FROM event_notification_attempts WHERE state = 'dead_letter'",
      )[0]?.['n'],
    ).toBe(0);
    for (const item of scheduled) item.fn();
  });
});

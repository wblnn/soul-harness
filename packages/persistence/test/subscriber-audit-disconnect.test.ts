import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PersonaId } from '@soul-harness/contracts';
import { afterAll, describe, expect, it } from 'vitest';

import { allRows } from '../src/db/rows.js';
import { databaseOf } from '../src/db/store.js';
import {
  createRepositories,
  defaultMigrationsDir,
  loadMigrationsFromDir,
  migrate,
  openStore,
  verifySchema,
  type Store,
} from '../src/index.js';
import { closeAll, openMigratedStore } from './helpers/fixture.js';

const PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC' as PersonaId;
const SUB = 'sub-e4-0';
const NOW = 1_731_700_000_000;

afterAll(() => closeAll());

function setup(): Store {
  const store = openMigratedStore();
  createRepositories(store).personas.insert({
    id: PERSONA,
    displayName: PERSONA,
    state: 'RUNNING',
    createdAt: 0,
    updatedAt: 0,
  });
  createRepositories(store).notifications.registerSubscriber({
    subscriberId: SUB,
    personaIds: [PERSONA],
    registeredAt: NOW,
  });
  return store;
}

function auditRows(store: Store) {
  return allRows<Record<string, unknown>>(
    databaseOf(store).prepare(
      `SELECT subscriber_id, persona_id, action, actor, reason, happened_at,
              grace_ms, close_code, operation_id
         FROM event_notification_subscriber_audits
        ORDER BY id`,
    ),
  );
}

describe('subscriber disable/enable audit', () => {
  it('writes a structured disable audit with grace and close code', () => {
    const store = setup();
    const state = createRepositories(store).retention.disableSubscriber({
      subscriberId: SUB,
      disabledAt: NOW,
      actor: 'system',
      reason: 'connection_closed',
      graceMs: 30_000,
      closeCode: '1001',
    });
    expect(state.subscriber).toMatchObject({
      state: 'disabled',
      disabledAt: NOW,
      disabledReason: 'connection_closed',
    });
    expect(auditRows(store)).toMatchObject([
      {
        subscriber_id: SUB,
        persona_id: null,
        action: 'disable',
        actor: 'system',
        reason: 'connection_closed',
        happened_at: NOW,
        grace_ms: 30_000,
        close_code: '1001',
        operation_id: null,
      },
    ]);
  });

  it('records operationId on disable and enable when supplied', () => {
    const store = setup();
    const repos = createRepositories(store);
    repos.retention.disableSubscriber({
      subscriberId: SUB,
      disabledAt: NOW,
      actor: 'operator',
      reason: 'maintenance',
      operationId: 'op-disable-1',
    });
    repos.retention.enableSubscriber({
      subscriberId: SUB,
      enabledAt: NOW + 1,
      actor: 'operator',
      reason: 'maintenance_done',
      operationId: 'op-enable-1',
    });
    expect(auditRows(store)).toMatchObject([
      { action: 'disable', operation_id: 'op-disable-1' },
      { action: 'enable', operation_id: 'op-enable-1' },
    ]);
  });

  it('writes an enable audit and clears the disconnect marker', () => {
    const store = setup();
    const repos = createRepositories(store);
    repos.retention.disableSubscriber({
      subscriberId: SUB,
      disabledAt: NOW,
      actor: 'system',
      reason: 'connection_closed',
      graceMs: 30_000,
      closeCode: 'transport_error',
    });
    const enabled = repos.retention.enableSubscriber({
      subscriberId: SUB,
      enabledAt: NOW + 1,
      actor: 'wblnn',
      reason: 'manual_reenable',
    });
    expect(enabled.state.subscriber).toMatchObject({
      state: 'active',
      disabledAt: null,
      disabledReason: null,
      disconnectedAt: null,
    });
    expect(auditRows(store)).toMatchObject([
      { action: 'disable', actor: 'system', reason: 'connection_closed' },
      {
        action: 'enable',
        actor: 'wblnn',
        reason: 'manual_reenable',
        grace_ms: null,
        close_code: null,
      },
    ]);
  });
});

describe('disconnect grace primitives', () => {
  it('records a disconnect without disabling and reads active disconnected subscribers', () => {
    const store = setup();
    const repos = createRepositories(store);
    const state = repos.retention.recordSubscriberDisconnect({
      subscriberId: SUB,
      disconnectedAt: NOW,
    });
    expect(state.subscriber).toMatchObject({
      state: 'active',
      disconnectedAt: NOW,
    });
    expect(repos.retention.listDisconnectedActiveSubscribers()).toStrictEqual([
      { subscriberId: SUB, disconnectedAt: NOW },
    ]);
  });

  it('does not return a disconnected subscriber once it is disabled', () => {
    const store = setup();
    const repos = createRepositories(store);
    repos.retention.recordSubscriberDisconnect({ subscriberId: SUB, disconnectedAt: NOW });
    repos.retention.disableSubscriber({
      subscriberId: SUB,
      disabledAt: NOW + 30_000,
      actor: 'system',
      reason: 'connection_closed',
      graceMs: 30_000,
      closeCode: 'daemon_drain',
    });
    expect(repos.retention.listDisconnectedActiveSubscribers()).toStrictEqual([]);
  });

  it('reads without changing the audit or subscriber rows', () => {
    const store = setup();
    const repos = createRepositories(store);
    repos.retention.recordSubscriberDisconnect({ subscriberId: SUB, disconnectedAt: NOW });
    const before = auditRows(store);
    repos.retention.listDisconnectedActiveSubscribers();
    expect(auditRows(store)).toStrictEqual(before);
  });
});

describe('migration 0004 data preservation', () => {
  it('rebuilds the audit table, preserves old audit rows and adds nullable columns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sh-e4-0-'));
    const store = openStore({ file: join(dir, 'soul.db') });
    try {
      const all = loadMigrationsFromDir(defaultMigrationsDir());
      const through3 = all.filter((migration) => migration.version <= 3);
      expect(migrate(store, { migrations: through3 }).applied).toStrictEqual([1, 2, 3]);

      createRepositories(store).personas.insert({
        id: PERSONA,
        displayName: PERSONA,
        state: 'RUNNING',
        createdAt: 0,
        updatedAt: 0,
      });
      // The v3 shape predates disconnected_at; insert through the v3-compatible
      // columns rather than the post-0004 repository mapper.
      databaseOf(store)
        .prepare(
          `INSERT INTO event_notification_subscribers
             (subscriber_id, state, created_at, updated_at, disabled_at, disabled_reason)
           VALUES (?, 'active', ?, ?, NULL, NULL)`,
        )
        .run(SUB, NOW, NOW);
      databaseOf(store)
        .prepare(
          `INSERT INTO event_notification_subscriber_audits
             (subscriber_id, persona_id, action, actor, reason, happened_at, operation_id,
              sequence, original_state, cursor_before, cursor_after, gap_from, gap_through)
           VALUES (?, ?, 'resync', 'legacy-actor', 'legacy-reason', ?, 'op-legacy',
                   NULL, NULL, 0, 1, NULL, NULL)`,
        )
        .run(SUB, PERSONA, NOW);

      expect(migrate(store).applied).toStrictEqual([4, 5, 6]);
      expect(() => verifySchema(store)).not.toThrow();

      const rows = auditRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        subscriber_id: SUB,
        persona_id: PERSONA,
        action: 'resync',
        actor: 'legacy-actor',
        reason: 'legacy-reason',
        happened_at: NOW,
        grace_ms: null,
        close_code: null,
      });
      expect(
        allRows<{ disconnected_at: number | null }>(
          databaseOf(store).prepare(
            'SELECT disconnected_at FROM event_notification_subscribers WHERE subscriber_id = ?',
          ),
          SUB,
        )[0]?.disconnected_at,
      ).toBeNull();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

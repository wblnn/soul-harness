import type { AdapterId } from '@soul-harness/contracts';
import { afterAll, describe, expect, it } from 'vitest';

import { databaseOf } from '../src/db/store.js';
import { createRepositories, type Store } from '../src/index.js';
import { closeAll, openMigratedStore } from './helpers/fixture.js';

const NOW = 1_731_700_000_000;
const ADAPTER = 'cli' as AdapterId;
const DAY = 24 * 60 * 60 * 1000;

afterAll(() => closeAll());

function setup(): Store {
  return openMigratedStore();
}

describe('adapter registry audit repository', () => {
  it('stores metadata only', () => {
    const store = setup();
    const repo = createRepositories(store).adapterAudits;
    const row = repo.insert({
      adapterId: ADAPTER,
      action: 'issued',
      actor: 'operator',
      reason: 'register',
      operationId: 'op-1',
      happenedAt: NOW,
    });
    expect(row).toMatchObject({
      adapterId: ADAPTER,
      action: 'issued',
      actor: 'operator',
      reason: 'register',
      operationId: 'op-1',
      happenedAt: NOW,
    });
    expect(JSON.stringify(row)).not.toContain('soul_apt_');
    expect(JSON.stringify(row)).not.toContain('capabilityHash');
    expect(repo.list()).toStrictEqual([row]);
  });

  it('prunes rows older than 30 days on insert', () => {
    const store = setup();
    const db = databaseOf(store);
    db.prepare(
      `INSERT INTO adapter_registry_audits
         (adapter_id, action, actor, reason, operation_id, happened_at)
       VALUES (?, 'issued', 'old', 'old', NULL, ?)`,
    ).run(ADAPTER, NOW - 31 * DAY);
    const repo = createRepositories(store).adapterAudits;
    repo.insert({
      adapterId: ADAPTER,
      action: 'revoked',
      actor: 'operator',
      reason: 'cleanup',
      happenedAt: NOW,
    });
    expect(repo.list().map((row) => row.action)).toStrictEqual(['revoked']);
  });

  it('rejects invalid metadata', () => {
    const store = setup();
    const repo = createRepositories(store).adapterAudits;
    expect(() =>
      repo.insert({
        adapterId: 'bad id' as AdapterId,
        action: 'issued',
        actor: 'operator',
        reason: 'register',
        happenedAt: NOW,
      }),
    ).toThrow();
    expect(() =>
      repo.insert({
        adapterId: ADAPTER,
        action: 'issued',
        actor: '',
        reason: 'register',
        happenedAt: NOW,
      }),
    ).toThrow();
    expect(() =>
      repo.insert({
        adapterId: ADAPTER,
        action: 'issued',
        actor: 'operator',
        reason: '',
        happenedAt: NOW,
      }),
    ).toThrow();
    expect(() =>
      repo.insert({
        adapterId: ADAPTER,
        action: 'issued',
        actor: 'operator',
        reason: 'register',
        operationId: ' bad',
        happenedAt: NOW,
      }),
    ).toThrow();
  });
});

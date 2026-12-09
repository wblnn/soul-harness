import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { PersonaId } from '@soul-harness/contracts';
import { createRepositories, migrate, openStore } from '@soul-harness/persistence';
import { createNotificationSubscriberLifecycle } from '@soul-harness/runtime';
import { afterEach, describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';
import { SoulDaemon } from '../src/daemon.js';
import {
  createRecordingLogger,
  makeTempDir,
  removeTempDir,
  TEST_POLICY_ENV,
} from './helpers/harness.js';

const PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC' as PersonaId;
const NOW = Date.now();
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeTempDir(dir);
});

function seed(dir: string): void {
  const store = openStore({ file: join(dir, 'soul.db') });
  try {
    migrate(store);
    createRepositories(store).personas.insert({
      id: PERSONA,
      displayName: 'P',
      state: 'RUNNING',
      createdAt: NOW,
      updatedAt: NOW,
    });
    const lifecycle = createNotificationSubscriberLifecycle({ store, now: () => NOW });
    lifecycle.register({ subscriberId: 'ws_expired', personaIds: [PERSONA] });
    lifecycle.register({ subscriberId: 'ws_orphan', personaIds: [PERSONA] });
    lifecycle.recordDisconnect({ subscriberId: 'ws_expired', disconnectedAt: NOW - 40_000 });
  } finally {
    store.close();
  }
}

function query(dir: string, sql: string): readonly Record<string, unknown>[] {
  const db = new DatabaseSync(join(dir, 'soul.db'));
  try {
    return db.prepare(sql).all() as readonly Record<string, unknown>[];
  } finally {
    db.close();
  }
}

describe('daemon startup WS grace convergence', () => {
  it('runs before the dispatcher and converges expired/untracked WS subscribers', async () => {
    const dir = makeTempDir('sh-ws-grace-start-');
    dirs.push(dir);
    seed(dir);
    const config = loadConfig({ SOUL_DATA_DIR: dir, ...TEST_POLICY_ENV }, process.cwd());
    const { logger } = createRecordingLogger();
    const daemon = new SoulDaemon({ config, logger });
    await daemon.start();
    try {
      const rows = query(
        dir,
        `SELECT subscriber_id, state, disconnected_at
           FROM event_notification_subscribers
          ORDER BY subscriber_id`,
      );
      expect(rows).toMatchObject([
        { subscriber_id: 'ws_expired', state: 'disabled' },
        { subscriber_id: 'ws_orphan', state: 'active' },
      ]);
      expect(rows[1]?.['disconnected_at']).not.toBeNull();
      const audits = query(
        dir,
        `SELECT actor, reason, close_code
           FROM event_notification_subscriber_audits
          WHERE action = 'disable'`,
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        actor: 'system',
        reason: 'connection_closed',
        close_code: 'restart_grace_expired',
      });
    } finally {
      await daemon.stop('done');
    }
  });
});

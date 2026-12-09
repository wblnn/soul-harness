import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { migrate, openStore, type Store } from '@soul-harness/persistence';
import { afterEach, describe, expect, it } from 'vitest';

import { createDaemonNotifications } from '../src/components.js';
import { CONFIG_ENV_VARS, loadConfig } from '../src/config.js';
import { TEST_POLICY_ENV } from './helpers/harness.js';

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

function store(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'sh-v2-config-'));
  dirs.push(dir);
  const value = openStore({ file: join(dir, 'soul.db') });
  migrate(value);
  stores.push(value);
  return value;
}

describe('WS v2 config wiring', () => {
  it('uses Owner §10.1 fallbacks', () => {
    const config = loadConfig({ ...TEST_POLICY_ENV, [CONFIG_ENV_VARS.dataDir]: 'x' });
    const components = createDaemonNotifications({
      store: store(),
      logger: noop,
      now: () => 1,
      notifications: config.notifications,
    });
    expect(components.v2Config).toMatchObject({
      snapshotLimits: {
        terminalMaxAgeMs: 86_400_000,
        terminalMaxItemsPerPersona: 100,
        pageSize: 50,
        maxItemsPerSnapshot: 5_000,
        maxBytesPerSnapshot: 4_194_304,
      },
      maxPendingPushMessages: 32,
      maxPendingPushBytes: 524_288,
      disconnectGraceMs: 30_000,
      membershipSweepMs: 60_000,
      projection: { maxPendingPerPersona: 256, maxReorderPerPersona: 32 },
    });
  });

  it('passes env overrides through to the WS v2 runtime config', () => {
    const config = loadConfig({
      ...TEST_POLICY_ENV,
      [CONFIG_ENV_VARS.dataDir]: 'x',
      [CONFIG_ENV_VARS.notificationV2TerminalMaxAgeMs]: '1234',
      [CONFIG_ENV_VARS.notificationV2TerminalMaxItems]: '4',
      [CONFIG_ENV_VARS.notificationV2PageSize]: '2',
      [CONFIG_ENV_VARS.notificationV2MaxItems]: '9',
      [CONFIG_ENV_VARS.notificationV2MaxBytes]: '2048',
      [CONFIG_ENV_VARS.notificationV2PendingMessages]: '3',
      [CONFIG_ENV_VARS.notificationV2PendingBytes]: '1024',
      [CONFIG_ENV_VARS.notificationV2DisconnectGraceMs]: '1500',
      [CONFIG_ENV_VARS.notificationV2MembershipSweepMs]: '2500',
    });
    const components = createDaemonNotifications({
      store: store(),
      logger: noop,
      now: () => 1,
      notifications: config.notifications,
    });
    expect(components.v2Config).toMatchObject({
      snapshotLimits: {
        terminalMaxAgeMs: 1234,
        terminalMaxItemsPerPersona: 4,
        pageSize: 2,
        maxItemsPerSnapshot: 9,
        maxBytesPerSnapshot: 2048,
      },
      maxPendingPushMessages: 3,
      maxPendingPushBytes: 1024,
      disconnectGraceMs: 1500,
      membershipSweepMs: 2500,
    });
    expect(Object.isFrozen(components.v2Config)).toBe(true);
    expect(Object.isFrozen(components.v2Config.snapshotLimits)).toBe(true);
  });
});

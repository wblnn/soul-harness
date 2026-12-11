import { describe, expect, it } from 'vitest';

import { CONFIG_ENV_VARS, CONFIG_LIMITS, loadConfig } from '../src/config.js';
import { DAEMON_ERROR_CODES, isDaemonError } from '../src/errors.js';

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (isDaemonError(error)) {
      return error.code;
    }
    throw error;
  }
  throw new Error('expected the call to throw');
}

function detailsOf(run: () => unknown): Readonly<Record<string, string | number | boolean>> {
  try {
    run();
  } catch (error) {
    if (isDaemonError(error) && error.details !== undefined) {
      return error.details;
    }
    throw error;
  }
  throw new Error('expected the call to throw');
}

/** The two variables that have no default. Existing cases that must reach later checks use this. */
function policyEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    [CONFIG_ENV_VARS.taskMaxAttempts]: '3',
    [CONFIG_ENV_VARS.taskRetryBackoffMs]: '1000',
    ...extra,
  };
}

describe('configuration is explicit', () => {
  it('fails when the data directory is absent instead of guessing one', () => {
    expect(codeOf(() => loadConfig({}, 'C:\\work'))).toBe('config_missing');
  });

  it('treats an empty or whitespace-only data directory as missing', () => {
    expect(codeOf(() => loadConfig({ [CONFIG_ENV_VARS.dataDir]: '   ' }, 'C:\\work'))).toBe(
      'config_missing',
    );
  });

  it('resolves a relative data directory against the working directory', () => {
    const config = loadConfig(
      { [CONFIG_ENV_VARS.dataDir]: 'soul-data', ...policyEnv() },
      'C:\\work',
    );
    expect(config.dataDir.endsWith('soul-data')).toBe(true);
    expect(config.dataDir.includes('soul-data')).toBe(true);
  });

  it('keeps an absolute data directory as given', () => {
    const absolute = process.platform === 'win32' ? 'C:\\soul-data' : '/soul-data';
    const config = loadConfig(
      { [CONFIG_ENV_VARS.dataDir]: absolute, ...policyEnv() },
      'C:\\ignored',
    );
    expect(config.dataDir).toBe(absolute);
  });

  it('rejects an unknown log level', () => {
    expect(
      codeOf(() =>
        loadConfig({ [CONFIG_ENV_VARS.dataDir]: 'x', [CONFIG_ENV_VARS.logLevel]: 'verbose' }),
      ),
    ).toBe('config_invalid');
  });

  it('rejects an out-of-range or non-numeric shutdown timeout', () => {
    for (const value of ['0', '99', '600001', '-5', 'abc', '1.5']) {
      expect(
        codeOf(() =>
          loadConfig({
            [CONFIG_ENV_VARS.dataDir]: 'x',
            [CONFIG_ENV_VARS.shutdownTimeoutMs]: value,
          }),
        ),
        value,
      ).toBe('config_invalid');
    }
  });

  it('applies documented defaults for optional values', () => {
    const config = loadConfig({ [CONFIG_ENV_VARS.dataDir]: 'x', ...policyEnv() });
    expect(config.logLevel).toBe('info');
    expect(config.shutdownTimeoutMs).toBe(CONFIG_LIMITS.shutdownTimeoutMs.fallback);
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('accepts an in-range timeout', () => {
    const config = loadConfig({
      [CONFIG_ENV_VARS.dataDir]: 'x',
      [CONFIG_ENV_VARS.shutdownTimeoutMs]: '2500',
      ...policyEnv(),
    });
    expect(config.shutdownTimeoutMs).toBe(2500);
  });

  it('keeps the legacy numeric forms of the shutdown timeout', () => {
    for (const value of ['2500', '2500.0', '2.5e3', '+2500']) {
      const config = loadConfig({
        [CONFIG_ENV_VARS.dataDir]: 'x',
        [CONFIG_ENV_VARS.shutdownTimeoutMs]: value,
        ...policyEnv(),
      });
      expect(config.shutdownTimeoutMs, value).toBe(2500);
    }
  });

  it('still rejects a shutdown timeout that is not an in-range integer', () => {
    const limit = CONFIG_LIMITS.shutdownTimeoutMs;
    for (const value of ['0', '99', '600001', '-5', 'abc', '1.5', '2.5e0']) {
      const env = {
        [CONFIG_ENV_VARS.dataDir]: 'x',
        [CONFIG_ENV_VARS.shutdownTimeoutMs]: value,
      };
      expect(
        codeOf(() => loadConfig(env)),
        value,
      ).toBe('config_invalid');
      expect(
        detailsOf(() => loadConfig(env)),
        value,
      ).toEqual({
        variable: CONFIG_ENV_VARS.shutdownTimeoutMs,
        min: limit.min,
        max: limit.max,
      });
    }
  });
});

describe('required task policy', () => {
  const names = [CONFIG_ENV_VARS.taskMaxAttempts, CONFIG_ENV_VARS.taskRetryBackoffMs] as const;

  it('rejects each required variable when it is missing', () => {
    for (const name of names) {
      const env = policyEnv({ [CONFIG_ENV_VARS.dataDir]: 'x' });
      delete env[name];
      expect(
        codeOf(() => loadConfig(env)),
        name,
      ).toBe('config_missing');
      expect(detailsOf(() => loadConfig(env))['variable']).toBe(name);
    }
  });

  it('treats an empty or whitespace-only required value as missing', () => {
    for (const name of names) {
      for (const blank of ['', '   ']) {
        const env = policyEnv({ [CONFIG_ENV_VARS.dataDir]: 'x', [name]: blank });
        expect(
          codeOf(() => loadConfig(env)),
          `${name}:${JSON.stringify(blank)}`,
        ).toBe('config_missing');
      }
    }
  });

  it('accepts the minimum and maximum of each required variable', () => {
    const attempts = CONFIG_LIMITS.taskMaxAttempts;
    const backoff = CONFIG_LIMITS.taskRetryBackoffMs;
    const low = loadConfig({
      [CONFIG_ENV_VARS.dataDir]: 'x',
      [CONFIG_ENV_VARS.taskMaxAttempts]: String(attempts.min),
      [CONFIG_ENV_VARS.taskRetryBackoffMs]: String(backoff.min),
    });
    const high = loadConfig({
      [CONFIG_ENV_VARS.dataDir]: 'x',
      [CONFIG_ENV_VARS.taskMaxAttempts]: String(attempts.max),
      [CONFIG_ENV_VARS.taskRetryBackoffMs]: String(backoff.max),
    });
    expect(low.policy).toStrictEqual({ maxAttempts: attempts.min, retryBackoffMs: backoff.min });
    expect(high.policy).toStrictEqual({ maxAttempts: attempts.max, retryBackoffMs: backoff.max });
  });

  it('rejects values outside the range, decimals, and non-numeric text', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      [CONFIG_ENV_VARS.taskMaxAttempts, '0'],
      [CONFIG_ENV_VARS.taskMaxAttempts, '101'],
      [CONFIG_ENV_VARS.taskMaxAttempts, '1.5'],
      [CONFIG_ENV_VARS.taskMaxAttempts, '3.0'],
      [CONFIG_ENV_VARS.taskMaxAttempts, 'abc'],
      [CONFIG_ENV_VARS.taskMaxAttempts, '1e1'],
      [CONFIG_ENV_VARS.taskMaxAttempts, '+3'],
      [CONFIG_ENV_VARS.taskMaxAttempts, '-1'],
      [CONFIG_ENV_VARS.taskRetryBackoffMs, '-1'],
      [CONFIG_ENV_VARS.taskRetryBackoffMs, '86400001'],
      [CONFIG_ENV_VARS.taskRetryBackoffMs, '1.5'],
      [CONFIG_ENV_VARS.taskRetryBackoffMs, 'nope'],
      [CONFIG_ENV_VARS.taskRetryBackoffMs, '9007199254740993'],
    ];
    for (const [name, value] of cases) {
      const env = policyEnv({ [CONFIG_ENV_VARS.dataDir]: 'x', [name]: value });
      expect(
        codeOf(() => loadConfig(env)),
        `${name}=${value}`,
      ).toBe('config_invalid');
      const details = detailsOf(() => loadConfig(env));
      expect(details['variable']).toBe(name);
      expect(JSON.stringify(details)).not.toContain(`"${value}"`);
    }
  });

  it('trims surrounding whitespace but does not clamp', () => {
    const config = loadConfig(
      policyEnv({
        [CONFIG_ENV_VARS.dataDir]: 'x',
        [CONFIG_ENV_VARS.taskMaxAttempts]: '  4 ',
      }),
    );
    expect(config.policy.maxAttempts).toBe(4);
  });
});

describe('optional recovery, scheduler and ingress budgets', () => {
  const optional = [
    {
      name: CONFIG_ENV_VARS.recoveryBatchSize,
      limit: CONFIG_LIMITS.recoveryBatchSize,
      read: (config: ReturnType<typeof loadConfig>): number => config.recovery.batchSize,
    },
    {
      name: CONFIG_ENV_VARS.recoveryMaxRows,
      limit: CONFIG_LIMITS.recoveryMaxRows,
      read: (config: ReturnType<typeof loadConfig>): number => config.recovery.maxRowsPerRun,
    },
    {
      name: CONFIG_ENV_VARS.recoveryMaxPersonas,
      limit: CONFIG_LIMITS.recoveryMaxPersonas,
      read: (config: ReturnType<typeof loadConfig>): number => config.recovery.maxPersonasPerRun,
    },
    {
      name: CONFIG_ENV_VARS.schedulerMaxTotal,
      limit: CONFIG_LIMITS.schedulerMaxTotal,
      read: (config: ReturnType<typeof loadConfig>): number => config.scheduler.maxConcurrentTotal,
    },
    {
      name: CONFIG_ENV_VARS.schedulerPerUnit,
      limit: CONFIG_LIMITS.schedulerPerUnit,
      read: (config: ReturnType<typeof loadConfig>): number =>
        config.scheduler.perPersonaChannelConcurrency,
    },
    {
      name: CONFIG_ENV_VARS.ingressQueueCapacity,
      limit: CONFIG_LIMITS.ingressQueueCapacity,
      read: (config: ReturnType<typeof loadConfig>): number => config.ingress.queueCapacity,
    },
    {
      name: CONFIG_ENV_VARS.ingressBufferTtlMs,
      limit: CONFIG_LIMITS.ingressBufferTtlMs,
      read: (config: ReturnType<typeof loadConfig>): number => config.ingress.bufferTtlMs,
    },
    {
      name: CONFIG_ENV_VARS.ingressPersonaCapacity,
      limit: CONFIG_LIMITS.ingressPersonaCapacity,
      read: (config: ReturnType<typeof loadConfig>): number =>
        config.ingress.personaAdmissionCapacity,
    },
  ] as const;

  it('uses the documented default when the variable is absent or blank', () => {
    const config = loadConfig(policyEnv({ [CONFIG_ENV_VARS.dataDir]: 'x' }));
    for (const item of optional) {
      expect(item.read(config), item.name).toBe(item.limit.fallback);
      const blank = loadConfig(policyEnv({ [CONFIG_ENV_VARS.dataDir]: 'x', [item.name]: '   ' }));
      expect(item.read(blank), item.name).toBe(item.limit.fallback);
    }
  });

  it('accepts each minimum and maximum and rejects the neighbours', () => {
    for (const item of optional) {
      const low = loadConfig(
        policyEnv({
          [CONFIG_ENV_VARS.dataDir]: 'x',
          [item.name]: String(item.limit.min),
        }),
      );
      const high = loadConfig(
        policyEnv({
          [CONFIG_ENV_VARS.dataDir]: 'x',
          [item.name]: String(item.limit.max),
        }),
      );
      expect(item.read(low), item.name).toBe(item.limit.min);
      expect(item.read(high), item.name).toBe(item.limit.max);
      for (const bad of [String(item.limit.min - 1), String(item.limit.max + 1), '1.5', 'abc']) {
        expect(
          codeOf(() => loadConfig(policyEnv({ [CONFIG_ENV_VARS.dataDir]: 'x', [item.name]: bad }))),
          `${item.name}=${bad}`,
        ).toBe('config_invalid');
      }
    }
  });
});

describe('notification configuration', () => {
  it('injects the documented defaults', () => {
    const config = loadConfig(policyEnv({ [CONFIG_ENV_VARS.dataDir]: 'x' }));
    expect(config.notifications).toEqual({
      dispatcher: {
        leaseMs: 30_000,
        maxAttempts: 5,
        retryBaseMs: 1_000,
        retryMaxMs: 60_000,
        pollIntervalMs: 250,
      },
      retention: { ttlMs: 604_800_000, maxRows: 500, pollIntervalMs: 60_000 },
      projection: { maxPendingPerPersona: 256, maxReorderPerPersona: 32 },
      v2: {
        terminalMaxAgeMs: 86_400_000,
        terminalMaxItemsPerPersona: 100,
        pageSize: 50,
        maxItemsPerSnapshot: 5_000,
        maxBytesPerSnapshot: 4_194_304,
        maxPendingPushMessages: 32,
        maxPendingPushBytes: 524_288,
        disconnectGraceMs: 30_000,
        membershipSweepMs: 60_000,
      },
      capacityRows: 1_000_000,
      capacityWarnPercent: 70,
      capacityCriticalPercent: 85,
      capacityPollMs: 60_000,
    });
  });

  it('accepts explicit values and freezes every nested group', () => {
    const config = loadConfig(
      policyEnv({
        [CONFIG_ENV_VARS.dataDir]: 'x',
        [CONFIG_ENV_VARS.notificationLeaseMs]: '31000',
        [CONFIG_ENV_VARS.notificationMaxAttempts]: '7',
        [CONFIG_ENV_VARS.notificationRetryBaseMs]: '250',
        [CONFIG_ENV_VARS.notificationRetryMaxMs]: '9000',
        [CONFIG_ENV_VARS.notificationPollMs]: '125',
        [CONFIG_ENV_VARS.notificationTtlMs]: '10000',
        [CONFIG_ENV_VARS.notificationRetentionMaxRows]: '7',
        [CONFIG_ENV_VARS.notificationRetentionPollMs]: '5000',
        [CONFIG_ENV_VARS.notificationCapacityRows]: '20',
        [CONFIG_ENV_VARS.notificationCapacityWarnPercent]: '60',
        [CONFIG_ENV_VARS.notificationCapacityCriticalPercent]: '90',
        [CONFIG_ENV_VARS.notificationCapacityPollMs]: '500',
        [CONFIG_ENV_VARS.notificationProjectionMaxPending]: '4',
        [CONFIG_ENV_VARS.notificationProjectionMaxReorder]: '2',
      }),
    );
    expect(config.notifications).toEqual({
      dispatcher: {
        leaseMs: 31_000,
        maxAttempts: 7,
        retryBaseMs: 250,
        retryMaxMs: 9_000,
        pollIntervalMs: 125,
      },
      retention: { ttlMs: 10_000, maxRows: 7, pollIntervalMs: 5_000 },
      projection: { maxPendingPerPersona: 4, maxReorderPerPersona: 2 },
      v2: {
        terminalMaxAgeMs: 86_400_000,
        terminalMaxItemsPerPersona: 100,
        pageSize: 50,
        maxItemsPerSnapshot: 5_000,
        maxBytesPerSnapshot: 4_194_304,
        maxPendingPushMessages: 32,
        maxPendingPushBytes: 524_288,
        disconnectGraceMs: 30_000,
        membershipSweepMs: 60_000,
      },
      capacityRows: 20,
      capacityWarnPercent: 60,
      capacityCriticalPercent: 90,
      capacityPollMs: 500,
    });
    expect(Object.isFrozen(config.notifications)).toBe(true);
    expect(Object.isFrozen(config.notifications.dispatcher)).toBe(true);
    expect(Object.isFrozen(config.notifications.retention)).toBe(true);
    expect(Object.isFrozen(config.notifications.projection)).toBe(true);
    expect(Object.isFrozen(config.notifications.v2)).toBe(true);
  });

  it('rejects a critical threshold that is not above the warning threshold', () => {
    expect(
      codeOf(() =>
        loadConfig(
          policyEnv({
            [CONFIG_ENV_VARS.dataDir]: 'x',
            [CONFIG_ENV_VARS.notificationCapacityWarnPercent]: '90',
            [CONFIG_ENV_VARS.notificationCapacityCriticalPercent]: '70',
          }),
        ),
      ),
    ).toBe('config_invalid');
  });

  it('rejects a retry ceiling below the base delay', () => {
    expect(
      codeOf(() =>
        loadConfig(
          policyEnv({
            [CONFIG_ENV_VARS.dataDir]: 'x',
            [CONFIG_ENV_VARS.notificationRetryBaseMs]: '5000',
            [CONFIG_ENV_VARS.notificationRetryMaxMs]: '1000',
          }),
        ),
      ),
    ).toBe('config_invalid');
  });
});

describe('adapter registry configuration', () => {
  it('uses the 24h rotation overlap fallback and freezes the group', () => {
    const config = loadConfig({ [CONFIG_ENV_VARS.dataDir]: 'x', ...policyEnv() });
    expect(config.adapters).toStrictEqual({
      rotationOverlapMs: 86_400_000,
      stimulusRatePerSecond: 10,
      stimulusRateBurst: 20,
    });
    expect(Object.isFrozen(config.adapters)).toBe(true);
  });

  it('accepts configurable per-capability stimulus limits', () => {
    const config = loadConfig({
      [CONFIG_ENV_VARS.dataDir]: 'x',
      ...policyEnv(),
      [CONFIG_ENV_VARS.adapterStimulusRatePerSecond]: '1',
      [CONFIG_ENV_VARS.adapterStimulusRateBurst]: '1',
    });
    expect(config.adapters).toMatchObject({ stimulusRatePerSecond: 1, stimulusRateBurst: 1 });
  });

  it('accepts a zero or in-range overlap and rejects out-of-range values', () => {
    for (const value of ['0', '1000', '86400000']) {
      const config = loadConfig({
        [CONFIG_ENV_VARS.dataDir]: 'x',
        ...policyEnv(),
        [CONFIG_ENV_VARS.adapterRotationOverlapMs]: value,
      });
      expect(config.adapters.rotationOverlapMs).toBe(Number(value));
    }
    for (const value of ['-1', '86400001', '1.5', 'abc']) {
      expect(
        codeOf(() =>
          loadConfig({
            [CONFIG_ENV_VARS.dataDir]: 'x',
            ...policyEnv(),
            [CONFIG_ENV_VARS.adapterRotationOverlapMs]: value,
          }),
        ),
        value,
      ).toBe('config_invalid');
    }
  });
});

describe('configuration objects stay frozen', () => {
  it('freezes the outer config and each nested group', () => {
    const config = loadConfig(policyEnv({ [CONFIG_ENV_VARS.dataDir]: 'x' }));
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.policy)).toBe(true);
    expect(Object.isFrozen(config.recovery)).toBe(true);
    expect(Object.isFrozen(config.scheduler)).toBe(true);
    expect(Object.isFrozen(config.ingress)).toBe(true);
    expect(Object.isFrozen(config.notifications)).toBe(true);
    expect(Object.isFrozen(config.adapters)).toBe(true);
  });
});

describe('error code set', () => {
  it('adds the assembly codes and does not add a shutdown timeout', () => {
    for (const code of [
      'persona_recovery_failed',
      'runtime_recovery_failed',
      'recovery_incomplete',
      'event_bus_start_failed',
      'scheduler_start_failed',
      'notification_start_failed',
    ]) {
      expect(DAEMON_ERROR_CODES).toContain(code);
    }
    expect(DAEMON_ERROR_CODES).toContain('startup_failed');
    expect(DAEMON_ERROR_CODES).toContain('shutdown_failed');
    expect(DAEMON_ERROR_CODES).not.toContain('shutdown_timeout');
  });
});

describe('WS v2 configuration', () => {
  const v = CONFIG_ENV_VARS;

  it('uses Owner §10.1 fallbacks when no v2 env is set', () => {
    const config = loadConfig({ [v.dataDir]: 'x', ...policyEnv() });
    expect(config.notifications.v2).toStrictEqual({
      terminalMaxAgeMs: 86_400_000,
      terminalMaxItemsPerPersona: 100,
      pageSize: 50,
      maxItemsPerSnapshot: 5_000,
      maxBytesPerSnapshot: 4_194_304,
      maxPendingPushMessages: 32,
      maxPendingPushBytes: 524_288,
      disconnectGraceMs: 30_000,
      membershipSweepMs: 60_000,
    });
    expect(Object.isFrozen(config.notifications.v2)).toBe(true);
  });

  it('accepts every v2 env override', () => {
    const config = loadConfig({
      [v.dataDir]: 'x',
      ...policyEnv(),
      [v.notificationV2TerminalMaxAgeMs]: '1000',
      [v.notificationV2TerminalMaxItems]: '7',
      [v.notificationV2PageSize]: '3',
      [v.notificationV2MaxItems]: '11',
      [v.notificationV2MaxBytes]: '4096',
      [v.notificationV2PendingMessages]: '4',
      [v.notificationV2PendingBytes]: '2048',
      [v.notificationV2DisconnectGraceMs]: '5000',
      [v.notificationV2MembershipSweepMs]: '7500',
    });
    expect(config.notifications.v2).toStrictEqual({
      terminalMaxAgeMs: 1000,
      terminalMaxItemsPerPersona: 7,
      pageSize: 3,
      maxItemsPerSnapshot: 11,
      maxBytesPerSnapshot: 4096,
      maxPendingPushMessages: 4,
      maxPendingPushBytes: 2048,
      disconnectGraceMs: 5000,
      membershipSweepMs: 7500,
    });
  });

  it('rejects v2 values outside their bounds', () => {
    for (const [name, value] of [
      [v.notificationV2TerminalMaxAgeMs, '0'],
      [v.notificationV2TerminalMaxItems, '0'],
      [v.notificationV2PageSize, '0'],
      [v.notificationV2MaxItems, '0'],
      [v.notificationV2MaxBytes, '0'],
      [v.notificationV2PendingMessages, '0'],
      [v.notificationV2PendingMessages, '65'],
      [v.notificationV2PendingBytes, '0'],
      [v.notificationV2PendingBytes, '1048577'],
      [v.notificationV2DisconnectGraceMs, '0'],
      [v.notificationV2MembershipSweepMs, '0'],
    ] as const) {
      expect(
        codeOf(() => loadConfig({ [v.dataDir]: 'x', ...policyEnv(), [name]: value })),
        `${name}=${value}`,
      ).toBe('config_invalid');
    }
  });

  it('rejects a staging budget above the connection budget', () => {
    for (const name of [v.notificationV2PendingMessages, v.notificationV2PendingBytes]) {
      const limit =
        CONFIG_LIMITS[
          name === v.notificationV2PendingMessages
            ? 'notificationV2PendingMessages'
            : 'notificationV2PendingBytes'
        ];
      const env = {
        [v.dataDir]: 'x',
        ...policyEnv(),
        [name]: String(limit.max + 1),
      };
      expect(codeOf(() => loadConfig(env))).toBe('config_invalid');
      expect(detailsOf(() => loadConfig(env))['variable']).toBe(name);
    }
  });
});

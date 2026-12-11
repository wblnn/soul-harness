import type { AdapterFetch, AdapterFetchResponse } from '@soul-harness/adapter-sdk';
import { describe, expect, it } from 'vitest';

import {
  EXIT_AUTH,
  EXIT_INTERNAL,
  EXIT_NETWORK,
  EXIT_RATE,
  EXIT_SCHEMA,
  EXIT_SCOPE,
  EXIT_UNAVAILABLE,
  EXIT_USAGE,
  runCli,
  type CliIo,
} from '../src/index.js';

const CAPABILITY = 'cap_test_0123456789';

function input(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: 'soul.stimulus.input.v1',
    personaId: 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC',
    adapterId: 'cli',
    source: 'cli.chat',
    adapterEventRef: 'cli-e4-1',
    payload: { kind: 'text.plain', version: 1, text: 'hello' },
    ...overrides,
  });
}

interface Captured {
  readonly io: CliIo;
  readonly stdout: string[];
  readonly stderr: string[];
  readonly calls: Array<{
    url: string;
    init: { readonly headers: Readonly<Record<string, string>>; readonly body: string };
  }>;
  readonly bodies: string[];
}

function harness(
  options: {
    readonly env?: Record<string, string | undefined>;
    readonly files?: Readonly<Record<string, string>>;
    readonly stdin?: string;
    readonly responses?: readonly (AdapterFetchResponse | Error)[];
  } = {},
): Captured {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const calls: Captured['calls'] = [];
  let index = 0;
  const responses = options.responses ?? [
    response(202, { eventId: 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABC', status: 'accepted' }),
  ];
  const fetch: AdapterFetch = async (url, init) => {
    calls.push({ url, init });
    const next = responses[Math.min(index, responses.length - 1)];
    index += 1;
    if (next instanceof Error) throw next;
    return next as AdapterFetchResponse;
  };
  const files = options.files ?? { '/stimulus.json': input() };
  const io: CliIo = {
    env: { SOUL_ADAPTER_CAPABILITY: CAPABILITY, ...options.env },
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    readFile: async (path) => {
      const value = files[path];
      if (value === undefined) throw new Error('missing fixture');
      return value;
    },
    readStdin: async () => options.stdin ?? input(),
    fetch,
    clock: () => 1234,
  };
  return { io, stdout, stderr, calls, bodies: calls.map((call) => call.init.body) };
}

function response(status: number, body: unknown): AdapterFetchResponse {
  return {
    status,
    async json() {
      return body;
    },
  };
}

describe('soul adapter send', () => {
  it('sends once and prints only eventId/status', async () => {
    const h = harness();
    const code = await runCli(
      [
        'adapter',
        'send',
        '--input',
        '/stimulus.json',
        '--endpoint',
        'http://127.0.0.1:18700/v1/stimuli',
      ],
      h.io,
    );
    expect(code).toBe(0);
    expect(JSON.parse(h.stdout[0] ?? '{}')).toStrictEqual({
      eventId: 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABC',
      status: 'accepted',
    });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.init.headers['authorization']).toBe(`Bearer ${CAPABILITY}`);
    expect(h.stderr).toStrictEqual([]);
    expect(h.stdout.join('\n')).not.toContain(CAPABILITY);
  });

  it('accepts stdin and a duplicate 200 response', async () => {
    const h = harness({
      responses: [response(200, { eventId: 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABC', status: 'accepted' })],
    });
    const code = await runCli(['adapter', 'send', '--input', '-'], h.io);
    expect(code).toBe(0);
    expect(h.stdout[0]).toContain('evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABC');
  });

  it('maps HTTP status to distinct exit codes without leaking secrets', async () => {
    const cases: Array<[number, number]> = [
      [401, EXIT_AUTH],
      [403, EXIT_SCOPE],
      [400, EXIT_SCHEMA],
      [413, EXIT_SCHEMA],
      [429, EXIT_RATE],
      [503, EXIT_UNAVAILABLE],
      [500, EXIT_INTERNAL],
    ];
    for (const [status, expected] of cases) {
      const h = harness({
        responses: [response(status, { error: { code: 'x', message: 'body-marker' } })],
      });
      const code = await runCli(['adapter', 'send', '--input', '/stimulus.json'], h.io);
      expect(code, String(status)).toBe(expected);
      expect(h.stderr.join(''), String(status)).not.toContain(CAPABILITY);
      expect(h.stderr.join(''), String(status)).not.toContain('body-marker');
    }
  });

  it('maps network failure to exit 7', async () => {
    const h = harness({ responses: [new Error('socket')] });
    expect(await runCli(['adapter', 'send', '--input', '/stimulus.json'], h.io)).toBe(EXIT_NETWORK);
    expect(h.stderr.join('')).not.toContain('socket');
  });

  it('does not retry by default and reuses the delivery for explicit retry', async () => {
    const noRetry = harness({ responses: [response(503, {})] });
    expect(await runCli(['adapter', 'send', '--input', '/stimulus.json'], noRetry.io)).toBe(
      EXIT_UNAVAILABLE,
    );
    expect(noRetry.calls).toHaveLength(1);

    const retry = harness({
      responses: [
        response(503, {}),
        response(202, { eventId: 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABC', status: 'accepted' }),
      ],
    });
    expect(
      await runCli(['adapter', 'send', '--input', '/stimulus.json', '--retry', '1'], retry.io),
    ).toBe(0);
    expect(retry.calls).toHaveLength(2);
    expect(retry.bodies[0]).toBe(retry.bodies[1]);
  });

  it('uses a new nonce for a new invocation', async () => {
    let counter = 0;
    const bodies: string[] = [];
    const make = (): CliIo => ({
      env: { SOUL_ADAPTER_CAPABILITY: CAPABILITY },
      stdout: () => {},
      stderr: () => {},
      readFile: async () => input(),
      readStdin: async () => input(),
      randomBytes: (size) => new Uint8Array(size).fill(++counter),
      fetch: async (_url, init) => {
        bodies.push(init.body);
        return response(202, { eventId: 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABC', status: 'accepted' });
      },
    });
    await runCli(['adapter', 'send', '--input', '/stimulus.json'], make());
    await runCli(['adapter', 'send', '--input', '/stimulus.json'], make());
    expect(bodies).toHaveLength(2);
    expect(JSON.parse(bodies[0] ?? '{}')['requestNonce']).not.toBe(
      JSON.parse(bodies[1] ?? '{}')['requestNonce'],
    );
  });

  it('rejects receivedAt and unknown fields before calling fetch', async () => {
    const received = harness({ files: { '/stimulus.json': input({ receivedAt: 1 }) } });
    expect(await runCli(['adapter', 'send', '--input', '/stimulus.json'], received.io)).toBe(
      EXIT_SCHEMA,
    );
    expect(received.calls).toHaveLength(0);

    const unknown = harness({ files: { '/stimulus.json': input({ extra: true }) } });
    expect(await runCli(['adapter', 'send', '--input', '/stimulus.json'], unknown.io)).toBe(
      EXIT_SCHEMA,
    );
    expect(unknown.calls).toHaveLength(0);
  });

  it('requires capability only from env or a protected file, never argv', async () => {
    const missing = harness({ env: { SOUL_ADAPTER_CAPABILITY: undefined } });
    expect(await runCli(['adapter', 'send', '--input', '/stimulus.json'], missing.io)).toBe(
      EXIT_USAGE,
    );
    expect(missing.calls).toHaveLength(0);

    const fromFile = harness({
      env: { SOUL_ADAPTER_CAPABILITY: undefined },
      files: { '/stimulus.json': input(), '/cap': `${CAPABILITY}\n` },
    });
    expect(
      await runCli(
        ['adapter', 'send', '--input', '/stimulus.json', '--capability-file', '/cap'],
        fromFile.io,
      ),
    ).toBe(0);
    expect(fromFile.calls).toHaveLength(1);

    const argvToken = harness();
    const code = await runCli(
      ['adapter', 'send', '--input', '/stimulus.json', '--capability', CAPABILITY],
      argvToken.io,
    );
    expect(code).toBe(EXIT_USAGE);
    expect(argvToken.calls).toHaveLength(0);
    expect([...argvToken.stderr, ...argvToken.stdout].join('')).not.toContain(CAPABILITY);
  });

  it('prints help without a capability or request', async () => {
    const h = harness({ env: { SOUL_ADAPTER_CAPABILITY: undefined } });
    expect(await runCli(['--help'], h.io)).toBe(0);
    expect(h.calls).toHaveLength(0);
    expect(h.stdout.join('')).toContain('soul adapter send');
  });
});

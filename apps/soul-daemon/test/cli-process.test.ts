import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../../..');
const MAIN = join(ROOT, 'apps/soul-cli/src/main.ts');
const CAPABILITY = 'cap_process_0123456789';
const MANAGEMENT = 'management-token-must-not-be-read';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Received {
  readonly method: string | undefined;
  readonly authorization: string | undefined;
  readonly body: string;
}

describe('CLI real process', () => {
  it('sends HTTP only, never reads the management token, and creates no DB', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sh-cli-process-'));
    dirs.push(dir);
    const inputPath = join(dir, 'stimulus.json');
    writeFileSync(
      inputPath,
      JSON.stringify({
        schema: 'soul.stimulus.input.v1',
        personaId: 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC',
        adapterId: 'cli',
        source: 'cli.chat',
        adapterEventRef: 'cli-process-1',
        payload: { kind: 'text.plain', version: 1, text: 'process-marker' },
      }),
    );
    const received: Received[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push({
          method: request.method,
          authorization: request.headers.authorization,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        response.writeHead(202, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({ eventId: 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABC', status: 'accepted' }),
        );
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('server did not bind');
    const endpoint = `http://127.0.0.1:${address.port}/v1/stimuli`;
    const script = `
      const { pathToFileURL } = await import('node:url');
      const mod = await import(pathToFileURL(${JSON.stringify(MAIN)}).href);
      const code = await mod.runCli(process.argv.slice(1), {
        env: process.env,
        stdout: (text) => process.stdout.write(text),
        stderr: (text) => process.stderr.write(text),
      });
      process.exitCode = code;
    `;
    const child = spawn(
      process.execPath,
      [
        '--experimental-strip-types',
        '--no-warnings',
        '--eval',
        script,
        '--',
        'adapter',
        'send',
        '--input',
        inputPath,
        '--endpoint',
        endpoint,
      ],
      {
        cwd: dir,
        env: {
          ...process.env,
          SOUL_ADAPTER_CAPABILITY: CAPABILITY,
          SOUL_MANAGEMENT_TOKEN: MANAGEMENT,
        },
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const exitCode = await new Promise<number>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        child.kill();
        rejectExit(new Error('CLI process timed out'));
      }, 15_000);
      child.on('error', rejectExit);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolveExit(code ?? 1);
      });
    });
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    expect(stdout).toContain('evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABC');
    expect(received).toHaveLength(1);
    expect(received[0]?.method).toBe('POST');
    expect(received[0]?.authorization).toBe(`Bearer ${CAPABILITY}`);
    expect(received[0]?.authorization).not.toContain(MANAGEMENT);
    expect(received[0]?.body).not.toContain('receivedAt');
    expect(stdout).not.toContain(CAPABILITY);
    expect(stderr).not.toContain(MANAGEMENT);
    expect(readdirSync(dir)).toStrictEqual(['stimulus.json']);
  });
});

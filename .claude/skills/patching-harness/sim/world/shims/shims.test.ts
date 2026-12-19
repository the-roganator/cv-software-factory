import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { listenLocal } from '@software-factory/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TOKEN_HEADER, URL_HEADER } from '../../ports.ts';
import { GATEWAY_FILE } from '../tools/shim-dir.ts';
import { World } from '../world.ts';

const clock = { now: () => Date.parse('2026-12-01T12:00:00Z') };
const TOKEN = 'the-run-token';
const home = mkdtempSync(join(tmpdir(), 'sim-shims-home-'));

/** Every request the gateway was sent, by the URL it named. */
const asked: string[] = [];
let world: World;
let server: Server;
let gateway: string;

/** A gateway as the runner's is, for the test: the token asked of every request, each answered by the world's host. */
beforeAll(async () => {
  world = World.empty(clock);
  server = createServer(async (req, res) => {
    const target = String(req.headers[URL_HEADER] ?? '');
    asked.push(target);
    if (req.headers[TOKEN_HEADER] !== TOKEN) {
      res.writeHead(403).end('no token\n');
      return;
    }
    const handler = world.handlers().get(new URL(target).host);
    if (!handler) {
      res.writeHead(599).end('refused\n');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const answer = await handler(
      new Request(target, {
        method: req.method ?? 'GET',
        body: Buffer.concat(chunks),
        headers: { 'content-type': 'application/json' },
      }),
    );
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    res.end(Buffer.from(await answer.arrayBuffer()));
  });
  gateway = (await listenLocal(server)).url;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

/** Runs a shim as a step's own spawn does: an environment of its own, with PATH and HOME alone where not given. */
function run(file: string, args: string[], options: { env?: Record<string, string>; input?: string } = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(file, args, {
      env: options.env ?? { PATH: `${world.shimDir()}${delimiter}${process.env.PATH ?? ''}`, HOME: home },
      cwd: home,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(options.input ?? '');
  });
}

describe("the world's shims", () => {
  it('are a folder of the world’s own, outside the tracked tree, and fail at once while there is no gateway', async () => {
    const dir = world.shimDir();
    expect(dir.startsWith(tmpdir())).toBe(true);
    expect(statSync(join(dir, 'docker')).mode & 0o111).toBeTruthy();
    const before = asked.length;
    const result = await run(join(dir, 'docker'), ['login', 'ghcr.io', '--password-stdin'], { input: 'secret' });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('no gateway');
    expect(asked.length).toBe(before);
  });

  it('reach the world through the gateway the world wrote beside them, with no gateway in their environment', async () => {
    world.setGateway({ url: gateway, token: TOKEN });
    expect(statSync(join(world.shimDir(), GATEWAY_FILE)).mode & 0o777).toBe(0o600);
    const before = asked.length;
    const result = await run(
      join(world.shimDir(), 'docker'),
      ['login', 'ghcr.io', '--username', 'x', '--password-stdin'],
      {
        input: 'secret',
      },
    );
    expect(result).toEqual({ code: 0, stdout: 'Login Succeeded\n', stderr: '' });
    // The one request: the world's way in, never a host of its own.
    expect(asked.slice(before)).toEqual(['https://world.sim.invalid/call']);
  });

  it('name the world’s pnpm for `mise which`, which runs the real pnpm for its version', async () => {
    world.setGateway({ url: gateway, token: TOKEN });
    const which = await run(join(world.shimDir(), 'mise'), ['which', 'pnpm']);
    expect(which).toMatchObject({ code: 0, stdout: `${join(world.shimDir(), 'pnpm')}\n` });
    const shimmed = await run(join(world.shimDir(), 'pnpm'), ['--version']);
    const own = await run('pnpm', ['--version'], { env: { PATH: process.env.PATH ?? '', HOME: home } });
    expect(shimmed).toMatchObject({ code: 0, stdout: own.stdout });
    expect(shimmed.stdout).toMatch(/^\d+\.\d+\.\d+\n$/);
  });

  it('run the command `mise exec` names, with the caller’s environment, its preload put back', async () => {
    world.setGateway({ url: gateway, token: TOKEN });
    const result = await run(
      join(world.shimDir(), 'mise'),
      [
        'exec',
        'pnpm@12',
        '--',
        'node',
        '-e',
        'process.stdout.write(process.env.NODE_OPTIONS ?? "none"); process.exit(3)',
      ],
      {
        env: {
          PATH: `${world.shimDir()}${delimiter}${process.env.PATH ?? ''}`,
          HOME: home,
          NODE_OPTIONS: '--max-old-space-size=200',
        },
      },
    );
    expect(result).toMatchObject({ code: 3, stdout: '--max-old-space-size=200' });
  });

  it('reach no gateway but 127.0.0.1’s, and nothing once the world forgets it', async () => {
    const elsewhere = await run(join(world.shimDir(), 'crane'), ['ls', 'ghcr.io/o/r'], {
      env: { PATH: process.env.PATH ?? '', HOME: home, SIM_GATEWAY: 'http://192.0.2.1:80', SIM_TOKEN: TOKEN },
    });
    expect(elsewhere.code).toBe(1);
    expect(elsewhere.stderr).toContain('must be on 127.0.0.1');
    world.setGateway(undefined);
    expect(existsSync(join(world.shimDir(), GATEWAY_FILE))).toBe(false);
  });
});

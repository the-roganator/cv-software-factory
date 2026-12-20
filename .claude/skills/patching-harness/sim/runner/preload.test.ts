import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ENV, REFUSED_STATUS, TOKEN_HEADER, URL_HEADER } from '../ports.ts';
import { PRELOAD, processEnvironment, SHIMS } from './environment.ts';
import { Gateway, RefusingProxy } from './gateway.ts';

const run = promisify(execFile);
const TEN_DAYS = 10 * 24 * 60 * 60 * 1000;

const asked: string[] = [];
/** The URL a fake was asked at, and the credential it was sent, where there was one. */
const echo = (request: Request) => {
  const authorization = request.headers.get('authorization');
  return Response.json({ url: request.url, ...(authorization ? { authorization } : {}) });
};
const gateway = new Gateway({
  handlers: new Map([
    [
      'registry.npmjs.org',
      async (request: Request) => {
        asked.push(`${request.method} ${request.url} ${await request.text()}`);
        if (request.url.endsWith('/moved')) {
          return new Response(null, { status: 302, headers: { location: 'https://registry.npmjs.org/there' } });
        }
        if (request.url.endsWith('/to-storage')) {
          return new Response(null, { status: 302, headers: { location: 'https://storage.example/blob' } });
        }
        if (request.url.endsWith('/slow')) await new Promise((resolve) => setTimeout(resolve, 300));
        return echo(request);
      },
    ],
    ['storage.example', async (request: Request) => echo(request)],
  ]),
});
const proxy = new RefusingProxy();
let root: string;

beforeAll(async () => {
  await gateway.start();
  await proxy.start();
  root = mkdtempSync(join(tmpdir(), 'sim-preload-'));
});
afterAll(async () => {
  await gateway.stop();
  await proxy.stop();
  rmSync(root, { recursive: true, force: true });
});

/** The environment a step is given, with the clock moved as asked. */
function environment(clockOffsetMs = 0): Record<string, string> {
  return processEnvironment({
    root,
    home: join(root, 'home'),
    tmp: join(root, 'tmp'),
    shimDirs: [SHIMS],
    toolPaths: [],
    gateway: gateway.url,
    token: gateway.token,
    proxy: proxy.url,
    clockOffsetMs,
    preload: PRELOAD,
    gitRoot: join(root, 'git'),
  });
}

/** Runs a script in a Node process as the runner starts one, and gives back what it printed. */
async function node(script: string, env: Record<string, string>): Promise<string> {
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script], { env, cwd: root });
  return stdout.trim();
}

describe('the preload', () => {
  // Read from its text, not imported: importing it would put its fences on this test's own process.
  it('names what ports.ts names', () => {
    const text = readFileSync(PRELOAD, 'utf8');
    const named = Object.fromEntries(
      [...text.matchAll(/^export const (\w+) = '([^']*)';$/gm)].map(([, name, value]) => [name, value]),
    );
    expect(named).toEqual({
      GATEWAY_VARIABLE: ENV.gateway,
      TOKEN_VARIABLE: ENV.token,
      CLOCK_OFFSET_VARIABLE: ENV.clockOffset,
      COMPILE_CACHE_VARIABLE: ENV.compileCache,
      URL_HEADER,
      TOKEN_HEADER,
    });
  });

  it("sends a process's fetch to the fake for its host, through the gateway", async () => {
    const out = await node(
      `const r = await fetch('https://registry.npmjs.org/semver', { method: 'POST', body: 'b' });
       console.log(JSON.stringify({ status: r.status, url: r.url, body: await r.json() }));`,
      environment(),
    );
    expect(JSON.parse(out)).toEqual({
      status: 200,
      url: 'https://registry.npmjs.org/semver',
      body: { url: 'https://registry.npmjs.org/semver' },
    });
    expect(asked).toContain('POST https://registry.npmjs.org/semver b');
  });

  it('follows a redirect through the gateway too', async () => {
    const out = await node(
      `const r = await fetch('https://registry.npmjs.org/moved');
       console.log(JSON.stringify({ url: r.url, redirected: r.redirected, body: await r.json() }));`,
      environment(),
    );
    expect(JSON.parse(out)).toEqual({
      url: 'https://registry.npmjs.org/there',
      redirected: true,
      body: { url: 'https://registry.npmjs.org/there' },
    });
  });

  it('keeps a credential on a redirect within its origin, and takes none to another', async () => {
    const out = await node(
      `const headers = { authorization: 'Bearer secret' };
       const same = await (await fetch('https://registry.npmjs.org/moved', { headers })).json();
       const other = await (await fetch('https://registry.npmjs.org/to-storage', { headers })).json();
       console.log(JSON.stringify({ same, other }));`,
      environment(),
    );
    expect(JSON.parse(out)).toEqual({
      same: { url: 'https://registry.npmjs.org/there', authorization: 'Bearer secret' },
      other: { url: 'https://storage.example/blob' },
    });
  });

  it('lets a request in the gateway’s own form reach it as it is, as a repository’s hook sends one', async () => {
    const out = await node(
      `const r = await fetch(process.env.${ENV.gateway}, { method: 'POST', body: 'hook', headers: {
         '${URL_HEADER}': 'https://registry.npmjs.org/from-a-hook', '${TOKEN_HEADER}': process.env.${ENV.token} } });
       console.log(JSON.stringify({ status: r.status, body: await r.json() }));`,
      environment(),
    );
    expect(JSON.parse(out)).toEqual({ status: 200, body: { url: 'https://registry.npmjs.org/from-a-hook' } });
    expect(asked).toContain('POST https://registry.npmjs.org/from-a-hook hook');
  });

  it("waits for a fake however slow the machine is, past the caller's timeout, and keeps its own abort", async () => {
    const out = await node(
      `const timed = await fetch('https://registry.npmjs.org/slow', { signal: AbortSignal.timeout(50) });
       const either = AbortSignal.any([AbortSignal.timeout(50), new AbortController().signal]);
       const anyOf = await fetch('https://registry.npmjs.org/slow', { signal: either });
       const own = new AbortController();
       setTimeout(() => own.abort(new Error('the caller gave up')), 50);
       let aborted;
       try { await fetch('https://registry.npmjs.org/slow', { signal: own.signal }); } catch (e) { aborted = e.message; }
       console.log(JSON.stringify({ timed: timed.status, anyOf: anyOf.status, aborted }));`,
      environment(),
    );
    expect(JSON.parse(out)).toEqual({ timed: 200, anyOf: 200, aborted: 'the caller gave up' });
  });

  it('gets a refusal naming a host no fake stands for', async () => {
    const out = await node(
      `const r = await fetch('https://example.com/');
       console.log(r.status + ' ' + (await r.text()).trim());`,
      environment(),
    );
    expect(out).toBe(`${REFUSED_STATUS} simulation: no fake answers for example.com`);
  });

  it('refuses every fetch when there is no gateway', async () => {
    const env = environment();
    delete env[ENV.gateway];
    const out = await node(
      `try { await fetch('https://example.com/'); console.log('reached'); } catch (e) { console.log(e.message); }`,
      env,
    );
    expect(out).toBe('simulation: no gateway, so no network');
  });

  it('refuses node:https and node:http to any host but this machine', async () => {
    const out = await node(
      `import https from 'node:https';
       import { get } from 'node:http';
       for (const call of [() => https.get('https://example.com/'), () => get({ host: 'example.org', path: '/' }),
                           () => https.request(new URL('https://ghcr.io/v2/'))]) {
         try { call(); console.log('reached'); } catch (e) { console.log(e.message); }
       }`,
      environment(),
    );
    expect(out.split('\n')).toEqual([
      'simulation: a request to example.com by node:https is refused: every request goes through fetch',
      'simulation: a request to example.org by node:http is refused: every request goes through fetch',
      'simulation: a request to ghcr.io by node:https is refused: every request goes through fetch',
    ]);
  });

  it("moves Date by the clock's offset, and leaves a date made from a value alone", async () => {
    const before = Date.now();
    const out = await node(
      `console.log(JSON.stringify({ now: Date.now(), made: new Date().getTime(), called: Date(),
         zero: new Date(0).getTime(), parsed: Date.parse('2026-01-01T00:00:00Z'), utc: Date.UTC(2026, 0, 1),
         instance: new Date() instanceof Date, proto: Object.getPrototypeOf(new Date(1)) === Date.prototype }));`,
      environment(TEN_DAYS),
    );
    const after = Date.now();
    const seen = JSON.parse(out);
    for (const moved of [seen.now, seen.made, new Date(seen.called).getTime()]) {
      expect(moved).toBeGreaterThanOrEqual(before + TEN_DAYS - 1000);
      expect(moved).toBeLessThanOrEqual(after + TEN_DAYS + 1000);
    }
    expect(seen.zero).toBe(0);
    expect(seen.parsed).toBe(Date.UTC(2026, 0, 1));
    expect(seen.utc).toBe(Date.UTC(2026, 0, 1));
    expect(seen.instance).toBe(true);
    expect(seen.proto).toBe(true);
  });

  it('leaves Date alone with no offset', async () => {
    const before = Date.now();
    const now = Number(await node('console.log(Date.now())', environment(0)));
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThan(before + 60_000);
  });
});

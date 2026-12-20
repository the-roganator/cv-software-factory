import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fakeDate, VirtualClock } from './clock.ts';
import { Logs } from './logs.ts';
import { EventLoop } from './loop.ts';
import { loadProduct, type Product, SCRATCH } from './product.ts';
import { SimSignatures, signedByBuild } from './signatures.ts';
import { GitHubDouble, routed } from './testing/github-double.ts';
import { SimWorker } from './worker.ts';

const T0 = Date.parse('2026-12-19T06:00:00Z');
const MINUTE = 60_000;

let product: Product;
beforeAll(async () => {
  product = await loadProduct();
});

describe('the product, loaded', () => {
  it('names the scratch copies, and refuses other names once loaded', async () => {
    expect([product.factory, product.app]).toEqual([SCRATCH.factory, SCRATCH.app]);
    await expect(
      loadProduct({ names: { factory: 'the-roganator/another', app: 'the-roganator/other' } }),
    ).rejects.toThrow(/run the simulation in a process of its own/);
    // Put back for the rest of the file.
    process.env.FACTORY_REPOSITORY = SCRATCH.factory;
    process.env.APP_REPOSITORY = SCRATCH.app;
  });
});

describe('the simulation’s signatures', () => {
  const image = `ghcr.io/the-roganator/cv-software-factory-scratch`;
  const signed = new Map([
    ['sha256:main', { repo: SCRATCH.factory, ref: 'refs/heads/main' }],
    ['sha256:branch', { repo: SCRATCH.factory, ref: 'refs/heads/feature' }],
  ]);
  const signatures = () => new SimSignatures(product, (_image, digest) => signed.get(digest));

  it('passes an image the build made from main', async () => {
    await expect(
      signatures().verify(image, 'sha256:main', product.signatures.pipeline(SCRATCH.factory)),
    ).resolves.toBeUndefined();
  });

  it('refuses one nothing signed, and one built on a branch, with the product’s own error', async () => {
    const pipeline = product.signatures.pipeline(SCRATCH.factory);
    const none = await signatures()
      .verify(image, 'sha256:other', pipeline)
      .catch((e: unknown) => e);
    expect(none).toBeInstanceOf(product.signatures.UnsignedError);
    expect(none).toMatchObject({ kind: 'unsigned' });
    const branch = await signatures()
      .verify(image, 'sha256:branch', pipeline)
      .catch((e: unknown) => e);
    expect(branch).toMatchObject({ kind: 'refused' });
    // Signed on main, but by the other repository's build.
    const other = await signatures()
      .verify(image, 'sha256:main', product.signatures.pipeline(SCRATCH.app))
      .catch((e: unknown) => e);
    expect(other).toMatchObject({ kind: 'refused' });
  });

  it('knows what the build signed by the name the worker gives an image, GHCR’s path without its host', async () => {
    const built = new Set([`${image}/console@sha256:built`, `ghcr.io/${SCRATCH.app}@sha256:app`]);
    const signedBy = signedByBuild({ builtOnMain: (i, d) => built.has(`${i}@${d}`) }, SCRATCH);
    expect(signedBy(`${SCRATCH.factory}/console`, 'sha256:built')).toEqual({
      repo: SCRATCH.factory,
      ref: 'refs/heads/main',
    });
    expect(signedBy(`${image}/console`, 'sha256:built')).toEqual({ repo: SCRATCH.factory, ref: 'refs/heads/main' });
    expect(signedBy(SCRATCH.app, 'sha256:app')).toEqual({ repo: SCRATCH.app, ref: 'refs/heads/main' });
    expect(signedBy(`${SCRATCH.factory}/console`, 'sha256:other')).toBeUndefined();
    await expect(
      new SimSignatures(product, signedBy).verify(
        `${SCRATCH.factory}/console`,
        'sha256:built',
        product.signatures.pipeline(SCRATCH.factory),
      ),
    ).resolves.toBeUndefined();
  });
});

describe('the GitHub worker in-process', () => {
  let clock: VirtualClock;
  let restore: () => void;
  let loop: EventLoop;
  let logs: Logs;
  let github: GitHubDouble;
  let worker: SimWorker | undefined;

  beforeEach(() => {
    clock = new VirtualClock(T0);
    restore = fakeDate(clock);
    loop = new EventLoop(clock);
    logs = new Logs();
    github = new GitHubDouble(clock, product.appLogin);
  });
  afterEach(async () => {
    await worker?.stop();
    worker = undefined;
    restore();
  });

  const start = async (extra: Partial<ConstructorParameters<typeof SimWorker>[0]> = {}) => {
    worker = new SimWorker({
      product,
      app: github.app,
      fetch: routed(new Map([['api.github.com', github.handler]])),
      signatures: new SimSignatures(product, () => undefined),
      loop,
      logs,
      stateKeys: new Map(),
      pinWatchOnly: '*',
      ...extra,
    });
    await worker.start();
    return worker;
  };

  it('is built with its watches, release-please’s taken off, and asks nothing until the loop runs it', async () => {
    const w = await start();
    expect(w.watching).toContain(`pins in ${SCRATCH.factory}`);
    expect(w.watching).toContain(`issues in ${SCRATCH.app}`);
    expect(w.watching.filter((name) => name.startsWith('releases in'))).toEqual([]);
    expect(w.built.mode).toBe('live');
    expect(w.built.server.listening).toBe(false);
    expect(github.seen).toEqual([]);
  });

  it('runs its watches at each poll of the virtual clock, and at no other time', async () => {
    await start();
    await loop.advance(0);
    const first = github.seen.length;
    expect(first).toBeGreaterThan(0);
    expect(new Set(github.seen.map((s) => s.at))).toEqual(new Set([T0]));
    expect(github.asked(/\/repos\/[^/]+\/cv-worlds-worst-website-scratch\/issues\?state=open/)).toHaveLength(1);

    await loop.advance(MINUTE - 1);
    expect(github.seen.length).toBe(first);
    await loop.advance(1);
    expect(github.seen.length).toBeGreaterThan(first);
    expect(github.seen.at(-1)?.at).toBe(T0 + MINUTE);
    expect(github.asked(/\/repos\/[^/]+\/cv-worlds-worst-website-scratch\/issues\?state=open/)).toHaveLength(2);
  });

  it('reads the virtual clock for its own time: the App’s token is signed at it', async () => {
    await start();
    await loop.advance(0);
    const [jwt] = github.asked(/\/installation$/).map((s) => s.authorization?.replace(/^Bearer /, '') ?? '');
    const claims = JSON.parse(Buffer.from(jwt?.split('.')[1] ?? '', 'base64url').toString()) as { iat: number };
    expect(claims.iat).toBe(Math.floor(T0 / 1000) - 60);
  });

  it('logs into the simulation’s logs, by worker, stamped with the virtual time', async () => {
    await start();
    await loop.advance(0);
    const lines = logs.lines.filter((l) => l.worker === 'github');
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l) => l.time === T0)).toBe(true);
    // The double answers most of what the watches ask with a 404, which each logs as a failed watch, a warning.
    expect(lines.some((l) => l.msg === 'watch failed')).toBe(true);
    expect(logs.errors()).toEqual([]);
    logs.logger('github').error('something broke');
    expect(logs.errors().map((l) => l.msg)).toEqual(['something broke']);
  });

  it('restarts as a pod does: remembering nothing, its first poll at once', async () => {
    const w = await start();
    await loop.advance(30_000);
    const before = github.asked(/\/installation$/).length;
    await w.restart();
    await loop.advance(0);
    expect(w.starts).toBe(2);
    // A new worker has no token cached: it asks for its installation again, now.
    expect(github.asked(/\/installation$/).length).toBeGreaterThan(before);
    expect(github.seen.at(-1)?.at).toBe(T0 + 30_000);
    // And one poll a minute from then, not two.
    const at = github.seen.length;
    await loop.advance(MINUTE - 1);
    expect(github.seen.length).toBe(at);
  });

  it('asks nothing while scaled to none, and starts anew when scaled up again', async () => {
    const w = await start();
    await w.pause();
    // Something else in the loop, which moves the clock on past the polls it would have had.
    loop.after(10 * MINUTE, 'another part', () => {});
    await loop.advance(10 * MINUTE);
    expect(github.seen).toEqual([]);
    expect(w.watching).toEqual([]);
    await w.restart();
    await loop.advance(0);
    expect(w.starts).toBe(2);
    expect(github.seen.length).toBeGreaterThan(0);
    expect(new Set(github.seen.map((s) => s.at))).toEqual(new Set([T0 + 10 * MINUTE]));
  });

  it('takes the moves it is told to from its next start, as a change to its Deployment starts its pod', async () => {
    const w = await start({ pinWatchOnly: '' });
    expect(w.config.pinWatchOnly).toEqual(product.pins.readPinScope(''));
    w.watchOnly('postgres,prometheus');
    expect(w.config.pinWatchOnly).toEqual(product.pins.readPinScope('postgres,prometheus'));
    await w.restart();
    expect(w.starts).toBe(2);
    expect(w.config.pinWatchOnly).toEqual(product.pins.readPinScope('postgres,prometheus'));
  });

  it('opens its door on 127.0.0.1 only when asked', async () => {
    const w = await start({ door: true });
    expect(w.doorUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const health = (await (await fetch(`${w.doorUrl}/health`)).json()) as { mode: string };
    expect(health.mode).toBe('live');
    await w.stop();
    expect(w.doorUrl).toBeUndefined();
  });

  it('keeps its door’s address across a restart, as a pod’s Service does, so the line reaches the new worker', async () => {
    const w = await start({ door: true });
    const url = w.doorUrl;
    await w.restart();
    expect(w.doorUrl).toBe(url);
    const health = (await (await fetch(`${url}/health`)).json()) as { mode: string };
    expect(health.mode).toBe('live');
    await w.stop();
  });
});

describe('buildGitHubWorker with nothing handed in', () => {
  it('builds what startGitHubWorker starts: no store without readsLevel, and nothing listening', () => {
    const config = product.config.configFromEnv({ GITHUB_POLL_SECONDS: '60' });
    const built = product.service.buildGitHubWorker(config, new Logs().logger('github'));
    expect(built.mode).toBe('read-only');
    expect(built.store).toBeUndefined();
    expect(built.server.listening).toBe(false);
    expect(built.poller.watching).toEqual([]);
  });
});

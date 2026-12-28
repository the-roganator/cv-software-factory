import { afterEach, describe, expect, it } from 'vitest';
import type { HostHandler } from '../ports.ts';
import { realNow } from './clock.ts';
import type { BuiltImage, OrchestratorGitHub } from './needs.ts';
import { SCRATCH } from './product.ts';
import { fenceFetch, Simulation, type Wiring } from './simulation.ts';
import { FakeGitHub } from './testing/fake-github.ts';
import { GitHubDouble, json, routed } from './testing/github-double.ts';

const T0 = Date.parse('2026-12-19T00:00:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const SCAN = `name: vulnerabilities
on:
  schedule:
    - cron: '17 5 * * *'
  workflow_dispatch:
jobs: {}
`;

/**
 * The parts, as doubles: the stand-ins' small fake GitHub for the repositories, their events and the REST its acts
 * call, the worker's double for the App's tokens and the few answers a test names, a world that keeps what is
 * published, and a runner that runs nothing but routes `api.github.com`.
 */
function doubles() {
  let fake: FakeGitHub | undefined;
  let double: GitHubDouble | undefined;
  const published: BuiltImage[] = [];
  const emitted: string[] = [];
  const reviews: unknown[] = [];
  const parts = (wiring: Wiring) => {
    const github = new FakeGitHub();
    fake = github;
    github.init(SCRATCH.factory, { '.github/workflows/vulnerabilities.yml': SCAN, 'README.md': 'factory\n' });
    github.init(SCRATCH.app, {
      'README.md': 'app\n',
      '.github/workflows/build.yml': "on:\n  push:\n    branches: [main]\n    paths: ['README.md', 'Dockerfile']\n",
      Dockerfile: `FROM node:24-alpine@sha256:${'b'.repeat(64)}\n`,
    });
    const tokens = new GitHubDouble(wiring.clock, 'mrogan-software-factory[bot]');
    double = tokens;
    tokens.on('POST', /\/pulls\/\d+\/reviews$/, ({ body }) => {
      reviews.push(body);
      return { id: reviews.length };
    });
    tokens.on('GET', /\/rulesets$/, () => []);
    const handler: HostHandler = async (request) => {
      const path = new URL(request.url).pathname;
      if (/\/installation$|\/access_tokens$|\/reviews$|\/rulesets$/.test(path)) return tokens.handler(request);
      return github.fetch(request);
    };
    const port: OrchestratorGitHub = {
      handler,
      app: () => tokens.app,
      token: (login) => github.token(login),
      emit: (event) => {
        emitted.push(`${wiring.clock.iso()} ${event.name} ${event.repo}`);
        github.emit(event);
      },
      push: (login, repo, clone, refspec) => github.push(login, repo, clone, refspec),
      gitDir: (repo) => github.gitDir(repo),
      onEvent: (listener) => github.onEvent(listener),
      jobToken: () => 'job',
      createRun: (repo, run) => github.createRun(repo, run),
      startRun: (id) => github.startRun(id),
      createJob: () => ({ id: 1 }),
      completeJob: () => {},
      completeRun: (id, conclusion) => github.completeRun(id, conclusion),
      annotate: () => {},
      uploadArtifact: () => {},
      artifact: () => undefined,
      uploadSarif: () => 'upload',
      setCheck: (repo, sha, check) => github.setCheck(repo, sha, check),
      secrets: () => ({}),
      variables: () => ({}),
    };
    return {
      github: port,
      world: {
        handlers: () => new Map(),
        shimDir: () => '/nonexistent',
        publishImage: (image: BuiltImage) => void published.push(image),
      },
      runner: { fetch: routed(new Map([['api.github.com', handler]])), start: () => () => {} },
    };
  };
  return {
    parts,
    published,
    emitted,
    reviews,
    fake: () => fake as FakeGitHub,
    double: () => double as GitHubDouble,
  };
}

describe('the simulation', () => {
  let simulation: Simulation | undefined;
  const realFetch = globalThis.fetch;
  afterEach(async () => {
    await simulation?.stop();
    simulation = undefined;
    globalThis.fetch = realFetch;
  });

  it('joins the parts on one clock: the worker at its poll, the schedule at its time, nothing slept', async () => {
    const d = doubles();
    const started = realNow();
    simulation = await Simulation.start({ parts: d.parts, start: T0, stateKeys: new Map(), pinWatchOnly: '*' });
    const s = simulation;
    expect(Date.now()).toBe(T0);
    expect(s.worker.watching).toContain(`pins in ${SCRATCH.factory}`);

    const result = await s.run(() => d.emitted.length > 0, 24 * HOUR);
    expect(result.reached).toBe(true);
    expect(d.emitted).toEqual([`2026-12-19T05:17:00.000Z schedule ${SCRATCH.factory}`]);
    // The worker asked for its installation token at its first pass, and its watches ran at every minute since.
    const polls = new Set(d.double().seen.map((seen) => seen.at));
    expect(polls.has(T0)).toBe(true);
    expect(polls.has(T0 + 5 * HOUR)).toBe(true);
    expect([...polls].every((at) => (at - T0) % MINUTE === 0)).toBe(true);
    // Five virtual hours in well under a minute of the real clock's.
    expect(realNow() - started).toBeLessThan(60_000);
  }, 120_000);

  it('builds an image of each push to main, signed on main, and the worker’s signatures say so', async () => {
    const d = doubles();
    simulation = await Simulation.start({
      parts: d.parts,
      start: T0,
      stateKeys: new Map(),
      buildMs: 10 * MINUTE,
    });
    const s = simulation;
    const head = await d.fake().commit(SCRATCH.app, { 'README.md': 'app, again\n' }, 'feat: a change');
    await s.advance(15 * MINUTE);
    const image = s.build.built.find((b) => b.commit === head);
    expect(image).toMatchObject({
      image: `ghcr.io/${SCRATCH.app}`,
      signedOnMain: true,
      created: '2026-12-19T00:10:00.000Z',
    });
    expect(image?.base).toBe(`node:24-alpine@sha256:${'b'.repeat(64)}`);
    expect(s.build.builtOnMain(image?.image ?? '', image?.digest ?? '')).toBe(true);
    expect(d.published).toContainEqual(image);
  }, 120_000);

  it('takes Martin’s acts through the fake GitHub, and reads the run through it', async () => {
    const d = doubles();
    simulation = await Simulation.start({ parts: d.parts, start: T0, stateKeys: new Map() });
    const s = simulation;
    await s.review(SCRATCH.factory, 7, 'REQUEST_CHANGES', 'not this one');
    expect(d.reviews).toEqual([{ event: 'REQUEST_CHANGES', body: 'not this one' }]);
    await s.acts.comment('martin', SCRATCH.factory, 7, '@dependabot recreate');
    expect(d.fake().comments.at(-1)).toMatchObject({ issue: 7, body: '@dependabot recreate' });
    expect(await s.reader.api(SCRATCH.factory, 'pulls?state=all')).toEqual([]);
    expect(s.reader.now()).toBe(T0);
    await expect(s.setLevel('guarded')).rejects.toThrow(/needs the store/);
    expect(s.clean()).toBe(true);
  }, 120_000);

  it('fences the global fetch while it runs, and puts it and Date back when it stops', async () => {
    const d = doubles();
    simulation = await Simulation.start({ parts: d.parts, start: T0, stateKeys: new Map() });
    const refused = await fetch('https://registry.npmjs.org/pino');
    expect(refused.status).toBe(599);
    expect(await refused.text()).toMatch(/registry\.npmjs\.org/);
    await simulation.stop();
    simulation = undefined;
    expect(globalThis.fetch).toBe(realFetch);
    expect(Math.abs(Date.now() - realNow())).toBeLessThan(1000);
  }, 120_000);

  it('passes 127.0.0.1 through the fence as it is', async () => {
    const seen: string[] = [];
    const put = fenceFetch(async (input) => {
      seen.push(String(input));
      return json({});
    });
    try {
      await fetch('https://api.github.com/x');
      await fetch('http://127.0.0.1:9/').catch(() => undefined);
      expect(seen).toEqual(['https://api.github.com/x']);
    } finally {
      put();
    }
  });
});

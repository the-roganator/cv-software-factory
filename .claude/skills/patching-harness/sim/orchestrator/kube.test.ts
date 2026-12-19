import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Prometheus } from '../../../../../apps/factory/src/clients/prometheus.ts';
import { runningContainers } from '../../../../../apps/factory/src/patching/running.ts';
import { figuresAt, hashesOf, readRollout, routesWorse } from '../../../../../apps/factory/src/release/read.ts';
import { namedReleases, observe } from '../../../../../apps/factory/src/release/rollout.ts';
import { client } from '../../../../../apps/factory/src/runners/kube.ts';
import { VirtualClock } from './clock.ts';
import { Cluster, type PinItem } from './cluster.ts';
import { SimKube, WEBSITE } from './kube.ts';
import { EventLoop } from './loop.ts';
import { PROMETHEUS_URL, SimPrometheus } from './prometheus.ts';
import { FakeGitHub } from './testing/fake-github.ts';

const FACTORY = 'the-roganator/cv-software-factory-scratch';
const APP = 'the-roganator/cv-worlds-worst-website-scratch';
const MINUTE = 60_000;
const digest = (c: string) => `sha256:${c.repeat(64)}`;

const fromJson = (dir: string): PinItem[] => JSON.parse(readFileSync(join(dir, 'pins.json'), 'utf8'));
const factoryPins: PinItem[] = [
  {
    kind: 'third-party',
    name: 'p',
    file: 'deploy/base/postgres/statefulset.yaml',
    image: `postgres:18@${digest('a')}`,
  },
  { kind: 'third-party', name: 'n', file: 'deploy/base/cache/deployment.yaml', image: 'redis:8' },
];
const appPins = (image: string): PinItem[] => [
  { kind: 'ours', name: 'w', file: 'deploy/overlays/local/image/kustomization.yaml', image: `ghcr.io/${APP}@${image}` },
];
const ROLLOUT = `apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: website
spec:
  strategy:
    canary:
      steps:
        - setWeight: 25
        - pause: {duration: 3m}
        - analysis: {templates: [{templateName: website-step}]}
        - setWeight: 50
        - pause: {duration: 3m}
`;

describe("the simulation's Kubernetes API, as the factory's readers ask it", () => {
  let github: FakeGitHub;
  afterEach(() => github?.dispose());

  async function setUp() {
    github = new FakeGitHub();
    const clock = new VirtualClock('2026-12-19T00:00:00Z');
    const loop = new EventLoop(clock);
    github.init(FACTORY, { 'pins.json': JSON.stringify(factoryPins) });
    github.init(APP, { 'pins.json': JSON.stringify(appPins(digest('c'))), 'deploy/rollout.yaml': ROLLOUT });
    const cluster = new Cluster({ github, loop, repos: { factory: FACTORY, app: APP }, read: fromJson });
    await cluster.start();
    const sim = new SimKube({ cluster, clock, app: APP });
    return { loop, clock, cluster, sim, kube: client(sim.send) };
  }

  it("lists the pods the sense compares, cluster-wide and in a namespace, each image's digest as the runtime's", async () => {
    const { kube } = await setUp();
    const all = await runningContainers(kube);
    // A pin by tag alone has no digest the simulation knows, so the sense sees no container of it, as no runtime it
    // could not read.
    expect(all).toEqual([
      expect.objectContaining({ namespace: 'postgres', image: `postgres:18@${digest('a')}`, digest: digest('a') }),
      expect.objectContaining({ namespace: 'website', image: `ghcr.io/${APP}@${digest('c')}`, digest: digest('c') }),
    ]);
    expect(await runningContainers(kube, ['website'])).toHaveLength(1);
  });

  it('answers nothing else, and refuses every write', async () => {
    const { kube } = await setUp();
    expect(await kube.text('/api/v1/namespaces/website/secrets')).toBeUndefined();
    await expect(kube.create('/apis/batch/v1/namespaces/runners/jobs', {})).rejects.toThrow(/403.*read only/);
    await expect(kube.patch('/apis/argoproj.io/v1alpha1/namespaces/website/rollouts/website', {})).rejects.toThrow(
      /read only/,
    );
  });

  it('gives the Rollout as the line reads it, with no release before the app moves', async () => {
    const { kube } = await setUp();
    const read = await readRollout(kube, WEBSITE);
    expect(read?.runs).toEqual([]);
    const seen = observe(read?.rollout as never, []);
    expect(seen).toMatchObject({ revision: '1', digest: digest('c'), aborted: false, stepIndex: 5 });
    expect(seen.current).toBe(seen.stable);
    expect(seen.plan).toEqual([
      { weight: 25, pauseSeconds: 180, analysis: true },
      { weight: 50, pauseSeconds: 180, analysis: false },
    ]);
    expect(await readRollout(kube, { namespace: 'website', name: 'another' })).toBeUndefined();
  });

  it("walks a release of the app's new image: its canary at its first weight, then promoted, with its runs", async () => {
    const { loop, kube } = await setUp();
    const before = observe((await readRollout(kube, WEBSITE))?.rollout as never, []);
    await github.commit(APP, { 'pins.json': JSON.stringify(appPins(digest('e'))) }, 'chore(deploy): run e');
    await loop.advance(5 * MINUTE);
    const walking = await readRollout(kube, WEBSITE);
    const during = observe(walking?.rollout as never, walking?.runs ?? []);
    expect(during).toMatchObject({ revision: '2', digest: digest('e'), stable: before.current, admitted: true });
    expect(during.current).not.toBe(before.current);
    expect(walking?.runs.map((r) => r.status.phase)).toEqual(['Running']);
    expect(walking?.runs[0] && hashesOf(walking.runs[0])).toEqual({ stable: before.current, canary: during.current });
    expect(namedReleases(during, new Map()).current).toBe(`${during.current}-2`);

    await loop.advance(10 * MINUTE);
    const done = await readRollout(kube, WEBSITE);
    const after = observe(done?.rollout as never, done?.runs ?? []);
    expect(after).toMatchObject({ current: during.current, stable: during.current, revision: '2', stepIndex: 5 });
    // The background run and the step's analysis, each Successful.
    expect(done?.runs.map((r) => [r.metadata.labels['rollout-type'], r.status.phase])).toEqual([
      ['Background', 'Successful'],
      ['Step', 'Successful'],
    ]);
  });

  it('says a release the cluster aborted is aborted, its background run Failed on its errors', async () => {
    const { loop, kube, cluster } = await setUp();
    cluster.canary('aborts');
    await github.commit(APP, { 'pins.json': JSON.stringify(appPins(digest('f'))) }, 'chore(deploy): run f');
    await loop.advance(5 * MINUTE);
    await readRollout(kube, WEBSITE);
    await loop.advance(10 * MINUTE);
    const read = await readRollout(kube, WEBSITE);
    const seen = observe(read?.rollout as never, read?.runs ?? []);
    expect(seen.aborted).toBe(true);
    expect(seen.abortedAt).toMatch(/^2026-12-19T00:1\d:\d\dZ$/);
    expect(read?.runs[0]?.status).toMatchObject({ phase: 'Failed' });
    expect(read?.runs[0]?.status.metricResults.find((m) => m.name === 'errors')?.phase).toBe('Failed');
  });
});

describe("the simulation's Prometheus, as the line's release read asks it", () => {
  const at = new Date('2026-12-19T01:00:00Z');

  it("answers each version's figures healthy by default", async () => {
    const prometheus = new SimPrometheus();
    const figures = await figuresAt(
      new Prometheus(PROMETHEUS_URL, prometheus.fetch),
      { stable: 'aaa1', canary: 'bbb2' },
      at,
    );
    expect(figures.canary).toEqual({ requests: 600, errorRate: 0, p99Ms: 80, journeys: null });
    expect(figures.baseline).toEqual(figures.canary);
    expect(prometheus.unknown).toEqual([]);
  });

  it('answers a version a scenario made unhealthy as it says, and each route for a rollback', async () => {
    const prometheus = new SimPrometheus();
    prometheus.set({ errorShare: 0.2, latencySeconds: 1.5 }, 'bbb2');
    const client = new Prometheus(PROMETHEUS_URL, prometheus.fetch);
    const figures = await figuresAt(client, { stable: 'aaa1', canary: 'bbb2' }, at);
    expect(figures.canary).toMatchObject({ errorRate: 0.2, p99Ms: 1500 });
    expect(figures.baseline).toMatchObject({ errorRate: 0, p99Ms: 80 });
    const from = new Date(at.getTime() - 600_000);
    const worse = await routesWorse(client, 'errors', { stable: 'aaa1', canary: 'bbb2' }, from, at);
    expect(worse).toEqual({
      unit: '%',
      worse: [
        { route: '/', canary: 20, baseline: 0 },
        { route: '/search', canary: 20, baseline: 0 },
      ],
    });
    const series = await client.range('sum(increase(x_count{a="b"}[5m]))', new Date(at.getTime() - 600_000), at, 60);
    expect(series?.values).toHaveLength(11);
  });

  it('answers a query of a shape it does not know with nothing, and says so', async () => {
    const prometheus = new SimPrometheus();
    const client = new Prometheus(PROMETHEUS_URL, prometheus.fetch);
    expect(await client.instant('up{job="website"} == 0', at)).toEqual([]);
    expect(prometheus.unknown).toEqual(['up{job="website"} == 0']);
  });
});

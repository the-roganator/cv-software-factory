import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WORK } from '../../bin/paths.ts';
import { VirtualClock } from './clock.ts';
import { Cluster, inventoryReader, type PinItem } from './cluster.ts';
import { EventLoop } from './loop.ts';
import { FakeGitHub } from './testing/fake-github.ts';

const FACTORY = 'the-roganator/cv-software-factory-scratch';
const APP = 'the-roganator/cv-worlds-worst-website-scratch';
const MINUTE = 60_000;
const digest = (c: string) => `sha256:${c.repeat(64)}`;

/** A scenario's own reader: the pins a checkout's `pins.json` lists. */
const fromJson = (dir: string): PinItem[] => JSON.parse(readFileSync(join(dir, 'pins.json'), 'utf8'));

const factoryPins = (postgres: string, prometheus: string): PinItem[] => [
  {
    kind: 'ours',
    name: 'f',
    file: 'deploy/overlays/local/factory-image/kustomization.yaml',
    image: `ghcr.io/${FACTORY}/factory@${digest('1')}`,
  },
  { kind: 'third-party', name: 'p', file: 'deploy/base/postgres/statefulset.yaml', image: `postgres:18@${postgres}` },
  {
    kind: 'chart',
    name: 'prometheus',
    file: 'deploy/base/telemetry/prometheus.yaml',
    chart: { chart: 'prometheus', version: prometheus, namespace: 'telemetry' },
    pins: [{ digest: digest('9') }],
  },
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
        - pause: {duration: 30s}
`;

describe('the cluster', () => {
  let github: FakeGitHub;
  afterEach(() => github?.dispose());

  async function setUp() {
    github = new FakeGitHub();
    const loop = new EventLoop(new VirtualClock('2026-12-19T00:00:00Z'));
    const f0 = github.init(FACTORY, { 'pins.json': JSON.stringify(factoryPins(digest('a'), '29.35.0')) });
    const a0 = github.init(APP, { 'pins.json': JSON.stringify(appPins(digest('c'))), 'deploy/rollout.yaml': ROLLOUT });
    const cluster = new Cluster({ github, loop, repos: { factory: FACTORY, app: APP }, read: fromJson });
    await cluster.start();
    return { loop, cluster, f0, a0 };
  }

  it("runs both mains as they are when it starts, every pin's image in a ready pod", async () => {
    const { cluster, f0, a0 } = await setUp();
    const view = cluster.view();
    expect(view.apps.get('root')).toMatchObject({ sync: 'Synced', health: 'Healthy', revision: f0 });
    expect(view.apps.get('prometheus')?.charts.get('prometheus')).toBe('29.35.0');
    expect(view.apps.get('website')).toMatchObject({ sync: 'Synced', health: 'Healthy', revision: a0 });
    expect(view.pods.map((p) => [p.name, p.ready])).toEqual([
      ['factory/factory-sim', true],
      ['postgres/postgres-sim', true],
      ['telemetry/prometheus-0-sim', true],
      ['website/cv-worlds-worst-website-scratch-sim', true],
    ]);
    expect(view.pods.find((p) => p.name.startsWith('postgres/'))?.images).toEqual([`postgres:18@${digest('a')}`]);
    expect(cluster.rollout('website', 'website')).toMatchObject({
      spec: { strategy: { canary: { steps: [{ setWeight: 25 }, { pause: { duration: '30s' } }] } } },
      status: { phase: 'Healthy', currentStepIndex: 2 },
    });
  });

  it('deploys a push to main once Argo CD has synced it, and not before', async () => {
    const { loop, cluster, f0 } = await setUp();
    const f1 = await github.commit(
      FACTORY,
      { 'pins.json': JSON.stringify(factoryPins(digest('b'), '29.47.2')) },
      'chore(pin): x',
    );
    await loop.advance(MINUTE);
    expect(cluster.view().apps.get('root')).toMatchObject({ sync: 'OutOfSync', revision: f0 });
    await loop.advance(4 * MINUTE);
    const view = cluster.view();
    expect(view.apps.get('root')).toMatchObject({ sync: 'Synced', health: 'Healthy', revision: f1 });
    expect(view.apps.get('prometheus')?.charts.get('prometheus')).toBe('29.47.2');
    expect(view.pods.some((p) => p.ready && p.images.some((i) => i.includes(digest('b'))))).toBe(true);
    expect(cluster.deployedAt(FACTORY)).toBe(f1);
  });

  it('syncs the newest of two pushes, never the older after it', async () => {
    const { loop, cluster } = await setUp();
    await github.commit(FACTORY, { 'pins.json': JSON.stringify(factoryPins(digest('b'), '1')) }, 'one');
    await loop.advance(MINUTE);
    const f2 = await github.commit(FACTORY, { 'pins.json': JSON.stringify(factoryPins(digest('d'), '2')) }, 'two');
    await loop.advance(10 * MINUTE);
    expect(cluster.deployedAt(FACTORY)).toBe(f2);
    expect(cluster.view().apps.get('prometheus')?.charts.get('prometheus')).toBe('2');
  });

  it("walks the website's canary when its image changes, and completes it a virtual while later", async () => {
    const { loop, cluster } = await setUp();
    const before = cluster.rollout('website', 'website')?.status.stableRS;
    await github.commit(APP, { 'pins.json': JSON.stringify(appPins(digest('e'))) }, 'chore(deploy): run e');
    await loop.advance(5 * MINUTE);
    expect(cluster.rollout('website', 'website')?.status).toMatchObject({
      phase: 'Progressing',
      stableRS: before,
      currentStepIndex: 0,
    });
    expect(cluster.view().apps.get('website')?.health).toBe('Progressing');
    await loop.advance(6 * MINUTE);
    const done = cluster.rollout('website', 'website')?.status;
    expect(done).toMatchObject({ phase: 'Healthy', currentStepIndex: 2 });
    expect(done?.stableRS).toBe(done?.currentPodHash);
    expect(done?.stableRS).not.toBe(before);
  });

  it('leaves the canary alone for a push that changes no image of the app, and aborts one a scenario fails', async () => {
    const { loop, cluster } = await setUp();
    await github.commit(APP, { 'README.md': 'x' }, 'docs: x');
    await loop.advance(5 * MINUTE);
    expect(cluster.rollout('website', 'website')?.status.phase).toBe('Healthy');
    cluster.canary('aborts');
    await github.commit(APP, { 'pins.json': JSON.stringify(appPins(digest('f'))) }, 'chore(deploy): run f');
    await loop.advance(30 * MINUTE);
    expect(cluster.rollout('website', 'website')?.status.phase).toBe('Degraded');
    expect(cluster.view().apps.get('website')?.health).toBe('Degraded');
  });

  it('makes the pods a scenario names unhealthy, and their Application Degraded', async () => {
    const { cluster } = await setUp();
    cluster.unhealthy(digest('9'));
    const view = cluster.view();
    expect(view.pods.find((p) => p.name === 'telemetry/prometheus-0-sim')).toMatchObject({
      ready: false,
      waiting: ['CrashLoopBackOff'],
    });
    expect(view.apps.get('prometheus')?.health).toBe('Degraded');
    cluster.healthy();
    expect(cluster.view().apps.get('prometheus')?.health).toBe('Healthy');
  });

  it('keeps what ran when a revision cannot be read, and says root is Degraded', async () => {
    const { loop, cluster } = await setUp();
    await github.commit(FACTORY, { 'pins.json': 'not json' }, 'broken');
    await loop.advance(10 * MINUTE);
    expect(cluster.view().apps.get('root')?.health).toBe('Degraded');
    expect(cluster.view().pods.some((p) => p.images.some((i) => i.includes(digest('a'))))).toBe(true);
  });
});

describe("the product's inventory as the cluster's reader", () => {
  it.skipIf(!existsSync(join(WORK, 'app', '.git')))("reads the app's baseline: its image of ours", async () => {
    const read = await inventoryReader();
    const items = await read(join(WORK, 'app'));
    expect(items.filter((i) => i.kind === 'ours').map((i) => i.image)).toEqual([
      expect.stringMatching(/^ghcr\.io\/the-roganator\/cv-worlds-worst-website-scratch@sha256:[0-9a-f]{64}$/),
    ]);
  });
});

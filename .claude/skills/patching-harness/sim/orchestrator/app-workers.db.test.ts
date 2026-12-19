/**
 * The app's workers in the loop, on a store of their own: an app's move from the scan's moves to the line's pull
 * request in the merge queue, with no model, each worker the product's own, and the clock the simulation's.
 *
 * Against a real Postgres, which the unit project does not start: these tests run where the store's global setup
 * provides one (`inject('databaseUrl')`), and are skipped elsewhere.
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import type { Moves, ReadMove } from '../../../../../apps/factory/src/github/scanning.ts';
import type { ReadArgs, ReadName, ReadResult } from '../../../../../apps/factory/src/github/server.ts';
import { FakeGitHub } from '../../../../../apps/factory/test/line/fakes.ts';
import { APP, appMoves, appPulls, FACTORY, factoryMoves } from '../../../../../apps/factory/test/patching/fixtures.ts';
import { type NewEvent, VERSIONS } from '../../../../../packages/events/src/index.ts';
import { startLine } from '../../../../../packages/store/test/line.ts';
import { createDatabase, type Database } from '../../../../../packages/store/test/postgres.ts';
import { DEFAULT_CONTROLS } from '../../../../../policy/line.ts';
import { type AppProduct, type AppWorkers, loadAppProduct, startAppWorkers } from './app-workers.ts';
import { fakeDate, VirtualClock } from './clock.ts';
import { Cluster, type PinItem } from './cluster.ts';
import { pino } from './deps.ts';
import { SimKube } from './kube.ts';
import { SimSteps } from './line.ts';
import { Logs } from './logs.ts';
import { EventLoop } from './loop.ts';
import { SimPrometheus } from './prometheus.ts';
import { FakeGitHub as GitRepositories } from './testing/fake-github.ts';

const url = inject('databaseUrl');
const MINUTE = 60_000;

const zero = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
/** The scan's move of a lockfile's package in the app, for the line: left-pad's fix of a High. */
const LEFT_PAD: ReadMove = {
  index: 1,
  repository: APP,
  name: 'a package in `pnpm-lock.yaml`',
  pins: [{ file: 'pnpm-lock.yaml', line: 0 }],
  from: '',
  to: '',
  major: false,
  clears: { ...zero, HIGH: 1 },
  leaves: zero,
  newToday: 0,
  lane: 'line',
  lockfile: true,
  days: 3,
  withheld: { package: 'left-pad', from: '1.2.3', to: 'version 1.2.4', pins: [{ file: 'pnpm-lock.yaml', line: 812 }] },
  findings: [
    {
      advisory: 'CVE-2026-1001',
      severity: 'HIGH',
      type: 'pnpm',
      package: 'left-pad',
      installed: '1.2.3',
      file: 'pnpm-lock.yaml',
      line: 812,
      fixed: '1.2.4',
      fix: 'version 1.2.4',
      firstSeen: '2026-11-10T04:59:00Z',
    },
  ],
};
const PINS = [
  'diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml',
  '--- a/pnpm-lock.yaml',
  '+++ b/pnpm-lock.yaml',
  '@@ -1,1 +1,1 @@',
  '-  left-pad@1.2.3:',
  '+  left-pad@1.2.4:',
  '',
].join('\n');

/** The GitHub worker's door, as the line and the sense reach it: the line tests' fake, with the sense's reads. */
class Door extends FakeGitHub {
  appMoves: Moves = { ...appMoves(), moves: [LEFT_PAD] };
  override async read<K extends ReadName>(read: K, repo: string, args: ReadArgs[K]): Promise<ReadResult<K>> {
    if (read === 'moves') return (repo === FACTORY ? factoryMoves() : this.appMoves) as never;
    if (read === 'pulls') return (repo === FACTORY ? { repository: FACTORY, pulls: [] } : appPulls()) as never;
    return super.read(read, repo, args);
  }
}

const control = (autonomy: 'supervised' | 'guarded' | 'lights-out'): NewEvent =>
  ({
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    work_item: null,
    type: 'controls.changed',
    version: VERSIONS['controls.changed'],
    actor: 'martin',
    summary: 'The simulation sets the level',
    payload: { ...DEFAULT_CONTROLS, autonomy, change: { control: 'autonomy', before: 'supervised', after: autonomy } },
    artifacts: [],
  }) as NewEvent;

describe.skipIf(!url)("the app's workers in the loop", () => {
  let database: Database;
  let product: AppProduct;
  let restore: () => void;
  let workers: AppWorkers | undefined;

  beforeEach(async () => {
    database = await createDatabase(url, 'sim_app', inject('databaseTemplate'));
    product = await loadAppProduct(APP);
    await startLine(database.admin);
  });
  afterEach(async () => {
    await workers?.stop();
    workers = undefined;
    restore?.();
    await database?.end();
  });

  it('takes the scan’s move to a pull request of the line’s in the merge queue, nobody touching it', async () => {
    const { EventWriter, DiskArtifacts } = product.store;
    await new EventWriter(database.admin, {
      kind: 'real',
      artifacts: new DiskArtifacts(mkdtempSync(join(tmpdir(), 'sim-'))),
    }).append([control('lights-out')]);

    const clock = new VirtualClock(Date.now());
    restore = fakeDate(clock);
    const loop = new EventLoop(clock);
    const logs = new Logs();
    const door = new Door();
    const prepared: string[] = [];
    const steps = new SimSteps({
      root: product.root,
      scratch: mkdtempSync(join(tmpdir(), 'sim-steps-')),
      jobName: product.jobs.jobName,
      log: logs.logger('runners'),
      // The prepare pod's pin step, as it prints the pins it wrote.
      run: async (_command, _args, { env }) => {
        prepared.push(JSON.parse(env.RUNNER_STEP ?? '{}').move?.name);
        return { code: 0, stdout: JSON.stringify({ msg: 'the pins', pins: PINS }), stderr: '' };
      },
    });
    workers = startAppWorkers({
      product,
      loop,
      logs,
      store: database,
      repositories: [FACTORY, APP],
      app: APP,
      door,
      steps,
      running: async () => [],
    });

    // The sense sends, triage opens the ticket, and the line plans the move and opens its pull request.
    const opened = await loop.run(() => door.pulls.size > 0, 30 * MINUTE);
    expect(opened.reached, JSON.stringify(logs.errors().map((l) => l.msg))).toBe(true);
    expect(prepared).toEqual(['left-pad']);
    const [ticket] = await database.owner<{ payload: { title: string } }[]>`
      select payload from events where type = 'ticket.opened'`;
    expect(ticket?.payload.title).toMatch(/left-pad/);
    expect(door.acts.map((a) => a.action)).toContain('openPullRequest');

    // Its required check passes on its head, as CI's would: the reviewer and describer answer, and it is queued.
    door.pass(12);
    const queued = await loop.run(() => door.queued.has(12), 30 * MINUTE);
    expect(queued.reached, JSON.stringify(logs.errors().map((l) => l.msg))).toBe(true);
    const types = await database.owner<{ type: string }[]>`select distinct type from events`;
    expect(types.map((t) => t.type)).toEqual(
      expect.arrayContaining(['spec.written', 'review.submitted', 'work-item.summarised']),
    );
    // The pins are the pin step's, as it printed them, and the pull request's title the line's own for the move.
    expect(door.acts.find((a) => a.action === 'applyPatch')?.args.pins).toBe(PINS);
    expect(door.acts.find((a) => a.action === 'openPullRequest')?.args.title).toMatch(/left-pad/);
    // No model was called, and no worker logged an error.
    expect(await database.owner`select 1 from model_calls`).toHaveLength(0);
    expect(logs.errors()).toEqual([]);
    // Each pass ran at the product's own times, on the simulation's clock.
    expect(loop.ran.some((r) => r.name === 'the line')).toBe(true);
    expect(clock.now()).toBeGreaterThan(Date.now() - 1);
  });

  it('releases the merged move through the cluster’s canary, and verifies it by the next scan, nobody touching it', async () => {
    const { EventWriter, DiskArtifacts } = product.store;
    await new EventWriter(database.admin, {
      kind: 'real',
      artifacts: new DiskArtifacts(mkdtempSync(join(tmpdir(), 'sim-'))),
    }).append([control('lights-out')]);
    const clock = new VirtualClock(Date.now());
    restore = fakeDate(clock);
    const loop = new EventLoop(clock);
    const logs = new Logs();
    const door = new Door();

    // The cluster, deploying the app's pins from a repository of its own: its image of ours, by digest.
    const digest = (c: string) => `sha256:${c.repeat(64)}`;
    const image = (d: string) => `ghcr.io/${APP}@${d}`;
    const pins = (d: string): string =>
      JSON.stringify([
        { kind: 'ours', name: 'w', file: 'deploy/overlays/local/image/kustomization.yaml', image: image(d) },
      ]);
    const repos = new GitRepositories();
    repos.init(FACTORY, { 'pins.json': '[]' });
    // The app's Rollout, as the local overlay steps it: a weight, a pause and an analysis, twice.
    const rollout = [
      'apiVersion: argoproj.io/v1alpha1',
      'kind: Rollout',
      'metadata: {name: website}',
      'spec:',
      '  strategy:',
      '    canary:',
      '      steps:',
      ...['25', '50'].flatMap((w) => [
        `        - setWeight: ${w}`,
        '        - pause: {duration: 3m}',
        '        - analysis: {templates: [{templateName: website-step}]}',
      ]),
      '',
    ].join('\n');
    repos.init(APP, { 'pins.json': pins(digest('1')), 'deploy/rollout.yaml': rollout });
    const cluster = new Cluster({
      github: repos,
      loop,
      repos: { factory: FACTORY, app: APP },
      read: (dir) => JSON.parse(readFileSync(join(dir, 'pins.json'), 'utf8')) as PinItem[],
    });
    await cluster.start();
    const prometheus = new SimPrometheus();
    const kube = new SimKube({ cluster, clock, app: APP });

    // The app's main as GitHub has it: the commit the running image was built from, then the move's merge.
    const [running, merge] = ['b'.repeat(40), 'c'.repeat(40)];
    door.history = [running, merge];
    door.revisions.set(digest('1'), running);
    door.revisions.set(digest('2'), merge);

    workers = startAppWorkers({
      product,
      loop,
      logs,
      store: database,
      repositories: [FACTORY, APP],
      app: APP,
      door,
      steps: new SimSteps({
        root: product.root,
        scratch: mkdtempSync(join(tmpdir(), 'sim-steps-')),
        jobName: product.jobs.jobName,
        log: logs.logger('runners'),
        run: async () => ({ code: 0, stdout: JSON.stringify({ msg: 'the pins', pins: PINS }), stderr: '' }),
      }),
      cluster: { kube, prometheus },
    });
    const errors = () => JSON.stringify(logs.errors().map((l) => l.msg));
    expect((await loop.run(() => door.pulls.size > 0, 30 * MINUTE)).reached, errors()).toBe(true);
    door.pass(12);
    expect((await loop.run(() => door.queued.has(12), 30 * MINUTE)).reached, errors()).toBe(true);

    // The merge queue merges it.
    door.merge(12);
    // The next scan of main reads the image built from the merge, and no longer lists the move.
    const scanned = appMoves();
    door.appMoves = {
      ...scanned,
      run: { ...scanned.run, headSha: merge },
      file: scanned.file && {
        ...scanned.file,
        scanned: scanned.file.scanned.map((each) => ({ ...each, digests: [digest('2')] })),
      },
      moves: [],
    };
    const types = async () =>
      (await database.owner<{ type: string }[]>`select type from events order by seq`).map((t) => t.type);
    expect((await loop.run(async () => (await types()).includes('pull-request.merged'), 30 * MINUTE)).reached).toBe(
      true,
    );

    // Its deploy: the app's image built from the merge, pinned on main, and the canary walked.
    await repos.commit(APP, { 'pins.json': pins(digest('2')) }, `chore(deploy): run ${merge.slice(0, 7)}`);
    const verified = await loop.run(async () => (await types()).includes('verification.finished'), 60 * MINUTE);
    expect(verified.reached, `${errors()} ${(await types()).join(', ')}`).toBe(true);
    expect(await types()).toEqual(expect.arrayContaining(['release.started', 'canary.stepped', 'release.promoted']));
    const [finished] = await database.owner<{ payload: { outcome: string; evidence: unknown } }[]>`
      select payload from events where type = 'verification.finished'`;
    expect(finished?.payload).toMatchObject({
      outcome: 'cleared',
      evidence: { kind: 'scan', commit: merge, before: { high: 1 }, after: { high: 0 } },
    });
    // Verified, the work item ends, and its issue closes as completed.
    await loop.advance(5 * MINUTE);
    expect((await database.owner<{ stage: string }[]>`select stage from line`).map((r) => r.stage)).toEqual(['ended']);
    expect(door.acts.map((a) => a.action)).toContain('closeIssue');
    expect(logs.errors()).toEqual([]);
    expect(prometheus.unknown).toEqual([]);
    repos.dispose();
  });

  it('reads no pod and watches no release without a cluster, and logs no error for it', async () => {
    const clock = new VirtualClock(Date.now());
    restore = fakeDate(clock);
    const loop = new EventLoop(clock);
    const logs = new Logs();
    const door = new Door();
    door.appMoves = { ...appMoves(), moves: [] };
    workers = startAppWorkers({
      product,
      loop,
      logs,
      store: database,
      repositories: [FACTORY, APP],
      app: APP,
      door,
      steps: new SimSteps({
        root: product.root,
        scratch: tmpdir(),
        jobName: product.jobs.jobName,
        log: pino({ level: 'silent' }),
      }),
    });
    await loop.advance(2 * 60 * MINUTE);
    // The sense read as it started, and an hour on.
    expect(loop.ran.filter((r) => r.name === 'the dependency sense').length).toBeGreaterThanOrEqual(2);
    expect(logs.errors()).toEqual([]);
    expect(await database.owner`select 1 from inbox`).toHaveLength(0);
  });
});

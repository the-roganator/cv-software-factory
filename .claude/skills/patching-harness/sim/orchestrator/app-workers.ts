/**
 * The app's side of patching, in the simulation's own process: the dependency sense, triage and the line, each the
 * product's own, built as its command builds it (`commands/patching.ts`, `commands/triage.ts`, `commands/line.ts`)
 * from what the simulation hands their constructors, and run by the event loop at the product's own times.
 *
 * A move of the app's goes: the scan's moves, read by the sense through the GitHub worker's reads, sent to triage's
 * inbox; triage opens a ticket; the line takes it, the planner writes the spec, the pin step writes the pins (`line.ts`,
 * the runner's own `runner prepare` as a process), the line opens the pull request and queues it through the worker's
 * door, and once the deploy's release is promoted, Verify asks the scan's moves again.
 *
 * - The sense makes a pass as it starts, and then when its own schedule says (`patching/schedule.ts`'s `waitAfter`):
 *   an hour on, or shortly after a refused pass, or five minutes on while a rollout settles.
 * - Triage looks every `IDLE_MS` (`packages/triage`), and at once after a pass of the sense, as the inbox's notice
 *   wakes it: each look takes signals and settles Martin's answers until nothing is left, as its `run` does.
 * - The line makes a pass every `WAKE_MS` (`line/worker.ts`), and at once after triage took a signal, as an append
 *   wakes it. The steps a pass starts carry on after it, as in the cluster; the loop waits for them (`line.idle()`)
 *   before it moves the clock, so a step takes real time and no virtual time.
 *
 * Each runs as its own role in the run's store (`packages/store/test/postgres.ts`'s `Database`), logs to the run's
 * `Logs` under its name, and reads the time from `Date`, which the simulation's clock answers. What is not the
 * product's: triage judges nothing (a dependency's signal calls no model; a visitor's report would, and fails here),
 * and reads no page; the line's steps are `SimSteps`.
 *
 * The store's own clock is real: what Postgres stamps (`clock_timestamp()`: a lease, a signal's `not_before`, the
 * time a work item moved) is the Mac's, while every event's `ts` is the simulation's. Within one run that only matters
 * where the two meet: a signal triage failed is tried again from a virtual time that the store reads as real.
 */
import type { KeyObject } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Prometheus } from '../../../../../apps/factory/src/clients/prometheus.ts';
import type { RunningContainer } from '../../../../../apps/factory/src/patching/running.ts';
import type { RolloutRef } from '../../../../../apps/factory/src/release/rollout-ref.ts';
import type { Kube } from '../../../../../apps/factory/src/runners/kube.ts';
import type { Database } from '../../../../../packages/store/test/postgres.ts';
import type { SimKube } from './kube.ts';
import { WEBSITE } from './kube.ts';
import type { Logs } from './logs.ts';
import type { EventLoop, Scheduled } from './loop.ts';
import { PROMETHEUS_URL, type SimPrometheus } from './prometheus.ts';

type LineModule = typeof import('../../../../../apps/factory/src/line/worker.ts');
type TriageModule = typeof import('../../../../../packages/triage/src/index.ts');
type PatchingWorker = typeof import('../../../../../apps/factory/src/patching/worker.ts');
type Schedule = typeof import('../../../../../apps/factory/src/patching/schedule.ts');
type Running = typeof import('../../../../../apps/factory/src/patching/running.ts');
type Store = typeof import('../../../../../packages/store/src/index.ts');
type Pictures = typeof import('../../../../../apps/factory/src/pictures/index.ts');
type Jobs = typeof import('../../../../../apps/factory/src/runners/jobs.ts');
type KubeModule = typeof import('../../../../../apps/factory/src/runners/kube.ts');
type PrometheusModule = typeof import('../../../../../apps/factory/src/clients/prometheus.ts');

export type Line = InstanceType<LineModule['Line']>;
export type GitHubPort = import('../../../../../apps/factory/src/line/worker.ts').GitHubPort;
export type Steps = import('../../../../../apps/factory/src/line/worker.ts').Steps;
export type Triage = InstanceType<TriageModule['Triage']>;
export type PatchingSense = ReturnType<PatchingWorker['patchingWorker']>['sense'];

/** This worktree's root, whose code runs unless the simulation names another checkout. */
const WORKTREE = resolve(import.meta.dirname, '../../../../..');

/** The product's modules the app's workers are, from one checkout. */
export interface AppProduct {
  root: string;
  line: LineModule;
  triage: TriageModule;
  patching: PatchingWorker;
  schedule: Schedule;
  running: Running;
  store: Store;
  pictures: Pictures;
  jobs: Jobs;
  kube: KubeModule;
  prometheus: PrometheusModule;
}

const load = <T>(root: string, path: string): Promise<T> =>
  import(pathToFileURL(resolve(root, path)).href) as Promise<T>;

/**
 * Loads the app's workers' modules from a checkout. The two repositories' names are the factory's settings, read once
 * as the product first loads (`apps/factory/src/repositories.ts`): the line works in the one `app` names, and a process
 * that loaded the product with another is refused, as the GitHub worker's loader refuses one (`product.ts`).
 */
export async function loadAppProduct(app: string, root = WORKTREE): Promise<AppProduct> {
  const [line, triage, patching, schedule, running, store, pictures, jobs, kube, prometheus] = await Promise.all([
    load<LineModule>(root, 'apps/factory/src/line/worker.ts'),
    load<TriageModule>(root, 'packages/triage/src/index.ts'),
    load<PatchingWorker>(root, 'apps/factory/src/patching/worker.ts'),
    load<Schedule>(root, 'apps/factory/src/patching/schedule.ts'),
    load<Running>(root, 'apps/factory/src/patching/running.ts'),
    load<Store>(root, 'packages/store/src/index.ts'),
    load<Pictures>(root, 'apps/factory/src/pictures/index.ts'),
    load<Jobs>(root, 'apps/factory/src/runners/jobs.ts'),
    load<KubeModule>(root, 'apps/factory/src/runners/kube.ts'),
    load<PrometheusModule>(root, 'apps/factory/src/clients/prometheus.ts'),
  ]);
  if (line.APP_REPOSITORY !== app)
    throw new Error(
      `This process loaded the line with the app's repository ${line.APP_REPOSITORY}, not ${app}: run the ` +
        'simulation in a process of its own, with the names set before anything of the product loads.',
    );
  if (typeof patching.patchingWorker !== 'function' || typeof line.linePasses !== 'function')
    throw new Error(`${root} has no patchingWorker or linePasses: its app workers cannot be run here.`);
  return { root, line, triage, patching, schedule, running, store, pictures, jobs, kube, prometheus };
}

export interface AppWorkersOptions {
  product: AppProduct;
  loop: EventLoop;
  logs: Logs;
  /** The run's store: each worker connects as its own role. */
  store: Database;
  /** Both repositories, as the sense reads them, the factory's first. */
  repositories: readonly string[];
  /** The app's repository, which the line works in. */
  app: string;
  /**
   * The GitHub worker's door, as the line reaches it, and through which the sense reads the moves and the pull requests
   * that carry them (`github/worker-client.ts`'s `GitHubWorker` at the in-process worker's door, as a rule).
   */
  door: GitHubPort;
  steps: Steps;
  /** What the cluster's pods run, for the sense to compare with the scan's list; by default, read from `kube`. */
  running?: (() => Promise<RunningContainer[]>) | undefined;
  /**
   * The simulation's cluster and its Prometheus: with them, the sense compares what the cluster's pods run, and the line
   * watches the app's Rollout (`kube.ts`, `WEBSITE`) and reads each version's figures (`prometheus.ts`), so a merged
   * move is released and verified. They are given to the product's own clients, as `send` and `fetch`.
   */
  cluster?: { kube: SimKube; prometheus: SimPrometheus } | undefined;
  /**
   * The cluster's Kubernetes API (`runners/kube.ts`'s `client`, sending to the cluster stand-in): the pods, and with
   * `rollout` and `prometheus` the app's Rollout and its runs, for the line's watch of its releases. With none, the
   * sense sees no pods, and the line watches no release, so nothing it merges is verified.
   */
  kube?: Kube | null | undefined;
  rollout?: RolloutRef | null | undefined;
  prometheus?: Prometheus | null | undefined;
  /** The GitHub worker's public key, which the review gate's refusals are signed with; none, the line records none. */
  refusalKey?: KeyObject | null | undefined;
}

/** The app's workers, running in the loop. */
export interface AppWorkers {
  line: Line;
  triage: Triage;
  sense: PatchingSense;
  /** Brings each worker's next pass forward to now, as a restart of their pods would. */
  wake(): void;
  /** Takes every pass out of the loop, and stops the line's steps in hand. */
  stop(): Promise<void>;
}

/** How many signals one look of triage takes at most before the loop moves on; the rest are taken at the next. */
const MOST_TURNS = 200;

export function startAppWorkers(o: AppWorkersOptions): AppWorkers {
  const { product, loop, logs, store } = o;
  const { EventWriter, DiskArtifacts } = product.store;
  const scheduled = new Set<Scheduled>();
  const keep = (entry: Scheduled) => {
    scheduled.add(entry);
    return entry;
  };

  // The dependency sense, as `factory patching` builds it, as its own role.
  const senseLog = logs.logger('patching');
  const kube = o.kube ?? (o.cluster ? product.kube.client(o.cluster.kube.send) : null);
  const rollout = o.rollout ?? (o.cluster ? WEBSITE : null);
  const prometheus =
    o.prometheus ?? (o.cluster ? new product.prometheus.Prometheus(PROMETHEUS_URL, o.cluster.prometheus.fetch) : null);
  const running = o.running ?? (kube ? () => product.running.runningContainers(kube) : async () => []);
  const { sense, pass: sensePass } = product.patching.patchingWorker({
    sql: store.patching,
    repositories: o.repositories,
    log: senseLog,
    senses: {
      moves: (repo) => o.door.read('moves', repo, {}),
      pulls: (repo) => o.door.read('pulls', repo, {}),
      running,
    },
  });

  // Triage, as `factory triage` builds it, but with no model and no page reader: a dependency's signal needs neither.
  const triageLog = logs.logger('triage');
  const triage = new product.triage.Triage({
    sql: store.as.triage,
    events: new EventWriter(store.as.triage, {
      kind: 'real',
      artifacts: new DiskArtifacts(mkdtempSync(join(tmpdir(), 'sim-triage-'))),
    }),
    judge: async () => {
      throw new Error('the simulation has no model to judge a report with');
    },
    read: async () => null,
    log: triageLog,
  });

  // The line, as `factory line serve` builds it at LINE_MODE=live, with the simulation's steps.
  const lineLog = logs.logger('line');
  const release = kube && rollout && prometheus ? { kube, rollout, prometheus } : null;
  const line = new product.line.Line({
    sql: store.as.line,
    events: new EventWriter(store.as.line, {
      kind: 'real',
      artifacts: new product.pictures.IndexedArtifacts(store.as.line),
    }),
    pictures: new product.pictures.PictureIndex(store.as.line),
    steps: o.steps,
    github: o.door,
    log: lineLog,
    repo: o.app,
    me: 'line-simulation',
    release,
    refusalKey: o.refusalKey ?? null,
  });
  const passes = product.line.linePasses(lineLog, () => new Date());

  let senseNext: Scheduled | undefined;
  const senseAt = (ms: number) => {
    senseNext?.cancel();
    senseNext = keep(
      loop.after(ms, 'the dependency sense', async () => {
        const { next } = await sensePass();
        senseAt(product.schedule.waitAfter(next));
        // The inbox's notice wakes triage at once.
        triageNow();
      }),
    );
  };

  const look = async () => {
    let took = false;
    for (let turn = 0; turn < MOST_TURNS; turn++) {
      let settled: boolean;
      let taken: string;
      try {
        settled = await triage.settleOne();
        taken = await triage.takeOne();
      } catch (error) {
        triageLog.error({ err: error }, 'a look of triage failed in the simulation');
        return;
      }
      if (!['idle', 'stopped', 'waiting', 'failed'].includes(taken)) took = true;
      if (!settled && ['idle', 'stopped', 'waiting'].includes(taken)) break;
    }
    // What triage appended wakes the line, as the store's notice does.
    if (took) lineNow();
  };
  let triageSoon: Scheduled | undefined;
  const triageNow = () => {
    triageSoon?.cancel();
    triageSoon = keep(loop.after(0, 'triage, woken', look));
  };

  const pass = async () => {
    await line.tick().then(
      () => passes.passed(),
      (error: unknown) => passes.failed(error),
    );
    // The steps it started run on; the clock waits for them, and for what they do after.
    void loop.track("the line's steps", line.idle());
  };
  let lineSoon: Scheduled | undefined;
  const lineNow = () => {
    lineSoon?.cancel();
    lineSoon = keep(loop.after(0, 'the line, woken', pass));
  };

  senseAt(0);
  keep(loop.every(product.triage.IDLE_MS, 'triage', look));
  keep(loop.every(product.line.WAKE_MS, 'the line', pass));

  return {
    line,
    triage,
    sense,
    wake() {
      senseAt(0);
      triageNow();
      lineNow();
    },
    async stop() {
      for (const entry of scheduled) entry.cancel();
      await o.steps.cancel();
      await line.idle();
    },
  };
}

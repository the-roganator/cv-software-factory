/**
 * The simulation a scenario builds: one object that joins the parts (the fake GitHub, the world, the runner) to what the
 * orchestrator stands in for (the build, the checks, the cluster, Dependabot) and to the factory's own workers run in
 * this process (the GitHub worker, and for the app's tests the dependency sense, triage and the line), all on one
 * virtual clock and one event loop.
 *
 * A scenario starts it from a baseline (the harness's built clones by default, or a small one of its own), at a level,
 * takes the acts its test takes on the real thing, runs the loop until what it waits for holds, and reads the run
 * through `reader`, the core's `Reader`, as the harness reads GitHub and the cluster.
 *
 * The run's store, when it has one, reads the simulation's time as `Date` does (`store-clock.ts`).
 *
 * The other parts are handed in by `parts`, which builds them from what the orchestrator gives it (the clock, the
 * loop's `track`, the workflows the runner leaves alone, the baseline): this module names none of their constructors,
 * so it stands before they are joined. Nothing the factory's code reads points it here: the simulation names the copies'
 * repositories before the first product module loads (`product.ts`), and hands every fake to a constructor. The global
 * `fetch` of this process is fenced while it runs: 127.0.0.1 is reached as it is, and every other host is the router's,
 * which answers from a fake or refuses, so nothing in this process reaches the network.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from '../../../../../packages/store/test/postgres.ts';
import { WORK } from '../../bin/paths.ts';
import { Acts, type Level } from './acts.ts';
import { type AppWorkers, loadAppProduct, startAppWorkers } from './app-workers.ts';
import { Build } from './build.ts';
import { type CheckRule, Checks } from './checks.ts';
import { fakeDate, VirtualClock } from './clock.ts';
import { Cluster, inventoryReader } from './cluster.ts';
import { Dependabot, type DependabotPull } from './dependabot.ts';
import { SimKube } from './kube.ts';
import { type RunProcess, SimSteps } from './line.ts';
import { type LogLine, Logs } from './logs.ts';
import { EventLoop, type RunResult } from './loop.ts';
import type { BuiltImage, OrchestratorGitHub, OrchestratorRunner, OrchestratorWorld } from './needs.ts';
import { pinBaseline } from './pin.ts';
import { loadProduct, type Product, SCRATCH, WORKTREE } from './product.ts';
import { SimPrometheus } from './prometheus.ts';
import { SimReader } from './reader.ts';
import { Schedules } from './schedules.ts';
import { SimSignatures, signedByBuild } from './signatures.ts';
import { storeOnClock } from './store-clock.ts';
import { SimWorker } from './worker.ts';

export interface Repos {
  factory: string;
  app: string;
}

/** What the orchestrator gives the parts as it builds them. */
export interface Wiring {
  clock: VirtualClock;
  loop: EventLoop;
  logs: Logs;
  repos: Repos;
  /** The two clones each repository is made from, `main` as each baseline left it. */
  baseline: Repos;
  /** Each workflow run the runner starts, handed to the loop, which moves the clock on only once it has ended. */
  track: <T>(name: string, work: Promise<T>) => Promise<T>;
  /** `track`, for work started here, whose sleeps are its own (`EventLoop.trackRun`): an event's runs. */
  trackRun: <T>(name: string, start: () => Promise<T>) => Promise<T>;
  /** The verdicts of the jobs the runner stubs (`checks.ts`), which a scenario sets. */
  checks: Checks;
}

/** The parts, joined. */
export interface Parts {
  github: OrchestratorGitHub;
  world: OrchestratorWorld;
  runner: OrchestratorRunner;
}

export interface SimulationOptions {
  /** Builds the fake GitHub, the world and the runner (`../github/`, `../world/`, `../runner/`). */
  parts: (wiring: Wiring) => Parts | Promise<Parts>;
  /** The virtual time it starts at. */
  start: number | string | Date;
  /** The copies' names (the scratch copies', by default). */
  repos?: Repos;
  /** The clones the repositories are made from: the harness's (`work/factory`, `work/app`) by default. */
  baseline?: Repos;
  /** The checkout whose factory code runs in this process: this worktree by default. */
  productRoot?: string;
  /** The run's store (`createDatabase`); without one, the worker queues as at Supervised, and the app's line is off. */
  store?: Database;
  /** The level, set as Martin sets it, when there is a store. */
  level?: Level;
  /**
   * The line as Martin leaves it for the run: `running` with new work off, as a run whose pull requests the worker
   * queues needs it (`stop.sh running`), `stopped`, or left as the store has it.
   */
  line?: 'running' | 'stopped';
  /** Each repository's key for its scan's state, by `owner/name`, as the copies' scans seal it. */
  stateKeys: Map<string, Buffer>;
  /** The moves the GitHub worker's pin watch takes, as `PIN_WATCH_ONLY` writes them. */
  pinWatchOnly?: string;
  /** The GitHub worker's poll (60 s, as the cluster's). */
  pollMs?: number;
  /**
   * The app's workers (the sense, triage and the line), for the app's tests: they need the store, and `run`, which runs
   * the runner's prepare process with the simulation's environment (the runner's part).
   */
  appWorkers?: { run: RunProcess } | undefined;
  /** The checks' verdicts: green, unless a rule says otherwise. */
  checks?: CheckRule[];
  /** The pull requests Dependabot keeps open, as the baseline has them. */
  dependabot?: DependabotPull[];
  /** The virtual time a build, a deploy's settle and the app's canary take. */
  buildMs?: number;
  settleMs?: number;
  canaryMs?: number;
  /** Handed each line a worker logs, as it is logged. */
  echo?: (line: LogLine) => void;
}

/** The harness's clones of the copies, as copies.sh builds a baseline in them. */
export const HARNESS_BASELINE: Repos = { factory: join(WORK, 'factory'), app: join(WORK, 'app') };

export class Simulation {
  readonly clock: VirtualClock;
  readonly loop: EventLoop;
  readonly logs: Logs;
  readonly repos: Repos;
  readonly parts: Parts;
  readonly product: Product;
  readonly build: Build;
  readonly checks: Checks;
  readonly cluster: Cluster;
  readonly dependabot: Dependabot;
  readonly worker: SimWorker;
  readonly app: AppWorkers | undefined;
  /** The app's figures, healthy unless a scenario sets them otherwise; with the app's workers alone. */
  readonly prometheus: SimPrometheus | undefined;
  /** The core's `Reader`, answered from the simulation, and the store's and the logs' reads beside it. */
  readonly reader: SimReader;
  readonly acts: Acts;
  readonly #stops: (() => void | Promise<void>)[];

  private constructor(fields: {
    clock: VirtualClock;
    loop: EventLoop;
    logs: Logs;
    repos: Repos;
    parts: Parts;
    product: Product;
    build: Build;
    checks: Checks;
    cluster: Cluster;
    dependabot: Dependabot;
    worker: SimWorker;
    app: AppWorkers | undefined;
    prometheus: SimPrometheus | undefined;
    reader: SimReader;
    acts: Acts;
    stops: (() => void | Promise<void>)[];
  }) {
    this.clock = fields.clock;
    this.loop = fields.loop;
    this.logs = fields.logs;
    this.repos = fields.repos;
    this.parts = fields.parts;
    this.product = fields.product;
    this.build = fields.build;
    this.checks = fields.checks;
    this.cluster = fields.cluster;
    this.dependabot = fields.dependabot;
    this.worker = fields.worker;
    this.app = fields.app;
    this.prometheus = fields.prometheus;
    this.reader = fields.reader;
    this.acts = fields.acts;
    this.#stops = fields.stops;
  }

  /**
   * Builds and starts it: everything in place and nothing run yet but each worker's first pass, which comes at the
   * start's time, as a pod's does when it starts. Whatever fails on the way is stopped again before the failure is
   * thrown.
   */
  static async start(options: SimulationOptions): Promise<Simulation> {
    const repos = options.repos ?? SCRATCH;
    const clock = new VirtualClock(options.start instanceof Date ? options.start.getTime() : options.start);
    const loop = new EventLoop(clock);
    const logs = new Logs(options.echo);
    const stops: (() => void | Promise<void>)[] = [];
    const stopAll = async () => {
      for (const stop of stops.splice(0).reverse()) await stop();
    };
    try {
      stops.push(fakeDate(clock));
      const root = options.productRoot ?? WORKTREE;
      const product = await loadProduct({ root, names: repos });
      const checks = new Checks();
      for (const rule of options.checks ?? []) checks.set(rule);
      const parts = await options.parts({
        clock,
        loop,
        logs,
        repos,
        baseline: options.baseline ?? HARNESS_BASELINE,
        track: (name, work) => loop.track(name, work),
        trackRun: (name, start) => loop.trackRun(name, start),
        checks,
      });
      const { github, world, runner } = parts;
      stops.push(fenceFetch(runner.fetch));
      stops.push(runner.start());

      const build = new Build({ github, world, loop, repos, ...(options.buildMs ? { buildMs: options.buildMs } : {}) });
      stops.push(build.start());
      // Each copy pinned to the build of its baseline, as copies.sh's pin-images leaves it, before anything reads main:
      // the app's first, so the factory's refusal record names the app's own unsigned image.
      const pin = (repo: string, refusals?: Record<string, string>) => {
        const pinned = pinBaseline({
          gitDir: github.gitDir(repo),
          repo,
          build: (commit) => build.buildNow(repo, commit, true),
          ...(world.amd64 ? { amd64: (digest: string) => world.amd64?.(digest) } : {}),
          ...(world.republish
            ? { republish: (from: string, image: BuiltImage) => world.republish?.(from, image) }
            : {}),
          remember: (image) => build.remember([image]),
          ...(refusals ? { refusals } : {}),
        });
        if (pinned) github.settle?.(repo);
        return pinned;
      };
      const website = pin(repos.app)?.unsigned;
      pin(repos.factory, website ? { website_unsigned: website } : undefined);
      const cluster = new Cluster({
        github,
        loop,
        repos,
        read: await inventoryReader(root),
        ...(options.settleMs ? { settleMs: options.settleMs } : {}),
        ...(options.canaryMs ? { canaryMs: options.canaryMs } : {}),
      });
      stops.push(await cluster.start());
      const dependabot = new Dependabot({
        github: {
          fetch: runner.fetch,
          token: (login) => github.token(login),
          gitDir: (repo) => github.gitDir(repo),
          push: (login, repo, clone, refspec) => github.push(login, repo, clone, refspec),
          onEvent: (listener) => github.onEvent(listener),
        },
        loop,
      });
      dependabot.keep(...(options.dependabot ?? []));
      stops.push(dependabot.start());

      // The workflows' schedules, read from each main as it stands, and again at each push to it.
      const schedules = new Schedules(loop, (event) => github.emit(event));
      for (const repo of [repos.factory, repos.app]) schedules.sync(repo, github.gitDir(repo));
      stops.push(
        github.onEvent((event) => {
          if (event.name === 'push' && event.payload.ref === 'refs/heads/main')
            schedules.sync(event.repo, github.gitDir(event.repo));
        }),
      );

      const store = options.store;
      // The store's own clock put on the simulation's, before any of the run's sessions starts.
      if (store) {
        const storeClock = await storeOnClock(store.owner, store.name, clock.now());
        stops.push(loop.onMove((at) => storeClock.set(at)));
      }
      const acts = new Acts(
        {
          fetch: runner.fetch,
          token: (login) => github.token(login),
          gitDir: (repo) => github.gitDir(repo),
          push: (login, repo, clone, refspec) => github.push(login, repo, clone, refspec),
        },
        store?.operator,
      );
      if (store && options.level) await acts.setLevel(options.level);
      if (store && options.line === 'running') await acts.lineRunning();
      if (store && options.line === 'stopped') await acts.stopLine();

      const worker = new SimWorker({
        product,
        app: github.app(),
        fetch: runner.fetch,
        signatures: new SimSignatures(product, signedByBuild(build, repos)),
        loop,
        logs,
        stateKeys: options.stateKeys,
        ...(options.pinWatchOnly !== undefined ? { pinWatchOnly: options.pinWatchOnly } : {}),
        ...(store ? { store: store.github } : {}),
        ...(options.pollMs ? { pollMs: options.pollMs } : {}),
        door: Boolean(options.appWorkers),
      });
      stops.push(() => worker.stop());
      await worker.start();

      let app: AppWorkers | undefined;
      let prometheus: SimPrometheus | undefined;
      if (options.appWorkers) {
        if (!store) throw new Error("The app's workers need the run's store.");
        const appProduct = await loadAppProduct(repos.app, root);
        const doorUrl = worker.doorUrl;
        if (!doorUrl) throw new Error("The GitHub worker's door is not listening, and the line pushes through it.");
        const { GitHubWorker } = (await import(
          join(root, 'apps/factory/src/github/worker-client.ts')
        )) as typeof import('../../../../../apps/factory/src/github/worker-client.ts');
        prometheus = new SimPrometheus();
        const scratch = mkdtempSync(join(tmpdir(), 'sim-steps-'));
        stops.push(() => rmSync(scratch, { recursive: true, force: true }));
        app = startAppWorkers({
          product: appProduct,
          loop,
          logs,
          store,
          repositories: [repos.factory, repos.app],
          app: repos.app,
          door: new GitHubWorker(doorUrl),
          // The cluster's pods, the app's Rollout and its runs, and healthy figures, for the sense and the line's release.
          cluster: { kube: new SimKube({ cluster, clock, app: repos.app }), prometheus },
          steps: new SimSteps({
            root,
            scratch,
            run: options.appWorkers.run,
            jobName: appProduct.jobs.jobName,
            log: logs.logger('runners'),
          }),
        });
        const started = app;
        stops.push(() => started.stop());
      }

      const reader = new SimReader({
        fetch: runner.fetch,
        token: github.token('martin'),
        clock,
        cluster,
        logs,
        store: store?.owner,
        app: repos.app,
      });
      return new Simulation({
        clock,
        loop,
        logs,
        repos,
        parts,
        product,
        build,
        checks,
        cluster,
        dependabot,
        worker,
        app,
        prometheus,
        reader,
        acts,
        stops,
      });
    } catch (error) {
      await stopAll().catch(() => {});
      throw error;
    }
  }

  /**
   * Runs the loop until `until` holds, asked before the first act and after each, or until `limitMs` of virtual time
   * has passed.
   */
  run(until: (simulation: Simulation) => boolean | Promise<boolean>, limitMs: number): Promise<RunResult> {
    return this.loop.run(() => until(this), limitMs);
  }

  /** Moves the clock on by `ms`, running everything due on the way. */
  advance(ms: number): Promise<RunResult> {
    return this.loop.advance(ms);
  }

  // ── The acts a scenario takes ─────────────────────────────────────────────────────────────────────────────────────

  /** The autonomy level, as Martin sets it (`level.sh`). */
  setLevel(level: Level): Promise<void> {
    return this.acts.setLevel(level);
  }

  /** The line stopped (`make stop-the-line`): the worker queues no move, and the line takes nothing. */
  stopLine(reason?: string): Promise<void> {
    return this.acts.stopLine(reason);
  }

  /** The line started (`make start-the-line`). */
  startLine(reason?: string): Promise<void> {
    return this.acts.startLine(reason);
  }

  /** Martin's review of a pull request (test 25 asks for changes). */
  review(repo: string, number: number, event: 'REQUEST_CHANGES' | 'APPROVE' | 'COMMENT', body?: string): Promise<void> {
    return this.acts.review(repo, number, event, body);
  }

  /** A repository variable set as Martin (`gh variable set`): W1's switches of the title check that fails on purpose. */
  setVariable(repo: string, name: string, value: string): Promise<void> {
    return this.acts.setVariable(repo, name, value);
  }

  /** A merged move put back on `main`, as Martin reverting its merge (27, 34). */
  revertOnMain(repo: string, merge: string): Promise<string> {
    return this.acts.revertOnMain(repo, merge);
  }

  /** An image's move put on `main` as another change would make it (W3b). */
  moveOnMain(repo: string, file: string, image: string, from: string, to: string): Promise<string> {
    return this.acts.moveOnMain(repo, file, image, from, to);
  }

  /** The daily scan run now on a copy's `main`, as the harness dispatches it. */
  dispatchScan(repo: string): Promise<void> {
    return this.acts.dispatch(repo, 'vulnerabilities.yml');
  }

  /** A release published in the world (a package's, an image's, a chart's, a tool's), dated by the clock. */
  publishRelease(release: Parameters<NonNullable<OrchestratorWorld['publishRelease']>>[0]): void {
    const publish = this.parts.world.publishRelease;
    if (!publish) throw new Error('The world publishes no release.');
    publish.call(this.parts.world, release);
  }

  /** An advisory staged in the world, as `make drill-vulnerability` and the staged set-ups give one. */
  stageAdvisory(advisory: Parameters<NonNullable<OrchestratorWorld['stageAdvisory']>>[0]): void {
    const stage = this.parts.world.stageAdvisory;
    if (!stage) throw new Error('The world stages no advisory.');
    stage.call(this.parts.world, advisory);
  }

  /** Dependabot asked to look now (`copies.sh summon-dependabot`). */
  summonDependabot(repo?: string): void {
    this.dependabot.summon(repo);
  }

  /**
   * The GitHub worker restarted, and the app's workers' next passes brought to now, as the harness restarts the
   * scratch cluster's so their passes come now and not on the hour.
   */
  async kick(): Promise<void> {
    await this.worker.restart();
    this.app?.wake();
  }

  /** Whether no worker has logged an error since `since` (TESTS.md, what every test asserts, 6). */
  clean(since = 0): boolean {
    return this.logs.errors(since).length === 0;
  }

  /** Stops everything it started, the latest first, and puts `Date` and `fetch` back. */
  async stop(): Promise<void> {
    for (const stop of this.#stops.splice(0).reverse()) await stop();
  }
}

/** 127.0.0.1, `localhost` and `::1`: the only hosts the fenced `fetch` reaches as they are. */
const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * The global `fetch` fenced: a request to this machine's loopback goes as it is (the worker's door, the gateway), and
 * every other is handed to `route`, the simulation's router, which answers from a fake or refuses. What it puts back.
 */
export function fenceFetch(route: typeof fetch): () => void {
  const real = globalThis.fetch;
  const fenced: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return LOCAL.has(url.hostname) ? real(input, init) : route(input, init);
  };
  globalThis.fetch = fenced;
  return () => {
    if (globalThis.fetch === fenced) globalThis.fetch = real;
  };
}

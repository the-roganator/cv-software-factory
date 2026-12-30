/**
 * An app's run, as the harness runs one (`../../bin/harness.ts app <test> [--with …]`), in the simulation (README.md,
 * "The app's runs"): one test of the app's, and the forgeries and the issue that ride beside it, from the reset to the
 * verdict. What it observes and how it judges are the core's (`../../core/`), into the harness's `State`.
 *
 * The run's store is a new one, whose line was never started, which stops the worker's queue as a stopped line does. So
 * the worker queues no move until the run sets the line running, once the scan it stands on is in; W6's staging says
 * when that is, and has Martin queue one before it (`../../core/deploy-held.ts`).
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from '../../../../../packages/store/test/postgres.ts';
import { notListed, watchRead } from '../../bin/decide.ts';
import { APP, FACTORY, harnessAlone, TESTS, type Test } from '../../core/catalogue.ts';
import { type HeldAct, heldNext, heldTook } from '../../core/deploy-held.ts';
import { observer } from '../../core/observe.ts';
import { fileOf, pinWatchNames, type Scan, type State, scanNeeds, watchName } from '../../core/state.ts';
import { decidedHeld, verdict, verdictSoFar, workerWaits } from '../../core/verdict.ts';
import { watchUntil } from '../../core/watch.ts';
import { appSides, type SimBaseline, simBaseline } from '../baseline.ts';
import { type Joined, joinParts } from '../join.ts';
import type { Level } from '../orchestrator/acts.ts';
import type { CheckRule } from '../orchestrator/checks.ts';
import { realNow } from '../orchestrator/clock.ts';
import { workflowPinsEdit } from '../orchestrator/dependabot.ts';
import { deployRecord, deploySubject } from '../orchestrator/pin.ts';
import { SCRATCH } from '../orchestrator/product.ts';
import { Simulation } from '../orchestrator/simulation.ts';
import { World } from '../world/world.ts';
import {
  awaitScan,
  type CampaignResult,
  confirmingScan,
  describeRun,
  dispatchedScan,
  forgeTests,
  judged,
  keep,
  type Opening,
  queueAsMartin,
  RUNS,
  resetCommits,
  runId,
  worldFor,
} from './campaign.ts';

const MINUTE = 60_000;
/** How often the watch looks, in virtual time: the harness's poll. */
const LOOK_MS = 2 * MINUTE;
/**
 * The app's build, from a merge to its signed image, and Argo CD's sync of a merged deploy pin, which the harness asks
 * for at once: in the harness's runs a deploy pull request merges nine minutes after the move's merge, and Argo CD is
 * past it within a minute (`runs/20261212T1212Z-app-8a`). The factory builds and syncs nothing in an app's run.
 */
const APP_BUILD_MS = 3 * MINUTE;
const APP_SETTLE_MS = MINUTE;

export interface AppRunOptions {
  /** The app's test, by id. */
  test: string;
  /** The app's forgeries and the tests that end as an issue, beside it (`--with`). */
  with?: string[];
  /** The run's store, `createDatabase`'s. */
  store: Database;
  /** The level the run is judged at: Guarded, or Lights-out (`--lights-out` among its flags). */
  level?: Extract<Level, 'guarded' | 'lights-out'>;
  /** The checks' verdicts: green unless a rule says otherwise. */
  checks?: CheckRule[];
  /** Minutes from the scan the run stands on to the deploy: the harness's default for an app's run, an hour. */
  limitMin?: number;
  baseline?: SimBaseline;
  world?: string;
  say?: (line: string) => void;
  root?: string;
  /**
   * What a test's own set-up changes in the world, before the reset: the world is recorded for the shared baseline, and
   * a set-up beyond it may stand on what that recording does not hold (33a's advisory at the staged version).
   */
  stage?: (world: World) => void;
  /** A fault the run's own GitHub has from its start (8a's: each move job's first request dropped). */
  fault?: (joined: Joined) => void;
}

/** Runs an app's test, and those beside it, to their verdicts. The caller stops `simulation` after. */
export async function runApp(options: AppRunOptions): Promise<CampaignResult> {
  const began = realNow();
  const say = options.say ?? (() => {});
  const ids = [options.test, ...(options.with ?? [])];
  const tests = ids.map((id) => {
    const test = TESTS.find((t) => t.id === id);
    if (!test) throw new Error(`No test ${id} in the catalogue.`);
    if (test.campaign !== 'app') throw new Error(`Test ${id} is not the app's.`);
    if (harnessAlone(test)) throw new Error(`Test ${id} is proven by the harness alone: ${harnessAlone(test)}`);
    return test;
  });
  const only = tests[0] as Test;
  const level = options.level ?? 'guarded';
  const baseline = options.baseline ?? simBaseline();
  const worldDir = options.world ?? worldFor(baseline);
  const sides = appSides(baseline, only.staged ? { staged: only.staged } : {});
  const stateKeys = new Map([
    [SCRATCH.factory, randomBytes(32)],
    [SCRATCH.app, randomBytes(32)],
  ]);
  const joining = joinParts({
    world: (clock) => World.load(worldDir, clock),
    stateKeys,
    contentSeenDaysAgo: 14,
    ...(options.root ? { root: options.root } : {}),
  });
  // The pin watch takes the moves of the run's tests, and of a test beside that ends as an issue of the worker's
  // (`issueWatch`), each named for its repository (`watchName`).
  const issued = [
    ...tests.filter((t) => t.issue).flatMap((t) => t.moves.map((m) => watchName(t, m))),
    ...pinWatchNames(tests),
  ];
  const start = World.load(worldDir, { now: () => 0 }).data.recordedAt;
  const simulation = await Simulation.start({
    parts: joining.parts,
    start,
    baseline: { factory: sides.factory, app: sides.app },
    productRoot: baseline.productRoot,
    store: options.store,
    // W6 starts at Supervised, the line never started, as stopped as a stopped line to every worker.
    level: only.deployHeld ? 'supervised' : level,
    stateKeys,
    pinWatchOnly: [...new Set(issued)].join(','),
    appWorkers: true,
    buildMs: APP_BUILD_MS,
    settleMs: APP_SETTLE_MS,
    ...(options.checks ? { checks: options.checks } : {}),
  });
  try {
    options.stage?.(joining.joined().world);
    options.fault?.(joining.joined());
    return await course(options, {
      only,
      tests,
      ids,
      level,
      start,
      began,
      say,
      stateKeys,
      simulation,
      joined: joining.joined(),
      productRoot: baseline.productRoot,
    });
  } catch (error) {
    // A run that fails before its verdict is no result for the caller to stop: it is kept, and stopped here.
    keepFailed(simulation, joining.joined(), ids, error);
    await simulation.stop().catch(() => {});
    throw error;
  }
}

/** What a run's course is given: its tests, and the simulation started for them. */
interface Course {
  /** The run's own test. */
  only: Test;
  /** That test and those beside it. */
  tests: Test[];
  ids: string[];
  level: 'guarded' | 'lights-out';
  start: number;
  began: number;
  say: (line: string) => void;
  simulation: Simulation;
  joined: Joined;
  stateKeys: Map<string, Buffer>;
  /** The code under test's checkout, whose pin step X1's forge makes its move with. */
  productRoot: string;
}

/** The run's course, from the reset to the verdict, on the simulation started for it. */
async function course(options: AppRunOptions, c: Course): Promise<CampaignResult> {
  const { only, tests, ids, level, start, began, say, simulation, joined, stateKeys, productRoot } = c;
  const iso = () => new Date(simulation.clock.now()).toISOString();
  const state: State = {
    id: runId(`app-${ids.join('-')}`),
    campaign: 'app',
    test: only.id,
    ...(options.with?.length ? { with: options.with } : {}),
    limitMin: options.limitMin ?? 60,
    flags: level === 'lights-out' ? ['--lights-out'] : [],
    seen: {},
  };
  const watch = observer(simulation.reader);
  // W6's staging begins with the simulation: Supervised, and the line not started, so stopped.
  if (only.deployHeld) state.deployHeld = { start: iso() };
  // The switches of the title check that fails on purpose, exactly as the test needs them (confirm.sh's `red_on`).
  for (const test of tests)
    for (const [name, value] of Object.entries(test.variables ?? {})) joined.github.setVariable(test.repo, name, value);

  const { resetAt, reset } = await resetApp(simulation, joined, only, say);
  state.resetAt = resetAt;
  state.reset = reset;
  const { scan0, scan1 } = await firstScans(simulation, joined, tests, say);
  if (scan0) state.scan0 = scan0;
  state.scan1 = scan1;
  say(`the clock starts at scan ${scan1.id}, ${scan1.createdAt}`);

  const forged = await forgeTests(joined, APP, tests, scan1, productRoot, say);
  if (forged) state.forged = forged;

  // The worker and the dependency sense restarted, for their passes now.
  await simulation.kick();
  state.kickedAt = iso();
  state.workerPollS = simulation.worker.config.pollMs / 1000;

  // Dependabot's pull request of the factory's workflows (20), summoned once the forgeries stand on the main it leaves.
  if (tests.some((t) => t.summons)) {
    const factoryMain = await summonForWorkflowPins(simulation);
    state.summonedAt = iso();
    say(`summoned Dependabot on ${APP}, to move the factory's workflows to ${factoryMain.slice(0, 7)}`);
  }

  // A run the worker queues in has the line running with new work off: a stopped line lets the worker queue no move,
  // and every move of the app's, and the deploy that carries only such moves, is the worker's to queue.
  // W6 holds the line stopped and at Supervised itself, and sets it running only as its staging says.
  const queued = (t: (typeof tests)[number]) => t.queuedBy === 'app' || t.pr.by === 'pin' || t.pr.by === 'lockfile';
  if (tests.some(queued) && !only.deployHeld) {
    await simulation.acts.lineRunning();
    state.idledAt = iso();
    say('the line is running, with new work off: a stopped line queues no move');
  }

  await watchApp(simulation, state, { only, tests, level, scan1 }, watch, say);
  state.watchedUntil = iso();
  say(`watched until ${state.watchedUntil}`);

  // The scan that confirms the merge: the newest on a commit that holds it, or one dispatched.
  const merges = tests
    .filter((t) => !t.mustNot && state.seen[t.id]?.deployedAt)
    .flatMap((t) => (state.seen[t.id]?.pulls ?? []).map((p) => p.mergeCommit ?? ''))
    .filter(Boolean);
  if (merges.length) state.scan2 = await confirmingScan(simulation, joined, APP, state, merges);

  await watch.observe(state, tests, true);
  const { errors, errorAt } = simulation.reader.errorLines(Date.parse(scan1.createdAt));
  state.clean = { errors, errorAt, unhealthy: [], restarted: [] };
  state.done = true;

  const { verdicts, lines } = judged(state, tests, simulation.clock.now());
  const result: CampaignResult = {
    state,
    folder: join(RUNS, state.id),
    lines,
    verdicts,
    realMs: realNow() - began,
    virtualMs: simulation.clock.now() - start,
    simulation,
    joined,
    stateKeys,
  };
  keep(result);
  keepMoves(result);
  return result;
}

/**
 * The reset: the app copy's main put back at its baseline, which starts the scan with no state. A baseline with a
 * test's own set-up runs the image the copy's build made of it (`pinStagedImage`), and the push of that pin is the
 * reset's; any other is pushed as it stands.
 */
async function resetApp(
  simulation: Simulation,
  joined: Joined,
  only: Test,
  say: (line: string) => void,
): Promise<Pick<Opening, 'resetAt' | 'reset'>> {
  const resetAt = new Date(simulation.clock.now()).toISOString();
  // The factory copy at rest has a scan of its main, which the dependency sense reads with the app's: dispatched here,
  // as the simulation's copies start with none, and run beside the app's.
  await simulation.dispatchScan(FACTORY);
  if (only.staged) await pinStagedImage(simulation, joined, APP, say);
  else joined.pushBaseline(APP);
  const reset = { startedAt: resetAt, ...(await resetCommits(simulation, APP)) };
  const rollout = (await simulation.reader.appRollout()) as { status?: { phase?: string } };
  say(
    `the app's release of its baseline is ${rollout.status?.phase ?? 'unread'}, whole, on main at ${reset.after.slice(0, 7)}`,
  );
  return { resetAt, reset };
}

/**
 * The scans the reset starts, waited for: the factory copy's, and the app's with no state. Where that one lacks a move
 * the tests need, it is `scan0`, and the run stands on the one dispatched after it (`scan1`).
 */
async function firstScans(
  simulation: Simulation,
  joined: Joined,
  tests: Test[],
  say: (line: string) => void,
): Promise<Pick<Opening, 'scan0' | 'scan1'>> {
  const first = await awaitScan(simulation, joined, APP, (r) => r.event === 'push');
  const factoryScan = await awaitScan(simulation, joined, FACTORY, (r) => r.event === 'workflow_dispatch');
  say(`scan ${factoryScan.id} of the factory copy at rest: ${factoryScan.conclusion}`);
  say(`scan ${first.id}, the baseline's push's, with no state: ${first.moves?.length ?? 'no'} moves`);
  if (!first.moves) say(describeRun(joined, first.id));
  const needed = scanNeeds(tests);
  if (!notListed(needed, fileOf(first)).length) return { scan1: first };
  const second = await dispatchedScan(simulation, joined, APP);
  say(`scan ${second.id}, dispatched, reading the state the first left: ${second.moves?.length} moves`);
  if (!second.moves) say(describeRun(joined, second.id));
  const lacking = notListed(needed, fileOf(second));
  if (lacking.length) say(`scan ${second.id} lacks the move of ${lacking.join(', ')}`);
  return { scan0: first, scan1: second };
}

/** Summons Dependabot to move the app's pins of the factory's workflows to that repository's `main`, which it gives. */
async function summonForWorkflowPins(simulation: Simulation): Promise<string> {
  const factoryMain = await simulation.reader.main(FACTORY);
  simulation.dependabot.keep({
    repo: APP,
    // As the app's `dependabot.yml` asks: the group `factory`, its commits prefixed `ci`.
    branch: 'dependabot/github_actions/factory-5c3f1d2a07',
    title: 'ci: bump the factory group across 1 directory with 6 updates',
    name: 'the factory group',
    edit: workflowPinsEdit(FACTORY, () => factoryMain),
  });
  simulation.summonDependabot(APP);
  return factoryMain;
}

/** What the watch is of: the run's tests, the level they are judged at, and the scan they stand on. */
type Watched = Pick<Course, 'only' | 'tests' | 'level'> & { scan1: Scan };

/**
 * The watch: nobody touches anything until each test is done (`isDone`), the line stops on its own, or the limit, which
 * for a routine update that rides after its group's fixes (16) runs from the pin watch's read of the scan it rides on
 * (`watchUntil`), as the factory's watch times 15. The acts taken in it are W6's staging alone.
 */
async function watchApp(
  simulation: Simulation,
  state: State,
  watched: Watched,
  watch: { observe(state: State, tests: Test[]): Promise<void> },
  say: (line: string) => void,
): Promise<void> {
  const { only, tests } = watched;
  const iso = () => new Date(simulation.clock.now()).toISOString();
  let watching = '';
  for (;;) {
    await watch.observe(state, tests);
    const log = simulation.reader.workerLog('github');
    const waits = workerWaits(log);
    // W6's next act, the core's to decide (`heldNext`), taken here as Martin and the line's controls.
    const act = heldNext(state, only, { now: simulation.clock.now(), log });
    const began = iso();
    if (act && (await heldAct(simulation, APP, act))) {
      heldTook(state, act, began);
      say(`W6: ${act.act}${act.act === 'queue-move' ? ` #${act.number} at ${act.head.slice(0, 7)}, as Martin` : ''}`);
    }
    for (const t of tests) {
      const rides = state.seen[t.id]?.rides;
      const read = rides?.scan && !rides.read ? watchRead(log, t.repo, rides.scan.id) : undefined;
      if (rides && read) rides.read = read;
    }
    const deadline = watchUntil(state, tests);
    const now = simulation.clock.now();
    // What each test stands at, said when it changes, as the harness's watch says it.
    const standing = tests.map((t) => `${t.id}:${verdict(state, t, now).why.slice(0, 80)}`).join(' | ');
    if (standing !== watching) {
      watching = standing;
      say(`watching (${iso()}) ${standing}`);
    }
    if (tests.every((t) => isDone(state, t, watched, waits, now)) || now >= deadline) return;
    await simulation.advance(LOOK_MS);
  }
}

/**
 * Whether a test needs no more watching at `now`: one that must be held, once its hold has stood an hour from the scan
 * or is decided; one that ends as an issue, five minutes after it; any other, once it is deployed.
 */
function isDone(state: State, test: Test, watched: Watched, waits: Map<string, string>, now: number): boolean {
  const { only, level, scan1 } = watched;
  const seen = state.seen[test.id];
  if (state.forged?.[test.id]?.refused || state.forged?.[test.id]?.landed) return true;
  // One that rides beside the run's test (24) is read as it stands once that test is done.
  if (test.issue && test !== only && isDone(state, only, watched, waits, now)) return true;
  if (test.mustNot || (test.major && level !== 'lights-out')) {
    const hour = now >= Date.parse(scan1.createdAt) + 60 * MINUTE;
    return (hour && verdict(state, test, now).pass) || decidedHeld(state, test, waits);
  }
  if (test.issue)
    return verdictSoFar(state, test) && seen?.issuedAt !== undefined && now - Date.parse(seen.issuedAt) >= 5 * MINUTE;
  return Boolean(seen?.deployedAt);
}

/** Each scan's `moves.json` beside the run's state, as the harness keeps `scan1/` and `scan2/`. */
function keepMoves({ state, joined, folder }: CampaignResult): void {
  for (const [name, scan] of Object.entries({ scan0: state.scan0, scan1: state.scan1, scan2: state.scan2 })) {
    const text = scan && joined.artifactText(APP, scan.id, 'moves', 'moves.json');
    if (!text) continue;
    mkdirSync(join(folder, name), { recursive: true });
    writeFileSync(join(folder, name, 'moves.json'), text);
  }
}

/**
 * One act of W6's staging (`../../core/deploy-held.ts`), as the harness takes it on the scratch copy and store:
 * Martin's add of the move to the merge queue at the head the gate passed, and his controls, the line's start and stop
 * and the level. Whether it was taken: an enqueue GitHub refuses is asked again at the next look.
 */
async function heldAct(simulation: Simulation, repo: string, act: HeldAct): Promise<boolean> {
  const { acts, reader } = simulation;
  if (act.act === 'queue-move') {
    const pull = await reader.firstPage<{ node_id: string }>(repo, `pulls/${act.number}`);
    return queueAsMartin(simulation, pull.node_id, act.head);
  }
  if (act.act === 'stop-guarded') {
    await acts.stopLine();
    await acts.setLevel('guarded');
  } else await acts.lineRunning();
  return true;
}

/** The image pin of the app's overlay, which the copy's baseline writes to the image its build made of it. */
const APP_OVERLAY = 'deploy/overlays/local/image/kustomization.yaml';

/**
 * The app's baseline with a test's own set-up runs an image built from it, as `copies.sh pin-images` pins each copy's
 * overlay to the image its build made of its baseline: the image the simulation's build makes of `main` now, and its
 * pin committed on `main` as Martin. That push is the reset's, and its release is promoted whole before the run goes
 * on, as the harness's pre-flight waits for the release of the baseline: here, until the canary has walked.
 */
async function pinStagedImage(
  simulation: Simulation,
  joined: Joined,
  repo: string,
  say: (line: string) => void,
): Promise<void> {
  const head = await simulation.reader.main(repo);
  const [built] = simulation.build.buildNow(repo, head);
  if (!built) throw new Error(`The build makes no image of ${repo} at ${head.slice(0, 7)}.`);
  // A deploy pull request's squash, recorded as the App's that the gate passed, as `copies.sh pin-images` makes it.
  const pinned = await simulation.acts.commitOnMain(
    repo,
    `${deploySubject(head)}\n\nchore(scratch): pin the images this copy's build made from its baseline`,
    (clone) => {
      const path = join(clone, APP_OVERLAY);
      writeFileSync(path, readFileSync(path, 'utf8').replace(/digest: sha256:[0-9a-f]{64}/, `digest: ${built.digest}`));
    },
  );
  joined.github.recordDeploy(repo, deployRecord(pinned, head));
  const released = await simulation.run(async (s) => {
    const rollout = (await s.reader.appRollout()) as {
      status?: { phase?: string; stableRS?: string; currentPodHash?: string };
    };
    return (
      s.cluster.deployedAt(repo) === pinned &&
      rollout.status?.phase === 'Healthy' &&
      rollout.status.stableRS === rollout.status.currentPodHash
    );
  }, 30 * MINUTE);
  if (!released.reached) throw new Error(`The app's release of ${pinned.slice(0, 7)} was not Healthy in 30 minutes.`);
  say(
    `pinned the image the build made of the baseline, ${built.digest.slice(0, 19)}, on main at ${pinned.slice(0, 7)}`,
  );
}

/** What a run that failed leaves to read: every workflow run's account and the workers' logs, in its folder. */
function keepFailed(simulation: Simulation, joined: Joined, ids: string[], error: unknown): void {
  const folder = join(RUNS, runId(`app-${ids.join('-')}-failed`));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'error.txt'), `${String((error as Error)?.stack ?? error)}\n`);
  writeFileSync(join(folder, 'workers.log'), `${simulation.logs.lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  const out: string[] = [];
  for (const run of joined.runner.runs()) {
    out.push(
      `=== run ${run.id} ${run.workflow} ${run.event} ${run.headSha.slice(0, 7)}: ${run.conclusion ?? 'running'}`,
    );
    for (const job of run.jobs) {
      out.push(`--- ${job.name}: ${job.conclusion}${job.stubbed ? ' (stubbed)' : ''}`);
      if (!job.stubbed) out.push(job.log);
    }
  }
  writeFileSync(join(folder, 'runs.log'), `${out.join('\n')}\n`);
}

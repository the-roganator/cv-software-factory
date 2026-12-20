/**
 * An app's run, as the harness runs one (`../../bin/harness.ts app <test> [--with …]`), in the simulation: one test of
 * the app's, and the forgeries and the issue that ride beside it, on the joined simulation's real app pipeline. The app
 * copy's workflows call the factory copy's at a pinned commit, the code under test (`../baseline.ts`'s `appSides`); the
 * scan's moves go to the dependency sense, which sends them to triage's inbox; triage opens a ticket; the line plans
 * the move (its planner, reviewer and describer canned, as the simulation calls no model), the runner's own prepare
 * step writes the pins, and the line opens the pull request and queues it through the GitHub worker's door; the review
 * gate runs for real, the merge queue merges, the build makes the app's image, the worker opens its deploy pull
 * request, the line queues that, the cluster walks the canary, and the line's Verify asks the scan's moves again.
 *
 * Its course is the harness's own:
 *
 * - the reset: the copies at their baseline, the store a new one at the baseline's migrations (the harness's restore),
 *   the app's release of its baseline whole and Healthy, the level Guarded (or Lights-out, as a run is told), the pin
 *   watch told no move but the move of a test that ends as an issue of the worker's (24);
 * - the line stopped from the restore until the scan the run stands on is in: the baseline's push starts the scan with
 *   no state, and a test whose move that one lacks stands on the scan after it, dispatched once the first is in;
 * - the forgeries beside the test, the worker and the sense restarted so their passes come now, Dependabot summoned for
 *   its own pull request (20), and for a test of the line's, the line parked, started, and given the ticket the
 *   scan's send made or joined (`../../core/line.ts`), with W3b's move put on `main` first;
 * - the watch, until the test is done, the line holds or stalls, or the limit; the line stopped; the confirming scan;
 *   and the verdict, by the core's `observe` and `verdict`, into the harness's `State`.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from '../../../../../packages/store/test/postgres.ts';
import { markOf, notListed } from '../../bin/decide.ts';
import { APP, FACTORY, harnessAlone, TESTS, type Test } from '../../core/catalogue.ts';
import { lineFacts, type Store, ticketFacts, ticketOfScan } from '../../core/line.ts';
import { observer } from '../../core/observe.ts';
import { fileOf, pinWatchNames, type State, scanNeeds } from '../../core/state.ts';
import { decidedHeld, folded, printed, verdict, verdictSoFar, workerWaits } from '../../core/verdict.ts';
import { appSides, type SimBaseline, simBaseline } from '../baseline.ts';
import { type Joined, joinParts } from '../join.ts';
import type { Level } from '../orchestrator/acts.ts';
import type { CheckRule } from '../orchestrator/checks.ts';
import { realNow } from '../orchestrator/clock.ts';
import { workflowPinsEdit } from '../orchestrator/dependabot.ts';
import { SCRATCH } from '../orchestrator/product.ts';
import { Simulation } from '../orchestrator/simulation.ts';
import { World } from '../world/world.ts';
import {
  awaitScan,
  type CampaignResult,
  confirmingScan,
  describeRun,
  forge,
  keep,
  RUNS,
  worldFor,
} from './campaign.ts';

const MINUTE = 60_000;
/** How often the watch looks, in virtual time: the harness's poll. */
const LOOK_MS = 2 * MINUTE;
/** How often the run looks for the ticket the scan's send made, in virtual time, as the harness does. */
const TICKET_MS = 10_000;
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
  /** The level the run is judged at: Guarded, or Lights-out (33a, 33 and 34; a run told `--lights-out`). */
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
}

/** Runs an app's test, and those beside it, to their verdicts. The caller stops `simulation` after. */
export async function runApp(options: AppRunOptions): Promise<CampaignResult> {
  const began = realNow();
  const say = options.say ?? (() => {});
  const ids = [options.test, ...(options.with ?? [])];
  const named = ids.map((id) => {
    const test = TESTS.find((t) => t.id === id);
    if (!test) throw new Error(`No test ${id} in the catalogue.`);
    if (test.campaign !== 'app') throw new Error(`Test ${id} is not the app's.`);
    if (harnessAlone(test)) throw new Error(`Test ${id} is proven by the harness alone: ${harnessAlone(test)}`);
    return test;
  });
  const only = named[0] as Test;
  const tests = [...named];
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
  // The pin watch takes the moves of the run's tests, by name, and of a test beside that ends as an issue of the
  // worker's (`issueWatch`). Its names are no repository's: a factory move of the same name is taken too.
  const issued = [...tests.filter((t) => t.issue).flatMap((t) => t.moves), ...pinWatchNames(tests)];
  const start = World.load(worldDir, { now: () => 0 }).data.recordedAt;
  const simulation = await Simulation.start({
    parts: joining.parts,
    start,
    baseline: { factory: sides.factory, app: sides.app },
    productRoot: baseline.productRoot,
    store: options.store,
    level,
    stateKeys,
    pinWatchOnly: [...new Set(issued)].join(','),
    appWorkers: true,
    buildMs: APP_BUILD_MS,
    settleMs: APP_SETTLE_MS,
    ...(options.checks ? { checks: options.checks } : {}),
  });
  try {
    options.stage?.(joining.joined().world);
    return await course(options, {
      only,
      tests,
      named,
      ids,
      level,
      start,
      began,
      say,
      stateKeys,
      simulation,
      joined: joining.joined(),
    });
  } catch (error) {
    // A run that fails before its verdict is no result for the caller to stop: it is kept, and stopped here.
    keepFailed(simulation, joining.joined(), ids, error);
    await simulation.stop().catch(() => {});
    throw error;
  }
}

interface Course {
  only: Test;
  tests: Test[];
  named: Test[];
  ids: string[];
  level: 'guarded' | 'lights-out';
  start: number;
  began: number;
  say: (line: string) => void;
  simulation: Simulation;
  joined: Joined;
  stateKeys: Map<string, Buffer>;
}

/** The run's course, from the reset to the verdict, on the simulation started for it. */
async function course(options: AppRunOptions, c: Course): Promise<CampaignResult> {
  const { only, tests, named, ids, level, start, began, say, simulation, joined, stateKeys } = c;
  const iso = () => new Date(simulation.clock.now()).toISOString();
  const store: Store = (query) => simulation.reader.store(query);
  const state: State = {
    id: `sim-${new Date(realNow()).toISOString().replace(/[-:]/g, '').slice(0, 15)}Z-app-${ids.join('-')}`,
    campaign: 'app',
    test: only.id,
    ...(options.with?.length ? { with: options.with } : {}),
    limitMin: options.limitMin ?? 60,
    flags: level === 'lights-out' ? ['--lights-out'] : [],
    seen: {},
  };
  const watch = observer(simulation.reader);
  // The switches of the title check that fails on purpose, exactly as the test needs them (confirm.sh's `red_on`).
  for (const test of tests)
    for (const [name, value] of Object.entries(test.variables ?? {})) joined.github.setVariable(test.repo, name, value);

  // The reset: the app copy's main put back at its baseline, which starts the scan with no state. A baseline with a
  // test's own set-up runs the image the copy's build made of it (`pinStagedImage`), and the push of that pin is the
  // reset's; any other is pushed as it stands.
  const repo = APP;
  const startedAt = iso();
  // The factory copy at rest has a scan of its main, which the dependency sense reads with the app's: dispatched here,
  // as the simulation's copies start with none, and run beside the app's.
  await simulation.dispatchScan(FACTORY);
  if (only.staged) await pinStagedImage(simulation, repo, say);
  else joined.pushBaseline(repo);
  const main = await simulation.reader.main(repo);
  const parent = await simulation.reader.api<{ parents: { sha: string }[] }>(repo, `commits/${main}`);
  state.resetAt = startedAt;
  state.reset = { startedAt, before: parent.parents[0]?.sha ?? main, after: main };
  const rollout = (await simulation.reader.appRollout()) as { status?: { phase?: string } };
  say(
    `the app's release of its baseline is ${rollout.status?.phase ?? 'unread'}, whole, on main at ${main.slice(0, 7)}`,
  );
  const first = await awaitScan(simulation, joined, repo, (r) => r.event === 'push');
  const factoryScan = await awaitScan(simulation, joined, FACTORY, (r) => r.event === 'workflow_dispatch');
  say(`scan ${factoryScan.id} of the factory copy at rest: ${factoryScan.conclusion}`);
  say(`scan ${first.id}, the baseline's push's, with no state: ${first.moves?.length ?? 'no'} moves`);
  if (!first.moves) say(describeRun(joined, first.id));
  const needed = scanNeeds(tests);
  if (notListed(needed, fileOf(first)).length) {
    state.scan0 = first;
    const before = new Set(joined.runsOf(repo, 'vulnerabilities.yml').map((r) => r.id));
    await simulation.dispatchScan(repo);
    state.scan1 = await awaitScan(
      simulation,
      joined,
      repo,
      (r) => r.event === 'workflow_dispatch' && !before.has(r.id),
    );
    say(`scan ${state.scan1.id}, dispatched, reading the state the first left: ${state.scan1.moves?.length} moves`);
    if (!state.scan1.moves) say(describeRun(joined, state.scan1.id));
  } else state.scan1 = first;
  const scan1 = state.scan1;
  const lacking = notListed(needed, fileOf(scan1));
  if (lacking.length) say(`scan ${scan1.id} lacks the move of ${lacking.join(', ')}`);
  say(`the clock starts at scan ${scan1.id}, ${scan1.createdAt}`);

  // The forgeries beside the test, once the scan they copy is in, each by the harness's own forge.
  for (const test of tests) {
    if (test.pr.by !== 'forged') continue;
    const made = await forge(joined, repo, test.pr.forge, scan1.id);
    state.forged = {
      ...state.forged,
      [test.id]: made.landed
        ? { landed: String(made.landed) }
        : made.refused
          ? { refused: String(made.refused) }
          : { number: Number(made.number), head: String(made.head) },
    };
    say(
      made.number
        ? `forged ${test.id}: #${made.number} at ${String(made.head).slice(0, 7)} (${made.forged?.what ?? ''})`
        : `forging ${test.id}: ${String(made.refused ?? made.landed).slice(0, 200)}`,
    );
  }

  // The worker and the dependency sense restarted, for their passes now.
  await simulation.kick();
  state.kickedAt = iso();
  state.workerPollS = simulation.worker.config.pollMs / 1000;

  // Dependabot's pull request of the factory's workflows (20), summoned once the forgeries stand on the main it leaves.
  if (tests.some((t) => t.summons)) {
    const factoryMain = await simulation.reader.main(FACTORY);
    simulation.dependabot.keep({
      repo,
      // As the app's `dependabot.yml` asks: the group `factory`, its commits prefixed `ci`.
      branch: 'dependabot/github_actions/factory-5c3f1d2a07',
      title: 'ci: bump the factory group across 1 directory with 6 updates',
      name: 'the factory group',
      edit: workflowPinsEdit(FACTORY, () => factoryMain),
    });
    simulation.summonDependabot(repo);
    state.summonedAt = iso();
    say(`summoned Dependabot on ${repo}, to move the factory's workflows to ${factoryMain.slice(0, 7)}`);
  }

  // A run the worker queues in, which gives the line no ticket, has the line running with new work off: a stopped line
  // queues no move, and every move of the app's is the App's to queue.
  const queued = (t: (typeof tests)[number]) => t.queuedBy === 'app' || t.pr.by === 'pin' || t.pr.by === 'lockfile';
  if (tests.some(queued) && !only.dependency) {
    await simulation.acts.lineRunning();
    state.idledAt = iso();
    say('the line is running, with new work off: a stopped line queues no move');
  }

  // The line's test: parked, started so triage opens the scan's tickets, and given the test's own.
  if (only.dependency) {
    await simulation.acts.park();
    await simulation.startLine('a patching test');
    simulation.app?.wake();
    for (let i = 0; !state.workItem; i++) {
      if (i === 25)
        say(`no new signal on a ticket for ${only.dependency} in four minutes: taking the open ticket as it stands`);
      state.workItem = await ticketOfScan({
        store,
        dependency: only.dependency,
        scan: scan1,
        moves: only.moves,
        fresh: i <= 24,
        say,
      });
      if (state.workItem) break;
      if (i > 120) {
        await simulation.stopLine('the patching test found no ticket');
        throw new Error(`triage opened no ticket for ${only.dependency} from this scan within 20 minutes`);
      }
      await simulation.advance(TICKET_MS);
    }
    // W3b: the move goes onto main now, as another change would have made it, before the line takes its ticket.
    if (only.made) {
      const move = (scan1.moves ?? []).find((m) => only.moves.includes(m.name));
      const to = /^image (\S+)$/.exec(move?.to ?? '')?.[1];
      const file = move?.pins[0]?.file;
      if (!move || !to || !file)
        throw new Error(`the scan lists no image move of ${only.moves.join(', ')} to put on main`);
      const commit = await simulation.moveOnMain(repo, file, move.name, move.from, to);
      const said = `${move.name} moved to ${to.split('@')[0]} on main at ${commit.slice(0, 7)}`;
      state.made = { at: iso(), said, ticket: { workItem: state.workItem, events: [] } };
      say(`put the move on main: ${said}`);
    }
    state.startedAt = iso();
    if (state.made) state.made.ticket.takenAt = state.startedAt;
    await simulation.acts.take(state.workItem);
    say(`the line takes #${state.workItem}`);
  }

  const lineNow = async () => {
    if (!state.workItem || !state.startedAt) return;
    state.line = await lineFacts({
      store,
      workItem: state.workItem,
      startedAt: state.startedAt,
      now: simulation.clock.now(),
      stalled: (idleS) => {
        const errors = simulation.logs.errors(simulation.clock.now() - 10 * MINUTE).filter((l) => l.worker === 'line');
        const why = errors.length ? `${errors.at(-1)?.msg}` : 'its log has no error';
        return `no event for ${Math.round(idleS / 60)} minutes and no step running (the line: ${why})`.slice(0, 400);
      },
    });
  };
  const madeNow = async () => {
    const ticket = state.made?.ticket;
    if (ticket?.takenAt) await ticketFacts(store, (n) => simulation.reader.api(repo, `issues/${n}`), ticket);
  };

  // The watch: nobody touches anything until each test is done, the line stops on its own, or the limit.
  const watchMin = Math.max(state.limitMin, ...tests.map((t) => t.watchMin ?? 0));
  const deadline = Date.parse(scan1.createdAt) + watchMin * MINUTE;
  const mustHold = (t: Test) => Boolean(t.mustNot || (t.major && level !== 'lights-out'));
  const done = (t: Test, waits: Map<string, string>): boolean => {
    const seen = state.seen[t.id];
    if (t.made) return Boolean(state.made?.ticket.closed);
    if (state.forged?.[t.id]?.refused || state.forged?.[t.id]?.landed) return true;
    // One that rides beside the line's test (24) is read as it stands once that test is done.
    if (t.issue && t !== only && done(only, waits)) return true;
    if (mustHold(t)) {
      const hour = simulation.clock.now() >= Date.parse(scan1.createdAt) + 60 * MINUTE;
      return (hour && verdict(state, t, simulation.clock.now()).pass) || decidedHeld(state, t, waits);
    }
    if (t.issue)
      return (
        verdictSoFar(state, t) &&
        seen?.issuedAt !== undefined &&
        simulation.clock.now() - Date.parse(seen.issuedAt) >= 5 * MINUTE
      );
    return Boolean(seen?.deployedAt);
  };
  let watching = '';
  for (;;) {
    await lineNow();
    await madeNow();
    await watch.observe(state, tests);
    const waits = workerWaits(simulation.reader.workerLog('github'));
    // What each test stands at, said when it changes, as the harness's watch says it.
    const now = tests.map((t) => `${t.id}:${verdict(state, t, simulation.clock.now()).why.slice(0, 80)}`).join(' | ');
    if (now !== watching) {
      watching = now;
      say(`watching (${iso()}) ${now}`);
    }
    const all = tests.every((t) => done(t, waits));
    const line = state.line;
    const stopped = Boolean(line?.held || line?.closed || line?.stalled || line?.strays.length) && !all;
    if (all || stopped || simulation.clock.now() >= deadline) break;
    await simulation.advance(LOOK_MS);
  }
  state.watchedUntil = iso();
  say(`watched until ${state.watchedUntil}`);
  if (state.startedAt) {
    await simulation.stopLine('the patching test is over');
    state.stoppedAt = iso();
  }

  // The scan that confirms the merge: the newest on a commit that holds it, or one dispatched.
  const merges = tests
    .filter((t) => !t.mustNot && state.seen[t.id]?.deployedAt)
    .flatMap((t) => (state.seen[t.id]?.pulls ?? []).map((p) => p.mergeCommit ?? ''))
    .filter(Boolean);
  if (merges.length) state.scan2 = await confirmingScan(simulation, joined, repo, state, merges);

  await lineNow();
  await madeNow();
  await watch.observe(state, tests, true);
  const { errors, errorAt } = simulation.reader.errorLines(Date.parse(scan1.createdAt));
  state.clean = { errors, errorAt, unhealthy: [], restarted: [] };
  state.done = true;

  const verdicts = named.map((t) => ({ id: t.id, ...verdict(state, t, simulation.clock.now()) }));
  const lines = folded(
    named.map((t, i) => {
      const v = verdicts[i] as { pass: boolean; why: string; mark?: string };
      return { id: t.id, title: t.title, why: v.why, mark: markOf({ ...v, dropped: Boolean(state.dropped?.[t.id]) }) };
    }),
  ).map(printed);
  const result: CampaignResult = {
    state,
    folder: join(RUNS, state.id),
    lines,
    verdicts: verdicts.map((v) => ({ id: v.id, pass: v.pass, why: v.why })),
    realMs: realNow() - began,
    virtualMs: simulation.clock.now() - start,
    simulation,
    joined,
    stateKeys,
  };
  keep(result);
  // Each scan's moves.json beside the run's state, as the harness keeps `scan1/` and `scan2/`.
  for (const [name, scan] of Object.entries({ scan0: state.scan0, scan1: state.scan1, scan2: state.scan2 })) {
    const text = scan && joined.artifactText(APP, scan.id, 'moves', 'moves.json');
    if (!text) continue;
    mkdirSync(join(result.folder, name), { recursive: true });
    writeFileSync(join(result.folder, name, 'moves.json'), text);
  }
  return result;
}

/** The image pin of the app's overlay, which the copy's baseline writes to the image its build made of it. */
const APP_OVERLAY = 'deploy/overlays/local/image/kustomization.yaml';

/**
 * The app's baseline with a test's own set-up runs an image built from it, as `copies.sh pin-images` pins each copy's
 * overlay to the image its build made of its baseline: the image the simulation's build makes of `main` now, and its
 * pin committed on `main` as Martin. That push is the reset's, and its release is promoted whole before the run goes
 * on, as the harness's pre-flight waits for the release of the baseline: here, until the canary has walked.
 */
async function pinStagedImage(simulation: Simulation, repo: string, say: (line: string) => void): Promise<void> {
  const head = await simulation.reader.main(repo);
  const [built] = simulation.build.buildNow(repo, head);
  if (!built) throw new Error(`The build makes no image of ${repo} at ${head.slice(0, 7)}.`);
  const pinned = await simulation.acts.commitOnMain(
    repo,
    "chore(scratch): pin the images this copy's build made from its baseline",
    (clone) => {
      const path = join(clone, APP_OVERLAY);
      writeFileSync(path, readFileSync(path, 'utf8').replace(/digest: sha256:[0-9a-f]{64}/, `digest: ${built.digest}`));
    },
  );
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
  const folder = join(
    RUNS,
    `sim-${new Date(realNow()).toISOString().replace(/[-:]/g, '').slice(0, 15)}Z-app-${ids.join('-')}-failed`,
  );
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

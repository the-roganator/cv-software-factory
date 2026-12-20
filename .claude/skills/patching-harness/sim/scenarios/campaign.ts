/**
 * A factory campaign, as the harness runs one (`../../bin/harness.ts factory`, a small run of `--only` tests), in the
 * simulation: the copies at their baseline, the level Guarded and the line running with new work off, the pin watch
 * held at no move. The baseline's push starts the scan with no state; the run stands on the scan after it, dispatched
 * once the first is in, which reads the state it left with its sightings put back (`SCRATCH_CONTENT_SEEN_DAYS_AGO`),
 * and gives the pin watch the run's moves then, its worker started again so it reads the scan at once. Then nobody
 * touches anything: the run watches until each test is done (deployed, held for good, or an issue with no pull
 * request beside it), reads the next scan on a commit that holds every merge, and judges each test.
 *
 * What it observes, how it watches and how it judges are the core's, the harness's own (`../../core/`): `observe`
 * through the simulation's `Reader`, the watch's rules (`watch.ts`: when a test is decided, a hold decided once, a
 * major dropped, the scans that confirm), then `verdict`, into the same `State` and the same lines. What it does on
 * them (a scan dispatched, Martin's review posted, the clock moved on) is the simulation's.
 */
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Database } from '../../../../../packages/store/test/postgres.ts';
import { markOf, notListed, pickScan, type ScanRun, type YoungSetUp, youngStands } from '../../bin/decide.ts';
import { BIN, STATE } from '../../bin/paths.ts';
import { TESTS } from '../../core/catalogue.ts';
import { observer } from '../../core/observe.ts';
import { fileOf, pinWatchNames, type Scan, type State, scanNeeds } from '../../core/state.ts';
import { folded, printed, verdict } from '../../core/verdict.ts';
import {
  changesToAsk,
  changesWords,
  confirmMerges,
  confirms,
  dropMajorsNotFirst,
  forgedOf,
  LIMIT_MIN,
  look,
  majorToFollow,
  readsWorkerLog,
  watchUntil,
} from '../../core/watch.ts';
import { type SimBaseline, simBaseline } from '../baseline.ts';
import { type Joined, joinParts } from '../join.ts';
import type { CheckRule } from '../orchestrator/checks.ts';
import { realNow } from '../orchestrator/clock.ts';
import { SCRATCH } from '../orchestrator/product.ts';
import { Simulation } from '../orchestrator/simulation.ts';
import { cpuProfile, mark, PROFILING, profile, profileTo } from '../profile.ts';
import { World } from '../world/world.ts';
import { findOpening, keep as keepOpening, Lock, openingKey, rulesText, storeCounts, unkeepable } from './opening.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** The world recorded for the harness's baseline, by the two commits it is of: `<factory>-<app>`, short. */
export const WORLDS = join(STATE, 'sim', 'worlds');

/** How long a scan may take in virtual time before the run says it never finished: its job's own limit. */
const SCAN_LIMIT_MS = 3 * HOUR;
/** How often the watch looks, in virtual time: the harness's poll. */
const LOOK_MS = 2 * MINUTE;
/** The days the copy's scan puts a sighting back (`SCRATCH_CONTENT_SEEN_DAYS_AGO`), as `copies.sh reset` sets it. */
const CONTENT_SEEN_DAYS_AGO = 14;

export interface CampaignOptions {
  /** The tests, by id: each a factory test the simulation proves (`proof: 'both'`). */
  only: string[];
  /** The run's store, `createDatabase`'s. */
  store: Database;
  /** The checks' verdicts: green unless a rule says otherwise. */
  checks?: CheckRule[];
  /** Minutes from the scan the run stands on to the last deploy: the harness's default. */
  limitMin?: number;
  /** The baseline (the harness's, with the code under test on it, by default). */
  baseline?: SimBaseline;
  /** Where the world is recorded: the one for the baseline's commits by default. */
  world?: string;
  /** Each line the run says, as it says it. */
  say?: (line: string) => void;
  /** The run's folder, its bare repositories and every job's files, kept after it; a temporary one, removed, by default. */
  root?: string;
  /** The virtual time the run starts at: the world's recording's by default. */
  start?: number;
  /** What the run's folder is named for, after its time: its tests by default. */
  label?: string;
  /** What a scenario changes of the world before anything reads it (a release published, an advisory staged). */
  edit?: (world: World) => void;
  /**
   * What the world does at each look of the watch, before it reads (21: a release published once a move's pull request
   * is open, and the scans that list it). Never a touch of a pull request: the watch is nobody touching anything.
   */
  during?: (run: {
    simulation: Simulation;
    joined: Joined;
    state: State;
    say: (line: string) => void;
  }) => Promise<void>;
  /**
   * young.ts's set-up the baseline carries (its `young.json`), for a test that stands on it (37, 38): the pre-flight
   * reads it as the harness's does (decide.ts's `youngStands`), and the entry its pull request must take out with it.
   */
  young?: YoungSetUp;
  /**
   * Whether the opening is taken up where one is kept, and kept where none is (`opening.ts`): yes, unless false, or
   * unless the run changes its ground otherwise than the opening's key says (`start`, `edit`, `during`, `young`).
   */
  opening?: boolean;
}

export interface CampaignResult {
  state: State;
  /** Where the run is kept: its lines, its state and every run's log (the state folder's `sim/runs/<id>/`). */
  folder: string;
  /** One line a test, as the harness prints them. */
  lines: string[];
  /** Each test's verdict. */
  verdicts: { id: string; pass: boolean; why: string }[];
  /** The real time the run took, start to verdict, and the virtual time it spanned. */
  realMs: number;
  virtualMs: number;
  simulation: Simulation;
  joined: Joined;
  /** Each repository's key for its scan's state, as the scratch cluster's Secret holds it for the worker. */
  stateKeys: Map<string, Buffer>;
}

/** The world for a baseline: its folder in the state folder's `sim/worlds/`, named for both commits. */
export function worldFor(baseline: SimBaseline): string {
  return join(WORLDS, `${baseline.baselineCommit.slice(0, 8)}-${appCommit(baseline).slice(0, 7)}`);
}

function appCommit(baseline: SimBaseline): string {
  return execGit(baseline.app, ['rev-parse', 'HEAD']);
}

const run = promisify(execFile);
const execGit = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** Runs a factory campaign of the tests named, to their verdicts. The caller stops `simulation` after. */
export async function runFactory(options: CampaignOptions): Promise<CampaignResult> {
  const began = realNow();
  const baseline = options.baseline ?? simBaseline();
  const worldDir = options.world ?? worldFor(baseline);
  const opened = options.start ?? World.recordedAt(worldDir);
  // The pre-flight of a test that stands on young.ts's set-up, as the harness's: staged at its rating, inside its
  // time, built into the baseline; the lockfile's entry its pull request must take out is the day's.
  const young: NonNullable<State['young']> = {};
  const named = options.only.map((id) => {
    const test = TESTS.find((t) => t.id === id);
    if (!test) throw new Error(`No test ${id} in the catalogue.`);
    if (test.campaign !== 'factory') throw new Error(`Test ${id} is not the factory's.`);
    if (test.proof !== 'both') throw new Error(`Test ${id} is proven by the harness alone: ${test.proof.harness}`);
    if (!test.young) return test;
    const built = execGit(baseline.factory, ['log', '--format=%s', '-40']);
    const stands = youngStands({ id, young: test.young }, options.young, built, opened);
    if ('fault' in stands) throw new Error(`pre-flight, no verdict for ${id}: ${stands.fault}`);
    young[id] = stands.removes;
    return { ...test, removes: stands.removes };
  });
  // The tests still watched: a test dropped with no verdict leaves this, and is reported as the harness reports it.
  const tests = [...named];
  const say = options.say ?? (() => {});
  // The opening kept by an earlier campaign on the same ground, where this one would run it alike (`opening.ts`): never
  // for a run that starts at another time or changes its world, which the opening's key does not hold.
  const opens =
    options.opening !== false && options.start === undefined && !options.edit && !options.during && !options.young;
  const settings = { contentSeenDaysAgo: 14, level: 'guarded', line: 'running', checks: rulesText(options.checks) };
  const key = openingKey(baseline, appCommit(baseline), worldDir, settings);
  const found = opens ? await findOpening(key, say) : new Lock(undefined);
  const taken =
    found instanceof Lock || !notListed(scanNeeds(tests), fileOf(found.outcome.scan0)).length ? undefined : found;
  const lock = found instanceof Lock && opens ? found : undefined;
  const stateKeys =
    taken?.stateKeys ??
    new Map([
      [SCRATCH.factory, randomBytes(32)],
      [SCRATCH.app, randomBytes(32)],
    ]);
  const joining = joinParts({
    world:
      taken?.world ??
      ((clock) => {
        const world = World.load(worldDir, clock);
        options.edit?.(world);
        return world;
      }),
    stateKeys,
    contentSeenDaysAgo: CONTENT_SEEN_DAYS_AGO,
    ...(options.root ? { root: options.root } : {}),
    resume: taken?.resume,
  });
  const start = taken?.start ?? opened;
  const simulation = await Simulation.start({
    parts: joining.parts,
    start,
    baseline: { factory: baseline.factory, app: baseline.app },
    productRoot: baseline.productRoot,
    store: options.store,
    level: 'guarded',
    line: 'running',
    stateKeys,
    pinWatchOnly: '',
    ...(options.checks ? { checks: options.checks } : {}),
  }).catch((error: unknown) => {
    lock?.release();
    throw error;
  });
  const joined = joining.joined();
  mark('the simulation started');
  const repo = SCRATCH.factory;
  const iso = () => new Date(simulation.clock.now()).toISOString();
  const state: State = {
    // The harness's own form, `<start>-factory`, with the real time it began and the tests, as runs share a world's start.
    id: `sim-${new Date(realNow()).toISOString().replace(/[-:]/g, '').slice(0, 15)}Z-factory-${options.label ?? (options.only.length > 4 ? 'campaign' : options.only.join('-'))}`,
    campaign: 'factory',
    only: options.only,
    limitMin: options.limitMin ?? LIMIT_MIN.factory,
    flags: [],
    seen: {},
    contentSeenDaysAgo: CONTENT_SEEN_DAYS_AGO,
    held: { at: iso() },
    ...(Object.keys(young).length ? { young } : {}),
  };
  const watch = observer(simulation.reader);
  profileTo(join(RUNS, state.id));

  const needed = scanNeeds(tests);
  if (taken) {
    // The opening as the campaign that kept it ran it, and the simulation where it left it.
    await taken.into(simulation);
    Object.assign(state, { resetAt: taken.outcome.resetAt, reset: taken.outcome.reset });
    state.scan0 = taken.outcome.scan0;
    state.scan1 = taken.outcome.scan1;
    for (const line of taken.outcome.said) say(line);
    say(`the opening taken up as kept (${taken.key}), at ${iso()}`);
    mark('the opening taken up');
  } else
    try {
      const said: string[] = [];
      const saying = (line: string) => {
        said.push(line);
        say(line);
      };
      const storeBefore = lock ? await storeCounts(options.store) : '';
      // The reset's push of the baseline, which starts the scan with no state.
      const main = await simulation.reader.main(repo);
      const parent = await simulation.reader.api<{ parents: { sha: string }[] }>(repo, `commits/${main}`);
      state.resetAt = iso();
      state.reset = { startedAt: iso(), before: parent.parents[0]?.sha ?? main, after: main };
      joined.pushBaseline(repo);
      const first = await awaitScan(simulation, joined, repo, (r) => r.event === 'push');
      mark('the first scan in');
      saying(`scan ${first.id}, the baseline's push's, with no state: ${first.moves?.length ?? 'no'} moves`);
      if (!first.moves) saying(describeRun(joined, first.id));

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
        mark('the dispatched scan in');
        saying(
          `scan ${state.scan1.id}, dispatched, reading the state the first left: ${state.scan1.moves?.length} moves`,
        );
        if (!state.scan1.moves) saying(describeRun(joined, state.scan1.id));
        // Kept for the campaigns after, where nothing of it is still under way or outside what is kept.
        const why = lock && unkeepable(simulation, storeBefore, await storeCounts(options.store));
        if (lock && why) say(`the opening is not kept: ${why}`);
        else if (lock) {
          const outcome = { resetAt: state.resetAt, reset: state.reset, scan0: first, scan1: state.scan1, said };
          keepOpening(key, simulation, joined, worldDir, start, stateKeys, outcome);
          mark('the opening kept');
        }
      } else state.scan1 = first;
    } finally {
      lock?.release();
    }
  const lacking = notListed(needed, fileOf(state.scan1));
  if (lacking.length) say(`scan ${state.scan1.id} lacks the move of ${lacking.join(', ')}`);

  // A test of a pin's major whose scan lists a move within the major first has no major to judge: it is dropped, with
  // why, as the harness drops it, and the move within the major still opens and merges.
  for (const { id, why } of dropMajorsNotFirst(state, tests))
    say(`pre-flight, no verdict for ${id}, which is dropped from this run: ${why}`);

  // The forgeries, once the scan they copy is in, each by the harness's own forge, told that scan.
  for (const test of tests) {
    if (test.pr.by !== 'forged') continue;
    const made = await forge(joined, repo, test.pr.forge, state.scan1.id);
    state.forged = { ...state.forged, [test.id]: forgedOf(made) };
    say(
      made.number
        ? `forged ${test.id}: #${made.number} at ${String(made.head).slice(0, 7)} (${made.forged?.what ?? ''})`
        : `forging ${test.id}: ${String(made.refused ?? made.landed).slice(0, 200)}`,
    );
  }

  mark('forged');
  // The pin watch given the run's moves, and started again so it reads the scan now.
  simulation.worker.watchOnly(pinWatchNames(tests).join(','));
  await simulation.kick();
  state.kickedAt = iso();
  state.workerPollS = simulation.worker.config.pollMs / 1000;
  state.held = { at: state.held?.at ?? iso(), released: iso() };
  state.startedAt = iso();
  say(`the clock starts at scan ${state.scan1.id}, ${state.scan1.createdAt}`);

  // The watch: nobody touches anything until each test is done, or the limit, by the harness's own rules
  // (`../../core/watch.ts`).
  const deadline = watchUntil(state, tests);
  for (;;) {
    await options.during?.({ simulation, joined, state, say });
    await watch.observe(state, tests);
    const ask = changesToAsk(state, tests);
    if (ask) {
      await simulation.review(ask.test.repo, ask.pull.number, 'REQUEST_CHANGES', changesWords(ask.test));
      state.review = { number: ask.pull.number, head: ask.pull.head, at: iso(), pending: ask.pending };
      say(
        `asked for changes on #${ask.pull.number} at ${ask.pull.head.slice(0, 7)}, as Martin, while ${ask.pending.join(', ') || 'no required check'} still ran`,
      );
    }
    const now = simulation.clock.now();
    const log = readsWorkerLog(state, tests) ? simulation.reader.workerLog('github') : '';
    const looked = look(state, tests, { now, log });
    for (const { id, head } of looked.held) say(`${id} is held: decided at ${head.slice(0, 7)}`);
    for (const { id, why } of looked.certain) say(`${id} has failed, whatever comes: ${why}`);
    if (looked.over || now >= deadline) break;
    await simulation.advance(Math.min(LOOK_MS, Math.max(1_000, deadline - now)));
  }
  state.watchedUntil = iso();
  mark('watched');
  say(`watched until ${state.watchedUntil}`);

  // The scan that confirms the merges: the newest on a commit that holds them all, or one dispatched.
  if (confirms(state, tests))
    state.scan2 = await confirmingScan(simulation, joined, repo, state, confirmMerges(state, tests));

  mark('the confirming scan in');
  await watch.observe(state, tests, true);
  // Test 2's major, where the confirming scan does not list it yet: one more scan, which reads the state that one left.
  const major = majorToFollow(state, tests);
  if (major) {
    const before = new Set(joined.runsOf(repo, 'vulnerabilities.yml').map((r) => r.id));
    await simulation.dispatchScan(repo);
    state.scan3 = await awaitScan(
      simulation,
      joined,
      repo,
      (r) => r.event === 'workflow_dispatch' && !before.has(r.id),
    );
    say(
      `a later scan, for the major ${major.name} is to be followed by: ${state.scan3.id}, ${state.scan3.moves?.length ?? 'no'} moves`,
    );
  }
  const since = Date.parse(state.scan1.createdAt);
  const { errors, errorAt } = simulation.reader.errorLines(since);
  state.clean = { errors, errorAt, unhealthy: [], restarted: [] };
  state.done = true;

  // As the harness reports a run: every test named, one dropped marked so, and the pins of a test judged on either of
  // them (4) folded into that test's one line.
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
  return result;
}

/** Where the simulation keeps its runs, beside the harness's: the state folder's `sim/runs/`. */
export const RUNS = join(STATE, 'sim', 'runs');

/** The run's lines with how long it took, as a scenario prints them. */
export function summary(result: CampaignResult): string {
  return [
    ...result.lines,
    `real time ${(result.realMs / 60_000).toFixed(1)} min, virtual ${(result.virtualMs / 3_600_000).toFixed(1)} h; kept in ${result.folder}`,
  ].join('\n');
}

/** Keeps a run: its lines, its state as the harness keeps one, and every workflow run's account and the workers' logs. */
export function keep(result: CampaignResult): void {
  mkdirSync(result.folder, { recursive: true });
  writeFileSync(join(result.folder, 'verdicts.txt'), `${summary(result)}\n`);
  writeFileSync(join(result.folder, 'state.json'), `${JSON.stringify(result.state, null, 2)}\n`);
  const out: string[] = [];
  for (const run of result.joined.runner.runs()) {
    out.push(
      `=== run ${run.id} ${run.workflow} ${run.event} ${run.headSha.slice(0, 7)}: ${run.conclusion ?? 'running'}`,
    );
    for (const job of run.jobs) {
      out.push(`--- ${job.name}: ${job.conclusion}${job.stubbed ? ' (stubbed)' : ''}`);
      if (!job.stubbed) out.push(job.log);
    }
  }
  writeFileSync(join(result.folder, 'runs.log'), `${out.join('\n')}\n`);
  if (PROFILING) writeFileSync(join(result.folder, 'profile.json'), `${JSON.stringify(profile(), null, 2)}\n`);
  void cpuProfile().then((cpu) => cpu && writeFileSync(join(result.folder, 'cpu.cpuprofile'), cpu));
  writeFileSync(
    join(result.folder, 'workers.log'),
    `${result.simulation.logs.lines.map((l) => JSON.stringify(l)).join('\n')}\n`,
  );
}

/** What the forge says it made: its pull request and head, or GitHub's refusal of the push. */
export interface Forged {
  number?: number;
  head?: string;
  refused?: string;
  landed?: string;
  forged?: { what?: string };
}

/**
 * The harness's forge (`../../bin/forge.ts`), run as the harness runs it, in a process the simulation fences as a step:
 * its reads through the runner's `gh` as Martin's login, its registry through the world's crane, its writes through
 * `fetch` to the fake GitHub as the scratch App, whose key a `security` of the scenario's own hands it, as the
 * Keychain hands the harness the real scratch App's. The key is the fake GitHub's, made for the run.
 */
export async function forge(joined: Joined, repo: string, test: string, scan: number): Promise<Forged> {
  const stdout = await runForge(joined, repo, [test, '--scan', String(scan)]);
  return JSON.parse(stdout.slice(stdout.indexOf('{'))) as Forged;
}

/** The forge run with these arguments, fenced as `forge` runs it: what it printed. */
export async function runForge(joined: Joined, repo: string, args: string[]): Promise<string> {
  const test = args[0] ?? '';
  const shims = mkdtempSync(join(tmpdir(), 'sim-forge-'));
  try {
    const key = Buffer.from(joined.github.apps.factory.privateKey).toString('base64');
    writeFileSync(
      join(shims, 'security'),
      `#!/bin/sh\n# The Keychain's scratch App key, as the fake GitHub made it.\nprintf '%s\\n' '${key}'\n`,
      {
        mode: 0o700,
      },
    );
    const env = joined.runner.toolEnvironment(`forge-${test}`, repo, { GH_TOKEN: joined.github.tokenFor('mrogan') }, [
      shims,
    ]);
    const { stdout } = await run('node', [join(BIN, 'forge.ts'), ...args], {
      cwd: BIN,
      env,
      timeout: 5 * MINUTE,
      maxBuffer: 64 * 1024 * 1024,
    }).catch((error: { stderr?: string; message: string }) => {
      throw new Error(`The forge could not make ${test}: ${(error.stderr || error.message).trim().slice(-1500)}`);
    });
    return stdout;
  } finally {
    rmSync(shims, { recursive: true, force: true });
  }
}

export type RunOf = ReturnType<Joined['runsOf']>[number];

/** Waits for a scan of `main` the predicate picks to finish, and reads it as the harness's `awaitScan` does. */
export async function awaitScan(
  simulation: Simulation,
  joined: Joined,
  repo: string,
  pick: (run: RunOf) => boolean,
): Promise<Scan> {
  const found = () => joined.runsOf(repo, 'vulnerabilities.yml').find((r) => pick(r) && r.event !== 'pull_request');
  const result = await simulation.run(() => Boolean(found()?.conclusion), SCAN_LIMIT_MS);
  const run = found();
  if (!result.reached || !run)
    throw new Error(
      `No scan of ${repo} finished within ${SCAN_LIMIT_MS / MINUTE} virtual minutes: ${run ? `run ${run.id} is still going` : 'none started'}`,
    );
  return scanOf(simulation, joined, repo, run.id);
}

/** A finished scan, with what its `moves.json` lists and says waits. */
export async function scanOf(simulation: Simulation, joined: Joined, repo: string, id: number): Promise<Scan> {
  const run = await simulation.reader.firstPage<{ created_at: string; conclusion: string }>(repo, `actions/runs/${id}`);
  const scan: Scan = { id, createdAt: run.created_at, conclusion: run.conclusion };
  const text = joined.artifactText(repo, id, 'moves', 'moves.json');
  if (text) {
    const file = JSON.parse(text) as { moves?: Scan['moves']; waiting?: unknown };
    if (file.moves) scan.moves = file.moves;
    scan.waiting = file.waiting;
  }
  return scan;
}

/**
 * The scan that confirms the run's merges (the harness's `confirmingScan`): the newest finished scan of `main` on a
 * commit that holds every merge and left a `moves.json`, waiting for one under way, dispatching one where none is.
 */
export async function confirmingScan(
  simulation: Simulation,
  joined: Joined,
  repo: string,
  state: State,
  merges: string[],
): Promise<Scan | undefined> {
  const spent = new Set<number>();
  const past = new Map<string, boolean>();
  for (let tries = 0; tries < 6; tries++) {
    const runs: (ScanRun & { holds: boolean })[] = [];
    for (const r of joined.runsOf(repo, 'vulnerabilities.yml')) {
      if (r.id === state.scan1?.id || r.id === state.scan0?.id || r.event === 'pull_request') continue;
      const holds = await allPast(simulation, repo, merges, r.headSha, past);
      runs.push({
        id: r.id,
        event: r.event,
        status: r.conclusion ? 'completed' : 'in_progress',
        conclusion: r.conclusion ?? null,
        headSha: r.headSha,
        // A run's id grows with the time it was made, which is all the pick orders by.
        createdAt: String(r.id).padStart(12, '0'),
        holds,
      });
    }
    const pick = pickScan(runs, (sha) => runs.find((r) => r.headSha === sha)?.holds ?? false, spent);
    if ('dispatch' in pick) {
      await simulation.dispatchScan(repo);
      await simulation.run(() => false, 0);
      continue;
    }
    const id = 'wait' in pick ? pick.wait.id : pick.use.id;
    const scan = await awaitScan(simulation, joined, repo, (r) => r.id === id);
    if (scan.moves) return scan;
    spent.add(id);
  }
  return undefined;
}

async function allPast(
  simulation: Simulation,
  repo: string,
  merges: string[],
  head: string,
  known: Map<string, boolean>,
): Promise<boolean> {
  for (const merge of merges) {
    const key = `${merge} ${head}`;
    if (!known.has(key)) known.set(key, await simulation.reader.past(repo, merge, head));
    if (!known.get(key)) return false;
  }
  return true;
}

/** What a run did, job by job, with the end of each failed job's log: what a scenario says of a scan that left no moves. */
export function describeRun(joined: Joined, id: number): string {
  const run = joined.runner.run(id);
  if (!run) return `run ${id}: the runner has no such run`;
  const lines = [`run ${id} (${run.workflow}, ${run.event}): ${run.conclusion ?? 'running'}`];
  for (const job of run.jobs) {
    lines.push(`  ${job.name}: ${job.conclusion}${job.stubbed ? ' (stubbed)' : ''}`);
    if (job.conclusion !== 'failure') continue;
    const failed = job.steps.find((step) => step.outcome === 'failure');
    if (failed) lines.push(`    failed at: ${failed.name}`);
    lines.push(
      ...job.log
        .split('\n')
        .slice(-40)
        .map((line) => `    | ${line}`),
    );
  }
  return lines.join('\n');
}

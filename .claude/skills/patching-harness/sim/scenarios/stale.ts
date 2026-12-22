/**
 * Test 31 in the simulation: `../../bin/stale-issue.sh`'s case on the factory copy, step for step, judged after each
 * step by the core's `staleIssue` (`../../core/stale.ts`), which holds the script's rules.
 *
 *   1. A reset with the worker stopped, the scan with no state its push starts, and the scan after it, which lists the
 *      moves.
 *   2. The worker started on that second scan, its pin watch taking 6, 7a, 9 and 15's moves (`harness.ts only`), so
 *      6, 7a and 9's one pull request carries Playwright's move with the lockfile's, and merges, nobody touching it.
 *      The first scan after the merge reads the images built before it: 31 is that scan, read by `routes.ts`.
 *
 * Every wait has the script's limit, in virtual time, and one that runs out ends the case with NO VERDICT and what it
 * waited for. The run is kept as a campaign's is, with the script's own files beside it (its scans' `moves.json` and
 * its log). `startCase` is the case's frame, which 32's case (`held-issue.ts`) stands on too.
 */
// biome-ignore-all lint/suspicious/noExplicitAny: it reads GitHub's JSON as the fake gives it, untyped
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from '../../../../../packages/store/test/postgres.ts';
import { majorBranch, pinBranch } from '../../bin/decide.ts';
import type { Scan as RoutesScan } from '../../bin/routes.ts';
import { TESTS } from '../../core/catalogue.ts';
import { type Seen, staleIssue } from '../../core/stale.ts';
import { pinWatchNames, type Scan, type State } from '../../core/state.ts';
import { type SimBaseline, simBaseline } from '../baseline.ts';
import { joinParts } from '../join.ts';
import { realNow } from '../orchestrator/clock.ts';
import { SCRATCH } from '../orchestrator/product.ts';
import { Simulation } from '../orchestrator/simulation.ts';
import { World } from '../world/world.ts';
import { type CampaignResult, describeRun, keep, RUNS, scanOf, worldFor } from './campaign.ts';

export const MINUTE = 60_000;
/** How often a wait looks, in virtual time. */
const LOOK_MS = MINUTE;

export interface CaseOptions {
  /** The run's store, `createDatabase`'s. */
  store: Database;
  /** The baseline: the harness's, with the code under test on top. */
  baseline?: SimBaseline;
  /** Where the world is recorded: the one for the baseline's commits by default. */
  world?: string;
  /** Each line the case says, as it says it. */
  say?: (line: string) => void;
}

export interface CaseResult extends CampaignResult {
  seen: unknown;
}

/**
 * A case of one script's on the factory copy, at Guarded with the line running and the watch held at no move: the
 * simulation, the run's state as the harness keeps one, and the waits and readings every step of the case uses.
 */
export async function startCase(options: CaseOptions, name: string, only: string[]) {
  const began = realNow();
  const baseline = options.baseline ?? simBaseline();
  const stateKeys = new Map([
    [SCRATCH.factory, randomBytes(32)],
    [SCRATCH.app, randomBytes(32)],
  ]);
  const worldDir = options.world ?? worldFor(baseline);
  const joining = joinParts({ world: (clock) => World.load(worldDir, clock), stateKeys, contentSeenDaysAgo: 14 });
  const start = World.load(worldDir, { now: () => 0 }).data.recordedAt;
  // Guarded, the line running with new work off (`level.sh guarded`, `stop.sh running`), the watch held at no move.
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
  });
  const joined = joining.joined();
  const repo = SCRATCH.factory;
  const now = () => simulation.clock.now();
  const iso = (at = now()) => new Date(at).toISOString();
  const log: string[] = [];
  const say = (line: string) => {
    log.push(`${iso().slice(11, 19)}Z ${line}`);
    options.say?.(line);
  };
  const state: State = {
    id: `sim-${new Date(realNow()).toISOString().replace(/[-:]/g, '').slice(0, 15)}Z-${name}`,
    campaign: 'factory',
    only,
    limitMin: 0,
    flags: [],
    seen: {},
  };
  const files: Record<string, string> = {};

  /** Looks every minute until `look` finds something, or `limitMs` has passed: what it found, or undefined. */
  const within = async <T>(limitMs: number, look: () => Promise<T | undefined>): Promise<T | undefined> => {
    const deadline = now() + limitMs;
    for (;;) {
      await simulation.run(() => false, 0);
      const found = await look();
      if (found !== undefined || now() >= deadline) return found;
      const was = now();
      await simulation.advance(Math.min(LOOK_MS, deadline - now()));
      // Nothing left in the loop to move the clock: nothing more will happen to look for.
      if (now() === was) return look();
    }
  };
  const created = new Map<number, string>();
  /** The first finished scan of `main` made at or after a time, its id: the script's `scan_after`. */
  /**
   * The first scan of `main` started at `since` or later that finished, past the run `past`: two dispatched at one
   * virtual time are told apart by their ids, so a step's scan is never an earlier step's.
   */
  const scanAfter = (since: number, minutes: number, past = 0) =>
    within(minutes * MINUTE, async () => {
      const after: { id: number; at: string }[] = [];
      for (const run of joined.runsOf(repo, 'vulnerabilities.yml')) {
        if (run.event === 'pull_request' || !run.conclusion || run.conclusion === 'cancelled') continue;
        if (run.id <= past) continue;
        if (!created.has(run.id))
          created.set(run.id, (await simulation.reader.firstPage(repo, `actions/runs/${run.id}`)).created_at);
        const at = created.get(run.id) ?? '';
        if (at >= iso(since)) after.push({ id: run.id, at });
      }
      return after.sort((a, b) => a.at.localeCompare(b.at) || a.id - b.id)[0]?.id;
    });
  /** A scan's `moves.json` as text, kept in the run's folder under `name`, and its reading in the run's state. */
  const movesOf = async (id: number, name: string) => {
    const text = joined.artifactText(repo, id, 'moves', 'moves.json');
    if (text) files[`${name}/moves.json`] = text;
    else say(describeRun(joined, id));
    return text;
  };
  const scan = (id: number): Promise<Scan> => scanOf(simulation, joined, repo, id);

  /** The case kept, its lines said, as a campaign's run is. */
  const finish = (lines: string[], seen: unknown): CaseResult => {
    state.done = true;
    for (const line of lines) say(line);
    const result: CaseResult = {
      state,
      folder: join(RUNS, state.id),
      lines,
      verdicts: lines.map((line) => {
        const [id = '', word = '', , ...why] = line.split('  ');
        return { id, pass: word === 'PASS', why: why.join('  ') };
      }),
      realMs: realNow() - began,
      virtualMs: now() - start,
      simulation,
      joined,
      stateKeys,
      seen,
    };
    keep(result);
    for (const [file, text] of Object.entries({ ...files, 'log.txt': `${log.join('\n')}\n` })) {
      mkdirSync(join(result.folder, file, '..'), { recursive: true });
      writeFileSync(join(result.folder, file), text);
    }
    writeFileSync(join(result.folder, 'seen.json'), `${JSON.stringify(seen, null, 2)}\n`);
    return result;
  };

  /**
   * The reset with the worker stopped, and the two scans: its push's, with no state, and the one after it, which lists
   * the moves. The second's id and `moves.json`, or why the case has no verdict.
   */
  const reset = async (): Promise<{ s1: number; moves: string; t0: number } | { ranOut: string }> => {
    await simulation.worker.pause();
    const t0 = now();
    const main = await simulation.reader.main(repo);
    const parent = await simulation.reader.api<{ parents: { sha: string }[] }>(repo, `commits/${main}`);
    state.resetAt = iso();
    state.reset = { startedAt: iso(), before: parent.parents[0]?.sha ?? main, after: main };
    joined.pushBaseline(repo);
    const s0 = await scanAfter(t0, 25);
    if (s0 === undefined) return { ranOut: 'no scan of main finished in 25 minutes of the reset' };
    state.scan0 = await scan(s0);
    say(`scan ${s0}, the first after the reset, with no state`);
    const t1 = now();
    await simulation.dispatchScan(repo);
    const s1 = await scanAfter(t1, 25, s0);
    if (s1 === undefined) return { ranOut: `the scan after ${s0} did not finish in 25 minutes` };
    const moves = await movesOf(s1, 'scan1');
    if (!moves) return { ranOut: `scan ${s1} left no moves.json` };
    state.scan1 = await scan(s1);
    say(`scan ${s1}, which read its state: the worker starts on it`);
    return { s1, moves, t0 };
  };

  /** The worker started on the run's last scan, its pin watch taking the tests' moves (`harness.ts only`). */
  const release = async (ids: string[]) => {
    simulation.worker.watchOnly(pinWatchNames(TESTS.filter((t) => ids.includes(t.id))).join(','));
    await simulation.kick();
    state.kickedAt = iso();
    state.startedAt = iso();
  };

  /** The first pull request of the pin watch's merged since a time whose head `head` matches, in an hour. */
  const mergedSince = (since: number, head: (ref: string) => boolean) =>
    within(60 * MINUTE, async () => {
      const closed = await simulation.reader.api<any[]>(repo, 'pulls?state=closed&per_page=100');
      return closed.find(
        (p) =>
          p.merged_at &&
          Date.parse(p.merged_at) >= since &&
          String(p.head?.ref).startsWith('factory/pin/') &&
          head(p.head.ref),
      );
    });

  return {
    simulation,
    joined,
    repo,
    state,
    files,
    now,
    iso,
    say,
    within,
    scanAfter,
    movesOf,
    scan,
    finish,
    reset,
    release,
    mergedSince,
  };
}

/** Runs 31's case to its verdict. The caller stops `simulation` after. */
export async function runStale(options: CaseOptions): Promise<CaseResult> {
  const c = await startCase(options, 'stale-issue', ['31']);
  const seen: Seen = {};
  const finish = () => c.finish([staleIssue(seen).line], seen);
  const noVerdict = (why: string) => {
    seen.ranOut = why;
    return finish();
  };

  // 1. The reset with the worker stopped, and the two scans.
  const reset = await c.reset();
  if ('ranOut' in reset) return noVerdict(reset.ranOut);
  const { s1, moves: scan1, t0 } = reset;

  // 2. The worker, its watch taking the batch's moves, merges the lockfile's move; and the first scan after it.
  await c.release(['6', '7a', '9', '15']);
  // The toolchain group's branch that merges by itself, named for its first file, mise.lock (`majorBranch`'s is not).
  const merged = await c.mergedSince(t0, (ref) => pinBranch(ref) && !majorBranch(ref));
  if (!merged) return noVerdict(`the lockfile's move of 6, 7a and 9 did not merge in an hour of scan ${s1}`);
  const changed = await c.simulation.reader.api<{ filename: string }[]>(c.repo, `pulls/${merged.number}/files`);
  seen.merged = { number: merged.number, files: changed.map((file) => file.filename) };
  c.say(`#${merged.number} merged at ${merged.merged_at}, as ${merged.merge_commit_sha}`);
  if (staleIssue(seen).done) return finish();
  const sm = await c.scanAfter(Date.parse(merged.merged_at), 25);
  if (sm === undefined) return noVerdict(`no scan finished in 25 minutes of #${merged.number}'s merge`);
  const scan2 = await c.movesOf(sm, 'scan2');
  if (!scan2) return noVerdict(`scan ${sm} left no moves.json`);
  c.state.scan2 = await c.scan(sm);
  const routesScan = (id: number, text: string): RoutesScan => ({ run: String(id), ...JSON.parse(text) });
  seen.before = routesScan(s1, scan1);
  seen.after = routesScan(sm, scan2);
  c.say(`scan ${sm}, the first after the merge`);
  return finish();
}

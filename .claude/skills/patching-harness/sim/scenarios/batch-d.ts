/**
 * Batch D, the stop and the level (TESTS.md 26 and "By autonomy level"): three phases on one reset, on tests 2 and 4's
 * moves, each read and watched by the core (`../../core/phases.ts`).
 *
 * The first deploy pull request after a reset is red, on GitHub and here (`../orchestrator/checks.ts`'s
 * `standsOnBase`). So the worker is kept stopped from the reset until a docs pull request of Martin's has gone through
 * the queue (`queuedBase`) and the scan of its merge is in: the deploy watch then writes its pull request on a base the
 * queue ran.
 *
 * The simulation runs the dependency sense only beside the app's workers, which batch D does not start, so the sense's
 * day is not read here.
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { Database } from '../../../../../packages/store/test/postgres.ts';
import { notListed } from '../../bin/decide.ts';
import { TESTS, type Test } from '../../core/catalogue.ts';
import {
  deployLine,
  deployMerged,
  listedPulls,
  PHASES,
  type PhaseSaid,
  readWaits,
  type Time,
  type Want,
  waitsSaid,
  watchPhase,
} from '../../core/phases.ts';
import { fileOf, pinWatchNames, type Scan, type State, scanNeeds } from '../../core/state.ts';
import { type SimBaseline, simBaseline } from '../baseline.ts';
import { type Joined, joinParts } from '../join.ts';
import { BUILD_MS } from '../orchestrator/build.ts';
import { realNow } from '../orchestrator/clock.ts';
import { SCRATCH } from '../orchestrator/product.ts';
import { Simulation } from '../orchestrator/simulation.ts';
import { World } from '../world/world.ts';
import {
  awaitScan,
  type CampaignResult,
  describeRun,
  keep,
  type Opening,
  queueAsMartin,
  RUNS,
  resetCommits,
  runId,
  worldFor,
} from './campaign.ts';

const MINUTE = 60_000;

/** The moves batch D stands on: test 2's and test 4's two charts', each within its major, which Guarded would queue. */
export const D_TESTS = ['2', '4a', '4b'];

export interface BatchDOptions {
  store: Database;
  baseline?: SimBaseline;
  world?: string;
  say?: (line: string) => void;
  root?: string;
}

/** Runs batch D to its four lines. The caller stops `simulation` after. */
export async function runBatchD(options: BatchDOptions): Promise<CampaignResult> {
  const began = realNow();
  const say = options.say ?? (() => {});
  const tests = D_TESTS.map((id) => {
    const test = TESTS.find((t) => t.id === id);
    if (!test) throw new Error(`No test ${id} in the catalogue.`);
    return test;
  });
  const { simulation, joined, start, stateKeys } = await startStopped(options);
  const repo = SCRATCH.factory;
  const { reader } = simulation;
  const iso = () => new Date(simulation.clock.now()).toISOString();
  const state: State = {
    id: runId('factory-D'),
    campaign: 'factory',
    only: D_TESTS,
    limitMin: 35,
    flags: [],
    seen: {},
  };

  const opening = await openOnQueuedBase(simulation, joined, repo, tests, say);
  Object.assign(state, opening);
  const { resetAt: since, reset, scan1: scan } = opening;

  // The reset's images built, as on GitHub, where the queued base and its scan take longer than the build: the deploy
  // pull request then opens as the worker starts, with the whole of the first phase to merge in.
  const built = await simulation.run(() => simulation.build.built.some((b) => b.commit === reset.after), BUILD_MS * 2);
  if (!built.reached) say(`the reset's images were not built in ${(2 * BUILD_MS) / 60_000} minutes`);

  // The worker given D's moves once that scan is in, and started again so its pin watch reads it now.
  simulation.worker.watchOnly(pinWatchNames(tests).join(','));
  await simulation.kick();
  state.kickedAt = iso();
  state.startedAt = iso();
  say(`the worker takes ${pinWatchNames(tests).join(',')} from scan ${scan.id}, ${state.kickedAt}`);

  const lines = await threePhases(simulation, joined, repo, since, say);

  for (const p of (await listedPulls(reader, repo)).filter((p) => p.createdAt > since))
    say(`#${p.number} merged=${p.mergedAt ?? 'null'} ${p.title}`);
  state.watchedUntil = iso();
  const { errors, errorAt } = reader.errorLines(Date.parse(since));
  state.clean = { errors, errorAt, unhealthy: [], restarted: [] };
  state.done = true;

  const result: CampaignResult = {
    state,
    folder: join(RUNS, state.id),
    lines,
    verdicts: lines.map((line) => ({
      id: line.split(':')[0] ?? line,
      pass: /^[^:]+: PASS\b/.test(line),
      why: line,
    })),
    realMs: realNow() - began,
    virtualMs: simulation.clock.now() - start,
    stateKeys,
    simulation,
    joined,
  };
  keep(result);
  return result;
}

/**
 * The simulation at Supervised, the line started and then stopped before the reset: on a line still running, Guarded
 * would queue the batch's moves, and 26 would fail for a fault of the set-up. Its worker is stopped too, and stays so
 * until the queued base's scan is in (`KEEP_WORKER_DOWN`).
 */
async function startStopped(
  options: BatchDOptions,
): Promise<Pick<CampaignResult, 'simulation' | 'joined' | 'stateKeys'> & { start: number }> {
  const baseline = options.baseline ?? simBaseline();
  const worldDir = options.world ?? worldFor(baseline);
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
  const start = World.load(worldDir, { now: () => 0 }).data.recordedAt;
  const simulation = await Simulation.start({
    parts: joining.parts,
    start,
    baseline: { factory: baseline.factory, app: baseline.app },
    productRoot: baseline.productRoot,
    store: options.store,
    level: 'supervised',
    line: 'running',
    stateKeys,
    pinWatchOnly: '',
  });
  await simulation.stopLine('Stopped for the patching harness’s batch D');
  await simulation.worker.pause();
  return { simulation, joined: joining.joined(), start, stateKeys };
}

/**
 * The reset's push of the baseline, which starts the scan with no state, then the queued base, whose merge's push
 * starts one that reads the state the first left. The batch stands on the second where the first lacks a move it needs.
 */
async function openOnQueuedBase(
  simulation: Simulation,
  joined: Joined,
  repo: string,
  tests: Test[],
  say: (line: string) => void,
): Promise<Opening> {
  const resetAt = new Date(simulation.clock.now()).toISOString();
  const reset = { startedAt: resetAt, ...(await resetCommits(simulation, repo)) };
  joined.pushBaseline(repo);
  const needed = scanNeeds(tests);
  const first = await awaitScan(simulation, joined, repo, (r) => r.event === 'push');
  say(`scan ${first.id}, the baseline's push's, with no state: ${first.moves?.length ?? 'no'} moves`);
  if (!first.moves) say(describeRun(joined, first.id));
  let scans: Pick<Opening, 'scan0' | 'scan1'> = { scan1: first };
  const queued = await queuedBase(simulation, repo, resetAt);
  say(queued.said);
  if (queued.merge) {
    const merge = queued.merge;
    const pushed = await awaitScan(simulation, joined, repo, (r) => r.event === 'push' && r.headSha === merge);
    say(`scan ${pushed.id}, the queued base's push's: ${pushed.moves?.length ?? 'no'} moves`);
    if (notListed(needed, fileOf(first)).length) {
      scans = { scan0: first, scan1: pushed };
      if (!pushed.moves) say(describeRun(joined, pushed.id));
    }
  } else say("D: the queued base; the deploy pin's verdict below is no verdict");
  const lacking = notListed(needed, fileOf(scans.scan1));
  if (lacking.length) say(`scan ${scans.scan1.id} lacks the move of ${lacking.join(', ')}`);
  return { resetAt, reset, ...scans };
}

/**
 * The three phases, one after the other on the one reset, of the pull requests opened since `since`: the deploy pin's
 * line and each phase's, in order.
 */
async function threePhases(
  simulation: Simulation,
  joined: Joined,
  repo: string,
  since: string,
  say: (line: string) => void,
): Promise<string[]> {
  const { reader } = simulation;
  const iso = () => new Date(simulation.clock.now()).toISOString();
  const time: Time = {
    now: () => simulation.clock.now(),
    sleep: async (ms) => {
      await simulation.advance(ms);
    },
  };
  // A phase's question, through the simulation's reader and the worker's log since the time its words count from.
  const ask = (want: Want, saidSince: string) => () =>
    waitsSaid(
      () =>
        readWaits({
          reader,
          repo,
          since,
          want,
          log: () => reader.workerLog('github', Date.parse(saidSince)),
          newestMoves: () => newestMoves(simulation, joined, repo),
        }),
      want,
      time,
    );
  const lines: string[] = [];
  const print = (phase: PhaseSaid) => {
    lines.push(phase.line);
    say(phase.line);
    for (const detail of phase.details) say(detail);
  };

  // Supervised and stopped: until the deploy pin has merged, which neither the level nor the stop governs, and every
  // move waits for one or the other.
  say(`D: Supervised and the line stopped, no move queued ${iso()}`);
  const stopped = await watchPhase({
    ...PHASES.stopped,
    ask: ask(PHASES.stopped.want, since),
    settled: async () => deployMerged(await listedPulls(reader, repo), since),
    time,
  });
  const deploy = deployLine(await listedPulls(reader, repo), since);
  lines.push(deploy.line);
  say(deploy.line);
  print(stopped);

  // 26: Guarded, which alone would queue prometheus's move, the line still stopped, and the worker restarted so that
  // only what it says having read Guarded counts.
  await simulation.setLevel('guarded');
  const saidSince = iso();
  await simulation.kick();
  print(await watchPhase({ ...PHASES.guarded, ask: ask(PHASES.guarded.want, saidSince), time }));

  // Supervised, and the line running: each waits for the level, in new words.
  await simulation.setLevel('supervised');
  await simulation.acts.lineRunning();
  print(await watchPhase({ ...PHASES.running, ask: ask(PHASES.running.want, since), time }));
  return lines;
}

/** The moves of the newest finished scan of `main` that left a `moves.json`, of the last three. */
async function newestMoves(simulation: Simulation, joined: Joined, repo: string): Promise<Scan['moves']> {
  const runs =
    (
      await simulation.reader.firstPage<{ workflow_runs?: { id: number; status: string; event: string }[] }>(
        repo,
        'actions/workflows/vulnerabilities.yml/runs?branch=main&per_page=20',
      )
    ).workflow_runs ?? [];
  for (const run of runs.filter((r) => r.status === 'completed' && r.event !== 'pull_request').slice(0, 3)) {
    const text = joined.artifactText(repo, run.id, 'moves', 'moves.json');
    if (text) return (JSON.parse(text) as { moves?: Scan['moves'] }).moves;
  }
  return undefined;
}

/**
 * The queued base: a docs pull request of Martin's (`docsPull`), added to the merge queue once its required checks let
 * it in (`gh pr merge --auto`), so `main` is on a commit the queue ran. Its merge commit, or undefined where it did not
 * merge in thirty minutes; and what to say of it.
 */
async function queuedBase(
  simulation: Simulation,
  repo: string,
  since: string,
): Promise<{ merge?: string; said: string }> {
  const pull = await docsPull(simulation, repo, since);
  if ('refused' in pull) return { said: `queued base: the commit was refused: ${pull.refused}` };
  const until = simulation.clock.now() + 30 * MINUTE;
  let queued = false;
  while (simulation.clock.now() < until) {
    const read = await simulation.reader.firstPage<{
      merged_at: string | null;
      merge_commit_sha: string;
      node_id: string;
      head: { sha: string };
    }>(repo, `pulls/${pull.number}`);
    if (read.merged_at)
      return { merge: read.merge_commit_sha, said: `queued base: #${pull.number} merged ${read.merged_at}` };
    // As auto-merge: into the queue once its required checks let it in.
    if (!queued) queued = await queueAsMartin(simulation, read.node_id, read.head.sha);
    await simulation.advance(MINUTE);
  }
  return { said: `queued base: #${pull.number} did not merge in 30 minutes` };
}

/**
 * A docs pull request of Martin's: a comment added to the README on a branch of his through `createCommitOnBranch`,
 * which GitHub signs, as the copy's ruleset asks. Its number, or GitHub's refusal of the commit.
 */
async function docsPull(
  simulation: Simulation,
  repo: string,
  since: string,
): Promise<{ number: number } | { refused: string }> {
  const { acts, reader } = simulation;
  const branch = 'scratch/queued-base';
  const title = 'docs(scratch): put main on a commit the merge queue ran';
  const main = await reader.main(repo);
  await acts.api('martin', 'POST', `repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: main });
  const readme = await reader.file(repo, 'README.md', main);
  const contents = Buffer.from(
    `${readme}\n<!-- scratch: ${since}, a commit through the merge queue for the deploy pull request's base -->\n`,
  ).toString('base64');
  const made = await acts.api('martin', 'POST', 'graphql', {
    query: `mutation($repo: String!, $branch: String!, $expected: GitObjectID!, $readme: Base64String!) {
      createCommitOnBranch(input: {
        branch: { repositoryNameWithOwner: $repo, branchName: $branch }, expectedHeadOid: $expected,
        message: { headline: "${title}" },
        fileChanges: { additions: [{ path: "README.md", contents: $readme }] } }) { commit { oid } } }`,
    variables: { repo, branch, expected: main, readme: contents },
  });
  if (made?.errors?.length) return { refused: JSON.stringify(made.errors) };
  const pull = await acts.api('martin', 'POST', `repos/${repo}/pulls`, {
    head: branch,
    base: 'main',
    title,
    body: "The patching harness's batch D: a reset pushes main, so a deploy pull request's base has no merge-queue run.",
  });
  return { number: pull.number };
}

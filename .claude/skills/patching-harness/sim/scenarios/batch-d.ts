/**
 * Batch D, as `../../bin/confirm.sh` runs it (SKILL.md, "The whole pass"), in the simulation: three phases on one
 * reset, on tests 2 and 4's moves, whose lines are confirm.sh's own. Supervised with the line stopped, watched until
 * the deploy pin's pull request has merged and every move's pull request has its checks in and the worker's word on
 * why it waits: the deploy pin must merge, as neither the level nor the stop governs it, and no move be queued. Then
 * Guarded with the line still stopped, which is 26: the worker restarted once the level is Guarded, only its words
 * from then counting, and five minutes more with no move queued, as Guarded alone would queue prometheus's. Then
 * Supervised with the line running, until each waits for the level.
 *
 * Each phase is read and watched by the core (`../../core/phases.ts`), as `harness.ts waits` and confirm.sh's `phase`
 * read and watch it: here through the simulation's `Reader` and the worker's log, on the virtual clock.
 *
 * The first deploy pull request after a reset is red, on GitHub and here (its base reached `main` by a force-push, and
 * `lint, types, tests` finds no merge-queue run of it: `../orchestrator/checks.ts`'s `standsOnBase`), so, as
 * confirm.sh does, the worker is kept stopped from the reset, and once the first scan is in a docs pull request of
 * Martin's goes through the queue (`queuedBase`): the scan of its merge's push is the one D stands on, and the worker
 * starts once it is in, so the deploy watch writes its pull request on a base the queue ran. The deploy pin is read from
 * the reset on. The phases' watch starts once the reset's images are built, as on GitHub, where the queued base and its
 * scan take longer than the build, so the deploy pull request opens as the worker starts and has the first phase's 35
 * minutes to merge.
 *
 * `harness.ts days --stopped`, which confirm.sh runs at Guarded, reads the dependency sense's day from the store; the
 * simulation runs the sense only beside the app's workers, which batch D does not start, so it is not read here.
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { Database } from '../../../../../packages/store/test/postgres.ts';
import { notListed } from '../../bin/decide.ts';
import { TESTS } from '../../core/catalogue.ts';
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
import { joinParts } from '../join.ts';
import { BUILD_MS } from '../orchestrator/build.ts';
import { realNow } from '../orchestrator/clock.ts';
import { SCRATCH } from '../orchestrator/product.ts';
import { Simulation } from '../orchestrator/simulation.ts';
import { World } from '../world/world.ts';
import { awaitScan, type CampaignResult, describeRun, keep, RUNS, worldFor } from './campaign.ts';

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
  // Supervised, and the line started and then stopped before the reset: on a line still running, Guarded would queue
  // the batch's moves, and 26 would fail for a fault of the set-up.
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
  // KEEP_WORKER_DOWN: the worker stays stopped from the reset until the queued base's scan is in.
  await simulation.worker.pause();
  const joined = joining.joined();
  const repo = SCRATCH.factory;
  const { reader } = simulation;
  const iso = () => new Date(simulation.clock.now()).toISOString();
  const time: Time = {
    now: () => simulation.clock.now(),
    sleep: async (ms) => {
      await simulation.advance(ms);
    },
  };
  const state: State = {
    id: `sim-${new Date(realNow()).toISOString().replace(/[-:]/g, '').slice(0, 15)}Z-factory-D`,
    campaign: 'factory',
    only: D_TESTS,
    limitMin: 35,
    flags: [],
    seen: {},
  };

  // The reset's push of the baseline, which starts the scan with no state; the deploy pin is read from here on.
  const since = iso();
  const main = await reader.main(repo);
  const parent = await reader.api<{ parents: { sha: string }[] }>(repo, `commits/${main}`);
  state.resetAt = since;
  state.reset = { startedAt: since, before: parent.parents[0]?.sha ?? main, after: main };
  joined.pushBaseline(repo);
  const first = await awaitScan(simulation, joined, repo, (r) => r.event === 'push');
  say(`scan ${first.id}, the baseline's push's, with no state: ${first.moves?.length ?? 'no'} moves`);
  if (!first.moves) say(describeRun(joined, first.id));
  let scan: Scan = first;
  // confirm.sh's queued base, and the scan of its merge's push, which reads the state the first left.
  const queued = await queuedBase(simulation, repo, since);
  say(queued.said);
  if (queued.merge) {
    const merge = queued.merge;
    const pushed = await awaitScan(simulation, joined, repo, (r) => r.event === 'push' && r.headSha === merge);
    say(`scan ${pushed.id}, the queued base's push's: ${pushed.moves?.length ?? 'no'} moves`);
    if (notListed(scanNeeds(tests), fileOf(first)).length) {
      state.scan0 = first;
      scan = pushed;
      if (!scan.moves) say(describeRun(joined, scan.id));
    }
  } else say("D: the queued base; the deploy pin's verdict below is no verdict");
  state.scan1 = scan;
  const lacking = notListed(scanNeeds(tests), fileOf(scan));
  if (lacking.length) say(`scan ${scan.id} lacks the move of ${lacking.join(', ')}`);

  // The reset's images built (`build.yml`, some twelve minutes), which on GitHub they are before D's worker starts.
  const built = await simulation.run(() => simulation.build.built.some((b) => b.commit === main), BUILD_MS * 2);
  if (!built.reached) say(`the reset's images were not built in ${(2 * BUILD_MS) / 60_000} minutes`);

  // The worker given D's moves once that scan is in, and started again so its pin watch reads it now.
  simulation.worker.watchOnly(pinWatchNames(tests).join(','));
  await simulation.kick();
  state.kickedAt = iso();
  state.startedAt = iso();
  say(`the worker takes ${pinWatchNames(tests).join(',')} from scan ${scan.id}, ${state.kickedAt}`);

  // `harness.ts waits <since> <want> [<said since>]`, through the simulation's reader and the worker's log.
  const newestMoves = async () => {
    const runs =
      (
        await reader.firstPage<{ workflow_runs?: { id: number; status: string; event: string }[] }>(
          repo,
          'actions/workflows/vulnerabilities.yml/runs?branch=main&per_page=20',
        )
      ).workflow_runs ?? [];
    for (const run of runs.filter((r) => r.status === 'completed' && r.event !== 'pull_request').slice(0, 3)) {
      const text = joined.artifactText(repo, run.id, 'moves', 'moves.json');
      if (text) return (JSON.parse(text) as { moves?: Scan['moves'] }).moves;
    }
    return undefined;
  };
  const ask = (want: Want, saidSince: string) => () =>
    waitsSaid(
      () =>
        readWaits({
          reader,
          repo,
          since,
          want,
          log: () => reader.workerLog('github', Date.parse(saidSince)),
          newestMoves,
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

  // Supervised and stopped: until the deploy pin has merged and every move waits for the stop or the level.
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

  // 26: Guarded, the line still stopped, the worker restarted so that only what it says having read Guarded counts.
  await simulation.setLevel('guarded');
  const saidSince = iso();
  await simulation.kick();
  print(await watchPhase({ ...PHASES.guarded, ask: ask(PHASES.guarded.want, saidSince), time }));
  say('days --stopped: not read: the simulation runs the dependency sense only beside the app’s workers');

  // Supervised, and the line running: each waits for the level, in new words.
  await simulation.setLevel('supervised');
  await simulation.acts.lineRunning();
  print(await watchPhase({ ...PHASES.running, ask: ask(PHASES.running.want, since), time }));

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
 * confirm.sh's `queued_base`: a docs pull request of Martin's, a comment added to the README on a branch of his
 * through `createCommitOnBranch` (which GitHub signs, as the copy's ruleset asks), added to the merge queue once its
 * required checks let it in (`gh pr merge --auto`), so `main` is on a commit the queue ran. Its merge commit, or
 * undefined where it did not merge in thirty minutes; and what to say of it.
 */
async function queuedBase(
  simulation: Simulation,
  repo: string,
  since: string,
): Promise<{ merge?: string; said: string }> {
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
  if (made?.errors?.length) return { said: `queued base: the commit was refused: ${JSON.stringify(made.errors)}` };
  const pull = await acts.api('martin', 'POST', `repos/${repo}/pulls`, {
    head: branch,
    base: 'main',
    title,
    body: "The patching harness's batch D: a reset pushes main, so a deploy pull request's base has no merge-queue run.",
  });
  const MINUTE = 60_000;
  const until = simulation.clock.now() + 30 * MINUTE;
  let queued = false;
  while (simulation.clock.now() < until) {
    const read = await reader.firstPage<{
      merged_at: string | null;
      merge_commit_sha: string;
      node_id: string;
      head: { sha: string };
    }>(repo, `pulls/${pull.number}`);
    if (read.merged_at)
      return { merge: read.merge_commit_sha, said: `queued base: #${pull.number} merged ${read.merged_at}` };
    // As auto-merge: into the queue once its required checks let it in.
    if (!queued) {
      const asked = await acts
        .api('martin', 'POST', 'graphql', {
          query: `mutation($id: ID!, $head: GitObjectID!) {
          enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) { mergeQueueEntry { id } } }`,
          variables: { id: read.node_id, head: read.head.sha },
        })
        .catch((error: unknown) => ({ errors: [String(error)] }));
      queued = !asked?.errors?.length;
    }
    await simulation.advance(MINUTE);
  }
  return { said: `queued base: #${pull.number} did not merge in 30 minutes` };
}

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
 * Where the simulation is not GitHub, the run follows what the simulation does, not the harness's work-around for
 * GitHub. On GitHub the first deploy pull request after a reset is red (its base reached `main` by a force-push, and
 * the merge queue's check finds no queue run of it), so confirm.sh first puts `main` on a commit the queue ran, by a
 * docs pull request of Martin's, and keeps the worker stopped until then. Here that check is one the runner stubs, green
 * (`../runner/stubs.ts`), so the deploy pull request after a reset merges as it is: there is no queued base, the worker
 * runs from the reset with its pin watch held at no move, as a harness run's does, and the deploy pin is read from the
 * reset on. The scan D stands on is the one after the first, dispatched once the first is in, as a harness run does
 * where the first lists none of its moves; the queued base's merge starts that scan on GitHub. And the phases' watch
 * starts once the reset's images are built, as on GitHub, where the queued base and its scan take longer than the
 * build, so the deploy pull request opens as the worker starts and has the first phase's 35 minutes to merge.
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

/** The moves batch D stands on: test 2's, which Guarded would queue, and 4's two majors, which it holds. */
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
  if (notListed(scanNeeds(tests), fileOf(first)).length) {
    state.scan0 = first;
    const before = new Set(joined.runsOf(repo, 'vulnerabilities.yml').map((r) => r.id));
    await simulation.dispatchScan(repo);
    scan = await awaitScan(simulation, joined, repo, (r) => r.event === 'workflow_dispatch' && !before.has(r.id));
    say(`scan ${scan.id}, dispatched, reading the state the first left: ${scan.moves?.length} moves`);
    if (!scan.moves) say(describeRun(joined, scan.id));
  }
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

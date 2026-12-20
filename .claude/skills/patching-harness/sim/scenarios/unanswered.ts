/**
 * Test 40 in the simulation, as `../../bin/unanswered.sh` runs it on the copies: a move the scan's pin step could not
 * make because a registry did not answer it, and the same move once it does. It is k3d's (14b's), whose release the
 * step dates by GitHub's API, at Guarded with the line running and the pin watch told k3d's move.
 *
 * 1. The silence: on the copies a staged step keeps `api.github.com` from the pins job's runner alone, so the scan
 *    job, which reads k3d's releases to list its moves, is answered. Here GitHub's API is the world's, which every job
 *    shares, so the world is silent on k3d's releases (`releasesUnanswered`) for each pins job of the scan and answers
 *    again as that job ends: the same silence, for the same job alone. The copies' variable stays unset, so the staged
 *    step does nothing. The run stands on no answer at all (`none`), the connection dropped as the harness's is; a
 *    rate limit's 403 or a 5xx is the same kind to the step and the watch (`../world/core.test.ts`).
 * 2. The reset's scan with no state and the scan after it, which must list k3d's moves, its pins job silenced and still
 *    ending well, sealing the day's other moves.
 * 3. The worker, started on it, must open an issue for each of k3d's moves in the kind's own words, and no pull request
 *    that writes k3d's entry of `mise.lock`; then it is stopped, as the script stops it.
 * 4. The world answers again, `main` is scanned, and the worker started on that scan: each issue must be closed by the
 *    App, with the pull request that carries k3d opened, nobody touching anything.
 *
 * Judged by the core (`../../core/unanswered.ts`), the script's rules, and printed as its line.
 */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from '../../../../../packages/store/test/postgres.ts';
import { TESTS } from '../../core/catalogue.ts';
import { pinWatchNames, type State } from '../../core/state.ts';
import {
  k3dIssue,
  k3dMoves,
  type UnansweredRun,
  type UnansweredScan,
  unansweredLine,
  unansweredVerdict,
  writesLockEntry,
} from '../../core/unanswered.ts';
import { LIMIT_MIN } from '../../core/watch.ts';
import { type SimBaseline, simBaseline } from '../baseline.ts';
import { joinParts } from '../join.ts';
import { realNow } from '../orchestrator/clock.ts';
import { SCRATCH } from '../orchestrator/product.ts';
import { Simulation } from '../orchestrator/simulation.ts';
import { releasesAnswered, releasesUnanswered } from '../world/scenario.ts';
import { World } from '../world/world.ts';
import { awaitScan, type CampaignResult, describeRun, keep, RUNS, type RunOf, worldFor } from './campaign.ts';

const MINUTE = 60_000;
/** k3d's repository, whose releases the step asks GitHub's API for. */
const K3D = 'k3d-io/k3d';
const SCAN = '.github/workflows/vulnerabilities.yml';
/** The waits the script gives each stage, in virtual time here. */
const ISSUES_MS = 15 * MINUTE;
const AFTER_NAMED_MS = 10 * MINUTE;

export interface UnansweredOptions {
  store: Database;
  /** How GitHub's API does not answer: none at all, as the harness stages it, by default. */
  answer?: Parameters<typeof releasesUnanswered>[2];
  baseline?: SimBaseline;
  world?: string;
  say?: (line: string) => void;
  root?: string;
}

export interface UnansweredResult extends CampaignResult {
  run: UnansweredRun;
}

/** Runs test 40 to its line. The caller stops `simulation` after. */
export async function runUnanswered(options: UnansweredOptions): Promise<UnansweredResult> {
  const began = realNow();
  const say = options.say ?? (() => {});
  const answer = options.answer ?? 'none';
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
    level: 'guarded',
    line: 'running',
    stateKeys,
    pinWatchOnly: '',
  });
  const joined = joining.joined();
  const repo = SCRATCH.factory;
  const iso = () => new Date(simulation.clock.now()).toISOString();
  const state: State = {
    id: `sim-${new Date(realNow()).toISOString().replace(/[-:]/g, '').slice(0, 15)}Z-unanswered${answer === 'none' ? '' : `-${answer}`}`,
    campaign: 'factory',
    only: ['40'],
    limitMin: LIMIT_MIN.factory,
    flags: [],
    seen: {},
  };
  const run: UnansweredRun = {};

  // The silence, for each pins job of the scan while it is staged: the harness's /etc/hosts on that job's runner.
  let silencing = true;
  const silenced = new Set<number>();
  joined.github.onJob((job) => {
    if (job.repo !== repo || job.workflow !== SCAN || job.name !== 'pins') return;
    if (job.status === 'in_progress' && silencing) {
      releasesUnanswered(joined.world, K3D, answer);
      silenced.add(job.runId);
    } else if (job.status === 'completed' && silenced.has(job.runId)) releasesAnswered(joined.world);
  });
  const scanned = (id: number, moves: { name: string }[] | undefined): UnansweredScan => ({
    id,
    listed: moves ? k3dMoves(moves) : undefined,
    silenced: silenced.has(id),
    pins: joined.runner.run(id)?.jobs.find((job) => job.name === 'pins')?.conclusion ?? 'none',
  });
  const dispatched = async () => {
    const before = new Set(joined.runsOf(repo, 'vulnerabilities.yml').map((r) => r.id));
    await simulation.dispatchScan(repo);
    return awaitScan(simulation, joined, repo, (r: RunOf) => r.event === 'workflow_dispatch' && !before.has(r.id));
  };

  // What the worker has done for k3d since the reset: the pin watch's issues, and its pull requests that write k3d's
  // entry of mise.lock.
  const since = iso();
  const issues = async (which: 'open' | 'all') =>
    (await simulation.reader.api<IssueJson[]>(repo, `issues?state=${which}&since=${since}&per_page=100`)).filter(
      (i) => !i.pull_request && i.created_at >= since && k3dIssue(i),
    );
  const pulls = async () => {
    const out: number[] = [];
    for (const p of await simulation.reader.api<PullJson[]>(repo, 'pulls?state=all&per_page=100')) {
      if (p.created_at < since || !p.head.ref.startsWith('factory/pin/')) continue;
      const files = await simulation.reader.api<{ filename: string; patch?: string }[]>(
        repo,
        `pulls/${p.number}/files?per_page=100`,
      );
      if (files.some((f) => f.filename === 'mise.lock' && writesLockEntry(f.patch ?? '', 'k3d'))) out.push(p.number);
    }
    return out;
  };

  // 1 and 2. The reset's push, its scan with no state, and the scan after it, which the step is given no answer for.
  state.resetAt = since;
  joined.pushBaseline(repo);
  const first = await awaitScan(simulation, joined, repo, (r) => r.event === 'push');
  state.scan0 = first;
  run.first = first.id;
  say(`scan ${first.id}, the first after the reset, with no state`);
  const second = await dispatched();
  state.scan1 = second;
  run.silent = scanned(second.id, second.moves);
  if (!second.moves) say(describeRun(joined, second.id));
  say(
    `scan ${second.id} lists ${run.silent.listed?.join(' ') || 'no move of k3d'}, its pins job ${run.silent.pins}${run.silent.silenced ? `, given no answer by api.github.com (${answer})` : ''}`,
  );

  // 3. The worker on that scan, told k3d's move: an issue for each, and no pull request that carries it.
  simulation.worker.watchOnly(pinWatchNames(TESTS.filter((t) => t.id === '14b')).join(','));
  await simulation.kick();
  state.kickedAt = iso();
  const want = run.silent.listed?.length ?? 0;
  await simulation.run(async () => (await issues('open')).length >= want, ISSUES_MS);
  // A pass that opens the issues opens its pull requests in the same minute.
  await simulation.advance(MINUTE);
  const open = await issues('open');
  run.opened = {
    issues: open.map((i) => ({ number: i.number, text: `${i.title}\n${i.body ?? ''}` })),
    pulls: await pulls(),
  };
  say(
    `issues #${open.map((i) => i.number).join(', #') || 'none'}; pull requests carrying k3d: ${run.opened.pulls.length}`,
  );
  // The worker stopped until the scan with the host answering is in, as the script stops it: a pull request this pass
  // opened for the day's other moves of mise.lock merges no sooner, so that scan reads the main they were made on.
  await simulation.worker.pause();

  // 4. The host answers again, main is scanned, and the worker started on that scan.
  silencing = false;
  releasesAnswered(joined.world);
  const third = await dispatched();
  state.scan2 = third;
  run.answered = scanned(third.id, third.moves);
  say(
    `scan ${third.id}, whose pin step api.github.com answered: it lists ${run.answered.listed?.join(' ') || 'no move of k3d'}`,
  );
  await simulation.kick();
  let named: number | undefined;
  const watch = await simulation.run(async () => {
    const left = await issues('open');
    if (!left.length && (await pulls()).length) return true;
    // Ten minutes after the watch's own line names the scan, what it has not done it left.
    if (named === undefined && new RegExp(`"run":${third.id}\\b`).test(simulation.reader.workerLog('github')))
      named = simulation.clock.now();
    return named !== undefined && simulation.clock.now() - named >= AFTER_NAMED_MS;
  }, ISSUES_MS);
  const closedBy: Record<number, string> = {};
  for (const issue of run.opened.issues)
    closedBy[issue.number] =
      (await simulation.reader.api<IssueJson>(repo, `issues/${issue.number}`)).closed_by?.login ?? 'nobody';
  run.closed = { open: (await issues('open')).map((i) => i.number), pulls: await pulls(), closedBy };
  state.watchedUntil = iso();
  say(`watched until ${state.watchedUntil}${watch.reached ? '' : ', the limit'}`);

  const { errors, errorAt } = simulation.reader.errorLines(Date.parse(since));
  state.clean = { errors, errorAt, unhealthy: [], restarted: [] };
  state.done = true;
  const judged = unansweredVerdict(run);
  const result: UnansweredResult = {
    state,
    folder: join(RUNS, state.id),
    lines: [unansweredLine(judged)],
    verdicts: [{ id: '40', pass: judged.mark === 'PASS', why: judged.why }],
    realMs: realNow() - began,
    virtualMs: simulation.clock.now() - start,
    simulation,
    joined,
    stateKeys,
    run,
  };
  keep(result);
  writeFileSync(join(result.folder, 'unanswered.json'), `${JSON.stringify(run, null, 2)}\n`);
  return result;
}

interface IssueJson {
  number: number;
  title: string;
  body?: string | null;
  created_at: string;
  pull_request?: unknown;
  closed_by?: { login: string } | null;
}

interface PullJson {
  number: number;
  created_at: string;
  head: { ref: string };
}

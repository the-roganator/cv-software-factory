/**
 * Tests 31 and 32 in the simulation: `../../bin/stale-issue.sh`'s one case on the factory copy, step for step, judged
 * after each step by the core's `staleIssue` (`../../core/stale.ts`), which holds the script's rules.
 *
 *   1. A reset with the worker stopped, the scan with no state its push starts, and the scan after it, which lists the
 *      moves.
 *   2. The worker started on that second scan, its pin watch taking 6, 7a, 9 and 15's moves (`harness.ts only`), so
 *      6, 7a and 9's one pull request carries Playwright's move with the lockfile's, and merges, nobody touching it.
 *      The first scan after the merge reads the images built before it: 31 is that scan, read by `routes.ts`.
 *   3. On any baseline but 32's own the case ends there, 32 NOT RUN. On 32's (`staged/factory-32/`) that scan lists
 *      Playwright "to versions …", and the worker, started again, opens an issue for it. The worker is stopped.
 *   4. The merge put back on `main` as Martin (`[skip ci]`, so nothing starts of it), the scan's state deleted as
 *      `copies.sh` and the script delete it, through the API, and `main` scanned: Playwright's pin is behind again, its
 *      newer image first seen that day, so the scan holds it for its content at another target than the issue's.
 *   5. The worker, started again, must close the issue, saying the scan holds the pin for a later target.
 *
 * Every wait has the script's limit, in virtual time, and one that runs out ends the case with NO VERDICT and what it
 * waited for. The run is kept as a campaign's is, with the script's own files beside it (its scans' `moves.json`, the
 * issue before and after, and its log).
 */
// biome-ignore-all lint/suspicious/noExplicitAny: it reads GitHub's JSON as the fake gives it, untyped
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from '../../../../../packages/store/test/postgres.ts';
import { SKILL } from '../../bin/paths.ts';
import type { Scan as RoutesScan } from '../../bin/routes.ts';
import { TESTS } from '../../core/catalogue.ts';
import { type HeldScan, PIN, type Seen, staleIssue } from '../../core/stale.ts';
import { pinWatchNames, type Scan, type State } from '../../core/state.ts';
import { type SimBaseline, simBaseline } from '../baseline.ts';
import { joinParts } from '../join.ts';
import { realNow } from '../orchestrator/clock.ts';
import { SCRATCH } from '../orchestrator/product.ts';
import { Simulation } from '../orchestrator/simulation.ts';
import { World } from '../world/world.ts';
import { type CampaignResult, describeRun, keep, RUNS, scanOf, worldFor } from './campaign.ts';

const MINUTE = 60_000;
/** How often a wait looks, in virtual time. */
const LOOK_MS = MINUTE;

/** 32's own set-up, `STAGED_EXTRA=32`'s folder, in the order `applies.sh` commits it. */
export const STAGED_32 = join(SKILL, 'staged', 'factory-32');
export const staged32 = () =>
  readdirSync(STAGED_32)
    .filter((file) => file.endsWith('.patch'))
    .sort()
    .map((file) => join(STAGED_32, file));

export interface StaleOptions {
  /** The run's store, `createDatabase`'s. */
  store: Database;
  /** Whether the baseline is 32's own: the shared one with `staged/factory-32/` on it. */
  own: boolean;
  /** The baseline: the harness's, with 32's set-up on it where `own`, and the code under test on top. */
  baseline?: SimBaseline;
  /** Where the world is recorded: the one for the baseline's commits by default. */
  world?: string;
  /**
   * Advisories taken out of the world before the reset, by id: one recorded since the harness's own runs of the case
   * that spoils its set-up, as the scenario that names it says.
   */
  withdraw?: string[];
  /** Each line the case says, as it says it. */
  say?: (line: string) => void;
  /** The run's folder, kept after it; a temporary one, removed, by default. */
  root?: string;
}

export interface StaleResult extends CampaignResult {
  seen: Seen;
}

/** Runs the case to its first verdict. The caller stops `simulation` after. */
export async function runStale(options: StaleOptions): Promise<StaleResult> {
  const began = realNow();
  const baseline = options.baseline ?? (options.own ? simBaseline({ staged: staged32() }) : simBaseline());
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
  for (const id of options.withdraw ?? []) joined.world.withdrawAdvisory(id);
  const repo = SCRATCH.factory;
  const now = () => simulation.clock.now();
  const iso = (at = now()) => new Date(at).toISOString();
  const log: string[] = [];
  const say = (line: string) => {
    log.push(`${iso().slice(11, 19)}Z ${line}`);
    options.say?.(line);
  };
  const state: State = {
    id: `sim-${new Date(realNow()).toISOString().replace(/[-:]/g, '').slice(0, 15)}Z-stale-issue${options.own ? '-32' : ''}`,
    campaign: 'factory',
    only: ['31', '32'],
    limitMin: 0,
    flags: options.own ? ['STAGED_EXTRA=32'] : [],
    seen: {},
  };
  const seen: Seen = { own: options.own };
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
  const scanAfter = (since: number, minutes: number) =>
    within(minutes * MINUTE, async () => {
      const after: { id: number; at: string }[] = [];
      for (const run of joined.runsOf(repo, 'vulnerabilities.yml')) {
        if (run.event === 'pull_request' || !run.conclusion || run.conclusion === 'cancelled') continue;
        if (!created.has(run.id))
          created.set(run.id, (await simulation.reader.firstPage(repo, `actions/runs/${run.id}`)).created_at);
        const at = created.get(run.id) ?? '';
        if (at >= iso(since)) after.push({ id: run.id, at });
      }
      return after.sort((a, b) => a.at.localeCompare(b.at) || a.id - b.id)[0]?.id;
    });
  /** A scan's `moves.json` as text, kept in the run's folder under `name`. */
  const movesOf = (id: number, name: string) => {
    const text = joined.artifactText(repo, id, 'moves', 'moves.json');
    if (text) files[`${name}/moves.json`] = text;
    return text;
  };
  const routesScan = (id: number, text: string): RoutesScan => ({ run: String(id), ...JSON.parse(text) });

  const finish = (): StaleResult => {
    const judged = staleIssue(seen);
    state.done = true;
    for (const line of judged.lines) say(line);
    const result: StaleResult = {
      state,
      folder: join(RUNS, state.id),
      lines: judged.lines,
      verdicts: judged.lines.map((line) => {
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
    for (const [name, text] of Object.entries({ ...files, 'log.txt': `${log.join('\n')}\n` })) {
      mkdirSync(join(result.folder, name, '..'), { recursive: true });
      writeFileSync(join(result.folder, name), text);
    }
    writeFileSync(join(result.folder, 'seen.json'), `${JSON.stringify(seen, null, 2)}\n`);
    return result;
  };
  const noVerdict = (why: string) => {
    seen.ranOut = why;
    return finish();
  };
  const scan = async (id: number): Promise<Scan> => scanOf(simulation, joined, repo, id);

  // 1. The reset with the worker stopped, and the two scans: its push's, with no state, and the one after it.
  await simulation.worker.pause();
  const t0 = now();
  const main = await simulation.reader.main(repo);
  const parent = await simulation.reader.api<{ parents: { sha: string }[] }>(repo, `commits/${main}`);
  state.resetAt = iso();
  state.reset = { startedAt: iso(), before: parent.parents[0]?.sha ?? main, after: main };
  joined.pushBaseline(repo);
  const s0 = await scanAfter(t0, 25);
  if (s0 === undefined) return noVerdict('no scan of main finished in 25 minutes of the reset');
  state.scan0 = await scan(s0);
  say(`scan ${s0}, the first after the reset, with no state`);
  const t1 = now();
  await simulation.dispatchScan(repo);
  const s1 = await scanAfter(t1, 25);
  if (s1 === undefined) return noVerdict(`the scan after ${s0} did not finish in 25 minutes`);
  const scan1 = movesOf(s1, 'scan1');
  if (!scan1) {
    say(describeRun(joined, s1));
    return noVerdict(`scan ${s1} left no moves.json`);
  }
  state.scan1 = await scan(s1);
  say(`scan ${s1}, which read its state: the worker starts on it`);

  // 2. The worker, its watch taking the batch's moves, merges the lockfile's move; and the first scan after it.
  const batch = TESTS.filter((t) => ['6', '7a', '9', '15'].includes(t.id));
  simulation.worker.watchOnly(pinWatchNames(batch).join(','));
  await simulation.kick();
  state.kickedAt = iso();
  state.startedAt = iso();
  const merged = await within(60 * MINUTE, async () => {
    const closed = await simulation.reader.api<any[]>(repo, 'pulls?state=closed&per_page=100');
    return closed.find(
      (p) =>
        p.merged_at &&
        Date.parse(p.merged_at) >= t0 &&
        String(p.head?.ref).startsWith('factory/pin/') &&
        /pnpm-lock/.test(p.head.ref) &&
        !/routine/.test(p.head.ref),
    );
  });
  if (!merged) return noVerdict(`the lockfile's move of 6, 7a and 9 did not merge in an hour of scan ${s1}`);
  const changed = await simulation.reader.api<{ filename: string }[]>(repo, `pulls/${merged.number}/files`);
  seen.merged = { number: merged.number, files: changed.map((file) => file.filename) };
  say(`#${merged.number} merged at ${merged.merged_at}, as ${merged.merge_commit_sha}`);
  if (staleIssue(seen).done) return finish();
  const sm = await scanAfter(Date.parse(merged.merged_at), 25);
  if (sm === undefined) return noVerdict(`no scan finished in 25 minutes of #${merged.number}'s merge`);
  const scan2 = movesOf(sm, 'scan2');
  if (!scan2) return noVerdict(`scan ${sm} left no moves.json`);
  state.scan2 = await scan(sm);
  seen.before = routesScan(s1, scan1);
  seen.after = routesScan(sm, scan2);
  say(`scan ${sm}, the first after the merge`);

  // 3. The issue, where that scan put a version on Playwright's pin: on 32's own baseline alone.
  if (staleIssue(seen).done) return finish();
  await simulation.kick();
  const issue = await within(15 * MINUTE, async () => {
    const open = await simulation.reader.api<any[]>(repo, 'issues?state=open&per_page=100');
    return open.find(
      (i) => !i.pull_request && String(i.body ?? '').includes('factory: pin-issue') && String(i.title).includes(PIN),
    );
  });
  await simulation.worker.pause();
  if (!issue) return noVerdict(`the worker opened no issue for ${PIN} in 15 minutes of its start on scan ${sm}`);
  const written = /factory: pin-target ([^ ]*) -->/.exec(issue.body ?? '')?.[1] ?? '';
  seen.issue = { number: issue.number, written };
  files['issue.txt'] = `${issue.title}\n${issue.body ?? ''}\n`;
  say(`issue #${issue.number}: ${issue.title} (pin-target ${written})`);

  // 4. The merge put back, no state, and the scan that holds the pin for its content.
  const reverted = await simulation.revertOnMain(repo, merged.merge_commit_sha);
  say(`on ${repo}'s main at ${reverted}: put back what ${String(merged.merge_commit_sha).slice(0, 7)} moved`);
  // A scan still running would upload its state after the delete: the delete waits for none, five minutes at most.
  await within(5 * MINUTE, async () =>
    joined.runsOf(repo, 'vulnerabilities.yml').every((run) => run.conclusion) ? true : undefined,
  );
  const artifacts = await simulation.reader.api<{ artifacts: { id: number }[] }>(
    repo,
    'actions/artifacts?name=state&per_page=100',
  );
  for (const artifact of artifacts.artifacts)
    await simulation.acts.api('martin', 'DELETE', `repos/${repo}/actions/artifacts/${artifact.id}`);
  say(`the scan's state deleted: ${artifacts.artifacts.length} artifacts`);
  const t3 = now();
  await simulation.dispatchScan(repo);
  const s3 = await scanAfter(t3, 25);
  if (s3 === undefined) return noVerdict('the scan with no state did not finish in 25 minutes');
  const scan3 = movesOf(s3, 'scan3');
  if (!scan3) return noVerdict(`scan ${s3} left no moves.json`);
  state.scan3 = await scan(s3);
  const file = JSON.parse(scan3) as Omit<HeldScan, 'id'>;
  seen.held = { id: s3, moves: file.moves ?? [], ...(file.waiting ? { waiting: file.waiting } : {}) };
  say(`scan ${s3}, with no state`);
  if (staleIssue(seen).done) return finish();

  // 5. The worker's pass on that scan, and what it did with the issue: ten minutes after its log names the scan, an
  // open issue is one it left.
  await simulation.kick();
  const kicked = now();
  let deadline = now() + 15 * MINUTE;
  let read: any;
  for (;;) {
    await simulation.run(() => false, 0);
    read = await simulation.reader.firstPage(repo, `issues/${issue.number}`);
    if (read.state === 'closed' || now() >= deadline) break;
    if (deadline - now() > 10 * MINUTE && simulation.reader.workerLog('github', kicked).includes(String(s3)))
      deadline = now() + 10 * MINUTE;
    await simulation.advance(Math.min(LOOK_MS, deadline - now()));
  }
  const comments = await simulation.reader.api<any[]>(repo, `issues/${issue.number}/comments?per_page=100`);
  seen.ended = {
    state: read.state === 'closed' ? 'CLOSED' : 'OPEN',
    comments: comments.map((c) => `${c.user?.login}: ${c.body}`),
  };
  files['issue-after.txt'] =
    `${seen.ended.state} ${read.state_reason ?? ''}\n${seen.ended.comments.map((c) => `${c}\n`).join('')}`;
  return finish();
}

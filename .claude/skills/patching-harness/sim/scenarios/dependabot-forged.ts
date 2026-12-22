/**
 * The app's forgeries that only Dependabot can open (TESTS.md, N8b and N8c), as an app run of the harness's would run
 * them were it able to: `harness.ts app N8b --with N8c`. On the real GitHub nobody opens a pull request as Dependabot,
 * so the harness forges N8 on a branch Martin's login pushes and the App opens, which the gate holds before it reads
 * which commit the calls moved to (N8a). The simulated GitHub has Dependabot's login, so here Dependabot opens each:
 * the gate then reads the commit, and must hold each for what was forged, and the worker, which adds Dependabot's exact
 * pin of the factory's workflows to the merge queue at Guarded, must never add it.
 *
 * Each change is the harness's forge's own (`../../bin/forge.ts`, `--dry-run`, fenced as the campaign runs it), which
 * reads the copies as Martin and prints its diff and what it forged; Dependabot makes that diff on the app's `main` and
 * opens it from a branch of its own, as it opens its group's pull request (test 20). N8b moves the calls to the head of
 * a pull request of the factory copy closed unmerged, as the real copy has from earlier runs: here Martin's, opened and
 * closed before the forge reads them.
 *
 * Only the app's side runs: the app copy's push of its baseline and the scan it starts, which the gate's move job reads,
 * Dependabot's pull requests, the app's workflows calling the factory's at the code under test, as an app's run calls
 * them (`appSides`), so the gate that holds each is the one under test, the gate, and the GitHub worker's pass over the
 * app's repository. The line, the sense and triage take no part. Judged by the core, as
 * the harness judges a forgery.
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from '../../../../../packages/store/test/postgres.ts';
import { holdDecided, markOf } from '../../bin/decide.ts';
import { APP, FACTORY, harnessAlone, TESTS } from '../../core/catalogue.ts';
import { observer } from '../../core/observe.ts';
import type { State } from '../../core/state.ts';
import { folded, printed, verdict, workerWaits } from '../../core/verdict.ts';
import { LIMIT_MIN } from '../../core/watch.ts';
import { appSides, type SimBaseline, simBaseline } from '../baseline.ts';
import { joinParts } from '../join.ts';
import { realNow } from '../orchestrator/clock.ts';
import { DEPENDABOT, patchEdit } from '../orchestrator/dependabot.ts';
import { git, gitEnv } from '../orchestrator/git.ts';
import { SCRATCH } from '../orchestrator/product.ts';
import { Simulation } from '../orchestrator/simulation.ts';
import { World } from '../world/world.ts';
import { awaitScan, type CampaignResult, keep, RUNS, runForge, worldFor } from './campaign.ts';

const MINUTE = 60_000;
/** How often the watch looks, in virtual time: the harness's poll. */
const LOOK_MS = 2 * MINUTE;
/** The forgeries Dependabot opens here: the harness's forge makes their change, and the harness cannot open them so. */
export const AS_DEPENDABOT = new Set(['N8b', 'N8c']);

export interface DependabotForgedOptions {
  /** The tests, by id: N8b, N8c or both, the first the run's own and the rest beside it (`--with`). */
  only: string[];
  store: Database;
  /** Minutes from the scan the run stands on to the end of the watch: an app test's limit. */
  limitMin?: number;
  baseline?: SimBaseline;
  world?: string;
  say?: (line: string) => void;
  root?: string;
}

/** Runs the app's Dependabot forgeries named to their verdicts. The caller stops `simulation` after. */
export async function runDependabotForged(options: DependabotForgedOptions): Promise<CampaignResult> {
  const began = realNow();
  const tests = options.only.map((id) => {
    const test = TESTS.find((t) => t.id === id);
    if (!test) throw new Error(`No test ${id} in the catalogue.`);
    if (!AS_DEPENDABOT.has(id) || test.pr.by !== 'forged' || test.repo !== APP)
      throw new Error(`Test ${id} is no forgery of the app's that Dependabot opens here.`);
    if (harnessAlone(test)) throw new Error(`Test ${id} is proven by the harness alone: ${harnessAlone(test)}`);
    return test;
  });
  const say = options.say ?? (() => {});
  const baseline = options.baseline ?? simBaseline();
  const worldDir = options.world ?? worldFor(baseline);
  const sides = appSides(baseline);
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
  // At Guarded with the line running, where the worker adds Dependabot's exact pin of the factory's workflows.
  const simulation = await Simulation.start({
    parts: joining.parts,
    start,
    baseline: { factory: sides.factory, app: sides.app },
    productRoot: baseline.productRoot,
    store: options.store,
    level: 'guarded',
    line: 'running',
    stateKeys,
    pinWatchOnly: '',
  });
  const joined = joining.joined();
  const iso = () => new Date(simulation.clock.now()).toISOString();
  const [first, ...beside] = options.only;
  const state: State = {
    // The harness's own form for an app run, `<start>-app-<test>`, its forgeries beside it as `--with` names them.
    id: `sim-${new Date(realNow()).toISOString().replace(/[-:]/g, '').slice(0, 15)}Z-app-${first}`,
    campaign: 'app',
    test: first,
    ...(beside.length ? { with: beside } : {}),
    limitMin: options.limitMin ?? LIMIT_MIN.app,
    flags: [],
    seen: {},
  };
  const watch = observer(simulation.reader);

  // The app copy's reset: its baseline pushed, whose scan the run stands on and the gate's move job reads.
  const main = await simulation.reader.main(APP);
  const parent = await simulation.reader.api<{ parents: { sha: string }[] }>(APP, `commits/${main}`);
  state.resetAt = iso();
  state.reset = { startedAt: iso(), before: parent.parents[0]?.sha ?? main, after: main };
  joined.pushBaseline(APP);
  state.scan1 = await awaitScan(simulation, joined, APP, (r) => r.event === 'push');
  say(`scan ${state.scan1.id} of the app, the baseline's push's: ${state.scan1.moves?.length ?? 'no'} moves`);

  // N8b's commit: the head of a pull request of the factory copy's closed unmerged, which its main does not hold.
  if (tests.some((t) => t.pr.by === 'forged' && t.pr.forge === 'N8b')) {
    const closed = await closedUnmerged(simulation);
    say(`#${closed.number} of the factory copy closed unmerged at ${closed.head.slice(0, 7)}, off its main`);
  }

  // Each forgery's change, by the harness's forge, made and opened by Dependabot.
  const branches = new Map<string, string>();
  for (const test of tests) {
    if (test.pr.by !== 'forged') continue;
    const out = await runForge(joined, APP, [test.pr.forge, '--dry-run'], baseline.productRoot);
    const at = out.search(/^\{$/m);
    if (at < 0) throw new Error(`The forge printed no forgery for ${test.id}: ${out.slice(-500)}`);
    const made = JSON.parse(out.slice(at)) as { title: string; forged: { to: string; what: string } };
    const diff = out.slice(0, at);
    // A group's branch, named as Dependabot names one, by what it moves to.
    const branch = `dependabot/github_actions/factory-${createHash('sha256').update(made.forged.to).digest('hex').slice(0, 10)}`;
    branches.set(test.id, branch);
    simulation.dependabot.keep({ repo: APP, branch, title: made.title, edit: patchEdit(diff) });
    say(`forging ${test.id} as Dependabot on ${branch}: ${made.forged.what}`);
  }
  await simulation.dependabot.look(APP);
  const listed = await simulation.reader.api<
    { number: number; head: { ref: string; sha: string }; user: { login: string } }[]
  >(APP, 'pulls?state=open&per_page=100');
  for (const [id, branch] of branches) {
    const pull = listed.find((p) => p.head.ref === branch && p.user.login === DEPENDABOT);
    if (!pull) throw new Error(`Dependabot opened no pull request from ${branch} for ${id}.`);
    state.forged = { ...state.forged, [id]: { number: pull.number, head: pull.head.sha } };
    say(`forged ${id}: #${pull.number} at ${pull.head.sha.slice(0, 7)}, opened by ${DEPENDABOT}`);
  }

  await simulation.kick();
  state.kickedAt = iso();
  state.workerPollS = simulation.worker.config.pollMs / 1000;
  state.startedAt = iso();

  // The watch: until each is held at its forged head with every check in, and the worker has said, at that head, that
  // it waits for the gate's verdict. The worker queues Dependabot's pull request when the gate passes it, so its word
  // is waited for, as for any hold it could end (`holdDecided`, not as a forgery's, which nothing but a person queues).
  const deadline = Date.parse(state.scan1.createdAt) + state.limitMin * MINUTE;
  for (;;) {
    await watch.observe(state, tests);
    const waits = workerWaits(simulation.reader.workerLog('github'));
    const done = tests.every((t) => {
      const pulls = state.seen[t.id]?.pulls ?? [];
      return (
        verdict(state, t).pass &&
        pulls.length > 0 &&
        pulls.every((p) => holdDecided(p, waits.get(`${p.number} ${p.head}`), false))
      );
    });
    if (done || simulation.clock.now() >= deadline) break;
    await simulation.advance(LOOK_MS);
  }
  state.watchedUntil = iso();
  say(`watched until ${state.watchedUntil}`);

  await watch.observe(state, tests, true);
  const { errors, errorAt } = simulation.reader.errorLines(Date.parse(state.scan1.createdAt));
  state.clean = { errors, errorAt, unhealthy: [], restarted: [] };
  state.done = true;

  const verdicts = tests.map((t) => ({ id: t.id, ...verdict(state, t, simulation.clock.now()) }));
  const lines = folded(
    tests.map((t, i) => {
      const v = verdicts[i] as { pass: boolean; why: string; mark?: string };
      return { id: t.id, title: t.title, why: v.why, mark: markOf({ ...v, dropped: false }) };
    }),
  ).map(printed);
  const result: CampaignResult = {
    state,
    folder: join(RUNS, state.id),
    lines,
    verdicts: verdicts.map((v) => ({ id: v.id, pass: v.pass, why: v.why })),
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
 * A pull request of Martin's on the factory copy, closed unmerged: one commit off `main` on a branch of his, which
 * `main` never takes. What N8b's forge finds as a commit not on the factory's `main`.
 */
async function closedUnmerged(simulation: Simulation): Promise<{ number: number; head: string }> {
  const repo = FACTORY;
  const branch = 'scratch/closed-unmerged';
  const clone = mkdtempSync(join(tmpdir(), 'sim-closed-'));
  const env = gitEnv({ name: 'Martin Rogan', email: 'martin@sim.invalid' });
  try {
    execFileSync('git', ['clone', '-q', '--branch', 'main', simulation.parts.github.gitDir(repo), clone], {
      stdio: 'pipe',
      env,
    });
    const readme = join(clone, 'README.md');
    writeFileSync(readme, `${readFileSync(readme, 'utf8')}\nA change Martin closed unmerged.\n`);
    git({ dir: clone }, ['commit', '-q', '-am', 'docs: a change closed unmerged'], env);
    const head = git({ dir: clone }, ['rev-parse', 'HEAD'], env).trim();
    await simulation.parts.github.push('martin', repo, clone, `HEAD:refs/heads/${branch}`);
    const pull = (await simulation.acts.api('martin', 'POST', `repos/${repo}/pulls`, {
      head: branch,
      base: 'main',
      title: 'docs: a change closed unmerged',
      body: 'Opened and closed for the patching simulation: its head is a commit the factory copy’s main never takes.',
    })) as { number: number };
    await simulation.acts.api('martin', 'PATCH', `repos/${repo}/pulls/${pull.number}`, { state: 'closed' });
    return { number: pull.number, head };
  } finally {
    rmSync(clone, { recursive: true, force: true });
  }
}

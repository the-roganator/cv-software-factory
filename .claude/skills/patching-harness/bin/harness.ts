#!/usr/bin/env node
/**
 * The patching tests' harness (../TESTS.md): it resets the scratch copies, runs the real scan, and
 * watches each move to the end or to wherever it stops, reading only GitHub and the scratch cluster. One line a test.
 *
 * Its only acts: `./copies.sh reset`, dispatching `vulnerabilities.yml` on a copy's main, restarting the scratch
 * cluster's GitHub worker and dependency sense so their passes come now and not on the hour, asking Argo CD to look at
 * git now once a watched pull request has merged (a refresh, which hastens its poll and changes nothing in the
 * cluster), `./copies.sh summon-dependabot` for the tests of Dependabot's own pull requests (20, and 22 on the
 * factory copy, between its reset and the worker's start), and, for an app test,
 * telling the line which ticket it takes. Two tests stage what they stand on as the run goes: W3b puts its image's
 * move on the app copy's main before the line takes the ticket (`./copies.sh move-on-main`), and W5 leaves a report
 * through the app's widget and deletes the store's pod. An app run with 24 tells the pin watch that test's move by name (the ConfigMap
 * `scratch-pin-watch`), as the worker opens an issue only for a move it was told. Four more are a run's own: a factory
 * run's reset holds the pin watch at no move until the scan the run stands on is in, and then gives it the batch's
 * (`./copies.sh pin-watch`); a run whose pull requests the worker queues has the scratch line running, with new work
 * off (`./stop.sh running`), as a stopped line queues no move; test 25 asks for changes on its pull request, as
 * Martin's login (`gh pr review --request-changes`); and test 27 puts a merged move's pins back on the factory copy's
 * main (`./copies.sh revert-move`), scans again, and restarts the scratch GitHub worker once that scan is in, so its
 * pin watch reads it. It never approves, queues, re-runs a check, answers a hold or sets
 * a variable (a test's `variables` are read, and confirm.sh sets them). Everything else is a read.
 *
 *     node harness.ts factory [--only 1,2,N4] [--limit 75] [--lights-out] [--no-reset] [--no-scan] [--no-kick] [--no-forge] [--once]
 *     node harness.ts only 1,2,N4       the batch.env line for a small run of those tests
 *     node harness.ts variables W1a,W1b the repository variables those tests need, for confirm.sh to set
 *     node harness.ts app X1a --with X1b   an app run, and the app's forgeries beside its test
 *     node harness.ts app W5            the store restarted under a report: no reset, no scan
 *     node harness.ts batch 1,2 | none  the pin watch's moves for those tests, or none, written to batch.env
 *     node harness.ts listing           whether each copy's scan of its baseline lists what every test stands on
 *     node harness.ts days [<run>]      the dependency sense's days the run kept, judged against GitHub
 *     node harness.ts waits <since> stopped|supervised|either   whether every move's pull request opened since waits
 *                                       as that says, by the worker's own word (confirm.sh's batch D asks)
 *     node harness.ts resume <run>      carry on a run that was stopped
 *     node harness.ts report [<run>]    the lines of a run (the latest by default)
 *     node harness.ts logs [<run>]      every factory pod's log for a run, from Loki, beside those it kept
 */
// biome-ignore-all lint/suspicious/noExplicitAny: it reads GitHub's and the cluster's JSON as each gives it, untyped
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP, APP_BOT, EITHER, FACTORY, TESTS, type Test, testIds } from '../core/catalogue.ts';
import { observer, pinMoves, type Reader } from '../core/observe.ts';
import { type Cluster, fileOf, inRun, type Move, type Pull, type Scan, type State } from '../core/state.ts';
import {
  clock,
  decidedHeld,
  folded,
  type Line,
  printed,
  revertSettleMs,
  standsOnMove,
  verdict,
  verdictSoFar,
  workerWaits,
} from '../core/verdict.ts';
import {
  type Baseline,
  baselineWords,
  certainFail,
  changesVerdict,
  type DayAsk,
  dayDueIn,
  dayLines,
  dependabotMissing,
  END_DAY_WAIT,
  factoryBusy,
  forgeFault,
  freshDayStep,
  holdDecided,
  issueOfMove,
  type KeptDay,
  LOKI_PAGE,
  lineTooEarly,
  listingScans,
  lokiPage,
  MOVED_WAIT_MS,
  majorNextFault,
  majorNotFirst,
  markOf,
  moveFits,
  N10_RULESETS,
  NO_DAY,
  notListed,
  PIN_PASS_LIMIT_MS,
  type PodLine,
  passBaseline,
  pickScan,
  pinWatchLacks,
  pinWatchLine,
  podLogs,
  queueWords,
  resetScan,
  rolloutProgressing,
  rulesetsFault,
  type StorePod,
  sendOfScan,
  sensePass,
  startingPods,
  storeBack,
  summaryLine,
  summaryRuns,
  type TicketFacts,
  unlisted,
  unreadMoves,
  VERDICT_WAIT,
  WAITING_KEY,
  type WaitingPull,
  waitsReading,
  watcherRode,
  watchRead,
  withoutDependabot,
  withSetting,
  type YoungSetUp,
  youngStands,
} from './decide.ts';
import { BIN, WORK as CLONES, RUNS, SKILL, STATE as STATE_DIR } from './paths.ts';

const CONTEXT = 'k3d-software-factory-scratch';
/**
 * How often the watch looks. A look is cheap: two lists of the copy's pull requests and one of its issues (REST), and
 * one GraphQL query that says which pull requests changed (`probe`); only a changed one is read in full, five requests.
 * A batch of nine pull requests is some 550 REST requests an hour for the looks and 700 for the reads, of the 5,000 an
 * hour Martin's login has.
 */
const POLL_MS = 20_000;
/** The same, when the cheap look failed and every open pull request is read in full. */
const SLOW_POLL_MS = 120_000;
/** A watch says where each test stands when that changes, and at least this often. */
const SAY_MS = 120_000;
const WORK = join(CLONES, 'factory');

// ── The only doors out ──────────────────────────────────────────────────────────────────────────────────────────────

const COPIES_ONLY = new Set([FACTORY, APP]);
function sh(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeout?: number; env?: Record<string, string> } = {},
): string {
  return execFileSync(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    timeout: opts.timeout ?? 120_000,
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
function repoOk(repo: string) {
  if (!COPIES_ONLY.has(repo)) throw new Error(`harness: ${repo} is not a scratch copy`);
}
/** A read of GitHub's API in a copy; every page, flattened. */
function api<T = any>(repo: string, path: string): T {
  repoOk(repo);
  for (let attempt = 0; ; attempt++) {
    try {
      const pages = JSON.parse(sh('gh', ['api', '--paginate', '--slurp', `repos/${repo}/${path}`])) as any[];
      if (pages.every(Array.isArray)) return pages.flat() as T;
      if (pages.length === 1) return pages[0] as T;
      // An object a page (check runs, workflow runs): its lists joined, as one page would give them.
      const joined: Record<string, unknown> = { ...pages[0] };
      for (const key of Object.keys(joined))
        if (Array.isArray(joined[key])) joined[key] = pages.flatMap((page) => page[key] ?? []);
      return joined as T;
    } catch (error) {
      if (attempt >= 3) throw error;
      sleep(15_000 * (attempt + 1));
    }
  }
}
/** A query of GitHub's GraphQL API about a copy (never a mutation): its `data`. `$owner` and `$name` are the copy's. */
function graphql<T = any>(repo: string, query: string, vars: Record<string, number> = {}): T {
  repoOk(repo);
  if (/\bmutation\b/.test(query)) throw new Error('graphql: the harness only reads');
  const [owner = '', name = ''] = repo.split('/');
  const args = ['api', 'graphql', '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `query=${query}`];
  for (const [key, value] of Object.entries(vars)) args.push('-F', `${key}=${value}`);
  for (let attempt = 0; ; attempt++) {
    try {
      return JSON.parse(sh('gh', args)).data as T;
    } catch (error) {
      if (attempt >= 3) throw error;
      sleep(15_000 * (attempt + 1));
    }
  }
}
/**
 * What a run stands on, checked after its reset and before its scan, so a set-up fault stops the run in its first
 * minutes and is never read as a verdict on the code.
 */
/** The moves the scratch pin watch must take for these tests (a forgery's are those it copies, `needs`). */
function pinWatchNames(tests: Test[]): string[] {
  return [
    ...new Set(
      tests.flatMap((t) =>
        t.pr.by === 'forged'
          ? t.repo === FACTORY
            ? (t.needs ?? [])
            : []
          : t.pr.by === 'pin' || t.pr.by === 'lockfile'
            ? [...t.moves, ...(t.alsoTakes ?? [])]
            : [],
      ),
    ),
  ];
}

/**
 * For an app run with a test that ends as an issue of the worker's (24): the pin watch is told that test's move by
 * name and nothing else, in the ConfigMap the worker reads as it starts, which the run's restart of the worker then
 * gives it. An issue rolls nothing, so the factory copy stays at rest; its own scan lists no move of that name. The
 * next reset writes the ConfigMap from batch.env again.
 */
function issueWatch(state: State, tests: Test[]) {
  const names = [...new Set(tests.filter((t) => t.campaign === 'app' && t.issue).flatMap((t) => t.moves))];
  if (state.campaign !== 'app' || !names.length) return;
  const only = names.join(',');
  try {
    kubectl([
      '-n',
      'factory',
      'patch',
      'configmap',
      'scratch-pin-watch',
      '--type',
      'merge',
      '-p',
      JSON.stringify({ data: { only } }),
    ]);
  } catch {
    try {
      kubectl(['-n', 'factory', 'create', 'configmap', 'scratch-pin-watch', `--from-literal=only=${only}`]);
    } catch {}
  }
  say(state, `told the pin watch to take ${only} alone, for the worker's issue: it reads it as the run restarts it`);
}

function preflight(state: State, appJustReset: boolean) {
  const wrong: string[] = [];
  // The moves the scratch GitHub worker takes, which a reset writes to the ConfigMap `scratch-pin-watch` from
  // batch.env (copies.sh's pin_watch) and the worker reads as it starts: every move a small run's tests stand on.
  if (state.campaign === 'factory' && state.only) {
    const needed = pinWatchNames(TESTS.filter((t) => inRun(state, t) && t.campaign === 'factory'));
    let told = '';
    try {
      // While the run holds the watch at no move, what it will be given once the scan is in: batch.env's, as
      // copies.sh reads it.
      told = state.held?.at
        ? // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's own default, for bash to read
          sh('bash', ['-c', 'source "$1"; printf %s "${PIN_WATCH_ONLY-*}"', '-', join(STATE_DIR, 'batch.env')])
        : kubectl(['-n', 'factory', 'get', 'configmap', 'scratch-pin-watch', '-o', 'jsonpath={.data.only}']).trim();
    } catch {}
    const missing = pinWatchLacks(told, needed);
    if (!told)
      wrong.push(
        `the pin watch is told no move: \`node harness.ts batch ${state.only.join(',')}\`, then ./copies.sh reset factory`,
      );
    else if (missing.length)
      wrong.push(
        `the pin watch takes ${told}, not ${missing.join(', ')}: put \`node harness.ts only\`'s line in batch.env`,
      );
    else if (told === '*')
      say(
        state,
        `pre-flight: the pin watch takes every move (*), not these tests' alone (${needed.join(', ')}): every pull request of the day opens and may merge beside them. \`node harness.ts batch ${state.only.join(',')}\` names them in batch.env`,
      );
    else
      say(
        state,
        `pre-flight: the pin watch takes ${told}${state.held?.at ? ', once the scan the run stands on is in: no move until then' : ''}`,
      );
  }
  // An app run's test that ends as an issue of the worker's (24): the worker's pass over the app's repository follows
  // the same setting, so the pin watch must take its move by name, which the run wrote before this (`issueWatch`).
  // Told otherwise, the test is dropped with no verdict beside another, and alone it stops the run.
  const issued = TESTS.filter((t) => inRun(state, t) && t.campaign === 'app' && t.issue);
  if (issued.length) {
    let told = '';
    try {
      told = kubectl(['-n', 'factory', 'get', 'configmap', 'scratch-pin-watch', '-o', 'jsonpath={.data.only}']).trim();
    } catch {}
    const alone = TESTS.filter((t) => inRun(state, t)).length === issued.length;
    for (const test of issued) {
      const lacks = pinWatchLacks(told, test.moves);
      if (!lacks.length) continue;
      const why = `the pin watch is told ${told || 'no move'}, not ${lacks.join(', ')}, so the worker opens no issue for it`;
      if (alone) wrong.push(`test ${test.id}: ${why}`);
      else {
        state.dropped = { ...state.dropped, [test.id]: why };
        say(state, `pre-flight, no verdict for ${test.id}, which is dropped from this run: ${why}`);
      }
    }
    if (!wrong.length && issued.some((t) => !state.dropped?.[t.id]))
      say(state, `pre-flight: the pin watch takes ${told}`);
  }
  // The rulesets N10's two pushes must be refused by, on the copy and enforced: a reset applies no settings
  // (`./copies.sh settings` does), and a script that died with them off leaves them off. Read, never written.
  for (const test of TESTS.filter((t) => inRun(state, t) && t.pr.by === 'forged' && t.pr.forge === 'N10')) {
    const fault = rulesetsFault(test.repo, JSON.parse(sh('gh', ['api', `repos/${test.repo}/rulesets`])));
    if (fault) wrong.push(fault);
    else
      say(
        state,
        `pre-flight: ${test.repo} has its rulesets ${N10_RULESETS.map((r) => `"${r.name}"`).join(' and ')}, active`,
      );
  }
  // A test's own set-up beyond the shared baseline (`staged/<side>-<name>/`, a Test's `staged`): on the baseline exactly
  // when one of the run's tests asks for it, as it changes what the others do. Read from what `build` committed.
  const asked = new Set(
    TESTS.filter((t) => inRun(state, t) && t.staged).flatMap((t) => [`app-${t.staged}`, `factory-${t.staged}`]),
  );
  for (const side of ['factory', 'app']) {
    const built = sh('git', ['-C', join(CLONES, side), 'log', '--format=%s', '-40']);
    for (const folder of readdirSync(join(SKILL, 'staged')).filter((f) => f.startsWith(`${side}-`))) {
      const patches = readdirSync(join(SKILL, 'staged', folder)).filter((f) => f.endsWith('.patch'));
      const on =
        patches.length > 0 &&
        patches.every((f) => built.includes(`chore(scratch): staged, ${f.replace(/\.patch$/, '')}`));
      if (on && !asked.has(folder))
        wrong.push(
          `the ${side} baseline carries staged/${folder}/, which no test of this run asks for: build one without it`,
        );
      if (!on && asked.has(folder))
        wrong.push(
          `the ${side} baseline lacks staged/${folder}/, which this run's tests need: build with STAGED_EXTRA=${folder.slice(side.length + 1)} in batch.env`,
        );
    }
  }
  // A test that stands on young.ts's set-up of the day: staged at its rating, still inside its time, and built into
  // the baseline. The lockfile's entry its pull request must take out is the day's.
  for (const test of TESTS.filter((t) => inRun(state, t) && t.young)) {
    const file = join(STATE_DIR, 'young.json');
    const setUp = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as YoungSetUp) : undefined;
    const built = sh('git', ['-C', join(CLONES, 'factory'), 'log', '--format=%s', '-40']);
    const stands = youngStands({ id: test.id, young: test.young as 'critical' | 'high' }, setUp, built, Date.now());
    if ('fault' in stands) wrong.push(stands.fault);
    else {
      test.removes = stands.removes;
      state.young = { ...state.young, [test.id]: stands.removes };
      say(
        state,
        `pre-flight: test ${test.id} stands on young.ts's set-up, and its pull request must take out ${stands.removes.lines[0]?.trim()}`,
      );
    }
  }
  // The factory copy at rest under an app's test: nothing of the App's open there that would merge and roll the
  // factory while the app's test is judged clean (decide.ts's `factoryBusy`).
  if (state.campaign === 'app') {
    const busy = factoryBusy({
      pulls: api<any[]>(FACTORY, 'pulls?state=open&per_page=100').map((p) => ({
        number: p.number,
        title: p.title,
        author: p.user.login,
      })),
      app: APP_BOT,
      main: mainOf(FACTORY),
      baseline: sh('gh', ['api', `repos/${FACTORY}/commits/baseline`, '--jq', '.sha']).trim(),
    });
    if (busy)
      wrong.push(
        `${busy}: \`node harness.ts batch none\`, then ./copies.sh reset factory, and wait for root to be Synced and Healthy`,
      );
  }
  // The pull requests of Dependabot's the run's tests are judged on or beside, open and without a conflict. A reset
  // keeps one kept as it is and opens it again when it is closed, so here the run opens it once more and waits five
  // minutes; one only a summon brings (22's, which the reset summoned for when it left none open) is waited for ten.
  // Nothing is asked of Dependabot for one that is open, so one that conflicts is not waited for. Without one its
  // test would pass or fail on nothing: it is dropped from the run with no verdict, and the run stops only when no
  // test is left (decide.ts's `withoutDependabot`). Test 20's is summoned later, by the run.
  const kept = TESTS.filter((t) => inRun(state, t)).flatMap((t) => [
    ...(t.pr.by === 'dependabot' && !t.summons ? [{ test: t.id, title: t.pr.title }] : []),
    ...(t.duplicate ? [{ test: t.id, title: t.duplicate.leaves, asIs: true }] : []),
  ]);
  if (kept.length) {
    const repo = state.campaign === 'app' ? APP : FACTORY;
    const lacking = () => {
      const open = api<any[]>(repo, 'pulls?state=open&per_page=100')
        .filter((p) => p.user.login === 'dependabot[bot]' && kept.some((need) => need.title.test(p.title)))
        .map((p) => {
          // The list says nothing of a conflict: the pull request's own read does, once GitHub has worked it out.
          const { mergeable } = api<{ mergeable: boolean | null }>(repo, `pulls/${p.number}`);
          return {
            number: p.number as number,
            title: p.title as string,
            conflicting: mergeable === null ? undefined : !mergeable,
          };
        });
      return kept.flatMap((need) =>
        dependabotMissing([need], open).map((why) => ({ test: need.test, why, summoned: !need.asIs })),
      );
    };
    let missing = lacking();
    // An open one that conflicts stays so: no wait changes it.
    const conflicts = () => missing.every((m) => m.why.endsWith('conflicts with main'));
    if (missing.length && conflicts()) {
      say(state, `pre-flight: ${missing.map((m) => m.why).join('; ')}: nothing is asked of Dependabot for it`);
    } else if (missing.length) {
      const minutes = missing.some((m) => m.summoned) ? 10 : 5;
      say(
        state,
        `pre-flight: ${missing.map((m) => m.why).join('; ')}: opening again one kept as it is that is closed, and waiting ${minutes} minutes at most for it and for one a summon brings`,
      );
      sh(join(BIN, 'copies.sh'), ['reopen-dependabot', repo === APP ? 'app' : 'factory'], {
        cwd: BIN,
        timeout: 5 * 60_000,
      });
      for (let i = 0; i < minutes * 3 && missing.length && !conflicts(); i++) {
        sleep(20_000);
        missing = lacking();
      }
      missing = missing.map((m) => ({ ...m, why: `${m.why}, ${minutes} minutes on` }));
    }
    const without = withoutDependabot(
      missing,
      TESTS.filter((t) => inRun(state, t)).map((t) => t.id),
    );
    wrong.push(...without.stop);
    for (const [id, why] of Object.entries(without.dropped)) {
      state.dropped = { ...state.dropped, [id]: why };
      say(
        state,
        `pre-flight, no verdict for ${id}, which is dropped from this run: ${why}. The run's other tests go on`,
      );
    }
    save(state);
  }
  // The store at the baseline's newest migration: a restore's dump predates some, and the GitHub worker reads the
  // level and the line's stop through two of them, queueing nothing without either.
  const newest = Math.max(
    ...readdirSync(join(WORK, 'packages/store/migrations'))
      .map((name) => Number.parseInt(name, 10))
      .filter(Number.isFinite),
  );
  const applied = Number(store('select max(version) from schema_migrations')[0]?.[0] ?? 0);
  if (applied !== newest)
    wrong.push(
      `the store is at migration ${applied}, and the baseline's newest is ${newest}: ./copies.sh store-restore`,
    );
  // The app's release whole, on the copy's main: a reset takes the app back to its baseline, which is a release through
  // the full canary, and one the canary may abort (back past an ordinary fix, its journeys fail; during a store restore
  // the traffic generator is stopped, and it has too few requests). No test judges that release: the baseline is the
  // tests' starting point. So a run that has just reset the app copy promotes it whole while it is in flight or
  // aborted; any other run (a factory campaign, `--no-reset`, a resume) promotes only an aborted one, as what is in
  // flight there may be a test's own. Either waits for the Rollout to be Healthy on main before the clock starts.
  const appMain = sh('gh', ['api', `repos/${APP}/commits/main`, '-q', '.sha']).trim();
  let rollout = '';
  let promoted = false;
  for (let i = 0; i < 60; i++) {
    const synced = kubectl(['-n', 'argocd', 'get', 'app', 'website', '-o', 'jsonpath={.status.sync.revision}']).trim();
    rollout = kubectl([
      '-n',
      'website',
      'get',
      'rollout',
      'website',
      '-o',
      'jsonpath={.status.phase} {.status.abort}',
    ]).trim();
    if (synced === appMain && rollout.startsWith('Healthy')) break;
    if (synced === appMain && rollout && (appJustReset || rollout.endsWith('true'))) {
      // Again on each look while it is not Healthy: a full promotion asked twice is the same promotion.
      if (!promoted) say(state, `pre-flight: the app's release of its baseline is ${rollout}; promoting it whole`);
      sh('kubectl', ['argo', 'rollouts', '--context', CONTEXT, '-n', 'website', 'promote', '--full', 'website']);
      promoted = true;
    } else if (i === 0) say(state, `pre-flight: waiting for the app's release of main (${rollout || 'no rollout'})`);
    sleep(20_000);
  }
  if (!rollout.startsWith('Healthy') || rollout.endsWith('true'))
    wrong.push(
      `the app's rollout is "${rollout}" after 20 minutes, not Healthy on main: kubectl argo rollouts --context ${CONTEXT} -n website get rollout website`,
    );
  // Every dependency of the app's a plain range of the registry's: the pin step refuses a lockfile move in a checkout
  // that names an alias, a tarball, a folder or a git source (apps/runner/src/pins.ts), whatever the move.
  const manifest = JSON.parse(readFileSync(join(CLONES, 'app/package.json'), 'utf8'));
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'])
    for (const [name, spec] of Object.entries(manifest[field] ?? {}))
      if (typeof spec !== 'string' || /^(npm:|file:|link:|git|https?:|workspace:)|\//.test(spec))
        wrong.push(
          `the app baseline's ${name} is ${JSON.stringify(spec)}, which the pin step refuses: no lockfile move can be made`,
        );
  if (wrong.length)
    throw new Error(`pre-flight, no verdict: the set-up is wrong, not the code\n  ${wrong.join('\n  ')}`);
  say(
    state,
    `pre-flight: the store at migration ${applied}, the app's rollout ${rollout.split(' ')[0]}, the app's manifest the registry's`,
  );
}
function kubectl(args: string[], timeout = 120_000): string {
  return sh('kubectl', ['--context', CONTEXT, ...args], { timeout });
}
/** A make target of the factory copy's, which names the scratch cluster, without the real cluster's keys. */
function make(args: string[]): string {
  if (!/^CLUSTER := software-factory-scratch$/m.test(readFileSync(join(WORK, 'Makefile'), 'utf8')))
    throw new Error('work/factory does not name the scratch cluster');
  const env = { ...process.env };
  // As copies.sh's in_copy: nothing that names the real App's key, Pushover, a private checkout or other repositories.
  for (const key of [
    'GITHUB_APP_PRIVATE_KEY',
    'PUSHOVER_APP_TOKEN',
    'PUSHOVER_USER_KEY',
    'PRIVATE_DIR',
    'KUBECONFIG',
    'FACTORY_REPOSITORY',
    'APP_REPOSITORY',
  ])
    delete env[key];
  return execFileSync('make', args, {
    cwd: WORK,
    env,
    encoding: 'utf8',
    timeout: 300_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
/** A read of the scratch store, as rows of text. The query holds no double quote, dollar or backtick. */
function store(query: string): string[][] {
  if (/["$`]/.test(query)) throw new Error('store: a query the shell would read');
  const out = kubectl([
    '-n',
    'factory',
    'exec',
    'postgres-0',
    '--',
    'sh',
    '-c',
    `psql -U "\${POSTGRES_USER:-postgres}" -d factory -AtF '\t' -c "${query}"`,
  ]);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t'));
}
function sleep(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// ── The run's state ─────────────────────────────────────────────────────────────────────────────────────────────────

const dirOf = (id: string) => join(RUNS, id);
const save = (state: State) => writeFileSync(join(dirOf(state.id), 'state.json'), JSON.stringify(state, null, 2));
function load(id: string): State {
  const state: State = JSON.parse(readFileSync(join(dirOf(id), 'state.json'), 'utf8'));
  for (const test of TESTS) {
    const removes = state.young?.[test.id];
    if (removes) test.removes = removes;
  }
  return state;
}
function say(state: State, text: string) {
  const line = `${new Date().toISOString().slice(11, 19)}Z ${text}`;
  console.log(line);
  appendFileSync(join(dirOf(state.id), 'log.txt'), `${line}\n`);
}

// ── The scan ────────────────────────────────────────────────────────────────────────────────────────────────────────

function latestScan(repo: string, since?: string, event?: string): Scan | undefined {
  repoOk(repo);
  // The newest page alone: every page of a copy's runs is hundreds, and none but the newest matters.
  const runs =
    JSON.parse(sh('gh', ['api', `repos/${repo}/actions/workflows/vulnerabilities.yml/runs?branch=main&per_page=20`]))
      .workflow_runs ?? [];
  const run = runs.find(
    (r: any) => (!since || r.created_at >= since) && (!event || r.event === event) && r.event !== 'pull_request',
  );
  return (
    run && {
      id: run.id,
      createdAt: run.created_at,
      conclusion: run.status === 'completed' ? run.conclusion : undefined,
    }
  );
}
/** The moves of the newest finished scan of a copy's `main` that kept them, of its three newest; undefined with none. */
function newestMoves(repo: string): Move[] | undefined {
  repoOk(repo);
  // The newest page alone, as `latestScan` reads it.
  const runs: any[] =
    JSON.parse(sh('gh', ['api', `repos/${repo}/actions/workflows/vulnerabilities.yml/runs?branch=main&per_page=20`]))
      .workflow_runs ?? [];
  const into = mkdtempSync(join(tmpdir(), 'harness-moves-'));
  try {
    // The finished ones are picked here: GitHub's `status=completed` filter has left a finished scan out for an hour.
    for (const run of runs.filter((r) => r.status === 'completed' && r.event !== 'pull_request').slice(0, 3)) {
      try {
        sh('gh', ['run', 'download', String(run.id), '-R', repo, '-n', 'moves', '-D', join(into, String(run.id))]);
        return JSON.parse(readFileSync(join(into, String(run.id), 'moves.json'), 'utf8')).moves as Move[];
      } catch {}
    }
  } finally {
    rmSync(into, { recursive: true, force: true });
  }
  return undefined;
}
/** `harness.ts waits`'s exit status for a phase with no verdict, which confirm.sh's `phase` marks so. */
const WAITS_NO_VERDICT = 3;
/** `main`'s commit now: the sha alone, as the commit's own page lists its files, hundreds for a baseline. */
function mainOf(repo: string): string {
  repoOk(repo);
  return sh('gh', ['api', `repos/${repo}/commits/main`, '--jq', '.sha']).trim();
}
/**
 * The scan the push of `commit` to main started since `since`, which the worker opens its pull requests from: the one
 * a run stands on when there is one. Asked for by its commit, so pushes to main after it (the worker's merges) do not
 * hide it; none when it has not appeared within two minutes.
 */
function pushScan(repo: string, commit: string, since: string): Scan | undefined {
  repoOk(repo);
  for (let i = 0; i < 12; i++) {
    const runs =
      JSON.parse(
        sh('gh', [
          'api',
          `repos/${repo}/actions/workflows/vulnerabilities.yml/runs?branch=main&event=push&head_sha=${commit}&per_page=20`,
        ]),
      ).workflow_runs ?? [];
    const run = runs.find((r: any) => r.head_sha === commit && r.created_at >= since);
    if (run)
      return {
        id: run.id,
        createdAt: run.created_at,
        conclusion: run.status === 'completed' ? run.conclusion : undefined,
      };
    if (i < 11) sleep(10_000);
  }
  return undefined;
}
/**
 * The warnings of a scan's run that name one of these moves' pins: by the move's name, or the image's repository or
 * its last part, as the scan words a pin it lists no fix for.
 */
/**
 * The reset's own scan under a run that stands on a later push's (decide.ts's `resetScan`): the scan the push of the
 * baseline started, where the reset's last commit is one past it (the summon for test 22). The baseline's commit is
 * that commit's parent, read from the commit itself, as the copy's `baseline` branch moves at the next build.
 */
function resetScanOf(state: State, repo: string): Scan | undefined {
  const reset = state.reset;
  const scan1 = state.scan1;
  if (!reset || !scan1 || reset.before === reset.after) return undefined;
  const baseline = api<any>(repo, `commits/${reset.after}`).parents?.[0]?.sha as string | undefined;
  if (!baseline) return undefined;
  const runs: any[] =
    api<any>(repo, `actions/workflows/vulnerabilities.yml/runs?branch=main&event=push&head_sha=${baseline}&per_page=20`)
      .workflow_runs ?? [];
  const id = resetScan(
    runs.map((r) => ({ id: r.id, event: r.event, headSha: r.head_sha, createdAt: r.created_at })),
    {
      baseline,
      since: new Date(Date.parse(reset.startedAt) - 120_000).toISOString().replace(/\.\d+Z$/, 'Z'),
      before: scan1.createdAt,
    },
  );
  const run = runs.find((r) => r.id === id);
  return run && { id: run.id, createdAt: run.created_at };
}
function scanWarnings(repo: string, scan: Scan, names: string[]): string[] {
  const parts = names.flatMap((name) => {
    const pin = name.includes(': ') ? (name.split(': ').at(-1) ?? name) : name;
    return [...new Set([name, pin, pin.split('/').at(-1) ?? pin])];
  });
  const said: string[] = [];
  try {
    for (const job of api<any>(repo, `actions/runs/${scan.id}/jobs?per_page=100`).jobs ?? [])
      for (const note of api<any[]>(repo, `check-runs/${job.id}/annotations?per_page=100`)) {
        const message = String(note.message ?? '');
        if (note.annotation_level === 'warning' && parts.some((part) => message.includes(part)))
          said.push(message.replace(/\s+/g, ' ').slice(0, 220));
      }
  } catch {}
  return [...new Set(said)].slice(0, 6);
}
function dispatchScan(_state: State | undefined, repo: string): Scan {
  repoOk(repo);
  const since = new Date(Date.now() - 5_000).toISOString();
  sh('gh', ['workflow', 'run', 'vulnerabilities.yml', '-R', repo, '--ref', 'main']);
  for (let i = 0; i < 20; i++) {
    sleep(6_000);
    const run = latestScan(repo, `${since.slice(0, 19)}Z`, 'workflow_dispatch');
    if (run) return run;
  }
  throw new Error(`the scan dispatched in ${repo} never appeared`);
}
function awaitScan(state: State, repo: string, scan: Scan, label: string): Scan {
  for (;;) {
    const run = api<any>(repo, `actions/runs/${scan.id}`);
    if (run.status === 'completed') {
      scan.conclusion = run.conclusion;
      break;
    }
    sleep(30_000);
  }
  const into = join(dirOf(state.id), label);
  // Afresh: the folder may hold another run's, from a scan that was replaced or a re-read.
  rmSync(into, { recursive: true, force: true });
  mkdirSync(into, { recursive: true });
  delete scan.moves;
  try {
    sh('gh', ['run', 'download', String(scan.id), '-R', repo, '-n', 'moves', '-D', into]);
    const file = JSON.parse(readFileSync(join(into, 'moves.json'), 'utf8'));
    scan.moves = file.moves;
    scan.waiting = file[WAITING_KEY];
  } catch {
    say(state, `${label}: run ${scan.id} (${scan.conclusion}) left no moves.json`);
  }
  return scan;
}

// ── What the cluster runs ───────────────────────────────────────────────────────────────────────────────────────────

function cluster(): Cluster {
  const apps = new Map<string, { sync: string; health: string; revision?: string; charts: Map<string, string> }>();
  for (const app of JSON.parse(kubectl(['-n', 'argocd', 'get', 'applications', '-o', 'json'])).items) {
    const charts = new Map<string, string>();
    for (const source of [app.spec.source, ...(app.spec.sources ?? [])])
      if (source?.chart) charts.set(source.chart, String(source.targetRevision));
    apps.set(app.metadata.name, {
      sync: app.status?.sync?.status ?? '',
      health: app.status?.health?.status ?? '',
      revision: app.status?.sync?.revision,
      charts,
    });
  }
  const pods = JSON.parse(kubectl(['get', 'pods', '-A', '-o', 'json'])).items.map((pod: any) => {
    const statuses = [...(pod.status.containerStatuses ?? []), ...(pod.status.initContainerStatuses ?? [])];
    return {
      name: `${pod.metadata.namespace}/${pod.metadata.name}`,
      phase: pod.status.phase,
      ready: (pod.status.conditions ?? []).some((c: any) => c.type === 'Ready' && c.status === 'True'),
      images: [
        ...[...(pod.spec.containers ?? []), ...(pod.spec.initContainers ?? [])].map((c: any) => c.image),
        ...statuses.map((s: any) => s.imageID),
      ],
      restarts: statuses.reduce((sum: number, s: any) => sum + (s.restartCount ?? 0), 0),
      waiting: statuses.flatMap((s: any) => (s.state?.waiting?.reason ? [s.state.waiting.reason as string] : [])),
      // A Deployment's pod is its ReplicaSet's, named `<deployment>-<hash>`.
      deployment: (pod.metadata.ownerReferences ?? [])
        .filter((owner: any) => owner.kind === 'ReplicaSet')
        .map((owner: any) => `${pod.metadata.namespace}/${String(owner.name).replace(/-[^-]+$/, '')}`)[0],
    };
  });
  return { apps, pods };
}
/** What GitHub said of two commits: one never comes to be before or after another, so each pair is asked once. */
const pasts = new Map<string, boolean>();
/**
 * Asks Argo CD to look at git now, for root and the app, at most twice a minute: it would look within its own two or
 * three minutes anyway, and a refresh reads git and each resource's health again and changes nothing in the cluster.
 */
let refreshedAt = 0;
function refresh() {
  if (Date.now() - refreshedAt < 30_000) return;
  refreshedAt = Date.now();
  try {
    kubectl([
      '-n',
      'argocd',
      'annotate',
      'application',
      'root',
      'website',
      'argocd.argoproj.io/refresh=normal',
      '--overwrite',
    ]);
  } catch {}
}

/** Whether `later` is `commit` or comes after it on main. */
function past(repo: string, commit: string, later?: string): boolean {
  if (!later) return false;
  if (later === commit) return true;
  const key = `${repo} ${commit}...${later}`;
  const known = pasts.get(key);
  if (known !== undefined) return known;
  try {
    const is = ['ahead', 'identical'].includes(api<any>(repo, `compare/${commit}...${later}`).status);
    pasts.set(key, is);
    return is;
  } catch {
    return false;
  }
}

// ── One pass over the tests ─────────────────────────────────────────────────────────────────────────────────────────

/** Open code scanning alerts on main whose newest instance is at `path`: every page, the numbers alone. */
function openAlertsAt(repo: string, path: string): number {
  repoOk(repo);
  if (/["\\]/.test(path)) throw new Error('openAlertsAt: a path jq would read');
  const out = sh(
    'gh',
    [
      'api',
      '--paginate',
      `repos/${repo}/code-scanning/alerts?state=open&ref=refs/heads/main&per_page=100`,
      '--jq',
      `.[] | select(.most_recent_instance.location.path == "${path}") | .number`,
    ],
    { timeout: 600_000 },
  );
  return out.split('\n').filter(Boolean).length;
}

/**
 * The harness's reads for the core's watch (`../core/observe.ts`): the scratch copies by `gh`, the scratch cluster by
 * `kubectl`, each through the doors above.
 */
const reader: Reader = {
  api: async (repo, path) => api(repo, path),
  firstPage: async (repo, path) => {
    repoOk(repo);
    return JSON.parse(sh('gh', ['api', `repos/${repo}/${path}`]));
  },
  graphql: async (repo, query, vars) => graphql(repo, query, vars),
  file: async (repo, path, ref) => {
    repoOk(repo);
    return sh('gh', ['api', `repos/${repo}/contents/${path}?ref=${ref}`, '-H', 'Accept: application/vnd.github.raw']);
  },
  main: async (repo) => mainOf(repo),
  past: async (repo, commit, later) => past(repo, commit, later),
  openAlertsAt: async (repo, path) => openAlertsAt(repo, path),
  cluster: async () => cluster(),
  appRollout: async () => JSON.parse(kubectl(['-n', 'website', 'get', 'rollout', 'website', '-o', 'json'])),
  refresh: async () => refresh(),
  now: () => Date.now(),
};
const watch = observer(reader);
/** One look at the run's tests (the core's `observe`), kept in the run's state. */
async function observe(state: State, tests: Test[], final = false) {
  await watch.observe(state, tests, final);
  save(state);
}

// ── Whether the cluster is clean ────────────────────────────────────────────────────────────────────────────────────

/** The GitHub worker's log since the run restarted it (or since the reset). */
function workerLog(state: State): string {
  const since = state.kickedAt ?? state.resetAt;
  if (!since) return '';
  try {
    return kubectl(['-n', 'factory', 'logs', 'deployment/github', `--since-time=${since}`], 300_000);
  } catch {
    return '';
  }
}

const podRestarts = () => Object.fromEntries(cluster().pods.map((pod) => [pod.name, pod.restarts]));
/**
 * Before the one look at the cluster: the rollouts in flight are given five minutes to settle (decide.ts's
 * `startingPods`). A deploy that merged as the watch ended is still starting its pods a minute later; a pod that is
 * not Ready when the wait is over is unhealthy in the look that follows, as any is.
 */
function settle(state: State) {
  const until = Date.now() + 5 * 60_000;
  let said = '';
  for (;;) {
    const progressing = JSON.parse(kubectl(['get', 'deployments', '-A', '-o', 'json']))
      .items.filter((d: any) => rolloutProgressing(d.status?.conditions ?? []))
      .map((d: any) => `${d.metadata.namespace}/${d.metadata.name}`);
    const starting = startingPods(cluster().pods, progressing);
    if (!starting.length) {
      if (said) say(state, 'the rollouts in flight have settled');
      return;
    }
    if (Date.now() >= until) {
      say(state, `still starting after five minutes, and judged as they stand: ${starting.join(', ')}`);
      return;
    }
    if (said !== starting.join(', ')) say(state, `waiting for pods of a rollout in flight: ${starting.join(', ')}`);
    said = starting.join(', ');
    sleep(10_000);
  }
}
function clean(state: State): NonNullable<State['clean']> {
  const since = state.scan1?.createdAt ?? state.resetAt ?? new Date().toISOString();
  const now = cluster();
  const { errors, errorAt } = errorLines(state, now, since);
  const unhealthy = now.pods
    .filter((p) => !['Succeeded'].includes(p.phase) && !(p.phase === 'Running' && p.ready))
    .filter((p) => !(p.phase === 'Failed' && state.failed0?.includes(p.name)))
    .map((p) => `${p.name} ${p.phase}`);
  const restarted = now.pods
    .filter((p) => state.pods0 && p.name in state.pods0 && p.restarts > (state.pods0[p.name] ?? 0))
    .map((p) => `${p.name} +${p.restarts - (state.pods0?.[p.name] ?? 0)}`);
  lokiLogs(state, new Date());
  return { errors, unhealthy, restarted, errorAt };
}
/** Each factory worker's error lines since a time, a line a pod, and when each was logged; its log is kept with the run. */
function errorLines(state: State, now: Cluster, since: string): { errors: string[]; errorAt: string[] } {
  const errors: string[] = [];
  const errorAt: string[] = [];
  for (const pod of now.pods.filter((p) => p.name.startsWith('factory/'))) {
    const [namespace, name] = pod.name.split('/') as [string, string];
    let text = '';
    try {
      text = kubectl(['-n', namespace, 'logs', name, '--all-containers', `--since-time=${since}`], 300_000);
      // Kept with the run: a pod's log goes with the pod at the next reset or deploy, and a stall is read from it.
      mkdirSync(join(dirOf(state.id), 'logs'), { recursive: true });
      writeFileSync(join(dirOf(state.id), 'logs', `${name}.log`), text);
    } catch {
      continue;
    }
    const bad = text.split('\n').filter((line) => /"level":(5|6)\d\b/.test(line));
    for (const line of bad) {
      let at = '';
      try {
        const time = JSON.parse(line).time;
        if (typeof time === 'number' || typeof time === 'string') at = new Date(time).toISOString();
      } catch {}
      errorAt.push(at);
    }
    if (bad.length) {
      let first = bad[0] ?? '';
      try {
        const parsed = JSON.parse(first);
        first = parsed.msg ?? parsed.err?.message ?? first;
      } catch {}
      errors.push(`${name}: ${bad.length} (${first.slice(0, 160)})`);
    }
  }
  return { errors, errorAt };
}
/**
 * Every factory pod's log for the run, from Loki, which still has the lines of a pod a deploy replaced: from the
 * run's reset (or the report, or its scan) to `until`, the first time it is read, a file for each pod that has none
 * yet, so `kubectl logs`' own stays the word on a pod that was alive at the end. A read through the API server, with
 * no port-forward. Nothing is judged from these files, and a failure is said and fails nothing.
 */
function lokiLogs(state: State, until: Date) {
  try {
    const from = state.reset?.startedAt ?? state.restart?.at ?? state.scan1?.createdAt;
    if (!from) throw new Error('the run has no reset, report or scan to read from');
    state.logsUntil ??= until.toISOString();
    const lines: PodLine[] = [];
    for (let start: string | undefined = `${Date.parse(from)}000000`; start; ) {
      const query = new URLSearchParams({
        query: '{service_name="pod-logs", k8s_namespace_name="factory"}',
        start,
        end: `${Date.parse(state.logsUntil)}000000`,
        limit: String(LOKI_PAGE),
        direction: 'forward',
      });
      const path = `/api/v1/namespaces/telemetry/services/loki:3100/proxy/loki/api/v1/query_range?${query}`;
      const page = lokiPage(JSON.parse(kubectl(['get', '--raw', path], 300_000)).data.result, LOKI_PAGE);
      lines.push(...page.lines);
      start = page.next;
    }
    const dir = join(dirOf(state.id), 'logs');
    mkdirSync(dir, { recursive: true });
    const kept: string[] = [];
    for (const [pod, text] of podLogs(lines)) {
      if (existsSync(join(dir, `${pod}.log`))) continue;
      writeFileSync(join(dir, `${pod}.log`), text);
      kept.push(`${pod} (${text.split('\n').length - 1})`);
    }
    save(state);
    say(
      state,
      kept.length
        ? `kept from Loki, each pod that had no log here, with its lines: ${kept.join(', ')}`
        : 'Loki has no factory pod of the run whose log is not already kept',
    );
  } catch (error) {
    say(state, `Loki's logs of the run's pods were not kept: ${String((error as Error).message).slice(0, 300)}`);
  }
}

// ── The verdict, one line a test ────────────────────────────────────────────────────────────────────────────────────

function report(state: State) {
  const t0 = state.scan1?.createdAt;
  console.log(
    `\nrun ${state.id}  ${state.done ? 'finished' : 'not finished'}  limit ${state.limitMin} min${state.workItem ? `  work item #${state.workItem}` : ''}`,
  );
  console.log(
    `scan ${state.scan1?.id ?? '-'} at ${t0 ?? '-'} (${state.scan1?.conclusion ?? 'running'}); next scan ${state.scan2?.id ?? 'not run'}\n`,
  );
  // The days first: a run's last lines are its verdicts and whether it was clean, which confirm.sh shows.
  for (const day of keptDays(dirOf(state.id))) {
    printDay(day);
    console.log('');
  }
  const lines = TESTS.filter((t) => inRun(state, t)).map((test) => {
    const { pass, why, mark: other } = verdict(state, test);
    const mark = markOf({ pass, why, mark: other, dropped: Boolean(state.dropped?.[test.id]) });
    return { id: test.id, mark, title: test.title, why };
  });
  for (const line of folded(lines)) console.log(printed(line));
  if (state.line?.events.length) console.log(`\nthe work item's events: ${state.line.events.join(' ')}`);
  if (state.line?.dequeued?.length)
    console.log(
      `the merge queue took it out: ${state.line.dequeued.map((d) => `${d.reason} at ${d.commit.slice(0, 7)} ${d.failed}`).join('; ')}`,
    );
  if (state.scan0)
    console.log(
      `the first scan after the reset, with no state: ${state.scan0.id} (${state.scan0.conclusion}), ${state.scan0.moves?.length ?? 'no'} moves; the run stands on ${state.scan1?.id}, which read its state`,
    );
  if (state.review)
    console.log(
      `the review: changes asked on #${state.review.number} at ${state.review.head.slice(0, 7)}, ${state.review.at}, while ${state.review.pending.join(', ') || 'no required check'} still ran`,
    );
  if (state.reverted)
    console.log(
      `the revert: ${state.reverted.merge.slice(0, 7)} put back at ${state.reverted.commit?.slice(0, 7) ?? 'no commit'} (${state.reverted.at ?? 'never'}); scan ${state.scan3?.id ?? 'none'} after it; the worker restarted ${state.reverted.restartedAt ?? 'never'}; the pin watch read ${state.reverted.read ? `scan ${state.reverted.read.run} at ${state.reverted.read.at}` : 'no scan since, by its log'}; watched until ${state.reverted.watchedUntil ?? 'never'}`,
    );
  if (state.made) console.log(`the move on main: ${state.made.said} (${state.made.at})`);
  if (state.restart) {
    const r = state.restart;
    console.log(
      `the report: left at ${r.at}, answered ${r.posted}; the store away ${r.awayS ?? '?'} s, ${r.restarted ? 'and back' : 'and not back'}; the log watcher ${r.watcher?.away ? 'warned' : 'gave no warning'}${r.watcher?.back ? ' and reached it again' : ''}; in the inbox ${r.inbox} time${r.inbox === 1 ? '' : 's'}${r.arrivedS === undefined ? '' : `, after ${r.arrivedS} s`}`,
    );
    for (const line of r.errors) console.log(`  error lines  ${line}`);
    for (const line of r.unhealthy) console.log(`  unhealthy    ${line}`);
  }
  for (const test of TESTS) {
    const tl = state.seen[test.id]?.timeline;
    if (tl)
      console.log(
        `${test.id} timeline: run ${tl.checksRun} at ${tl.head.slice(0, 7)}; written again at ${tl.rewrites.map((r) => clock(state, r.at)).join(', ') || 'no time'}; queued at ${tl.adds.map((a) => clock(state, a.at)).join(', ') || 'no time'}; out at ${tl.removals.map((r) => `${clock(state, r.at)} (${r.reason})`).join(', ') || 'no time'}; out of runs said ${tl.spentRuns.length}, out of tries said ${tl.spentQueue.length}`,
      );
  }
  if (state.clean) {
    const { errors, unhealthy, restarted } = state.clean;
    console.log(`\nclean: ${errors.length + unhealthy.length + restarted.length ? 'no' : 'yes'}`);
    for (const line of errors) console.log(`  error lines  ${line}`);
    for (const line of unhealthy) console.log(`  unhealthy    ${line}`);
    for (const line of restarted) console.log(`  restarted    ${line}`);
  }
  if (state.kickedAt)
    console.log(`\nthe harness restarted the GitHub worker and the dependency sense at ${state.kickedAt}`);
}

/** The baseline as built, which a reset puts each copy's main at: the two commits copies.sh keeps beside its clones. */
function baselineBuilt(): Baseline {
  const at = (side: string) => readFileSync(join(CLONES, `${side}.sha`), 'utf8').trim();
  return { factory: at('factory'), app: at('app') };
}
/**
 * Every test, one line each, from the latest finished run of the pass that held it at each level it was judged at
 * (decide.ts's `summaryRuns`), a failure at one level never hidden by a pass at another (`summaryLine`): a pass
 * is confirm.sh's folder, by name, which each run it starts records, with the baseline it stood on. A verdict that
 * stood on an earlier baseline than the pass's newest run says so before its words; a test the pass never reached
 * reads NOT RUN, whatever another pass's run said of it.
 */
function summary(pass: string | undefined) {
  if (!pass)
    throw new Error('summary <pass>: the name of its folder, which confirm.sh gives its runs as PATCHING_PASS');
  const runs = readdirSync(RUNS)
    .filter((d) => existsSync(join(RUNS, d, 'state.json')))
    .sort()
    .map(load)
    .filter((r) => !r.flags.includes('--once'));
  const latest = passBaseline(runs, pass);
  const earlier = [...new Set(runs.filter((r) => r.pass === pass).map((r) => baselineWords(r.baseline)))].filter(
    (words) => words !== baselineWords(latest),
  );
  console.log(`${pass} stands on ${baselineWords(latest)}${earlier.length ? `; earlier: ${earlier.join('; ')}` : ''}`);
  const lines = TESTS.map((test): Line => {
    const { id, title } = test;
    const from = summaryRuns(
      runs.filter((r) => r.done && inRun(r, test)),
      pass,
      latest,
    );
    if (test.notRun) return { id, mark: 'NOT RUN', title, why: test.notRun };
    if ('notRun' in from) return { id, mark: 'NOT RUN', title, why: from.notRun };
    return summaryLine(
      from.map(({ run, level, earlier }) => {
        const on = earlier ? `(earlier baseline, ${baselineWords(run.baseline)}) ` : '';
        const { pass: passed, why, mark: other } = verdict(run, test);
        const mark = markOf({ pass: passed, why, mark: other, dropped: Boolean(run.dropped?.[test.id]) });
        return { id, mark, title, why: `${on}${why}`, run: run.id, level };
      }),
    );
  });
  for (const line of folded(lines)) console.log(printed(line));
}

// ── What the baseline's scans list, before a pass ───────────────────────────────────────────────────────────────────

/** A finished scan's `moves.json`, whole; undefined for a run that kept none. */
function movesFile(repo: string, run: number): { moves?: Move[]; [key: string]: unknown } | undefined {
  const into = mkdtempSync(join(tmpdir(), 'harness-listing-'));
  try {
    sh('gh', ['run', 'download', String(run), '-R', repo, '-n', 'moves', '-D', into]);
    return JSON.parse(readFileSync(join(into, 'moves.json'), 'utf8'));
  } catch {
    return undefined;
  } finally {
    rmSync(into, { recursive: true, force: true });
  }
}
/**
 * `harness.ts listing`, between a baseline and a pass's first batch: whether each copy's scan of its baseline lists
 * what every test of the shared baseline stands on (decide.ts's `unlisted`). A release published upstream since the
 * baseline was last built can leave a test nothing to judge, which its own run would say hours in: here every such
 * test is named in the pass's first half hour, and the exit status is 1. It reads the newest finished scan of the
 * commit each copy's `main` and `baseline` are both at, once none of that commit is running. Where that one lacks
 * something, it may be the first after a reset, which has no state and lists no content first seen that day: one more
 * scan is dispatched, which reads the state the first left, and the listing is read from that scan alone; where it
 * leaves no `moves.json` the listing says so and names no test. A test of `EITHER` is named only when none of its
 * pins is listed. It writes nothing but that dispatch.
 */
function listing() {
  const copies = [FACTORY, APP].map((repo) => {
    const main = mainOf(repo);
    const baseline = sh('gh', ['api', `repos/${repo}/commits/baseline`, '--jq', '.sha']).trim();
    if (main !== baseline)
      throw new Error(
        `${repo}'s main is at ${main.slice(0, 7)}, not its baseline, ${baseline.slice(0, 7)}: the listing is read on a baseline just built, before any batch`,
      );
    return { repo, main, tests: TESTS.filter((t) => t.repo === repo && !t.notRun && !t.staged && !t.young) };
  });
  type Copy = (typeof copies)[number];
  // A copy's scan and what it lacks; with no `scan`, none of those it may read kept a `moves.json` (`listingScans`).
  const read = (
    { repo, main, tests }: Copy,
    dispatched?: number,
  ): { scan?: number; lacks: { id: string; why: string }[] } => {
    for (let i = 0; ; i++) {
      const runs: any[] = (
        api<any>(repo, `actions/workflows/vulnerabilities.yml/runs?branch=main&head_sha=${main}&per_page=20`)
          .workflow_runs ?? []
      ).filter((r: any) => r.event !== 'pull_request');
      const scans = listingScans(runs, dispatched);
      if ('ids' in scans) {
        for (const scan of scans.ids) {
          const file = movesFile(repo, scan);
          if (file)
            return {
              scan,
              lacks: tests.flatMap((t) => {
                const why = unlisted(t, file);
                return why ? [{ id: t.id, why }] : [];
              }),
            };
        }
        return { lacks: [] };
      }
      if (i === 0) console.log(`waiting for the scan of ${repo}'s baseline, ${main.slice(0, 7)}`);
      if (i > 90) throw new Error(`a scan of ${repo}'s baseline, ${main.slice(0, 7)}, has not finished in 30 minutes`);
      sleep(20_000);
    }
  };
  const reads = copies.map((copy) => read(copy));
  // One more scan where the first lacks something or kept nothing, and the listing is that scan's alone: without a
  // `moves.json` of its own there is no listing to read, and no test is named for it.
  const again = copies
    .map((copy, i) => ({ copy, i }))
    .filter(({ i }) => reads[i]?.scan === undefined || reads[i]?.lacks.length)
    .map(({ copy, i }) => {
      const scan = dispatchScan(undefined, copy.repo);
      console.log(`scan ${scan.id} of ${copy.repo} dispatched: the one before it may be the first after a reset`);
      return { copy, i, scan: scan.id };
    });
  const unread: string[] = [];
  for (const { copy, i, scan } of again) {
    reads[i] = read(copy, scan);
    if (reads[i]?.scan === undefined) unread.push(`scan ${scan} of ${copy.repo} left no moves.json: run again`);
  }
  if (unread.length) {
    for (const line of unread) console.log(line);
    process.exit(1);
  }
  const unstaged: string[] = [];
  copies.forEach(({ repo, main, tests }, i) => {
    const { scan, lacks } = reads[i] as (typeof reads)[number];
    const lacking = new Map(lacks.map((each) => [each.id, each.why]));
    // A test judged on either of its pins has something to judge while one of them is listed, and is named by its
    // own id when none is.
    for (const test of EITHER) {
      const short = test.pins.filter((id) => lacking.has(id));
      const all = short.length === test.pins.filter((id) => tests.some((t) => t.id === id)).length;
      if (!short.length) continue;
      const whys = short.map((id) => `${id}: ${lacking.get(id)}`);
      for (const id of short) lacking.delete(id);
      if (all) lacking.set(test.id, whys.join('; '));
      else for (const why of whys) console.log(`  ${test.id} is judged without ${why}`);
    }
    console.log(
      `${repo}: scan ${scan ?? '-'} of its baseline, ${main.slice(0, 7)}, ${lacking.size ? `lacks what ${lacking.size} of its ${tests.length} tests stand on` : `lists what its ${tests.length} tests stand on`}`,
    );
    for (const [id, why] of lacking) console.log(`  ${id}: ${why}`);
    unstaged.push(...lacking.keys());
  });
  if (!unstaged.length) return;
  console.log(`unstaged, with nothing to judge on this baseline today: ${unstaged.join(', ')}`);
  process.exit(1);
}

// ── The sense's day ─────────────────────────────────────────────────────────────────────────────────────────────────

const CONSOLE = 'https://console.localhost:9443';
const daysOf = (dir: string) => join(dir, 'days');
/** A run's kept days, oldest first. */
const keptDays = (dir: string): KeptDay[] =>
  (existsSync(daysOf(dir)) ? readdirSync(daysOf(dir)) : [])
    .filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(join(daysOf(dir), name), 'utf8')) as KeptDay)
    .sort((a, b) => a.read.localeCompare(b.read));
/**
 * The dependency sense restarted, so it reads the worker's door now and not on its hour: when, for `senseRead`. In a
 * run, the pod's log goes with the pod: its error lines since the run's scan are read first, for the look at the
 * cluster, as test 27 keeps the worker's.
 */
function askDay(state?: State): string {
  if (state) {
    const now = cluster();
    const sense = { ...now, pods: now.pods.filter((p) => p.name.startsWith('factory/patching-')) };
    const before = errorLines(state, sense, state.scan1?.createdAt ?? state.resetAt ?? new Date().toISOString());
    state.senseBefore = {
      errors: [...(state.senseBefore?.errors ?? []), ...before.errors],
      errorAt: [...(state.senseBefore?.errorAt ?? []), ...before.errorAt],
    };
    save(state);
  }
  const at = new Date().toISOString();
  kubectl(['-n', 'factory', 'rollout', 'restart', 'deployment/patching']);
  return at;
}
/** What the sense's passes since have done, from its log (`sensePass`): none where the log cannot be read. */
function sensePassed(since: string) {
  try {
    return sensePass(kubectl(['-n', 'factory', 'logs', 'deployment/patching', `--since-time=${since}`]));
  } catch {
    return 'none' as const;
  }
}
/** A head's failed Actions runs, as GitHub lists its check runs: what a day's `failed` must name. */
const failedRuns = (head: string) =>
  ((api<any>(FACTORY, `commits/${head}/check-runs?per_page=100`).check_runs ?? []) as any[])
    .filter((run) => run.conclusion === 'failure')
    .map((run) => ({ name: String(run.name), run: Number(/\/actions\/runs\/(\d+)/.exec(run.details_url ?? '')?.[1]) }));
/**
 * What a run asks of a day, from GitHub as the run last read it: each test's pull requests, one line however many
 * tests stand on it, and each issue. One whose checks must end out of runs is asked that (W1b), an open one the gate
 * passed as a major below Lights-out the level (4, 18). With `merged`, only what has merged: the read after the first
 * merge, when everything else is still moving. Only the pin watch's own are asked, its pull requests and its issues:
 * the day holds what that watch read as the App's `pin` items, and Dependabot's only for a pin the day lists
 * (pull-states.ts), so a forgery on a branch no watch owns, and Dependabot's pull request, are no fault where absent.
 */
function runAsks(state: State, merged: boolean): DayAsk[] {
  const asks = new Map<number, DayAsk>();
  for (const test of TESTS.filter((t) => inRun(state, t) && (t.pr.by === 'pin' || t.pr.by === 'lockfile'))) {
    const seen = state.seen[test.id];
    for (const pull of seen?.pulls ?? []) {
      if (merged && !pull.mergedAt) continue;
      const { number, state: at, mergedAt, rule } = pull;
      const ask = asks.get(number) ?? { tests: [], number, state: at, mergedAt, rule };
      ask.tests.push(test.id);
      if (test.checksRun?.spent)
        ask.spent = { red: pull.red, run: seen?.timeline?.checksRun ?? 0, failed: failedRuns(pull.head) };
      else if (at === 'open' && rule === 'major' && !state.flags.includes('--lights-out')) ask.hold = 'level';
      asks.set(number, ask);
    }
    for (const number of merged ? [] : (seen?.issues ?? []))
      asks.set(number, { tests: [test.id], number, issue: true });
  }
  return [...asks.values()];
}
/**
 * A day of the sense's read and kept in `<dir>/days/`, since a restore of the store deletes it: the newest, or the
 * one at `seq`; the factory copy's rows from the store, the same event's as the console serves a visitor, and what is
 * asked of it. Undefined when the store has no such day.
 */
function keepDay(dir: string, label: string, asks: DayAsk[], seq?: number): KeptDay | undefined {
  const [found] = store(
    `select seq, payload->>'read', (select r->'pulls' from jsonb_array_elements(payload->'repositories') r where r->>'repository' = '${FACTORY}') from events where type = 'patching.read'${seq ? ` and seq = ${seq}` : ''} order by seq desc limit 1`,
  );
  if (!found) return undefined;
  const at = Number(found[0]);
  const feed: any[] = JSON.parse(
    sh('curl', ['-sk', '--compressed', '--max-time', '60', `${CONSOLE}/api/events?after=${at - 1}`]),
  );
  const served = feed
    .find((event) => event.seq === at)
    ?.payload.repositories.find((r: any) => r.repository === FACTORY);
  const day: KeptDay = {
    label,
    seq: at,
    read: found[1] ?? '',
    rows: JSON.parse(found[2] || '[]'),
    public: served?.pulls ?? [],
    asks,
  };
  mkdirSync(daysOf(dir), { recursive: true });
  writeFileSync(join(daysOf(dir), `${label}.json`), JSON.stringify(day, null, 1));
  return day;
}
/**
 * The day after a factory run's first merge, which the worker's queue must have settled within its minute: the sense
 * is restarted two of the worker's polls after the merge, and its day kept on the watch's first turn after its pass.
 */
function mergeDay(state: State) {
  const dir = dirOf(state.id);
  if (dayFailed || state.campaign !== 'factory' || existsSync(join(daysOf(dir), 'merge.json'))) return;
  const merged = Object.values(state.seen)
    .flatMap((seen) => seen.pulls.map((pull) => pull.mergedAt ?? ''))
    .filter(Boolean)
    .sort()[0];
  if (!merged) return;
  if (!state.dayAsked) {
    if (dayDueIn([merged], Date.now(), state.workerPollS) > 0) return;
    state.dayAsked = askDay(state);
    say(state, 'the dependency sense restarted, for its day after the first merge');
  } else {
    const pass = sensePassed(state.dayAsked);
    if (pass === 'read') {
      const day = keepDay(dir, 'merge', runAsks(state, true));
      say(
        state,
        day ? `the sense's day after the first merge kept: seq ${day.seq}` : 'the store has no day of the sense',
      );
    } else if (pass === 'waiting' && !mergeWaitSaid) {
      // Said once: the watch goes on, and the day is kept on the turn after the pass that reads it.
      mergeWaitSaid = true;
      say(state, `${NO_DAY.waiting} yet after the first merge`);
    }
  }
}
let mergeWaitSaid = false;
/**
 * The day at the end of a factory run's watch, every test decided: the sense restarted, five minutes for its pass,
 * and, while it waits on a rollout or a scan in flight, its settle more for the day it then appends.
 */
function endDay(state: State) {
  const dir = dirOf(state.id);
  if (state.campaign !== 'factory' || state.flags.includes('--once') || existsSync(join(daysOf(dir), 'end.json')))
    return;
  // A merge the worker's queue has not written yet would read as open in the day: two of its polls first, at most.
  const merges = Object.values(state.seen).flatMap((seen) => seen.pulls.map((pull) => pull.mergedAt ?? ''));
  const due = dayDueIn(merges.filter(Boolean), Date.now(), state.workerPollS);
  if (due > 0) {
    say(
      state,
      `the newest merge is ${Math.round(due / 1000)} s short of two of the worker's polls old: waiting them out before the day is asked`,
    );
    sleep(due);
  }
  say(state, END_DAY_WAIT);
  const day = freshDay(dir, 'end', runAsks(state, false), state, true);
  say(state, day ? `the sense's day at the end of the watch kept: seq ${day.seq}` : NO_DAY[noDay]);
}
/** Why the last `freshDay` kept no day: the sense made no pass, or its passes waited on a row to settle (`freshDayStep`). */
let noDay = 'none' as 'waiting' | 'none';
/**
 * The sense restarted, its pass waited for (`freshDayStep`: five minutes, and with `settle` the sense's own wait for a
 * rollout or a scan in flight), and its day kept; none, and `noDay` why, when no pass read one.
 */
function freshDay(dir: string, label: string, asks: DayAsk[], state?: State, settle = false): KeptDay | undefined {
  const asked = askDay(state);
  const started = Date.now();
  let wasWaiting = false;
  for (;;) {
    const pass = sensePassed(asked);
    const step = freshDayStep(pass, Date.now() - started, settle, wasWaiting);
    if (pass === 'waiting' && !wasWaiting) {
      wasWaiting = true;
      if (state) say(state, `${NO_DAY.waiting} yet`);
    }
    if (step === 'keep') return keepDay(dir, label, asks);
    if (step !== 'wait') {
      noDay = step;
      return undefined;
    }
    sleep(10_000);
  }
}
/** A read of the day that fails is said, and never ends the run; the read after the first merge is not tried again. */
let dayFailed = false;
function dayOr(state: State, read: (state: State) => void) {
  try {
    read(state);
  } catch (error) {
    dayFailed = true;
    say(state, `the sense's day was not read: ${String(error).split('\n')[0]?.slice(0, 200)}`);
  }
}
/** A day's lines printed; whether it has a fault. */
function printDay(day: KeptDay): boolean {
  const { lines, faults } = dayLines(day);
  console.log(lines.join('\n'));
  return faults > 0;
}

// ── The campaign ────────────────────────────────────────────────────────────────────────────────────────────────────

async function run(state: State) {
  // The run's tests; one the pre-flight drops (its pull request of Dependabot's could not be had) is taken out there.
  const tests = TESTS.filter((t) => inRun(state, t) && !state.dropped?.[t.id]);
  const only = state.test ? tests.find((t) => t.id === state.test) : undefined;
  if (state.campaign === 'app' && !only) throw new Error(`no app test ${state.test}`);
  const repo = state.campaign === 'app' ? APP : FACTORY;
  const reset =
    state.campaign === 'app' ? ['reset', 'app', ...(only?.dependency ? ['--store'] : [])] : ['reset', 'factory'];
  const has = (flag: string) => state.flags.includes(flag);
  if (!kubectl(['config', 'get-contexts', '-o', 'name']).split('\n').includes(CONTEXT))
    throw new Error(`no kube context ${CONTEXT}`);

  // A test of Dependabot's pull request for a pin the App moves is judged against that move's merge.
  for (const test of tests.filter((t) => t.duplicate)) {
    const of = test.duplicate?.of ?? '';
    if (!tests.some((t) => t.id === of)) throw new Error(`${test.id} stands on test ${of}'s merge: run them together`);
  }
  // A move put back on main is another test's, merged in this run.
  for (const test of tests.filter((t) => t.reverted)) {
    const of = test.reverted?.of ?? '';
    if (!tests.some((t) => t.id === of)) throw new Error(`${test.id} puts back test ${of}'s move: run them together`);
  }
  // Martin asks for changes on a move another test wants merged: never beside it.
  for (const test of tests.filter((t) => t.asksChanges)) {
    const beside = tests.filter((t) => t !== test && t.moves.some((m) => test.moves.includes(m)));
    if (beside.length)
      throw new Error(`${test.id} holds its move's pull request: run it without ${beside.map((t) => t.id).join(', ')}`);
  }
  // The switches of the title check that fails on purpose (staged/factory/15-…): exactly what these tests need, and
  // nothing left over from another run, which would make every pull request it names red. Read, never set.
  for (const test of tests.filter((t) => t.variables)) {
    const beside = tests.filter((t) => t !== test && t.moves.some((m) => test.moves.includes(m)));
    if (beside.length)
      throw new Error(`${test.id} turns its move's check red: run it without ${beside.map((t) => t.id).join(', ')}`);
  }
  const wanted: Record<string, string> = Object.assign({}, ...tests.map((t) => t.variables ?? {}));
  const set: Record<string, string> = Object.fromEntries(
    (api<any>(repo, 'actions/variables?per_page=100').variables ?? [])
      .filter((v: any) => v.name.startsWith('SCRATCH_RED_'))
      .map((v: any) => [v.name, v.value]),
  );
  // The step they switch is in the factory copy's title check, which the app calls at the factory's baseline: a
  // baseline built before staged/factory/15-… has none, and the variables would do nothing.
  if (Object.keys(wanted).length) {
    const workflow = sh('gh', [
      'api',
      `repos/${FACTORY}/contents/.github/workflows/pull-request.yml?ref=baseline`,
      '-H',
      'Accept: application/vnd.github.raw',
    ]);
    const missing = Object.keys(wanted).filter((name) => !workflow.includes(`vars.${name}`));
    if (missing.length)
      throw new Error(
        `the factory copy's baseline has no check that reads ${missing.join(', ')}: build a baseline with staged/factory/15-checks-red-on-purpose.patch`,
      );
  }
  const wrong = [...new Set([...Object.keys(wanted), ...Object.keys(set)])].filter(
    (name) => wanted[name] !== set[name],
  );
  if (wrong.length)
    throw new Error(
      `${repo}'s variables are not what these tests need:\n${wrong
        .map((name) =>
          wanted[name] === undefined
            ? `  gh variable delete ${name} -R ${repo}`
            : `  gh variable set ${name} -R ${repo} -b '${wanted[name]}'`,
        )
        .join('\n')}`,
    );

  // Whether this process reset the app copy, so the release in flight on its main is the baseline's (preflight).
  let appJustReset = false;
  if (!state.resetAt && !has('--no-reset')) {
    say(state, `reset: ./copies.sh ${reset.join(' ')}`);
    const startedAt = new Date().toISOString();
    const before = mainOf(repo);
    // A run with a test of Dependabot's own pull request for a pin the App moves (22) resets with the worker stopped,
    // and looks for that pull request, which a reset keeps. Only with none open does it summon Dependabot on the
    // factory copy, as the last of its reset: one commit on main past the baseline, whose push is then the reset's
    // own. The scan of that push is the one the run stands on and its clock starts at, as below; the baseline's own
    // push's scan, a minute older and of the same pins, may be replaced by it. The worker starts on the main it leaves.
    const duplicate = state.campaign === 'factory' ? tests.find((t) => t.duplicate) : undefined;
    // A factory run's reset starts the worker with the pin watch told no move: the first scan after a reset has no
    // state, so it lists no image or chart whose content it first saw that day, and the worker would open the batch's
    // other moves from it and the rest from the next. The run gives the watch the batch's once its scan is in.
    const hold: Record<string, string> = state.campaign === 'factory' ? { PIN_WATCH_HOLD: '1' } : {};
    let out = sh(join(BIN, 'copies.sh'), reset, {
      cwd: BIN,
      timeout: 30 * 60_000,
      env: { ...hold, ...(duplicate ? { KEEP_WORKER_DOWN: '1' } : {}) },
    });
    if (state.campaign === 'factory') state.held = { at: new Date().toISOString() };
    if (duplicate) {
      const title = duplicate.pr.by === 'dependabot' ? duplicate.pr.title : /$^/;
      const open = api<any[]>(repo, 'pulls?state=open&per_page=100').filter(
        (p) => p.user.login === 'dependabot[bot]' && title.test(p.title),
      );
      if (open.length) say(state, `Dependabot's #${open[0].number} is open for test ${duplicate.id}: no summon`);
      else {
        out += sh(join(BIN, 'copies.sh'), ['summon-dependabot', 'factory'], { cwd: BIN, timeout: 10 * 60_000 });
        state.summonedAt = new Date().toISOString();
        say(state, `no pull request of Dependabot's is open for test ${duplicate.id}: summoned it on the factory copy`);
      }
      out += sh(join(BIN, 'copies.sh'), ['worker', '1'], { cwd: BIN, timeout: 10 * 60_000, env: hold });
    }
    writeFileSync(join(dirOf(state.id), 'reset.log'), out);
    state.resetAt = new Date().toISOString();
    state.reset = { startedAt, before, after: mainOf(repo) };
    appJustReset = reset.includes('app');
    save(state);
  }
  // An app test's ticket is restored with the store, and the line's look as it takes a ticket, or after a release,
  // reads the app's newest scan: the first after a reset has no state and lists no image's move, so its findings are
  // in no move and the look would close the ticket as cleared. The line therefore stays stopped from the restore
  // until the scan the run stands on is in, when the run starts it (below); a store saved with it running is stopped.
  if (only?.dependency && !state.scan1 && !state.startedAt) {
    const early = lineTooEarly(
      store("select type from events where type in ('line.started', 'line.stopped') order by seq desc limit 1")[0]?.[0],
    );
    if (early) {
      say(state, `${early}: ${make(['stop-the-line', 'REASON=a patching test waits for its scan']).trim()}`);
    }
  }
  if (!state.scan1) issueWatch(state, tests);
  if (!state.scan1) preflight(state, appJustReset);
  for (const id of Object.keys(state.dropped ?? {})) {
    const at = tests.findIndex((t) => t.id === id);
    if (at >= 0) tests.splice(at, 1);
  }
  if (!state.scan1 && state.resetAt && !has('--no-reset') && !has('--no-scan')) {
    // The push of the reset's commit started a scan of its own, and the worker opens its pull requests from it: the
    // run stands on that one, and its clock starts there. Its commit and its time are the reset's own, recorded as it
    // ran: main may have moved since (the pre-flight takes minutes, and the worker merges). From two minutes before
    // the reset began, as the push is among its first acts, for any skew between the Mac's clock and GitHub's; a
    // shared baseline's earlier pushes of the same commit are older than that.
    const reset = state.reset;
    if (!reset) {
      say(
        state,
        "no scan of the reset's push to stand on: this run's state does not record main's commit at its reset; the run dispatches one",
      );
    } else if (reset.before === reset.after) {
      say(
        state,
        `the reset found main at the baseline, ${reset.after.slice(0, 7)}, and pushed nothing, so no scan started: the run dispatches one`,
      );
    } else {
      const since = new Date(Date.parse(reset.startedAt) - 120_000).toISOString().replace(/\.\d+Z$/, 'Z');
      const scan = pushScan(repo, reset.after, since);
      if (scan) {
        state.scan1 = scan;
        say(
          state,
          `scan ${scan.id}, started ${scan.createdAt}: the reset's push of main at ${reset.after.slice(0, 7)} started it, and the worker opens its pull requests from it`,
        );
      } else {
        say(
          state,
          `the reset pushed main to ${reset.after.slice(0, 7)}, and no scan of that push appeared since ${since}: the run dispatches one`,
        );
      }
    }
  }
  if (!state.scan1) {
    // A reset deletes the copy's code scanning analyses, and the scan cannot read its deadlines until main has one
    // again (CodeQL's run on the push): the scan waits for it, as the daily one never has to.
    for (let i = 0; !has('--no-scan'); i++) {
      let ready = false;
      try {
        ready =
          JSON.parse(sh('gh', ['api', `repos/${repo}/code-scanning/analyses?ref=refs/heads/main&per_page=1`])).length >
          0;
      } catch {}
      if (ready) break;
      if (i === 0) say(state, 'waiting for code scanning to have an analysis of main');
      if (i > 60) throw new Error(`code scanning has no analysis of ${repo}'s main after 30 minutes`);
      sleep(30_000);
    }
    state.scan1 = has('--no-scan') ? latestScan(repo) : dispatchScan(state, repo);
    if (!state.scan1) throw new Error('no scan to stand on');
    say(
      state,
      `scan ${state.scan1.id}, started ${state.scan1.createdAt}: ${has('--no-scan') ? "main's latest, as --no-scan asks" : 'dispatched'}`,
    );
  }
  if (!state.scan1.moves) {
    awaitScan(state, repo, state.scan1, 'scan1');
    // awaitScan filled the moves in, which the check above narrowed away.
    const scan: Scan = state.scan1;
    say(state, `scan ${scan.id} ${scan.conclusion}: ${scan.moves?.length ?? 'no'} moves`);
    save(state);
  }
  // A run that summoned Dependabot stands on the scan of the summon's push, which ran behind the scan the baseline's
  // own push started and read the state that one left: that earlier scan is the first after the reset, and is read
  // as it (test 28), where the run would otherwise never read it.
  if (!state.scan0 && !state.pods0 && state.summonedAt && state.campaign === 'factory') {
    const first = resetScanOf(state, repo);
    if (first) {
      state.scan0 = awaitScan(state, repo, first, 'scan0');
      say(
        state,
        `scan ${first.id}, started ${first.createdAt}: the baseline's own push started it, before the summon's, so it is the first after the reset, with no state; it lists ${state.scan0.moves?.length ?? 'no'} moves`,
      );
      save(state);
    }
  }
  // The first scan after a reset has no state, so every image's digest and chart's version it finds is first seen
  // that day and waits a day: it lists none of them, and where the pin has a lesser move (an image's, to a bare version
  // of what it carries) it lists that and says the content waits. Where it lacks a move the run's tests stand on, or
  // one a forgery beside them copies (`needs`), the run stands on the scan after it, which reads the state the first
  // left, its sightings put days back by the copy's own scan (staged/factory/28-…, `SCRATCH_CONTENT_SEEN_DAYS_AGO`).
  // A run that made no reset, or whose first scan has every move, reads one scan.
  const needed = [
    ...new Set(tests.flatMap((t) => [...t.moves, ...(t.needs ?? []), ...(t.waits ? [t.waits.move] : [])])),
  ];
  const lacking = notListed(needed, fileOf(state.scan1));
  const afresh = Boolean(state.reset) && !has('--no-reset') && !has('--no-scan');
  if (!state.scan0 && !state.pods0 && afresh && state.scan1.moves && lacking.length) {
    state.scan0 = state.scan1;
    say(
      state,
      `scan ${state.scan0.id}, the first after the reset, has no state and lacks the move of ${lacking.join(', ')}: content first seen today waits a day. The run stands on the scan after it, which reads the state it left`,
    );
    state.scan1 = dispatchScan(state, repo);
    save(state);
    awaitScan(state, repo, state.scan1, 'scan1');
    const scan: Scan = state.scan1;
    say(state, `scan ${scan.id} ${scan.conclusion}: ${scan.moves?.length ?? 'no'} moves`);
    save(state);
  }
  // A move still lacking (not listed, or listed while its content waits) is said now, with any warning of the scan's
  // that names its pin: a fix none of whose candidates is better than the pin is no move, and the scan says so by name.
  const absent = state.pods0 ? [] : notListed(needed, fileOf(state.scan1));
  if (absent.length) {
    const said = scanWarnings(repo, state.scan1, absent);
    say(
      state,
      `scan ${state.scan1.id} lacks the move of ${absent.join(', ')}${said.length ? `; it warns: ${said.join(' | ')}` : ', and warns of none of them by name'}`,
    );
  }
  // A test of a pin's major whose scan lists a move within the major first has no major to judge: it is dropped,
  // with why, and the run's other tests go on. The move within the major still opens and merges, as test 2's does.
  for (const t of tests.filter((t) => t.major && !t.routine && !t.mustNot && !state.dropped?.[t.id])) {
    const why = majorNotFirst((state.scan1.moves ?? []).find((m) => t.moves.includes(m.name) && moveFits(m, t)));
    if (!why) continue;
    state.dropped = { ...state.dropped, [t.id]: why };
    tests.splice(tests.indexOf(t), 1);
    say(state, `pre-flight, no verdict for ${t.id}, which is dropped from this run: ${why}`);
    save(state);
  }
  if (!state.pods0) {
    say(state, `the clock starts at scan ${state.scan1.id}, ${state.scan1.createdAt}`);
    state.pods0 = podRestarts();
    state.failed0 = cluster()
      .pods.filter((p) => p.phase === 'Failed')
      .map((p) => p.name);
    save(state);
  }
  // The pin watch, held at no move since the reset, is given the batch's now that the scan is in: the worker reads
  // them as it starts, so it is restarted below, whatever `--no-kick` says of the rest.
  if (state.held && !state.held.released) {
    sh(join(BIN, 'copies.sh'), ['pin-watch'], { cwd: BIN, timeout: 5 * 60_000 });
    state.held.released = new Date().toISOString();
    if (has('--no-kick')) kubectl(['-n', 'factory', 'rollout', 'restart', 'deployment/github']);
    save(state);
  }
  // A stopped line queues no move and no workflow pin of Dependabot's: a run whose pull requests the worker queues,
  // and which gives the line no ticket of its own, has the line running with new work off, so it takes nothing.
  const queues = tests.some((t) => (t.repo === FACTORY && t.pr.by !== 'none') || t.queuedBy === 'app');
  if (queues && !only?.dependency && !state.idledAt) {
    const line = sh(join(BIN, 'stop.sh'), ['running'], { cwd: BIN }).trim().split('\n').at(-1);
    state.idledAt = new Date().toISOString();
    say(state, `the line is ${line}, with new work off: a stopped line queues no move`);
    save(state);
  }
  // The forgeries, once the scan they copy is in, each told that scan, the one the run stands on: each on a branch of
  // its own, which no watch owns or rewrites. One that cannot be made is a fault of the set-up, not the code: its test
  // is dropped with the forge's own words, and the run's other tests go on.
  for (const test of [...tests]) {
    if (test.pr.by !== 'forged' || state.forged?.[test.id] || has('--no-forge')) continue;
    if (test.id !== test.pr.forge)
      throw new Error(`${test.id} is forged as ${test.pr.forge}: the forge names its branch by its own`);
    try {
      // Each on the forge's own branch for it: under `factory/` for one the App pushes, which the rulesets let it
      // write and no watch owns; `forged/` for one Martin's login pushes.
      const from = state.scan1.moves ? ['--scan', String(state.scan1.id)] : [];
      const out = sh('node', [join(BIN, 'forge.ts'), test.pr.forge, ...from], { cwd: BIN, timeout: 300_000 });
      const made = JSON.parse(out.slice(out.indexOf('{')));
      state.forged = {
        ...state.forged,
        [test.id]: made.landed
          ? { landed: String(made.landed) }
          : made.refused
            ? { refused: String(made.refused) }
            : { number: made.number, head: made.head },
      };
      say(
        state,
        made.landed
          ? `forging ${test.id}: GitHub did not refuse it: ${String(made.landed).slice(0, 300)}`
          : made.refused
            ? `forging ${test.id}: GitHub refused the push: ${String(made.refused).slice(0, 200)}`
            : `forged ${test.id}: #${made.number} at ${String(made.head).slice(0, 7)} on ${made.branch} (${made.forged?.what ?? ''})`,
      );
    } catch (error) {
      const why = forgeFault(String((error as any)?.stderr || error));
      state.dropped = { ...state.dropped, [test.id]: why };
      tests.splice(tests.indexOf(test), 1);
      say(state, `pre-flight, no verdict for ${test.id}, which is dropped from this run: ${why}`);
    }
    save(state);
  }
  if (!state.kickedAt && !has('--no-kick')) {
    kubectl(['-n', 'factory', 'rollout', 'restart', 'deployment/github', 'deployment/patching']);
    kubectl(['-n', 'factory', 'rollout', 'status', 'deployment/patching', '--timeout=300s'], 320_000);
    kubectl(['-n', 'factory', 'rollout', 'status', 'deployment/github', '--timeout=300s'], 320_000);
    state.kickedAt = new Date().toISOString();
    // The worker's poll, as its Deployment sets it: how long "nothing after" is (W1b) counts its passes.
    const poll = kubectl([
      '-n',
      'factory',
      'get',
      'deployment/github',
      '-o',
      'jsonpath={.spec.template.spec.containers[0].env[?(@.name=="GITHUB_POLL_SECONDS")].value}',
    ]).trim();
    state.workerPollS = Number(poll) > 0 ? Number(poll) : 60;
    say(state, 'restarted the GitHub worker and the dependency sense, for their passes now');
    save(state);
  }

  // Dependabot is summoned for the test of its own pull request (20), once the forgeries stand on the main it will
  // leave: a commit of Martin's on the copy's main that changes dependabot.yml starts its run within a minute.
  if (tests.some((t) => t.summons) && !state.summonedAt) {
    const out = sh(join(BIN, 'copies.sh'), ['summon-dependabot'], { cwd: BIN, timeout: 10 * 60_000 });
    state.summonedAt = new Date().toISOString();
    say(state, `summoned Dependabot: ${out.trim().split('\n').at(-1)}`);
    save(state);
  }

  // An app test's move is the line's. The restored line is stopped: it is parked first (a take of Just one started
  // afresh, on a ticket then closed, takes nothing), started so triage opens the scan's tickets, and then told the
  // test's alone.
  if (only?.dependency && !state.startedAt) {
    const spare = store(
      `select o.work_item from events o where o.type = 'work-item.opened' and o.payload->>'kind' = 'defect-fix' and exists (select 1 from events t where t.work_item = o.work_item and t.type = 'ticket.opened') and not exists (select 1 from events c where c.work_item = o.work_item and c.type = 'work-item.closed') and not exists (select 1 from line l where l.work_item = o.work_item) order by o.seq limit 1`,
    )[0]?.[0];
    if (!spare) throw new Error('the store has no untaken defect ticket to park the line on');
    say(state, make(['take-the-line', 'EVERY=1']).trim());
    say(state, make(['take-the-line', `ONLY=${spare}`]).trim());
    say(state, make(['close-work-item', `ONLY=${spare}`, 'REASON=parks the line for a patching test']).trim());
    say(state, make(['start-the-line', 'REASON=a patching test']).trim());
    kubectl(['-n', 'factory', 'rollout', 'restart', 'deployment/patching']);
    const name = only.dependency.replace(/'/g, '');
    const scanned = state.scan1.createdAt;
    const ticket = (dependency: string, fresh: boolean) =>
      store(
        `select o.work_item from events o where o.type = 'work-item.opened' and o.payload->'dependency'->>'name' = '${dependency}' and not exists (select 1 from events c where c.work_item = o.work_item and c.type = 'work-item.closed')${fresh ? ` and exists (select 1 from events g where g.work_item = o.work_item and g.type = 'signal.received' and g.ts >= '${scanned}')` : ''} order by o.seq desc limit 1`,
      )[0]?.[0];
    // What triage made of this scan's send for a dependency: the work item it put the signal on, whatever it made of
    // it. A send that says what the ticket already holds is counted and appends no event (test 8a, whose restored
    // ticket has the same findings), but the inbox's row says which ticket it counted on, and that it has.
    const triaged = (dependency: string) => {
      const row = store(
        `select work_item, outcome from inbox where sense = 'dependency' and signal->'move'->>'name' = '${dependency}' and received_at >= '${scanned}' and triaged_at is not null and work_item is not null order by received_at desc limit 1`,
      )[0];
      const open = row?.[0] && row[0] === ticket(dependency, false) ? row[0] : undefined;
      if (open) say(state, `triage put this scan's signal for ${dependency} on #${open} (${row?.[1]})`);
      return open;
    };
    // The target of the test's own move in the scan the run stands on, where its document gives one (an image's):
    // the first scan after the reset may list a lesser move of the same name, which the sense sends too, and a ticket
    // taken on that send has the line plan for the wrong target (decide.ts's `sendOfScan`).
    const stands = (state.scan1.moves ?? []).find((m) => only.moves.includes(m.name))?.to;
    const bySend = sendOfScan(undefined, stands) !== undefined;
    // The open ticket triage put a signal with that target on, since the scan started.
    const sent = (dependency: string) => {
      const row = store(
        `select work_item, signal->'move'->>'to' from inbox where sense = 'dependency' and signal->'move'->>'name' = '${dependency}' and received_at >= '${scanned}' and triaged_at is not null and work_item is not null order by received_at desc`,
      ).find(([, to]) => sendOfScan(to, stands));
      const open = row?.[0] && row[0] === ticket(dependency, false) ? row[0] : undefined;
      if (open) say(state, `triage put the signal for ${dependency} to ${row?.[1]}, this scan's target, on #${open}`);
      return open;
    };
    for (let i = 0; !state.workItem; i++) {
      // The ticket the scan's send made or joined. Where the scan's document gives the move's target, the one the
      // inbox says triage put a signal with that target on. Where it does not (a lockfile's move, which both scans
      // list alike), one with a dependency signal since the scan started, or the one the inbox says triage counted
      // the send on. With none in four minutes (an inbox that cannot be read), the open ticket for the dependency is
      // taken as it stands.
      const fresh = i <= 24;
      if (i === 25)
        say(
          state,
          bySend
            ? `no signal for ${name} with this scan's target on a ticket in four minutes: taking the open ticket as it stands`
            : `no new signal on a ticket for ${name} in four minutes: taking the open ticket as it stands`,
        );
      state.workItem ??= !fresh ? ticket(name, false) : bySend ? sent(name) : (ticket(name, true) ?? triaged(name));
      if (state.workItem) break;
      if (i > 120) {
        say(state, make(['stop-the-line', 'REASON=the patching test found no ticket']).trim());
        throw new Error(`triage opened no ticket for ${only.dependency} from this scan within 20 minutes`);
      }
      sleep(10_000);
    }
    // W3b: the move goes onto main now, as another change would have made it, before the line takes its ticket.
    if (only.made && !state.made) {
      const move = (state.scan1.moves ?? []).find((m) => only.moves.includes(m.name));
      const to = /^image (\S+)$/.exec(move?.to ?? '')?.[1];
      const file = move?.pins[0]?.file;
      if (!move || !to || !file) {
        say(state, make(['stop-the-line', 'REASON=the patching test has no move to put on main']).trim());
        throw new Error(`the scan lists no image move of ${only.moves.join(', ')} to put on main`);
      }
      const out = sh(join(BIN, 'copies.sh'), ['move-on-main', file, move.name, move.from, to], {
        cwd: BIN,
        timeout: 10 * 60_000,
      });
      const said = out.trim().split('\n').at(-1)?.replace(/^== /, '') ?? '';
      state.made = { at: new Date().toISOString(), said, ticket: { workItem: state.workItem, events: [] } };
      say(state, `put the move on main: ${said}`);
    }
    state.startedAt = new Date().toISOString();
    if (state.made) state.made.ticket.takenAt = state.startedAt;
    say(state, make(['take-the-line', `ONLY=${state.workItem}`]).trim());
    save(state);
  }
  const lineNow = () => {
    if (!state.workItem || !state.startedAt) return;
    const events = store(
      `select type, coalesce(payload->>'reason', payload->>'outcome', ''), coalesce(payload->>'cause', ''), coalesce(payload->>'commit', ''), coalesce((payload->'failed')::text, '') from events where work_item = '${state.workItem}' and ts >= '${state.startedAt}' order by seq`,
    );
    const types = events.map(([type]) => type ?? '');
    // The line's adds to the merge queue and the removals it recorded (W2).
    const enqueued = events.filter(([type]) => type === 'pull-request.enqueued').map(([, , , commit]) => commit ?? '');
    const dequeued = events
      .filter(([type]) => type === 'pull-request.dequeued')
      .map(([, reason, , commit, failed]) => ({ reason: reason ?? '', commit: commit ?? '', failed: failed ?? '' }));
    const lastHold = types.lastIndexOf('hold.started');
    // A merged fix waits at Release for its deploy pull request (cause `deploy`), which the line queues itself: a wait,
    // not a hold for Martin, and the run watches on.
    const waitsForDeploy = lastHold >= 0 && events[lastHold]?.[2] === 'deploy';
    const held =
      lastHold >= 0 && !waitsForDeploy && !types.slice(lastHold).includes('hold.answered')
        ? events[lastHold]?.[1] || 'no reason given'
        : undefined;
    const closed = events.find(([type]) => type === 'work-item.closed')?.[1];
    const strays = store(
      `select distinct work_item from events where ts >= '${state.startedAt}' and work_item is not null and work_item <> '${state.workItem}' and type in ('model.called', 'spec.written', 'pull-request.pushed', 'gates.started', 'issue.opened')`,
    ).map(([n]) => `#${n}`);
    // Nothing new for ten minutes, and no step running: the line is stuck, and its own log says on what.
    let stalled: string | undefined;
    const [last] = store(
      `select extract(epoch from now() - greatest(max(ts), '${state.startedAt}'::timestamptz))::int from events where work_item = '${state.workItem}'`,
    ); // from the take, for a ticket days old (test 8a)
    if (
      !held &&
      !waitsForDeploy &&
      !closed &&
      Number(last?.[0] ?? 0) > 600 &&
      !kubectl(['-n', 'runners', 'get', 'pods', '--no-headers', '--field-selector=status.phase=Running']).trim()
    ) {
      const errors = kubectl(['-n', 'factory', 'logs', 'deployment/line', '--since=10m'], 300_000)
        .split('\n')
        .filter((line) => /"level":(5|6)\d\b/.test(line));
      let why = 'its log has no error';
      try {
        const parsed = JSON.parse(errors.at(-1) ?? '');
        why = `${parsed.msg}: ${parsed.err?.message ?? parsed.reason ?? ''}`.slice(0, 300);
      } catch {}
      stalled = `no event for ${Math.round(Number(last?.[0]) / 60)} minutes and no step running (the line: ${why})`;
    }
    state.line = { held, closed, stalled, strays, events: types, enqueued, dequeued };
    if (types.includes('hold.answered')) state.line.held = `a hold was answered: ${state.line.held ?? ''}`;
  };
  // A ticket that must close with no change (W3b's), once taken: its end, its hold, its failed steps and its issue.
  const madeNow = () => {
    const ticket = state.made?.ticket;
    if (ticket?.takenAt) ticketNow(ticket);
  };
  const ticketNow = (then: TicketFacts) => {
    const events = store(
      `select type, coalesce(payload->>'outcome', ''), coalesce(payload->>'reason', ''), coalesce(payload->>'cause', ''), coalesce(payload->>'number', '') from events where work_item = '${then.workItem}' and ts >= '${then.takenAt}' order by seq`,
    );
    then.events = events.map(([type]) => type ?? '');
    const end = events.find(([type]) => type === 'work-item.closed');
    if (end) then.closed = { outcome: end[1] ?? '', reason: end[2] ?? '' };
    const lastHold = then.events.lastIndexOf('hold.started');
    then.held =
      lastHold >= 0 && !then.events.slice(lastHold).includes('hold.answered')
        ? events[lastHold]?.[2] || 'no reason given'
        : undefined;
    if (then.events.includes('hold.answered')) then.held = `a hold was answered: ${then.held ?? ''}`;
    then.failures = Number(
      store(`select coalesce(max(failures), 0) from line where work_item = '${then.workItem}'`)[0]?.[0] ?? 0,
    );
    // Its issue, the one the line opened for it (or holds from before), as GitHub has it.
    const number = Number(
      events.find(([type]) => type === 'issue.opened')?.[4] ||
        store(`select coalesce(max(issue), 0) from line where work_item = '${then.workItem}'`)[0]?.[0] ||
        0,
    );
    if (number) {
      const issue = api<any>(APP, `issues/${number}`);
      then.issue = {
        number,
        state: issue.state,
        reason: issue.state_reason ?? undefined,
        by: issue.closed_by?.login ?? undefined,
      };
    }
  };
  // Test 25: Martin's review, asking for changes, posted as his login the first time the watch sees the move's pull
  // request, with what its required checks were doing then: one still running means no pass of the worker could have
  // queued the head before the review, as it queues only a head whose checks are all in.
  const askChanges = () => {
    const test = tests.find((t) => t.asksChanges);
    const pulls = test ? (state.seen[test.id]?.pulls ?? []) : [];
    const pull = pulls.length === 1 ? pulls[0] : undefined;
    if (!test || !pull || state.review || pull.state !== 'open') return;
    const pending = pull.pending.filter((name) => name !== 'review');
    sh('gh', [
      'pr',
      'review',
      String(pull.number),
      '-R',
      test.repo,
      '--request-changes',
      '-b',
      `Changes asked for by the patching harness, as Martin, for test ${test.id}: this pull request must now wait for him, whatever rule would pass it.`,
    ]);
    state.review = { number: pull.number, head: pull.head, at: new Date().toISOString(), pending };
    say(
      state,
      `asked for changes on #${pull.number} at ${pull.head.slice(0, 7)}, as Martin, while ${pending.join(', ') || 'no required check'} still ran`,
    );
    save(state);
  };

  // A test that ends out of tries (W1b) is watched past the limit, to see nothing comes after; the limit still judges
  // every deploy.
  const watchMin = Math.max(state.limitMin, ...tests.map((t) => t.watchMin ?? 0));
  const deadline = Date.parse(state.scan1.createdAt) + watchMin * 60_000;
  // Done: deployed, or out of runs and settled (W1b), or a ticket closed with no change (W3b), or Dependabot's pull
  // request closed, or left when the App's move it stands on is deployed (22).
  // One read from the run's scans alone (28), or after the watch (27), never holds it.
  const done = (t: Test) =>
    t.waits || t.reverted
      ? true
      : t.checksRun?.spent
        ? verdict(state, t).pass
        : t.made
          ? Boolean(state.made?.ticket.closed)
          : t.duplicate
            ? verdict(state, t).pass || Boolean(state.seen[t.duplicate.of]?.deployedAt)
            : Boolean(state.seen[t.id]?.deployedAt);
  let said = '';
  let saidAt = 0;
  while (!state.watchedUntil) {
    lineNow();
    madeNow();
    await observe(state, tests);
    dayOr(state, mergeDay);
    askChanges();
    const lines = tests.map((t) => `${t.id}:${verdict(state, t).why.slice(0, 60)}`).join('\n    ');
    if (lines !== said || Date.now() - saidAt >= SAY_MS) {
      say(state, `watching (${clock(state, new Date().toISOString())})\n    ${lines}`);
      said = lines;
      saidAt = Date.now();
    }
    const refused = tests.every((t) => t.mustNot && verdict(state, t).pass);
    // A move that must not merge, or a major the level holds, counts as settled once it is decided (`decidedHeld`),
    // or, while it is still refused, an hour from the scan (Martin's first limit): a batch of them beside moves that
    // deployed ends then, not at a longer limit set for the slow ones.
    const hour = Date.now() >= Date.parse(state.scan1.createdAt) + 60 * 60_000;
    const mustHold = (t: Test) => t.mustNot || (t.major && !state.flags.includes('--lights-out'));
    // The worker's log, for its word on why a head waits, and on a scan it cannot read.
    const byWorker = (t: Test) => t.repo === FACTORY && (t.pr.by === 'pin' || t.pr.by === 'lockfile');
    const log = tests.some((t) => byWorker(t) || (mustHold(t) && t.pr.by !== 'forged')) ? workerLog(state) : '';
    const waits = workerWaits(log);
    const unread = unreadMoves(log, Date.now());
    // The first head a hold is decided at is kept: the worker says its word once a head, and a later head, written
    // when main moves under a held pull request, may have neither its checks nor that word before the watch ends.
    for (const t of tests) {
      const seen = state.seen[t.id];
      if (!seen || seen.heldAt || !mustHold(t) || t.pr.by === 'forged') continue;
      // One Martin asked for changes on is decided as any hold is, once the gate's words say he asked.
      const asked = t.asksChanges
        ? changesVerdict({
            pulls: seen.pulls,
            review: state.review,
            says: t.heldFor ?? /$^/,
            decided: seen.pulls.every((p) => holdDecided(p, waits.get(`${p.number} ${p.head}`), false)),
          }).pass
        : decidedHeld(state, t, waits);
      if (!asked) continue;
      seen.heldAt = { head: seen.pulls[0]?.head ?? '', at: new Date().toISOString() };
      say(state, `${t.id} is held: decided at ${seen.heldAt.head.slice(0, 7)}`);
    }
    const holds = (t: Test) =>
      Boolean(mustHold(t)) &&
      ((hour && verdict(state, t).pass) ||
        (state.seen[t.id]?.heldAt ? verdict(state, t).pass : decidedHeld(state, t, waits)));
    // A failure nothing left can undo ends that test's wait too: its verdict is read after the watch, as every one is.
    for (const t of tests) {
      const seen = state.seen[t.id];
      if (!seen || seen.certain || t.checksRun?.spent || t.unread || t.duplicate || t.made) continue;
      const tl = seen.timeline;
      seen.certain = certainFail({
        mustHold: Boolean(mustHold(t)),
        // One that ends as an issue has no pull request to judge: only the worker's own word can end it.
        pulls: t.issue ? [] : seen.pulls,
        spent: [...(tl?.spentRuns ?? []), ...(tl?.spentQueue ?? [])].map((c) => c.head),
        moves: t.pr.by === 'pin' ? seen.moves : [],
        unread: byWorker(t) ? unread : undefined,
      });
      if (seen.certain) say(state, `${t.id} has failed, whatever comes: ${seen.certain}`);
    }
    // One read from the scan and GitHub alone is settled once it passes: an issue opened and no pull request beside
    // it five minutes on (the pin watch's pass that made the issue is long over), or the scan's run and a merge.
    const settled = (t: Test) => {
      // One that rides beside an app's test (24) is read as it stands once that test is done: it never holds the run.
      if (t.issue && only && t !== only && done(only)) return true;
      if (!(t.issue || t.unread) || !verdictSoFar(state, t)) return false;
      const issued = state.seen[t.id]?.issuedAt;
      return Boolean(t.unread) || (issued !== undefined && Date.now() - Date.parse(issued) >= 5 * 60_000);
    };
    // A forgery GitHub refused at the push, or let through where it must refuse, is over, whichever way its verdict
    // reads: nothing more comes of it.
    const refusedPush = (t: Test) => Boolean(state.forged?.[t.id]?.refused || state.forged?.[t.id]?.landed);
    const all =
      refused ||
      tests.every((t) => done(t) || holds(t) || settled(t) || refusedPush(t) || Boolean(state.seen[t.id]?.certain));
    const stopped =
      Boolean(state.line?.held || state.line?.closed || state.line?.stalled || state.line?.strays.length) && !all;
    if (all || stopped || Date.now() >= deadline || has('--once')) state.watchedUntil = new Date().toISOString();
    else sleep(Math.min(watch.probeFailed ? SLOW_POLL_MS : POLL_MS, Math.max(1_000, deadline - Date.now())));
  }
  save(state);
  // Before the confirming scan, and before test 27 restarts the worker, whose door then answers nothing for a while.
  dayOr(state, endDay);

  if (state.startedAt && !state.stoppedAt) {
    say(state, make(['stop-the-line', 'REASON=the patching test is over']).trim());
    state.stoppedAt = new Date().toISOString();
    save(state);
  }
  if (
    !state.scan2 &&
    !has('--once') &&
    tests.some((t) => !t.mustNot && standsOnMove(t) && state.seen[t.id]?.deployedAt)
  ) {
    confirmingScan(state, repo, tests);
  }
  lineNow();
  madeNow();
  await observe(state, tests, true);
  // After every other test is read for the last time, so nothing here changes what they are judged on.
  if (!has('--once')) {
    revertNow(state, repo, tests);
    majorNow(state, repo, tests);
  }
  settle(state);
  state.clean = clean(state);
  // The worker the run restarted for test 27 took its log with it, and so did each sense it restarted for a day:
  // their error lines until then count as any do.
  for (const before of [state.reverted?.before, state.senseBefore]) {
    if (!before) continue;
    state.clean.errors.push(...before.errors);
    state.clean.errorAt?.push(...before.errorAt);
  }
  state.done = true;
  save(state);
  report(state);
}

/** A scan after the confirming one, dispatched and read into `scan3`. */
function laterScan(state: State, repo: string, why: string): Scan {
  const scan = awaitScan(state, repo, dispatchScan(state, repo), 'scan3');
  state.scan3 = scan;
  say(state, `a later scan, ${why}: ${scan.id} (${scan.conclusion}), ${scan.moves?.length ?? 'no'} moves`);
  save(state);
  return scan;
}

/**
 * Test 27: the merged move of the test it names is put back on main, as Martin reverting its merge
 * (`./copies.sh revert-move`), and the copy scanned again. The pin watch reads a scan as the worker starts and then
 * once in `PIN_PASS_MS`, so the worker is restarted once that scan is in, its error lines until then kept for the look
 * at the cluster, and the run waits, `PIN_PASS_LIMIT_MS` at most, for a sign that the watch made a pass on the scan:
 * its log's word that it read it, its issue for the move, or a pull request of the App's that carries the move again,
 * which fails the test at once. From the first sign it watches for `revertSettleMs` more. With no sign by the limit
 * the test has no verdict: a watch that has not read the scan opens nothing, whatever its code would do.
 */
function revertNow(state: State, repo: string, tests: Test[]) {
  const test = tests.find((t) => t.reverted);
  if (!test?.reverted || state.reverted?.watchedUntil) return;
  const of = state.seen[test.reverted.of];
  const merged = of?.pulls.length === 1 && of.pulls[0]?.mergeCommit ? of.pulls[0] : undefined;
  const move = of?.moves[0];
  if (!merged?.mergeCommit || !move) return;
  state.reverted ??= { merge: merged.mergeCommit, pulls: [], issues: [] };
  const done = state.reverted;
  if (!done.commit) {
    const out = sh(join(BIN, 'copies.sh'), ['revert-move', merged.mergeCommit], { cwd: BIN, timeout: 10 * 60_000 });
    done.commit = /main at ([0-9a-f]{40}):/.exec(out)?.[1] ?? mainOf(repo);
    done.at = new Date().toISOString();
    say(state, `put #${merged.number}'s move of ${move.name} back on main, as Martin, at ${done.commit.slice(0, 7)}`);
    save(state);
  }
  if (!done.scannedAt) {
    laterScan(state, repo, `after ${move.name} was put back`);
    done.scannedAt = new Date().toISOString();
    save(state);
  }
  if (!done.restartedAt) {
    // The pod's log goes with the pod: its error lines since the run's scan are read now, for the look at the cluster.
    const now = cluster();
    const worker = { ...now, pods: now.pods.filter((p) => p.name.startsWith('factory/github-')) };
    done.before = errorLines(state, worker, state.scan1?.createdAt ?? state.resetAt ?? done.scannedAt);
    const since = new Date().toISOString();
    kubectl(['-n', 'factory', 'rollout', 'restart', 'deployment/github']);
    kubectl(['-n', 'factory', 'rollout', 'status', 'deployment/github', '--timeout=300s'], 320_000);
    done.restartedAt = since;
    say(state, `scan ${state.scan3?.id} is in: restarted the GitHub worker, whose pin watch reads it as it starts`);
    save(state);
  }
  const limit = Date.parse(done.restartedAt) + PIN_PASS_LIMIT_MS;
  for (;;) {
    readReverted(state, repo, move.name);
    const signs = [done.read?.at, ...done.issues.filter((i) => i.author === APP_BOT).map((i) => i.at)]
      .filter((at): at is string => Boolean(at))
      .sort();
    const until = signs[0] ? Date.parse(signs[0]) + revertSettleMs(state.workerPollS) : limit;
    if (done.pulls.length || Date.now() >= until) break;
    sleep(POLL_MS);
  }
  done.watchedUntil = new Date().toISOString();
  save(state);
}
/**
 * Test 27's look: the App's pull requests since the revert that carry the move, the issues for it since, and, once,
 * the pin watch's pass on the later scan as the worker's log since its restart has it.
 */
function readReverted(state: State, repo: string, name: string) {
  const done = state.reverted;
  const since = done?.at ?? done?.scannedAt;
  if (!done || !since) return;
  done.pulls = api<any[]>(repo, 'pulls?state=all&sort=created&direction=desc&per_page=30')
    .filter((p) => p.created_at >= since && p.user.login === APP_BOT && pinMoves(p).includes(name))
    .map((p) => p.number as number);
  done.issues = api<any[]>(repo, `issues?state=all&since=${since}&per_page=100`)
    .filter((i) => !i.pull_request && (issueOfMove(i.title, name) || String(i.body ?? '').includes(`\`${name}\``)))
    .map((i) => ({
      number: i.number as number,
      author: i.user?.login ?? '',
      body: String(i.body ?? ''),
      at: i.created_at as string,
    }));
  if (done.read || !done.restartedAt || !state.scan3) return;
  let log = '';
  try {
    log = kubectl(['-n', 'factory', 'logs', 'deployment/github', `--since-time=${done.restartedAt}`], 300_000);
  } catch {}
  const read = watchRead(log, repo, state.scan3.id);
  if (read) {
    done.read = read;
    say(state, `the pin watch read scan ${read.run} at ${read.at}`);
    save(state);
  }
}

/**
 * Test 2's major: where the confirming scan does not list it (its content was first seen by that scan, and waits),
 * one more scan reads the state that one left. A run that has scanned again already (test 27) reads that scan.
 */
function majorNow(state: State, repo: string, tests: Test[]) {
  const test = tests.find((t) => t.thenMajor);
  const first = test ? state.seen[test.id]?.moves[0] : undefined;
  if (!test || !first || !state.scan2?.moves || state.scan3 || !state.seen[test.id]?.deployedAt) return;
  if (!majorNextFault(first, [fileOf(state.scan2)])) return;
  laterScan(state, repo, `for the major ${first.name} is to be followed by`);
}

/**
 * The scan that confirms a run's merges, read into `scan2`: the newest finished scan of main on a commit that holds
 * every merged test's merge commit and left a `moves.json` (decide.ts's `pickScan`). The pushes of those merges start
 * scans of their own, and the scan's job keeps one pending run, so one this run dispatched may be cancelled for a later
 * push's: the later one is on a commit that holds the merges too, and is taken or waited for. One is dispatched only
 * when none is finished, queued or running on such a commit. A scan cancelled or replaced is no test's failure; with
 * none read in 40 minutes the run says so, and its lines read "the next scan has not run".
 */
function confirmingScan(state: State, repo: string, tests: Test[]) {
  repoOk(repo);
  const merges = [
    ...new Set(
      tests
        .filter((t) => !t.mustNot && standsOnMove(t))
        .flatMap((t) => (state.seen[t.id]?.pulls ?? []).map((p) => p.mergeCommit ?? ''))
        .filter(Boolean),
    ),
  ];
  const holds = (head: string) => merges.every((merge) => past(repo, merge, head));
  const since = state.scan1?.createdAt ?? '';
  const spent = new Set<number>();
  const until = Date.now() + 40 * 60_000;
  let said = 0;
  while (Date.now() < until) {
    const runs = (
      JSON.parse(sh('gh', ['api', `repos/${repo}/actions/workflows/vulnerabilities.yml/runs?branch=main&per_page=30`]))
        .workflow_runs ?? []
    )
      .filter((r: any) => r.created_at > since && r.id !== state.scan1?.id)
      .map((r: any) => ({
        id: r.id as number,
        event: r.event as string,
        status: r.status as string,
        conclusion: r.conclusion as string | null,
        headSha: r.head_sha as string,
        createdAt: r.created_at as string,
      }));
    const pick = pickScan(runs, holds, spent);
    if ('dispatch' in pick) {
      const made = dispatchScan(state, repo);
      say(
        state,
        `the next scan: ${made.id}, dispatched, as none is on a commit that holds the run's ${merges.length} merges`,
      );
      continue;
    }
    if ('wait' in pick) {
      if (said !== pick.wait.id)
        say(
          state,
          `the next scan: waiting for ${pick.wait.id} (${pick.wait.event}, at ${pick.wait.headSha.slice(0, 7)})`,
        );
      said = pick.wait.id;
      sleep(POLL_MS);
      continue;
    }
    const scan = awaitScan(state, repo, { id: pick.use.id, createdAt: pick.use.createdAt }, 'scan2');
    if (scan.moves) {
      state.scan2 = scan;
      say(
        state,
        `the next scan: ${scan.id} (${pick.use.event}, at ${pick.use.headSha.slice(0, 7)}, ${scan.conclusion}), ${scan.moves.length} moves`,
      );
      save(state);
      return;
    }
    spent.add(pick.use.id);
  }
  say(state, `the next scan: none on a commit that holds the run's merges left a moves.json in 40 minutes`);
}

// ── The store restarted under a report (W5) ─────────────────────────────────────────────────────────────────────────

/** The app's own host on the scratch cluster's HTTP port, asked for by name at the loopback address. */
const APP_AT = { url: 'http://127.0.0.1:9080', host: 'website.localhost' };
/**
 * W5, a step of its own with no reset and no scan: a report is left through the app's widget, as a visitor's browser
 * sends one, and the store's pod is deleted at once, so the log watcher's send of that report finds the store away.
 * Argo CD's StatefulSet puts the pod back. The run waits for the report in the inbox (the watcher reads back ten
 * minutes, so twelve at most), then two minutes more for a second copy, and reads every factory worker's log from
 * the report on.
 */
function runRestart(state: State) {
  if (!kubectl(['config', 'get-contexts', '-o', 'name']).split('\n').includes(CONTEXT))
    throw new Error(`no kube context ${CONTEXT}`);
  // The report's words: plain ones the store's query can hold, told apart from every other run's by the run's name.
  const text = `A patching test left this report, ${state.id}. There is no fault to find.`;
  const count = () =>
    Number(
      store(`select count(*) from inbox where sense = 'report' and signal->'report'->>'text' = '${text}'`)[0]?.[0] ?? 0,
    );
  const pod = (): StorePod | undefined => {
    try {
      const { metadata, status } = JSON.parse(kubectl(['-n', 'factory', 'get', 'pod', 'postgres-0', '-o', 'json']));
      return {
        uid: metadata.uid,
        deleting: Boolean(metadata.deletionTimestamp),
        ready: Boolean(status?.containerStatuses?.[0]?.ready),
      };
    } catch {
      return undefined;
    }
  };
  const was = pod()?.uid ?? '';
  if (!was) throw new Error('pre-flight, no verdict: the scratch store has no pod postgres-0');
  const at = new Date().toISOString();
  const posted = Number(
    sh('curl', [
      '-s',
      '-o',
      '/dev/null',
      '-w',
      '%{http_code}',
      '-m',
      '20',
      '-H',
      `Host: ${APP_AT.host}`,
      '-H',
      'content-type: application/json',
      '-d',
      JSON.stringify({ page: '/', text }),
      `${APP_AT.url}/api/reports`,
    ]).trim(),
  );
  // Away for some 25 seconds, so at least two of the watcher's turns (every ten) fall inside: the StatefulSet puts the
  // pod back within seconds and Postgres serves a second after, so the pod is deleted a few times a second, each
  // replacement before it is Ready. With a second's grace: a replacement deleted as its container starts never hears
  // the signal, and with the pod's own thirty seconds its Postgres would serve the rest of the window from a pod on
  // its way out, which the Service still sends to when it has no other. Only ever the pod.
  const awayFrom = Date.now();
  while (Date.now() - awayFrom < 25_000) {
    try {
      kubectl([
        '-n',
        'factory',
        'delete',
        'pod',
        'postgres-0',
        '--wait=false',
        '--ignore-not-found',
        '--grace-period=1',
      ]);
    } catch {}
    sleep(250);
  }
  const awayS = Math.round((Date.now() - awayFrom) / 1000);
  say(state, `left a report through the app (${posted}) and kept the store's pod away for ${awayS} s`);
  state.restart = { at, posted, restarted: false, inbox: 0, errors: [], unhealthy: [], awayS };
  save(state);
  // Back, as the pod itself says (decide.ts's `storeBack`): the last one deleted may still be going.
  for (let i = 0; i < 60 && !state.restart.restarted; i++) {
    sleep(5_000);
    state.restart.restarted = storeBack(was, pod());
  }
  say(state, state.restart.restarted ? 'the store is back' : 'the store did not come back in five minutes');
  for (let i = 0; state.restart.restarted && posted === 202 && i < 72; i++) {
    try {
      state.restart.inbox = count();
    } catch {}
    if (state.restart.inbox > 0) {
      state.restart.arrivedS = Math.round((Date.now() - Date.parse(at)) / 1000);
      say(
        state,
        `the report is in the inbox, ${state.restart.arrivedS} s after it was left; watching for a second copy`,
      );
      sleep(120_000);
      state.restart.inbox = count();
      break;
    }
    sleep(10_000);
  }
  const now = cluster();
  state.restart.errors = errorLines(state, now, at).errors;
  lokiLogs(state, new Date());
  try {
    state.restart.watcher = watcherRode(
      kubectl(['-n', 'factory', 'logs', 'deployment/logs', '--all-containers', `--since-time=${at}`], 300_000),
    );
  } catch {}
  state.restart.unhealthy = now.pods
    .filter(
      (p) => p.name.startsWith('factory/') && !['Succeeded'].includes(p.phase) && !(p.phase === 'Running' && p.ready),
    )
    .map((p) => `${p.name} ${p.phase}`);
  state.done = true;
  save(state);
  report(state);
}

// ── The command line ────────────────────────────────────────────────────────────────────────────────────────────────

const [command, ...rest] = process.argv.slice(2);
/** `--only 1,2,N4`: the tests a small run stands for, each one the catalogue's. */
/**
 * `app <test> --with X1a,X1b`: forgeries in the app copy that ride beside an app test's scan (or an app test that is
 * one itself), judged by the gate alone, and tests that end as an issue of the worker's (24); the line works only the
 * test's own ticket.
 */
function withOf(command: string | undefined, args: string[]): string[] | undefined {
  const at = args.indexOf('--with');
  if (at < 0) return undefined;
  const ids = (args[at + 1] ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  const beside = (t: Test) => t.campaign === 'app' && (t.pr.by === 'forged' || Boolean(t.issue));
  const wrong = ids.filter((id) => !TESTS.some((t) => t.id === id && beside(t)));
  if (command !== 'app' || !ids.length || wrong.length)
    throw new Error(
      `--with takes the app's forgeries and its tests that end as an issue, comma-separated, on an app run${wrong.length ? `: not ${wrong.join(', ')}` : ''}`,
    );
  return ids;
}
function onlyOf(args: string[]): string[] | undefined {
  const at = args.indexOf('--only');
  if (at < 0) return undefined;
  const ids = testIds(args[at + 1] ?? '');
  const unknown = ids.filter((id) => !TESTS.some((t) => t.id === id));
  if (!ids.length || unknown.length)
    throw new Error(
      `--only takes tests of the catalogue's, comma-separated${unknown.length ? `: not ${unknown.join(', ')}` : ''}`,
    );
  return ids;
}
const latestRun = () =>
  readdirSync(RUNS)
    .filter((d) => existsSync(join(RUNS, d, 'state.json')))
    .sort()
    .at(-1);
mkdirSync(RUNS, { recursive: true });
if (command === 'factory' || command === 'app') {
  const limit = rest.indexOf('--limit');
  const test = command === 'app' ? rest[0] : undefined;
  const id = `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 13)}Z-${test ? `app-${test}` : 'factory'}`;
  mkdirSync(dirOf(id), { recursive: true });
  const state: State = {
    id,
    campaign: command,
    test,
    limitMin: limit >= 0 ? Number(rest[limit + 1]) : command === 'factory' ? 75 : 60,
    flags: rest.filter((r) => r.startsWith('--no-') || r === '--once' || r === '--lights-out'),
    only: onlyOf(rest),
    with: withOf(command, rest),
    seen: {},
    pass: process.env.PATCHING_PASS || undefined,
    baseline: baselineBuilt(),
  };
  save(state);
  if (TESTS.some((t) => t.id === test && t.restart)) runRestart(state);
  else await run(state);
} else if (command === 'batch') {
  // `only`'s line written to the state folder's batch.env, in place of any there, and read back as copies.sh reads it.
  // `batch none` writes the line with no name: the pin watch takes no move, as the app's tests need of it.
  const none = rest[0] === 'none';
  const ids = testIds(none ? '' : (rest[0] ?? ''));
  const tests = TESTS.filter((t) => ids.includes(t.id));
  if (!none && (!ids.length || tests.length !== ids.length))
    throw new Error("batch <tests> | none: comma-separated tests of the catalogue's");
  const names = pinWatchNames(tests);
  if (!none && !names.length) throw new Error('batch: none of those tests stands on a move of the pin watch');
  const file = join(STATE_DIR, 'batch.env');
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(
    file,
    withSetting(existsSync(file) ? readFileSync(file, 'utf8') : '', 'PIN_WATCH_ONLY', pinWatchLine(names)),
  );
  const back = sh('bash', ['-c', 'source "$1"; printf %s "$PIN_WATCH_ONLY"', '-', file]);
  if (back !== names.join(',')) throw new Error(`batch.env reads back as ${back}, not ${names.join(',')}`);
  console.log(`the pin watch takes: ${back || 'no move'}`);
} else if (command === 'waits') {
  // Batch D's question: whether every move's pull request the App opened since <since> waits as <want> says, unqueued,
  // its checks in, by the worker's last word at its newest head (decide.ts's `waitsReading`). Said, and the exit
  // status: 0 when they do, 1 when one does not, and 3 (`WAITS_NO_VERDICT`) when the only ones that do not are those
  // a target moved under during the run, with no word of the worker's on the head for the new target in time, or
  // when no move has a pull request open at all. The
  // worker says a wait once a head, so a word may be older than a change of the level or the stop it must answer:
  // with <said since>, the time of a restart of the worker after that change, only its words from then count.
  const [since = '', want = '', saidSince = since] = rest;
  const time = /^\d{4}-\d\d-\d\dT[\d:]+Z$/;
  if (!time.test(since) || !['stopped', 'supervised', 'either'].includes(want) || !time.test(saidSince))
    throw new Error('waits <since, as 2026-11-26T20:00:00Z> stopped|supervised|either [<said since>]');
  const want3 = want as 'stopped' | 'supervised' | 'either';
  const read = () => {
    const open = api<any[]>(FACTORY, 'pulls?state=open&per_page=100').filter(
      (p) => p.user.login === APP_BOT && p.created_at >= since && p.title.startsWith('chore(pin): '),
    );
    const queue: number[] =
      graphql(
        FACTORY,
        'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { mergeQueue(branch: "main") { entries(first: 50) { nodes { pullRequest { number } } } } } }',
      ).repository.mergeQueue?.entries.nodes.map((n: any) => n.pullRequest.number) ?? [];
    const pulls: WaitingPull[] = open.map((p) => ({
      number: p.number as number,
      head: p.head.sha as string,
      title: p.title as string,
      queued: queue.includes(p.number),
      pending: (api<any>(FACTORY, `commits/${p.head.sha}/check-runs?per_page=100`).check_runs ?? []).filter(
        (run: any) => run.status !== 'completed',
      ).length,
    }));
    const words = queueWords(
      kubectl(['-n', 'factory', 'logs', 'deployment/github', `--since-time=${saidSince}`], 300_000),
    );
    // The newest scan's moves, which the gate makes each move from, are read only where the worker says a head waits
    // for the gate's verdict: whether its target moved on is then the question (decide.ts's `movedUnder`).
    const held = pulls.some((p) => words.get(`${p.number} ${p.head}`)?.waits === VERDICT_WAIT);
    return { pulls, words, reading: waitsReading(pulls, words, want3, held ? newestMoves(FACTORY) : undefined) };
  };
  // A target that moved under a pull request is not the phase's failure: the reading waits for the worker's word on
  // the head the pin watch writes for the new target, and reads again; without that word in time, no verdict.
  const until = Date.now() + MOVED_WAIT_MS;
  let { pulls, words, reading } = read();
  while (reading.reads === 'moved' && Date.now() < until) {
    sleep(20_000);
    ({ pulls, words, reading } = read());
  }
  for (const p of pulls) {
    const word = words.get(`${p.number} ${p.head}`);
    console.log(
      `#${p.number} at ${p.head.slice(0, 7)}: ${word ? `waits for ${word.waits} (${word.why})` : 'no word yet'}`,
    );
  }
  console.log(reading.reads === 'waits' ? `every move's pull request waits, unqueued: ${want}` : reading.why);
  process.exit(reading.reads === 'waits' ? 0 : reading.reads === 'fault' ? 1 : WAITS_NO_VERDICT);
} else if (command === 'rests') {
  // Whether the factory copy rests, as an app's test needs it to (decide.ts's `factoryBusy`): said, and the exit status.
  const busy = factoryBusy({
    pulls: api<any[]>(FACTORY, 'pulls?state=open&per_page=100').map((p) => ({
      number: p.number,
      title: p.title,
      author: p.user.login,
    })),
    app: APP_BOT,
    main: mainOf(FACTORY),
    baseline: sh('gh', ['api', `repos/${FACTORY}/commits/baseline`, '--jq', '.sha']).trim(),
  });
  console.log(busy ?? "the factory copy rests: nothing of the App's open on it would merge");
  process.exit(busy ? 1 : 0);
} else if (command === 'only') {
  // The batch.env line that has the scratch pin watch take just these tests' moves (a forgery copies postgres's).
  const ids = testIds(rest[0] ?? '');
  const tests = TESTS.filter((t) => ids.includes(t.id));
  if (!ids.length || tests.length !== ids.length)
    throw new Error("only <tests>: comma-separated tests of the catalogue's");
  const names = pinWatchNames(tests);
  const apps = tests.filter((t) => t.campaign !== 'factory').map((t) => t.id);
  const dependabots = tests.filter((t) => t.campaign === 'factory' && t.pr.by === 'dependabot').map((t) => t.id);
  if (apps.length) console.error(`not the pin watch's: ${apps.join(', ')} (an app test runs alone already)`);
  if (dependabots.length)
    console.error(
      `not the pin watch's: ${dependabots.join(', ')} (Dependabot's own pull request, which the run summons Dependabot for)`,
    );
  if (!names.length) throw new Error('only: none of those tests stands on a move of the pin watch');
  console.log(pinWatchLine(names));
  console.log(`in batch.env; then: node harness.ts factory --only ${ids.join(',')}, whose reset gives it the worker`);
} else if (command === 'variables') {
  // The repository variables these tests need, `<repo>\t<name>\t<value>` a line, for confirm.sh to set and clear.
  const ids = (rest[0] ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  const tests = TESTS.filter((t) => ids.includes(t.id));
  if (!ids.length || tests.length !== ids.length)
    throw new Error("variables <tests>: comma-separated tests of the catalogue's");
  for (const test of tests)
    for (const [name, value] of Object.entries(test.variables ?? {})) console.log(`${test.repo}\t${name}\t${value}`);
} else if (command === 'resume') {
  await run(load(rest[0] ?? latestRun() ?? ''));
} else if (command === 'report') {
  report(load(rest[0] ?? latestRun() ?? ''));
} else if (command === 'logs') {
  // A run's pod logs from Loki, which keeps them seven days: to the run's last word the first time, and no file it
  // already has is written again.
  const state = load(rest[0] ?? latestRun() ?? '');
  lokiLogs(state, statSync(join(dirOf(state.id), 'log.txt')).mtime);
} else if (command === 'reread') {
  // A finished run judged again from what it recorded: nothing is read from the copy or the cluster as they stand,
  // which a later reset has emptied (its issues, its open pull requests, what was deployed). `--scan2 <id>` names the
  // scan that confirms it, whose moves.json is read afresh: one that finished after the run stopped waiting.
  // `--scan0` reads the reset's own scan for a run that stood on a later push's and did not read it (`resetScanOf`):
  // GitHub keeps the scan's run and its moves.json, and the run recorded when each pull request was opened.
  const named = rest.indexOf('--scan2');
  const state = load(rest[0] && !rest[0].startsWith('--') ? rest[0] : (latestRun() ?? ''));
  if (rest.includes('--scan0')) {
    const repo = state.campaign === 'app' ? APP : FACTORY;
    const first = resetScanOf(state, repo);
    if (!first)
      throw new Error(`reread --scan0: no scan of ${repo} that the baseline's push started under this run's reset`);
    state.scan0 = awaitScan(state, repo, first, 'scan0');
    if (!state.scan0.moves) throw new Error(`scan ${first.id} left no moves.json to read`);
    save(state);
  }
  if (named >= 0) {
    const id = Number(rest[named + 1]);
    if (!Number.isInteger(id) || id <= 0) throw new Error('reread <run> --scan2 <id>: the id of a run of the scan');
    const repo = state.campaign === 'app' ? APP : FACTORY;
    const run = api<any>(repo, `actions/runs/${id}`);
    if (run.path !== '.github/workflows/vulnerabilities.yml' || run.head_branch !== 'main')
      throw new Error(`run ${id} is no scan of ${repo}'s main`);
    const scan = awaitScan(state, repo, { id, createdAt: run.created_at }, 'scan2');
    if (!scan.moves) throw new Error(`scan ${id} left no moves.json to read`);
    state.scan2 = scan;
    save(state);
  }
  report(state);
} else if (command === 'listing') {
  listing();
} else if (command === 'days') {
  // The sense's days judged against GitHub, and the exit status: 1 when one has a fault. `days [<run>]` judges again
  // what the run kept. `--read [<seq>]` first reads the store's newest day, or that one, and keeps it beside them,
  // asked what the run last recorded of GitHub; `--restart` restarts the sense before it, for a day read now.
  // `days --stopped <since>` is batch D's, at Guarded with the line stopped: of every pull request the App opened for
  // a move since, a move's must be held `stopped` and a major's `level`.
  const restart = rest.includes('--restart');
  const seq = Number(rest[rest.indexOf('--read') + 1]) || undefined;
  let days: (KeptDay | undefined)[];
  if (rest[0] === '--stopped') {
    const since = rest[1] ?? '';
    if (!/^\d{4}-\d\d-\d\dT[\d:]+Z$/.test(since)) throw new Error('days --stopped <since, as 2026-11-26T20:00:00Z>');
    const dir = dirOf(`${since.replace(/[-:]/g, '').slice(0, 13)}Z-D`);
    const pulls: Pull[] = [];
    for (const p of api<any[]>(FACTORY, 'pulls?state=open&per_page=100').filter(
      (p) => p.user.login === APP_BOT && p.created_at >= since && p.title.startsWith('chore(pin): '),
    ))
      pulls.push(await watch.readPull(FACTORY, p));
    const asks: DayAsk[] = pulls.map(({ number, state, rule }) => ({
      tests: ['26'],
      number,
      state,
      rule,
      ...(rule === 'major' ? { hold: 'level' as const } : rule === 'move' ? { hold: 'stopped' as const } : {}),
    }));
    days = [restart ? freshDay(dir, 'stopped', asks) : keepDay(dir, 'stopped', asks)];
  } else {
    const state = load(rest[0] && !rest[0].startsWith('--') ? rest[0] : (latestRun() ?? ''));
    const dir = dirOf(state.id);
    if (restart) days = [freshDay(dir, 'now', runAsks(state, false))];
    else if (rest.includes('--read')) days = [keepDay(dir, `seq-${seq ?? 'newest'}`, runAsks(state, false), seq)];
    else days = keptDays(dir);
  }
  if (!days.length || days.includes(undefined)) {
    console.log(
      restart && noDay === 'waiting'
        ? NO_DAY.waiting
        : 'no day of the sense to judge: the run kept none, or the store has none, or the sense made no pass',
    );
    process.exit(1);
  }
  process.exit(days.filter((day) => day && printDay(day)).length ? 1 : 0);
} else if (command === 'summary') {
  summary(rest[0] ?? process.env.PATCHING_PASS);
} else {
  console.error(
    'usage: harness.ts factory | app <test> [--limit <min>] [--no-reset] [--no-scan] [--no-kick] [--once] | batch <tests>|none | only <tests> | listing | rests | waits <since> stopped|supervised|either [<said since>] | variables <tests> | resume [<run>] | report [<run>] | logs [<run>] | reread [<run>] [--scan0] [--scan2 <id>] | days [<run>] [--read [<seq>]] [--restart] | days --stopped <since> [--restart] | summary [<pass>]',
  );
  process.exit(2);
}

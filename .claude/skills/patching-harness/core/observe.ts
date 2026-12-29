/**
 * What a run observes of each test, from GitHub and the cluster as they stand: the moves the scan made for it, its
 * pull requests and what GitHub says of each (checks, the gate's verdict, who touched it, the merge queue), its
 * issues, Dependabot's pull requests beside it, and whether its merge is deployed. Every read of the world is a
 * `Reader`'s: the harness's reads the scratch copies with `gh` and the scratch cluster with `kubectl`, the
 * simulation's its own fakes. What is read lands in the run's `State` (`state.ts`), which the verdict judges.
 */
// biome-ignore-all lint/suspicious/noExplicitAny: it reads GitHub's and the cluster's JSON as each gives it, untyped
import {
  branchFits,
  clearsAs,
  type DuplicateFacts,
  issueOfMove,
  majorNext,
  majorNextFault,
  moveFits,
  pinBranch,
  pinsFault,
  printOf,
  probeQuery,
  ridesAfter,
  ridesSplit,
  saysNotPulled,
  upToFirstMerge,
  workflowPins,
} from '../bin/decide.ts';
import { APP_ACTOR, APP_BOT, REVIEW_APP, type Test } from './catalogue.ts';
import { HELD_TOUCH } from './deploy-held.ts';
import {
  type Cluster,
  fileOf,
  lockfileMove,
  MARK,
  type Pull,
  type Scan,
  type Seen,
  type State,
  type Timeline,
} from './state.ts';
import { appLockfile } from './verdict.ts';

/**
 * Every read `observe` makes of the world, and its one act, `refresh`. Each answers as GitHub, Kubernetes and Argo
 * Rollouts answer, in their own JSON; a read that fails throws, as a read that cannot be made must not pass for an
 * empty answer.
 */
export interface Reader {
  /** A read of GitHub's REST API in a repository, at `repos/<repo>/<path>`: every page, flattened, as one page gives it. */
  api<T = any>(repo: string, path: string): Promise<T>;
  /** The same read, its first page alone. */
  firstPage<T = any>(repo: string, path: string): Promise<T>;
  /** A query of GitHub's GraphQL API, never a mutation, with `$owner` and `$name` the repository's: its `data`. */
  graphql<T = any>(repo: string, query: string, vars?: Record<string, number>): Promise<T>;
  /** A file of a repository at a ref, as its text. */
  file(repo: string, path: string, ref: string): Promise<string>;
  /** The commit a repository's `main` is at. */
  main(repo: string): Promise<string>;
  /** Whether `later` is `commit`, or comes after it on the repository's `main`; false with no `later`. */
  past(repo: string, commit: string, later?: string): Promise<boolean>;
  /** The open code scanning alerts on `main` whose newest instance is at `path`, counted. */
  openAlertsAt(repo: string, path: string): Promise<number>;
  /** Argo CD's Applications and every pod of the cluster. */
  cluster(): Promise<Cluster>;
  /** The app's Rollout, as Argo Rollouts keeps it (`status`, `spec.strategy.canary.steps`). */
  appRollout(): Promise<any>;
  /** Asks the cluster to look at git now, for a merge just made: it hastens a deploy and changes nothing else. */
  refresh(): Promise<void>;
  /** The time, in milliseconds. */
  now(): number;
}

/** What watches a run: `observe` fills each test's `Seen`; the rest is for the run's own steps. */
export interface Observer {
  /**
   * One look at the run's tests, each one's `Seen` written in `state.seen`. A look that is not `final` reads in full
   * only the pull requests that changed since the last; a `final` one reads everything again.
   */
  observe(state: State, tests: Test[], final?: boolean): Promise<void>;
  /**
   * For each test with `thenMajor` whose major the confirming scan does not list because it merged before that scan:
   * the major's pull request and the scan that listed it (`Seen.major`, `Seen.majorScan`), its moves read by `moves`.
   */
  mergedMajors(state: State, tests: Test[], moves: (repo: string, run: number) => Promise<ScanMoves>): Promise<void>;
  /** A pull request as GitHub has it now, from the list's entry for it. */
  readPull(repo: string, listed: any): Promise<Pull>;
  /** Whether the last look's cheap probe failed, so every open pull request was read in full. */
  readonly probeFailed: boolean;
}

/** What a finished scan's `moves.json` lists and says waits; undefined where it left none. */
type ScanMoves = { moves?: Scan['moves'] | undefined; waiting?: unknown } | undefined;

/**
 * The moves a pin pull request carries: the names its description marks (made.ts's `namedMark`, after the scan's run;
 * a lockfile's by its mark), or the one its title names.
 */
export function pinMoves(p: { title: string; body?: string | null }): string[] {
  const mark = /<!-- factory: pin-moves (?:\d+ )?([A-Za-z0-9%._~!*'()-]*) -->/.exec(p.body ?? '')?.[1];
  if (mark) return JSON.parse(decodeURIComponent(mark)) as string[];
  const named = /^chore\(pin\): move (.+) to \S+/.exec(p.title.replace(/^\[reset\] /, ''))?.[1];
  return named ? [named] : /^chore\(pin\): /.test(p.title.replace(/^\[reset\] /, '')) ? ['?'] : [];
}

/** The commit a deploy pull request's title runs: the app's "run <sha>"; the factory's "run the factory <sha>", or "run console <sha> and the factory <sha>". */
const DEPLOY_RUNS = /^chore\(deploy\): run (?:console [0-9a-f]{7,40} and )?(?:the factory )?([0-9a-f]{7,40})\b/;

/**
 * How much of the gate's words a reading keeps: enough for what a forgery's hold is read for (catalogue.ts's `heldFor`),
 * which can come after a changed line quoted whole, 120 characters, and two paths.
 */
export const GATE_WORDS = 600;

/** The line a commit written again for a run of its checks carries (the worker's `withChecksRun`). */
const CHECKS_RUN = /^Checks-run: (\d+)$/m;
const TIMELINE = `query($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $n) {
  commits(last: 1) { nodes { commit { oid message } } }
  timelineItems(first: 100, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT, ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT, ISSUE_COMMENT]) {
    nodes { __typename
      ... on HeadRefForcePushedEvent { createdAt actor { login } afterCommit { message } }
      ... on AddedToMergeQueueEvent { createdAt actor { login } }
      ... on RemovedFromMergeQueueEvent { createdAt reason }
      ... on IssueComment { createdAt author { login } body } } } } } }`;

/** An observer that reads through `reader`, keeping what it has read for the run's later looks. */
export function observer(reader: Reader): Observer {
  const requiredOf = new Map<string, string[]>();
  async function required(repo: string): Promise<string[]> {
    if (!requiredOf.has(repo)) {
      const names: string[] = [];
      for (const set of await reader.api<any[]>(repo, 'rulesets')) {
        for (const rule of (await reader.api<any>(repo, `rulesets/${set.id}`)).rules ?? []) {
          if (rule.type === 'required_status_checks')
            names.push(...rule.parameters.required_status_checks.map((c: any) => c.context));
        }
      }
      requiredOf.set(repo, [...new Set(names)]);
    }
    return requiredOf.get(repo) ?? [];
  }

  const cache = new Map<string, { updatedAt: string; pull: Pull; print?: string | undefined }>();
  /** What was last read of a pull request of Dependabot's (test 22), by `<repo>#<number>`, until it changes. */
  const duplicates = new Map<string, { updatedAt: string; facts: DuplicateFacts }>();
  /** Who closed a pull request of Dependabot's, what was said on it, and when it was last opened. */
  async function duplicateOf(repo: string, listed: any): Promise<DuplicateFacts> {
    const key = `${repo}#${listed.number}`;
    const kept = duplicates.get(key);
    if (kept && kept.updatedAt === listed.updated_at) return kept.facts;
    const n = listed.number;
    const issue = await reader.api<any>(repo, `issues/${n}`);
    const reopened = (await reader.api<any[]>(repo, `issues/${n}/timeline?per_page=100`))
      .filter((event) => event.event === 'reopened')
      .map((event) => event.created_at as string)
      .sort()
      .at(-1);
    const facts: DuplicateFacts = {
      number: n,
      state: listed.merged_at ? 'merged' : issue.state,
      closedAt: issue.closed_at ?? undefined,
      closedBy: issue.closed_by?.login ?? undefined,
      openedAt: reopened ?? listed.created_at,
      comments: (await reader.api<any[]>(repo, `issues/${n}/comments?per_page=100`)).map((c) => ({
        author: c.user?.login ?? '',
        body: c.body ?? '',
        at: c.created_at,
      })),
    };
    duplicates.set(key, { updatedAt: listed.updated_at, facts });
    return facts;
  }
  /**
   * What this pass's cheap look said of each pull request the last pass read and may yet change, by `<repo>#<number>`:
   * its print (decide.ts's `printOf`), or undefined where the look cannot stand for a reading. A pull request whose
   * print is what it was when it was last read in full is not read again; any other is. The look comes before the
   * readings, so a change between the two only costs a reading at the next pass, never a stale one kept.
   */
  const probed = new Map<string, string | undefined>();
  /** Whether the last look failed: every open pull request was then read in full, and the watch waits longer. */
  let probeFailed = false;
  async function probe(repo: string) {
    const numbers = [...cache.entries()]
      .filter(
        ([key, kept]) => key.startsWith(`${repo}#`) && (kept.pull.pending.length > 0 || kept.pull.state === 'open'),
      )
      .map(([key]) => Number(key.slice(repo.length + 1)));
    probed.clear();
    probeFailed = false;
    for (let i = 0; i < numbers.length; i += 30) {
      const some = numbers.slice(i, i + 30);
      try {
        const said = (await reader.graphql(repo, probeQuery(some))).repository;
        for (const n of some) probed.set(`${repo}#${n}`, printOf(said[`p${n}`], await required(repo)));
      } catch {
        probeFailed = true;
      }
    }
  }
  /** When the run's scan started: a person's act on a pull request counts as a touch from here on. */
  let clockStart = '';
  async function readPull(repo: string, listed: any): Promise<Pull> {
    const key = `${repo}#${listed.number}`;
    const kept = cache.get(key);
    if (kept && kept.updatedAt === listed.updated_at && kept.pull.pending.length === 0 && kept.pull.state !== 'open')
      return kept.pull;
    const print = probed.get(key);
    if (kept && print !== undefined && kept.print === print) return kept.pull;
    const n = listed.number;
    const full = await reader.api<any>(repo, `pulls/${n}`);
    const head: string = full.head.sha;
    const files = (await reader.api<any[]>(repo, `pulls/${n}/files?per_page=100`)).map((f) => f.filename);
    const runs: any[] = (await reader.api<any>(repo, `commits/${head}/check-runs?per_page=100`)).check_runs ?? [];
    const latest = (name: string, app?: number) =>
      runs.filter((r) => r.name === name && (!app || r.app?.id === app)).sort((a, b) => b.id - a.id)[0];

    const red: string[] = [];
    const pending: string[] = [];
    for (const name of await required(repo)) {
      if (name === 'review') continue;
      const run = latest(name);
      if (run?.status !== 'completed') pending.push(name);
      else if (!['success', 'skipped', 'neutral'].includes(run.conclusion)) red.push(name);
    }

    // The gate's verdict: only from the review App's own check, at this head.
    let rule: string | undefined;
    let gatePending: string | undefined;
    let gateWords: string | undefined;
    const review = latest('review', REVIEW_APP);
    if (review?.status !== 'completed') pending.push('review');
    else {
      const summary: string = review.output?.summary ?? '';
      const block = /<!-- review-verdict v1\n([\s\S]*?)\n-->/.exec(summary);
      try {
        const entry = JSON.parse(block?.[1] ?? '{}').judged?.find((j: any) => j.number === n);
        rule = entry?.rule;
        gatePending = entry?.pending;
      } catch {
        rule = undefined;
      }
      gateWords = `${review.output?.title ?? ''} ${summary.replace(/<!--[\s\S]*?-->/g, '')}`
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, GATE_WORDS);
    }

    // Anything a person did to it, after it opened: an event of theirs, or a check run again at their word.
    const touched: string[] = [];
    let queuedBy: string | undefined;
    let queuedAt: string | undefined;
    for (const event of await reader.api<any[]>(repo, `issues/${n}/timeline?per_page=100`)) {
      const who = event.actor ?? event.user;
      if (event.event === 'added_to_merge_queue') {
        queuedBy = who?.login;
        queuedAt = event.created_at;
      }
      // What the reset did before the scan (its `@dependabot recreate` on a pull request it keeps) is the harness's own.
      const at: string = event.created_at ?? event.submitted_at ?? '';
      if (who?.type === 'User' && at >= clockStart) touched.push(`${event.event} by ${who.login}`);
    }
    for (const run of (await reader.api<any>(repo, `actions/runs?head_sha=${head}&per_page=100`)).workflow_runs ?? []) {
      if (run.run_attempt > 1 && run.triggering_actor?.type === 'User')
        touched.push(`${run.name} run again (attempt ${run.run_attempt}) by ${run.triggering_actor.login}`);
    }

    const pull: Pull = {
      number: n,
      state: full.merged_at ? 'merged' : full.state,
      author: full.user.login,
      title: full.title,
      createdAt: full.created_at,
      mergedAt: full.merged_at ?? undefined,
      mergeCommit: full.merged_at ? full.merge_commit_sha : undefined,
      head,
      branch: full.head.ref,
      carries: pinMoves(full),
      files,
      red,
      pending,
      rule,
      gatePending,
      gateWords,
      touched: [...new Set(touched)],
      queuedBy,
      queuedAt,
    };
    cache.set(key, { updatedAt: listed.updated_at, pull, print });
    return pull;
  }

  async function timelineOf(repo: string, number: number): Promise<Timeline> {
    const pull = (await reader.graphql(repo, TIMELINE, { n: number })).repository.pullRequest;
    const head = pull.commits.nodes[0]?.commit ?? {};
    const items: any[] = pull.timelineItems.nodes;
    const said = (mark: RegExp) =>
      items
        .filter((i) => i.__typename === 'IssueComment' && i.author?.login === APP_ACTOR && mark.test(i.body ?? ''))
        .map((i) => ({ at: i.createdAt as string, head: mark.exec(i.body)?.[1] ?? '' }));
    return {
      head: head.oid ?? '',
      checksRun: Number(CHECKS_RUN.exec(head.message ?? '')?.[1] ?? 1),
      rewrites: items
        .filter(
          (i) =>
            i.__typename === 'HeadRefForcePushedEvent' &&
            i.actor?.login === APP_ACTOR &&
            CHECKS_RUN.test(i.afterCommit?.message ?? ''),
        )
        .map((i) => ({ at: i.createdAt, run: Number(CHECKS_RUN.exec(i.afterCommit.message)?.[1]) })),
      spentRuns: said(/<!-- factory: checks out of tries ([0-9a-f]{40}) -->/),
      spentQueue: said(/<!-- factory: out of tries ([0-9a-f]{40}) -->/),
      adds: items
        .filter((i) => i.__typename === 'AddedToMergeQueueEvent')
        .map((i) => ({ at: i.createdAt, by: i.actor?.login ?? '' })),
      removals: items
        .filter((i) => i.__typename === 'RemovedFromMergeQueueEvent')
        .map((i) => ({ at: i.createdAt, reason: String(i.reason ?? '').toLowerCase() })),
    };
  }

  /** For each line, whether the pull request's diff of `file` takes it out and puts it nowhere back: 'moved', or why not. */
  async function removedOf(repo: string, number: number, file: string, lines: string[]): Promise<string[]> {
    const patch: string | undefined = (await reader.api<any[]>(repo, `pulls/${number}/files?per_page=100`)).find(
      (f) => f.filename === file,
    )?.patch;
    if (patch === undefined) return lines.map(() => `GitHub gives no diff of ${file}`);
    const diff = patch.split('\n');
    return lines.map((line) =>
      diff.some((l) => l.startsWith(`+${line}`))
        ? 'kept'
        : diff.some((l) => l.startsWith(`-${line}`))
          ? 'moved'
          : 'not in the diff',
    );
  }

  /** Why a merged move is not yet deployed, or nothing when it is. */
  async function notDeployed(
    test: Test,
    seen: Seen,
    pull: Pull,
    now: Cluster,
    listed: any[],
  ): Promise<string | undefined> {
    const merge = pull.mergeCommit ?? '';
    const settled = (name: string) => {
      const app = now.apps.get(name);
      if (!app) return `no Application ${name}`;
      if (app.sync !== 'Synced' || app.health !== 'Healthy') return `${name} is ${app.sync}, ${app.health}`;
      return undefined;
    };
    if (test.deployed.kind === 'none') return undefined;
    const root = now.apps.get('root');
    if (
      (test.deployed.kind === 'chart' || test.deployed.kind === 'image') &&
      !(await reader.past(test.repo, merge, root?.revision))
    )
      return `Argo CD's root is at ${root?.revision?.slice(0, 7) ?? 'nothing'}, before the merge`;

    if (test.deployed.kind === 'chart') {
      for (const move of seen.moves) {
        const [, chart, version] = /^chart (\S+) (\S+)/.exec(move.to) ?? [];
        for (const name of test.deployed.apps) {
          const app = now.apps.get(name);
          if (app?.charts.get(chart ?? '') !== version)
            return `${name} names ${chart} ${app?.charts.get(chart ?? '') ?? 'nothing'}, not ${version}`;
          const why = settled(name);
          if (why) return why;
        }
      }
      return undefined;
    }
    if (test.deployed.kind === 'image') {
      for (const move of seen.moves) {
        if (test.deployed.hooks?.includes(move.name)) continue;
        const digest = /sha256:[0-9a-f]{64}/.exec(move.to)?.[0];
        if (!digest) return `the move's target names no digest: ${move.to}`;
        if (!now.pods.some((pod) => pod.ready && pod.images.some((image) => image?.includes(digest))))
          return `no ready pod runs ${move.name} at ${digest.slice(0, 19)}`;
      }
      for (const name of test.deployed.apps ?? []) {
        const why = settled(name);
        if (why) return why;
      }
      return undefined;
    }
    // An image of ours: the App's deploy pull request for a build of the merge, or of a later commit, merged and synced.
    for (const candidate of listed) {
      const sha = DEPLOY_RUNS.exec(candidate.title)?.[1];
      if (!sha || candidate.user.login !== APP_BOT || !candidate.merged_at) continue;
      if (candidate.merged_at < (pull.mergedAt ?? '')) continue;
      if (!(await reader.past(test.repo, merge, sha))) continue;
      if (test.deployed.kind === 'app-deploy') {
        const website = now.apps.get('website');
        if (!(await reader.past(test.repo, candidate.merge_commit_sha, website?.revision)))
          return `deploy #${candidate.number} merged, and Argo CD's website is before it`;
        const rollout = await reader.appRollout();
        const done =
          rollout.status?.phase === 'Healthy' &&
          rollout.status?.stableRS === rollout.status?.currentPodHash &&
          rollout.status?.currentStepIndex === (rollout.spec?.strategy?.canary?.steps ?? []).length;
        return done
          ? undefined
          : `deploy #${candidate.number} synced; the canary is ${rollout.status?.phase}, step ${rollout.status?.currentStepIndex}`;
      }
      if (!(await reader.past(test.repo, candidate.merge_commit_sha, root?.revision)))
        return `deploy #${candidate.number} merged, and Argo CD's root is before it`;
      const down = now.pods.filter((pod) => pod.name.startsWith('factory/') && pod.phase === 'Running' && !pod.ready);
      return down.length
        ? `deploy #${candidate.number} synced; not ready: ${down.map((p) => p.name).join(', ')}`
        : undefined;
    }
    return 'no deploy pull request for a build of it has merged';
  }

  /**
   * For a test whose pull request moves a caller's pins of another repository's workflows (`calls`): why the caller's
   * main, after the merge, does not pin every one at a single commit that is on the called repository's main and after
   * the one pinned before, or '' when it does.
   */
  async function pinnedFault(test: Test, merged: Pull): Promise<string> {
    const calls = test.calls;
    if (!calls) return '';
    const at = merged.mergeCommit ?? 'main';
    const read = async (ref: string) => {
      const texts: [string, string][] = [];
      for (const f of (await reader.api<any[]>(test.repo, `contents/.github/workflows?ref=${ref}`)).filter((f) =>
        /\.ya?ml$/.test(f.name),
      ))
        texts.push([f.path as string, await reader.file(test.repo, f.path, ref)]);
      return Object.fromEntries(texts);
    };
    const after = await read(at);
    const to = Object.values(after).flatMap((text) => workflowPins(text, calls.repo))[0]?.commit;
    if (!to) return `no pin of ${calls.repo}'s workflows on main`;
    const fault = pinsFault(after, calls.repo, to, calls.count);
    if (fault) return fault;
    const parent = (await reader.api<any>(test.repo, `commits/${at}`)).parents?.[0]?.sha as string | undefined;
    const was = Object.values(parent ? await read(parent) : {}).flatMap((text) => workflowPins(text, calls.repo))[0]
      ?.commit;
    if (!(await reader.past(calls.repo, to, await reader.main(calls.repo))))
      return `${to.slice(0, 7)} is not on ${calls.repo}'s main`;
    if (!was || was === to || !(await reader.past(calls.repo, was, to)))
      return `${to.slice(0, 7)} is not after ${was?.slice(0, 7) ?? 'nothing'}, the commit pinned before`;
    return '';
  }

  /**
   * For the test of an image the registry will not serve (`unread`): what the run's scan uploaded, each annotation of
   * its jobs that names the image, and the open alerts at the image's file, counted once the scan is in and again at
   * the run's end.
   */
  async function unreadOf(
    state: State,
    test: Test,
    kept: Seen['unread'],
    final: boolean,
  ): Promise<NonNullable<Seen['unread']>> {
    const unread = test.unread;
    const scan = state.scan1;
    if (!unread || !scan) return kept ?? { artifacts: [], said: [] };
    const seen = kept ?? { artifacts: [], said: [] };
    if (!kept) {
      seen.artifacts = (
        (await reader.api<any>(test.repo, `actions/runs/${scan.id}/artifacts?per_page=100`)).artifacts ?? []
      ).map((a: any) => a.name as string);
      for (const job of (await reader.api<any>(test.repo, `actions/runs/${scan.id}/jobs?per_page=100`)).jobs ?? []) {
        for (const note of await reader.api<any[]>(test.repo, `check-runs/${job.id}/annotations?per_page=100`))
          if (saysNotPulled(String(note.message ?? ''), unread.image))
            seen.said.push(`${note.annotation_level}: ${String(note.message).slice(0, 200)}`);
      }
      if (unread.alerts) seen.alertsBefore = await reader.openAlertsAt(test.repo, unread.file);
    }
    if (final && unread.alerts) seen.alertsAfter = await reader.openAlertsAt(test.repo, unread.file);
    return seen;
  }

  /** The first finished scan of `main` on a commit that holds a merge, made after it: undefined while there is none. */
  async function scanAfter(repo: string, merged: any): Promise<{ id: number; createdAt: string } | undefined> {
    const runs: any[] =
      (await reader.firstPage<any>(repo, 'actions/workflows/vulnerabilities.yml/runs?branch=main&per_page=30'))
        .workflow_runs ?? [];
    const after = runs
      .filter((r) => r.event !== 'pull_request' && r.status === 'completed' && r.created_at >= merged.merged_at)
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    for (const run of after)
      if (await reader.past(repo, merged.merge_commit_sha, run.head_sha))
        return { id: run.id, createdAt: run.created_at };
    return undefined;
  }

  async function observe(state: State, tests: Test[], final = false) {
    if (final) cache.clear();
    if (final) duplicates.clear();
    clockStart = state.scan1?.createdAt ?? '';
    const since = state.resetAt ?? state.scan1?.createdAt ?? '';
    const listedOf = new Map<string, any[]>();
    const issuesOf = new Map<string, any[]>();
    let now: Cluster | undefined;
    if (!final) for (const repo of new Set(tests.map((t) => t.repo))) await probe(repo);

    for (const test of tests) {
      const seen: Seen = state.seen[test.id] ?? { moves: [], missing: [], pulls: [], issues: [] };
      const all = state.scan1?.moves ?? [];
      seen.moves = [];
      seen.missing = [];
      // Which of a name's moves, and where it stands among them: the pin watch's issues come in the scan's order.
      let nth = 0;
      for (const name of test.moves) {
        // A routine move and a finding's may share a name (a lockfile's names no package): a test stands on one kind.
        const named = all.filter((m) => m.name === name && moveFits(m, test));
        const want = test.clears;
        // A name given twice stands on two of its moves: each takes the next the scan lists.
        const move = named.find((m) => !seen.moves.includes(m) && (!want || clearsAs(m, want)));
        if (move) {
          seen.moves.push(move);
          nth = named.indexOf(move);
        } else
          seen.missing.push(
            want ? `${name} (clearing ${JSON.stringify(want)})` : test.routine ? `${name} (a routine update)` : name,
          );
      }
      if (test.lockfile) {
        const move = all.find((m) => appLockfile(m, test));
        if (move) seen.moves.push(move);
        else seen.missing.push(`a lockfile package that clears ${test.lockfile === 'critical' ? 'a' : 'no'} Critical`);
      }

      if (!listedOf.has(test.repo)) {
        // The newest hundred, and every open one: a pull request Dependabot keeps open is older than a campaign's hundred.
        const newest = await reader.firstPage<any[]>(
          test.repo,
          'pulls?state=all&sort=created&direction=desc&per_page=100',
        );
        const open = await reader.api<any[]>(test.repo, 'pulls?state=open&per_page=100');
        listedOf.set(test.repo, [...newest, ...open.filter((p) => !newest.some((n) => n.number === p.number))]);
      }
      const listed = listedOf.get(test.repo) ?? [];
      const fresh = listed.filter((p) => p.created_at >= since);

      let mine: any[] = [];
      const issues = async () => {
        if (!issuesOf.has(test.repo))
          issuesOf.set(test.repo, await reader.api<any[]>(test.repo, `issues?state=all&since=${since}&per_page=100`));
        return (issuesOf.get(test.repo) ?? []).filter((i) => !i.pull_request && i.created_at >= since);
      };
      const forgedNumbers = new Set(Object.values(state.forged ?? {}).map((f) => f.number));
      if (test.pr.by === 'none') {
        mine = [];
      } else if (test.pr.by === 'forged') {
        mine = listed.filter((p) => p.number === state.forged?.[test.id]?.number);
      } else if (test.pr.by === 'pin') {
        mine = fresh.filter(
          (p) =>
            p.user.login === APP_BOT &&
            pinMoves(p).some((name) => test.moves.includes(name)) &&
            branchFits(p.head?.ref, test) &&
            !forgedNumbers.has(p.number),
        );
        // A move within its major owns its pull requests up to the first merge: the major a later scan lists is a move
        // of its own (`Seen.major`), on the same files' branch when it clears a Critical.
        if (test.thenMajor) mine = upToFirstMerge(mine);
        const found = (await issues()).filter((i) => test.moves.some((name) => issueOfMove(i.title, name)));
        seen.issues = found.map((i) => i.number);
        const says = test.says;
        if (says) seen.issueSays = found.every((i) => i.user?.login === APP_BOT && says.test(i.body ?? ''));
      } else if (test.pr.by === 'dependabot') {
        const title = test.pr.title;
        mine = listed.filter(
          (p) =>
            p.user.login === 'dependabot[bot]' && title.test(p.title) && (p.state === 'open' || p.closed_at >= since),
        );
      } else {
        // The App's pull requests that are no deploy's or release's and write the lockfile. The pin watch opens one for
        // the day's lockfile moves, marked with the lockfile's public name once a move, and the lockfile tests share it;
        // with none marked, each unmarked one is a test's own, the nth of them.
        const writers: any[] = [];
        for (const p of fresh.filter(
          (p) =>
            p.user.login === APP_BOT &&
            !/^chore\((deploy|main)\)/.test(p.title) &&
            branchFits(p.head?.ref, test) &&
            !forgedNumbers.has(p.number),
        ))
          if ((await readPull(test.repo, p)).files.includes('pnpm-lock.yaml')) writers.push(p);
        const marked = writers.filter((p) => pinMoves(p).some((name) => lockfileMove(name) || MARK.test(name)));
        mine = marked.length
          ? marked
          : writers
              .filter((p) => pinMoves(p).length === 0)
              .reverse()
              .slice(nth, nth + 1);
        // The branch's pull requests up to its first merge are the day's; a routine update that waits for its group's
        // fixes rides in one opened after they merged, on a later scan (`Seen.rides`). A fix of the group may write no
        // lockfile (a tool's, Node's), so the fixes are every pull request of the App's on the branch.
        const branch = mine.find((p) => p.head?.ref)?.head?.ref;
        const group = branch
          ? fresh.filter((p) => p.user.login === APP_BOT && p.head?.ref === branch && !forgedNumbers.has(p.number))
          : mine;
        const split = ridesSplit(group);
        if (ridesAfter(test)) {
          mine = split.routine;
          const merged = split.fixes.length && !split.open ? split.merged : undefined;
          const same = seen.rides?.merged === merged?.merged_at;
          const scan =
            (same ? seen.rides?.scan : undefined) ?? (merged ? await scanAfter(test.repo, merged) : undefined);
          if (split.fixes.length)
            seen.rides = {
              fixes: split.fixes.map((p) => p.number),
              ...(merged ? { merged: merged.merged_at } : {}),
              ...(scan ? { scan } : {}),
              ...(same && seen.rides?.read ? { read: seen.rides.read } : {}),
            };
          else delete seen.rides;
        } else mine = upToFirstMerge(mine);
        seen.issues = (await issues())
          .filter((i) => /^Move a package in /.test(i.title))
          .sort((a, b) => a.number - b.number)
          .slice(nth, nth + 1)
          .map((i) => i.number);
      }
      const pulls: Pull[] = [];
      // W6's move is added to the merge queue by the run, as Martin: that act alone is no touch of anyone's.
      const queued = test.deployHeld ? state.deployHeld?.queued?.number : undefined;
      for (const p of mine) {
        const pull = await readPull(test.repo, p);
        pulls.push(
          pull.number === queued ? { ...pull, touched: pull.touched.filter((t) => !HELD_TOUCH.test(t)) } : pull,
        );
      }
      seen.pulls = pulls.sort((a, b) => a.number - b.number);
      // The major a later scan lists, once the test's own move has merged (`majorHeld`): the newest of the App's pull
      // requests for it opened since, on its files' `-major-` branch, or on their own one when it clears a Critical
      // and merges by itself (rule 9). The verdict says which branch it must be on.
      const own = seen.pulls.length === 1 ? seen.pulls[0]?.mergedAt : undefined;
      if (test.majorHeld && own) {
        const [major] = listed
          .filter(
            (p) =>
              p.user.login === APP_BOT &&
              pinBranch(p.head?.ref) &&
              p.created_at >= own &&
              pinMoves(p).some((name) => test.moves.includes(name)),
          )
          .sort((a, b) => b.number - a.number);
        seen.major = major ? await readPull(test.repo, major) : undefined;
      }
      // W6's deploy, once its move has merged: the newest of the App's deploy pull requests for a build of the merge.
      if (test.deployHeld && own) {
        seen.deploy = undefined;
        const merge = seen.pulls[0]?.mergeCommit ?? '';
        for (const p of listed
          .filter((p) => p.user.login === APP_BOT && DEPLOY_RUNS.test(p.title))
          .sort((a, b) => b.number - a.number)) {
          if (!(await reader.past(test.repo, merge, DEPLOY_RUNS.exec(p.title)?.[1]))) continue;
          seen.deploy = await readPull(test.repo, p);
          break;
        }
      }
      // What the recoveries left on the pull request, and what its diff takes out (N4): one pull request.
      const one = seen.pulls.length === 1 ? seen.pulls[0] : undefined;
      // Its timeline too while it is red with nothing running: whether the App has said its head is out of runs.
      const stuck = one?.state === 'open' && one.red.length > 0 && one.pending.length === 0 && !test.mustNot;
      if (one && (test.checksRun || test.queueRuns || stuck)) seen.timeline = await timelineOf(test.repo, one.number);
      if (one && test.removes)
        seen.removed = await removedOf(test.repo, one.number, test.removes.file, test.removes.lines);
      if (test.beside) {
        const title = test.beside;
        const [newest] = listed
          .filter((p) => p.user.login === 'dependabot[bot]' && title.test(p.title))
          .filter((p) => p.state === 'open' || p.closed_at >= since)
          .sort((a, b) => b.number - a.number);
        seen.besideOf = newest ? await duplicateOf(test.repo, newest) : undefined;
      }
      if (test.duplicate) {
        const leaves = test.duplicate.leaves;
        // The newest of its pull requests: an open one, or the one this run saw closed.
        const newest = [...mine].sort((a, b) => b.number - a.number);
        const own = newest.find((p) => p.state === 'open') ?? newest[0];
        seen.duplicate = own ? await duplicateOf(test.repo, own) : undefined;
        // What each diff adds, read once the App's move has merged: the same lines, or main never has Dependabot's.
        const merged = state.seen[test.duplicate.of]?.pulls.find((p) => p.mergedAt);
        const added = async (n: number) =>
          (await reader.api<any[]>(test.repo, `pulls/${n}/files?per_page=100`)).flatMap((f) =>
            String(f.patch ?? '')
              .split('\n')
              .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
              .map((line) => line.slice(1).trim())
              .filter(Boolean),
          );
        if (own && merged && !seen.duplicateLines)
          seen.duplicateLines = { theirs: await added(own.number), ours: await added(merged.number) };
        const leftAlone: DuplicateFacts[] = [];
        for (const p of listed
          .filter((p) => p.user.login === 'dependabot[bot]' && leaves.test(p.title))
          .filter((p) => p.state === 'open' || p.closed_at >= since))
          leftAlone.push(await duplicateOf(test.repo, p));
        seen.leftAlone = leftAlone;
      }

      const merged = seen.pulls.length === 1 && seen.pulls[0]?.mergedAt ? seen.pulls[0] : undefined;
      if (merged && !seen.deployedAt) {
        if (!final && test.deployed.kind !== 'none') await reader.refresh();
        now ??= await reader.cluster();
        seen.notDeployed = await notDeployed(test, seen, merged, now, listed);
        if (!seen.notDeployed) seen.deployedAt = new Date(reader.now()).toISOString();
      }
      if (test.issue)
        seen.issuedAt =
          seen.issues.length && !seen.pulls.length
            ? (seen.issuedAt ?? new Date(reader.now()).toISOString())
            : undefined;
      // The caller's pins after the merge (test 20): each of its workflow files on main, read once.
      if (merged && test.calls && seen.pinned === undefined) seen.pinned = await pinnedFault(test, merged);
      if (test.unread && state.scan1?.conclusion) seen.unread = await unreadOf(state, test, seen.unread, final);
      state.seen[test.id] = seen;
    }
  }

  async function mergedMajors(
    state: State,
    tests: Test[],
    moves: (repo: string, run: number) => Promise<ScanMoves>,
  ): Promise<void> {
    const confirming = state.scan2;
    if (!confirming?.moves) return;
    for (const test of tests.filter((t) => t.thenMajor)) {
      const seen = state.seen[test.id];
      const first = seen?.moves[0];
      const own = seen?.pulls.length === 1 ? seen.pulls[0] : undefined;
      if (!seen || !first || !own?.mergedAt || !own.mergeCommit) continue;
      if (!majorNextFault(first, [fileOf(confirming)])) continue;
      const since = own.mergedAt;
      // Merged before the confirming scan was made, so that scan is of a `main` the major is already on.
      const major = (
        await reader.firstPage<any[]>(test.repo, 'pulls?state=all&sort=created&direction=desc&per_page=100')
      )
        .filter(
          (p) =>
            p.user.login === APP_BOT &&
            pinBranch(p.head?.ref) &&
            p.created_at >= since &&
            p.merged_at &&
            p.merged_at <= confirming.createdAt &&
            pinMoves(p).includes(first.name),
        )
        .sort((a, b) => a.number - b.number)[0];
      if (!major) continue;
      const runs: any[] =
        (await reader.firstPage<any>(test.repo, 'actions/workflows/vulnerabilities.yml/runs?branch=main&per_page=100'))
          .workflow_runs ?? [];
      // The newest that lists it, of those made between the two: the App opens a pull request on a scan's word alone.
      for (const run of runs
        .filter(
          (r) =>
            r.event !== 'pull_request' &&
            r.status === 'completed' &&
            r.created_at >= since &&
            r.created_at <= major.created_at,
        )
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))) {
        if (!(await reader.past(test.repo, own.mergeCommit, run.head_sha))) continue;
        const read = await moves(test.repo, run.id);
        if (!read?.moves) continue;
        const scan: Scan = {
          id: run.id,
          createdAt: run.created_at,
          conclusion: run.conclusion,
          moves: read.moves,
          waiting: read.waiting,
        };
        if (!majorNext(first, [fileOf(scan)])?.listed) continue;
        seen.major = await readPull(test.repo, major);
        seen.majorScan = scan;
        break;
      }
    }
  }

  return {
    observe,
    mergedMajors,
    readPull,
    get probeFailed() {
      return probeFailed;
    },
  };
}

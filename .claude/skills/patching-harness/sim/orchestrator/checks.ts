/**
 * The verdicts of the checks the simulation does not run: lint, types and tests, the browser tests, the image builds,
 * the cluster made from the change, and the app's gates that judge its code. Running them for real takes most of an
 * hour of CI and proves nothing about patching, so the runner stubs their jobs (`../runner/stubs.ts`, `STUBBED`) and
 * asks this module for each one's conclusion, as the job reaches it: the runner records the run, the job and its check
 * as GitHub Actions does, so every required check is posted once, by the job that posts it on GitHub, and what waits
 * for the workflow's run to finish starts as it does there. Each job takes the virtual time it takes on GitHub's
 * runners (`CHECK_MS`, `checkMs`), and the jobs that only gather others' results next to none, so what a change skips
 * (`check.yml`'s `kind` and `platform.yml`'s `which` run for real, and skip as there) costs it nothing: the factory's
 * pin pull request's checks are in five or six minutes and a deploy's in two, and the merge queue's as long after, as
 * the harness's runs on GitHub record them. What the review gate and the worker do meanwhile comes in the order it comes
 * there.
 *
 * A verdict is a scenario's: green unless it says otherwise, for a repository, a check, and the pull requests it
 * matches. `red-once` is red the first time the check runs for a pull request, at whatever head and wherever it runs,
 * and green every time after: the GitHub worker runs a pull request's checks again by writing its head again
 * (`Checks-run: N`), a new head that GitHub runs every check on, so "once" counts by the pull request, not the head.
 * `red-always` never passes. `red-first-in-queue` passes on the pull request and fails the first time the merge queue
 * tests it, and passes in the queue after.
 */
import type { GitHubEvent } from '../ports.ts';

export type Verdict = 'green' | 'red-once' | 'red-always' | 'red-first-in-queue';

/** What a verdict may be matched by: the pull request the check runs for. */
export interface PullFacts {
  number: number;
  branch: string;
  title: string;
  author: string;
}

export interface CheckRule {
  repo: string;
  /** The check's name; every stubbed check when absent. */
  check?: string;
  /** The pull requests it holds for; every one when absent. */
  when?: (pull: PullFacts) => boolean;
  verdict: Verdict;
}

/** A stubbed job, as the runner asks for its verdict: the repository, its check's name, and the event it runs on. */
export interface Asked {
  repo: string;
  /** Its check run's name, `gates / journeys` for a called workflow's job. */
  check: string;
  event: GitHubEvent;
}

/** One verdict given, in order. */
export interface Given {
  repo: string;
  check: string;
  event: GitHubEvent['name'];
  pull?: number | undefined;
  conclusion: 'success' | 'failure';
}

const MINUTE = 60_000;

/**
 * How long each stubbed job takes on GitHub's runners, by its check's name without a matrix's values, in the
 * factory's repository; any other a minute. They are read from the GitHub worker's logs of the harness's runs, which say
 * when each required check of a pin or deploy pull request came in after it opened: the static half and the tests at
 * about two minutes, the browser tests and the images' builds at about five, the cluster at five or six, and a deploy's
 * image check at one. `lint, types, tests` and `browser tests` only gather the jobs they need, and end in seconds once
 * those have.
 */
export const CHECK_MS: Record<string, number> = {
  'static checks': 2 * MINUTE,
  tests: 2 * MINUTE,
  'lint, types, tests': MINUTE / 4,
  'console browser': 4.5 * MINUTE,
  'senses browser': 4 * MINUTE,
  'ZAP scan': 4 * MINUTE,
  'browser tests': MINUTE / 4,
  'image builds': 5 * MINUTE,
  'cluster from the change': 5 * MINUTE,
  'gates / journeys': 11 * MINUTE,
  'gates / test integrity': 4 * MINUTE,
  'gates / dependency review': 2 * MINUTE,
  'gates / image scan': 6 * MINUTE,
};

/** How long the images' job takes when it builds nothing, only reading that the images a deploy or manifests pin are ours. */
export const IMAGE_CHECK_MS = MINUTE;

/**
 * How long each stubbed check takes in the app's CI, by its name; any other a minute. The app's checks are the factory's
 * by name, on a far smaller repository: in the harness's runs a pull request of the line's is green three minutes after
 * it opens, and merged three and a half after it is queued (`runs/20261212T1212Z-app-8a`, `20261218T0854Z-app-13`).
 */
export const APP_CHECK_MS: Record<string, number> = {
  'lint, types, tests': 2 * MINUTE,
  'image builds': 3 * MINUTE,
  'gates / journeys': 3 * MINUTE,
  'gates / test integrity': 2 * MINUTE,
  'gates / image scan': 2 * MINUTE,
};

/** A stubbed job, as its time is read: its check's name, and the jobs it needs, as its `needs` context has them. */
export interface Timed {
  name: string;
  needs?: Record<string, { result: string; outputs: Record<string, string> }>;
}

/**
 * How long a stubbed job takes, in the factory's repository or the app's: by its check's name, a matrix's values left
 * out, and for the factory's images' job by its kind.
 */
export function checkMs(job: Timed | string, side: 'factory' | 'app' = 'factory'): number {
  const { name, needs } = typeof job === 'string' ? { name: job, needs: undefined } : job;
  if (side === 'app') return APP_CHECK_MS[name] ?? MINUTE;
  // `image builds` builds only for a change of code: a deploy or manifests reads its pins (check.yml's `BUILD`).
  if (name === 'image builds' && ['deploy', 'manifests'].includes(needs?.kind?.outputs.kind ?? ''))
    return IMAGE_CHECK_MS;
  return CHECK_MS[name] ?? CHECK_MS[name.replace(/ \(.*\)$/, '')] ?? MINUTE;
}

/**
 * The factory's `lint, types, tests` (`check.yml`'s `check`) for a release or a deploy, which runs no tests of its own
 * and stands on its base's: it passes only once the merge queue's run of `check.yml` on that base has passed the same
 * check, waiting while that run is under way, and fails on a base the queue never ran, one that reached `main` some
 * other way. So the first deploy pull request after a reset, whose base is the baseline force-pushed, is red until the
 * worker runs its checks again on a `main` the queue made (SKILL.md, "The first deploy pull request after a reset is
 * red by design").
 */
export function standsOnBase(job: {
  workflow: string;
  job: string;
  needs?: Record<string, { result: string; outputs: Record<string, string> }>;
}): string | undefined {
  const kind = job.needs?.kind;
  if (!/(^|\/)check\.yml$/.test(job.workflow) || job.job !== 'check' || kind?.result !== 'success') return undefined;
  if (!['release', 'deploy'].includes(kind.outputs.kind ?? '')) return undefined;
  return kind.outputs.base ?? '';
}

/** A workflow run, as far as `baseInQueue` reads one. */
export interface QueueRun {
  id: number;
  workflow: string;
  event: string;
  headSha: string;
  conclusion?: string | undefined;
  jobs: { name: string; conclusion: string }[];
}

/**
 * What the check reads of its base: the latest merge-queue run of `check.yml` on it, and that run's `lint, types,
 * tests`: `none` with no such run, `running` while the check has not ended, or how it ended.
 */
export function baseInQueue(base: string, runs: readonly QueueRun[]): 'none' | 'running' | 'success' | 'failure' {
  const run = runs
    .filter((r) => /(^|\/)check\.yml$/.test(r.workflow) && r.event === 'merge_group' && r.headSha === base)
    .sort((a, b) => b.id - a.id)[0];
  if (!base || !run) return 'none';
  const check = run.jobs.find((job) => job.name === 'lint, types, tests');
  if (check) return check.conclusion === 'success' ? 'success' : 'failure';
  return run.conclusion ? 'failure' : 'running';
}

/** The merge queue's branch, which names the pull request it tests. */
const QUEUE_BRANCH = /^(?:refs\/heads\/)?gh-readonly-queue\/[^/]+\/pr-(\d+)-[0-9a-f]{7,40}$/;

/** What `Checks` has counted and given (`Checks.snapshot`). */
export interface ChecksState {
  pulls: [string, PullFacts][];
  runs: [string, number][];
  queued: [string, number][];
  given: Given[];
}

export class Checks {
  readonly #rules: CheckRule[] = [];
  /** What each pull request was last seen as, by `<repo>#<number>`, for a merge group that names only its number. */
  readonly #pulls = new Map<string, PullFacts>();
  /** How many times each check has run for a pull request, by `<repo>#<number> <check>`, and in its queue. */
  readonly #runs = new Map<string, number>();
  readonly #queued = new Map<string, number>();
  /** Every verdict given, in order. */
  readonly given: Given[] = [];

  /** What it has counted and given, as plain data, for the checks of another run of the same simulation (`restore`). */
  snapshot(): ChecksState {
    return { pulls: [...this.#pulls], runs: [...this.#runs], queued: [...this.#queued], given: [...this.given] };
  }

  /** Takes up what another run's checks counted and gave (`snapshot`), before any check here has run. */
  restore(state: ChecksState): void {
    if (this.given.length) throw new Error('The checks take up another run only before any has run.');
    for (const [key, pull] of state.pulls) this.#pulls.set(key, pull);
    for (const [key, runs] of state.runs) this.#runs.set(key, runs);
    for (const [key, queued] of state.queued) this.#queued.set(key, queued);
    this.given.push(...state.given);
  }

  /** A scenario's verdict; a later rule that matches wins over an earlier. */
  set(rule: CheckRule): void {
    this.#rules.push(rule);
  }

  /** Every check green again. */
  clear(): void {
    this.#rules.length = 0;
  }

  /** The conclusion of one run of a stubbed check, counted as it starts: what the scenario set, and how often it ran. */
  verdict(asked: Asked): 'success' | 'failure' {
    const { repo, check, event } = asked;
    const pull = this.#pullOf(event);
    const rule = [...this.#rules]
      .reverse()
      .find((r) => r.repo === repo && (!r.check || r.check === check) && (!r.when || (pull && r.when(pull))));
    const key = `${repo}#${pull?.number ?? '?'} ${check}`;
    const runs = this.#runs.get(key) ?? 0;
    this.#runs.set(key, runs + 1);
    const queued = this.#queued.get(key) ?? 0;
    const inQueue = event.name === 'merge_group';
    if (inQueue) this.#queued.set(key, queued + 1);
    let conclusion: 'success' | 'failure';
    switch (rule?.verdict ?? 'green') {
      case 'green':
        conclusion = 'success';
        break;
      case 'red-always':
        conclusion = 'failure';
        break;
      case 'red-once':
        conclusion = runs === 0 ? 'failure' : 'success';
        break;
      case 'red-first-in-queue':
        conclusion = inQueue && queued === 0 ? 'failure' : 'success';
        break;
    }
    this.given.push({ repo, check, event: event.name, pull: pull?.number, conclusion });
    return conclusion;
  }

  /** The pull request an event's check runs for: its own, or the one a merge group's branch names. */
  #pullOf(event: GitHubEvent): PullFacts | undefined {
    // biome-ignore lint/suspicious/noExplicitAny: GitHub's payloads, as the fake gives them, read where each says
    const p = event.payload as Record<string, any>;
    if (event.name === 'pull_request') {
      const pr = p.pull_request ?? {};
      const pull: PullFacts = {
        number: Number(pr.number ?? p.number),
        branch: String(pr.head?.ref ?? ''),
        title: String(pr.title ?? ''),
        author: String(pr.user?.login ?? ''),
      };
      this.#pulls.set(`${event.repo}#${pull.number}`, pull);
      return pull;
    }
    if (event.name === 'merge_group') {
      const ref = String(p.merge_group?.head_ref ?? '');
      const number = Number(QUEUE_BRANCH.exec(ref)?.[1] ?? Number.NaN);
      if (Number.isNaN(number)) return undefined;
      return this.#pulls.get(`${event.repo}#${number}`) ?? { number, branch: '', title: '', author: '' };
    }
    return undefined;
  }
}

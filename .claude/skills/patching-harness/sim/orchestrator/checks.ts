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
 * How long each stubbed job takes on GitHub's runners, by its check's name without a matrix's values, in either
 * repository; any other a minute. The factory's are read from the GitHub worker's logs of the harness's runs, which say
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

/** A stubbed job, as its time is read: its check's name, and the jobs it needs, as its `needs` context has them. */
export interface Timed {
  name: string;
  needs?: Record<string, { result: string; outputs: Record<string, string> }>;
}

/** How long a stubbed job takes, by its check's name, a matrix's values left out, and for the images' job its kind. */
export function checkMs(job: Timed | string): number {
  const { name, needs } = typeof job === 'string' ? { name: job, needs: undefined } : job;
  // `image builds` builds only for a change of code: a deploy or manifests reads its pins (check.yml's `BUILD`).
  if (name === 'image builds' && ['deploy', 'manifests'].includes(needs?.kind?.outputs.kind ?? ''))
    return IMAGE_CHECK_MS;
  return CHECK_MS[name] ?? CHECK_MS[name.replace(/ \(.*\)$/, '')] ?? MINUTE;
}

/** The merge queue's branch, which names the pull request it tests. */
const QUEUE_BRANCH = /^(?:refs\/heads\/)?gh-readonly-queue\/[^/]+\/pr-(\d+)-[0-9a-f]{7,40}$/;

export class Checks {
  readonly #rules: CheckRule[] = [];
  /** What each pull request was last seen as, by `<repo>#<number>`, for a merge group that names only its number. */
  readonly #pulls = new Map<string, PullFacts>();
  /** How many times each check has run for a pull request, by `<repo>#<number> <check>`, and in its queue. */
  readonly #runs = new Map<string, number>();
  readonly #queued = new Map<string, number>();
  /** Every verdict given, in order. */
  readonly given: Given[] = [];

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

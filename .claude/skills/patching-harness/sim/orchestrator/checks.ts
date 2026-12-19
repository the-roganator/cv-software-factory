/**
 * The required checks that are neither the scan's nor the gate's: lint, types and tests, the image builds, the cluster
 * made from the change, and the app's gates. Running them for real takes most of an hour of CI and proves nothing about
 * patching, so the runner leaves their workflows alone (`stubbedWorkflows`) and this posts each check's verdict, as
 * GitHub Actions does: queued at once on the event, and completed a virtual while later, with the workflow's run
 * recorded around them so that what waits for that run to finish (the app's review gate starts on `gates` finishing)
 * starts as it does on GitHub.
 *
 * A verdict is a scenario's: green unless it says otherwise, for a repository, a check, and the pull requests it
 * matches. `red-once` is red the first time the check runs for a pull request, at whatever head and wherever it runs,
 * and green every time after: the GitHub worker runs a pull request's checks again by writing its head again
 * (`Checks-run: N`), a new head that GitHub runs every check on, so "once" counts by the pull request, not the head.
 * `red-always` never passes. `red-first-in-queue` passes on the pull request and fails the first time the merge queue
 * tests it, and passes in the queue after.
 */
import type { GitHubEvent } from '../ports.ts';
import type { EventLoop } from './loop.ts';
import type { OrchestratorGitHub } from './needs.ts';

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

/** A workflow the runner leaves to this module, and the required checks it posts. */
export interface StubbedWorkflow {
  side: 'factory' | 'app';
  /** Its file, `.github/workflows/<name>.yml`. */
  path: string;
  /** Its `name:`, which its runs carry, and `workflow_run` names. */
  name: string;
  /** The events it runs on, as its `on:` says. */
  on: ('pull_request' | 'merge_group')[];
  /** Each required check it posts, and how long its job takes. */
  checks: { name: string; ms: number }[];
}

const MINUTE = 60_000;

/**
 * The stubbed workflows, with the checks the repositories' rulesets require of each (`scripts/github-settings.ts`,
 * `REPOSITORIES`). `pull request / title` and the app's `pull request` workflow, which start the review gate, are the
 * runner's to run for real: they are seconds of bash.
 */
export const STUBBED: StubbedWorkflow[] = [
  {
    side: 'factory',
    path: '.github/workflows/check.yml',
    name: 'check',
    on: ['pull_request', 'merge_group'],
    checks: [
      { name: 'lint, types, tests', ms: 9 * MINUTE },
      { name: 'browser tests', ms: 12 * MINUTE },
      { name: 'image builds', ms: 8 * MINUTE },
      { name: 'lockfile scan', ms: 3 * MINUTE },
    ],
  },
  {
    side: 'factory',
    path: '.github/workflows/platform.yml',
    name: 'platform',
    on: ['pull_request', 'merge_group'],
    checks: [{ name: 'cluster from the change', ms: 15 * MINUTE }],
  },
  {
    side: 'app',
    path: '.github/workflows/check.yml',
    name: 'check',
    on: ['pull_request', 'merge_group'],
    checks: [
      { name: 'lint, types, tests', ms: 6 * MINUTE },
      { name: 'image builds', ms: 7 * MINUTE },
    ],
  },
  {
    side: 'app',
    path: '.github/workflows/gates.yml',
    name: 'gates',
    on: ['pull_request', 'merge_group'],
    checks: [
      { name: 'gates / journeys', ms: 11 * MINUTE },
      { name: 'gates / test integrity', ms: 4 * MINUTE },
      { name: 'gates / dependency review', ms: 2 * MINUTE },
      { name: 'gates / image scan', ms: 6 * MINUTE },
      { name: 'gates / lockfile scan', ms: 3 * MINUTE },
    ],
  },
];

/** The workflow files the runner leaves alone in a repository: this module posts their checks. */
export function stubbedWorkflows(side: 'factory' | 'app'): string[] {
  return STUBBED.filter((w) => w.side === side).map((w) => w.path);
}

/** One check posted, as this module concluded it. */
export interface Posted {
  repo: string;
  sha: string;
  check: string;
  event: 'pull_request' | 'merge_group';
  pull?: number | undefined;
  conclusion: 'success' | 'failure';
  at: number;
}

export interface ChecksOptions {
  github: Pick<OrchestratorGitHub, 'onEvent' | 'setCheck' | 'createRun' | 'startRun' | 'completeRun'>;
  loop: EventLoop;
  repos: { factory: string; app: string };
}

/** The merge queue's branch, which names the pull request it tests. */
const QUEUE_BRANCH = /^(?:refs\/heads\/)?gh-readonly-queue\/[^/]+\/pr-(\d+)-[0-9a-f]{7,40}$/;

export class Checks {
  readonly #options: ChecksOptions;
  readonly #rules: CheckRule[] = [];
  /** What each pull request was last seen as, by `<repo>#<number>`, for a merge group that names only its number. */
  readonly #pulls = new Map<string, PullFacts>();
  /** How many times each check has run for a pull request, by `<repo>#<number> <check>`, and in its queue. */
  readonly #runs = new Map<string, number>();
  readonly #queued = new Map<string, number>();
  /** Every check concluded, in order. */
  readonly posted: Posted[] = [];

  constructor(options: ChecksOptions) {
    this.#options = options;
  }

  /** Listens for the events the stubbed workflows run on; returns what stops it. */
  start(): () => void {
    return this.#options.github.onEvent((event) => this.#onEvent(event));
  }

  /** A scenario's verdict; a later rule that matches wins over an earlier. */
  set(rule: CheckRule): void {
    this.#rules.push(rule);
  }

  /** Every check green again. */
  clear(): void {
    this.#rules.length = 0;
  }

  #side(repo: string): 'factory' | 'app' | undefined {
    return repo === this.#options.repos.factory ? 'factory' : repo === this.#options.repos.app ? 'app' : undefined;
  }

  #onEvent(event: GitHubEvent): void {
    const side = this.#side(event.repo);
    if (!side) return;
    // biome-ignore lint/suspicious/noExplicitAny: GitHub's payloads, as the fake gives them, read where each says
    const p = event.payload as Record<string, any>;
    if (event.name === 'pull_request') {
      if (!['opened', 'synchronize', 'reopened'].includes(String(p.action))) return;
      const pr = p.pull_request ?? {};
      const pull: PullFacts = {
        number: Number(pr.number ?? p.number),
        branch: String(pr.head?.ref ?? ''),
        title: String(pr.title ?? ''),
        author: String(pr.user?.login ?? ''),
      };
      this.#pulls.set(`${event.repo}#${pull.number}`, pull);
      this.#run(event.repo, side, 'pull_request', String(pr.head?.sha ?? ''), pull.branch, pull, pull.author);
    } else if (event.name === 'merge_group') {
      if (p.action !== 'checks_requested') return;
      const group = p.merge_group ?? {};
      const ref = String(group.head_ref ?? '');
      const number = Number(QUEUE_BRANCH.exec(ref)?.[1] ?? Number.NaN);
      const pull =
        this.#pulls.get(`${event.repo}#${number}`) ??
        (Number.isNaN(number) ? undefined : { number, branch: '', title: '', author: '' });
      const actor = String(p.sender?.login ?? 'github-merge-queue[bot]');
      this.#run(
        event.repo,
        side,
        'merge_group',
        String(group.head_sha ?? ''),
        ref.replace(/^refs\/heads\//, ''),
        pull,
        actor,
      );
    }
  }

  #run(
    repo: string,
    side: 'factory' | 'app',
    event: 'pull_request' | 'merge_group',
    sha: string,
    branch: string,
    pull: PullFacts | undefined,
    actor: string,
  ): void {
    if (!sha) return;
    const { github, loop } = this.#options;
    for (const workflow of STUBBED.filter((w) => w.side === side && w.on.includes(event))) {
      const run = github.createRun(repo, {
        workflowPath: workflow.path,
        name: workflow.name,
        event,
        headSha: sha,
        headBranch: branch,
        actor,
      });
      github.startRun(run.id);
      const conclusions: ('success' | 'failure')[] = [];
      for (const check of workflow.checks) {
        github.setCheck(repo, sha, { name: check.name, app: 'github-actions', status: 'in_progress' });
        const conclusion = this.#verdictNow(repo, check.name, event, pull);
        conclusions.push(conclusion);
        loop.after(check.ms, `${check.name} on ${repo} ${sha.slice(0, 7)}`, () => {
          github.setCheck(repo, sha, {
            name: check.name,
            app: 'github-actions',
            status: 'completed',
            conclusion,
            title: conclusion === 'success' ? 'passed' : 'failed, as the scenario set',
          });
          this.posted.push({
            repo,
            sha,
            check: check.name,
            event,
            pull: pull?.number,
            conclusion,
            at: loop.clock.now(),
          });
        });
      }
      const longest = Math.max(...workflow.checks.map((c) => c.ms));
      loop.after(longest, `${workflow.name} run on ${repo} ${sha.slice(0, 7)} ends`, () =>
        github.completeRun(run.id, conclusions.every((c) => c === 'success') ? 'success' : 'failure'),
      );
    }
  }

  /** The check's conclusion for this run, counted as it starts: what the scenario set, and how often it has run. */
  #verdictNow(
    repo: string,
    check: string,
    event: 'pull_request' | 'merge_group',
    pull: PullFacts | undefined,
  ): 'success' | 'failure' {
    const rule = [...this.#rules]
      .reverse()
      .find((r) => r.repo === repo && (!r.check || r.check === check) && (!r.when || (pull && r.when(pull))));
    const key = `${repo}#${pull?.number ?? '?'} ${check}`;
    const runs = this.#runs.get(key) ?? 0;
    this.#runs.set(key, runs + 1);
    const queued = this.#queued.get(key) ?? 0;
    if (event === 'merge_group') this.#queued.set(key, queued + 1);
    switch (rule?.verdict ?? 'green') {
      case 'green':
        return 'success';
      case 'red-always':
        return 'failure';
      case 'red-once':
        return runs === 0 ? 'failure' : 'success';
      case 'red-first-in-queue':
        return event === 'merge_group' && queued === 0 ? 'failure' : 'success';
    }
  }
}

/**
 * The jobs whose work is outside the simulation, each with why: they are not run, and each takes the conclusion (and
 * any outputs) the orchestrator gives it, so the checks they post, and the runs that wait on them, still happen. Every
 * other job runs for real, its steps by bash and its actions natively; one this list does not name and the runner
 * cannot run fails loudly, naming what it lacks.
 *
 * A job is named by its workflow file's name and its id, in either repository: the factory's own and the ones the
 * app's repository calls at a pinned commit, and the app's own. A stubbed job's `if:` is still judged, so a job its
 * workflow skips is skipped here too.
 */
import type { GitHubEvent } from '../ports.ts';

export interface StubRule {
  /** The workflow file's name, `check.yml`. */
  workflow: string;
  /** The jobs' ids, or every job of the file. */
  jobs: string[] | '*';
  reason: string;
}

export const STUBBED: StubRule[] = [
  {
    workflow: 'check.yml',
    jobs: ['static', 'tests', 'check', 'console-browser', 'senses-browser', 'zap', 'browser', 'image'],
    reason:
      "the code's own checks (lint, types, tests, the browser tests, ZAP, the images' builds), which judge the code and not its pins: the orchestrator gives each the verdict a scenario sets, and a release's or a deploy's `lint, types, tests` stands on its base's run in the merge queue, as its script does (`../orchestrator/checks.ts`, `standsOnBase`). The lockfile scan, which judges a lockfile's move, runs, and so does `kind`, which says which of these a change skips, as on GitHub",
  },
  {
    workflow: 'app-gates.yml',
    jobs: ['journeys', 'test-integrity', 'tests-changed', 'tests-first', 'dependency-review', 'image-scan'],
    reason:
      "the app's gates that judge its code (journeys in a browser, test integrity's agent, the tests' order, GitHub's dependency review, the image's build and scan): the orchestrator gives each the verdict a scenario sets. The lockfile scan runs",
  },
  {
    workflow: 'platform.yml',
    jobs: ['platform'],
    reason:
      'a cluster made from the change, which is k3s and Argo CD: the harness proves it, never the simulation. `which` runs, and says when a change makes none, as on GitHub',
  },
  {
    workflow: 'build.yml',
    jobs: '*',
    reason:
      "the images' builds, pushes, SBOMs and signatures: the orchestrator's build of our images stands for them, the digests it gives the registries' fakes",
  },
  {
    workflow: 'vulnerabilities.yml',
    jobs: ['graph', 'graph-proof'],
    reason:
      "the dependency graph, Syft's image run over each lockfile and the snapshot sent to GitHub's dependency submission API, which no move or verdict reads",
  },
  {
    workflow: 'caches.yml',
    jobs: '*',
    reason: "copies of images and the toolchain into GHCR and Actions' cache, which save time and decide nothing",
  },
  { workflow: 'codeql.yml', jobs: '*', reason: "CodeQL's analysis of the code, which judges no pin" },
  {
    workflow: 'scorecard.yml',
    jobs: '*',
    reason: "OpenSSF Scorecard's analysis of the repository, which judges no pin",
  },
  {
    workflow: 'drift-check.yml',
    jobs: '*',
    reason: "the real repositories' settings read against the declared ones, which only the real GitHub has",
  },
  {
    workflow: 'copilot-held-runs.yml',
    jobs: '*',
    reason: "deleting the runs GitHub holds for Copilot's reviews, which the simulated GitHub never holds",
  },
];

/** The rule that stubs a job, if one does. */
export function stubRule(workflowFile: string, jobId: string, rules: StubRule[] = STUBBED): StubRule | undefined {
  const name = workflowFile.split('/').pop() ?? workflowFile;
  return rules.find((rule) => rule.workflow === name && (rule.jobs === '*' || rule.jobs.includes(jobId)));
}

/** A stubbed job, as the orchestrator is asked for its conclusion. */
export interface StubbedJob {
  /** The repository the run is in. */
  repo: string;
  /** The workflow file the job is written in, and the repository and commit it was read at. */
  workflow: string;
  workflowRepository: string;
  workflowSha: string;
  job: string;
  /** Its check run's name: `caller / job` for a called workflow's, with a matrix's values where GitHub adds them. */
  name: string;
  event: GitHubEvent;
  /** The commit its check is posted on, and `GITHUB_SHA` and `GITHUB_REF`. */
  headSha: string;
  sha: string;
  ref: string;
  matrix: Record<string, unknown> | undefined;
  /** The jobs it needs, as its `needs` context has them: each one's result and outputs. */
  needs: Record<string, { result: string; outputs: Record<string, string> }>;
  reason: string;
}

export interface StubVerdict {
  conclusion: 'success' | 'failure' | 'cancelled' | 'skipped';
  outputs?: Record<string, string>;
  /** What its log says; the reason when not given. */
  log?: string;
}

/** The orchestrator's conclusion for each stubbed job. With none given, every stubbed job succeeds. */
export type Stubs = (job: StubbedJob) => StubVerdict | Promise<StubVerdict>;

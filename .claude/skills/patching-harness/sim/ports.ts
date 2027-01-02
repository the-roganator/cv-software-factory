import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The contract between the simulation's parts (README.md, "The contract between the parts"): what each offers the
 * others. A part changes one of these only in step with every part that uses it.
 */

/** A fake that answers HTTP for one host, as that host answers: the request as it was sent, the answer as it comes. */
export type HostHandler = (request: Request) => Promise<Response>;

/** The simulation's one clock, moved by the event loop alone. Every fake reads the time here, never `Date.now()`. */
export interface SimClock {
  now(): number;
}

/**
 * How a client that cannot add a header (pnpm, Helm) reaches the gateway: `/_sim/<token>/<host>/<path>`, which the
 * gateway answers as `https://<host>/<path>`. Every other client sends its own URL in `x-sim-url` and the token in
 * `x-sim-token`.
 */
export const GATEWAY_PREFIX = '/_sim';
export const URL_HEADER = 'x-sim-url';
export const TOKEN_HEADER = 'x-sim-token';
/** What the gateway answers for a host no fake stands for: never a status a real host gives. */
export const REFUSED_STATUS = 599;

/**
 * The name of what a handler throws for a host that gives no answer at all (the world's `NoAnswer`): no part answers
 * for it, the fake GitHub that hands a request on included, so the gateway drops the connection and the in-process
 * router fails as `fetch` fails on a dropped one. Any other throw is a fault in the fake, and a 500 that names it.
 */
export const NO_ANSWER = 'NoAnswer';
/** Whether a handler threw for a host that gives no answer (`NO_ANSWER`). */
export const isNoAnswer = (thrown: unknown): boolean => thrown instanceof Error && thrown.name === NO_ANSWER;

/** The environment the simulation gives every process it starts, beside the job's own. */
export const ENV = {
  /** The gateway's base URL, `http://127.0.0.1:<port>`. */
  gateway: 'SIM_GATEWAY',
  /** The run's token, which the gateway asks of every request. */
  token: 'SIM_TOKEN',
  /** The virtual time less the real time when the process starts, in milliseconds. */
  clockOffset: 'SIM_CLOCK_OFFSET_MS',
  /**
   * Where Node keeps the code it compiled, for the next process that loads the same file (`module.enableCompileCache`):
   * a speed alone, as Node checks each entry against the file's own bytes.
   */
  compileCache: 'SIM_COMPILE_CACHE',
  /** The job's own folder, which stands for the runner's machine to the shims of a sandbox (runner/systemd-run.ts). */
  job: 'SIM_JOB',
  /** The job's folder that stands for `/opt/factory-tools`, where scripts/locked-tools.sh puts a job's tools. */
  factoryTools: 'SIM_FACTORY_TOOLS',
  /** What a sandbox puts back in its command's environment: the preload, the refusing proxy, and git's repositories. */
  preload: 'SIM_PRELOAD',
  proxy: 'SIM_PROXY',
  gitRoot: 'SIM_GIT_ROOT',
} as const;

/**
 * The folder of Node's compile cache every process the simulation starts shares (`ENV.compileCache`), across runs: the
 * product's modules are loaded again by every step, and by every run.
 */
export const COMPILE_CACHE = join(tmpdir(), 'sim-compile-cache');

/** GitHub's webhook events, as Actions hands one to a workflow in `GITHUB_EVENT_PATH`. */
export interface GitHubEvent {
  name:
    | 'push'
    | 'pull_request'
    | 'pull_request_review'
    | 'merge_group'
    | 'workflow_run'
    | 'workflow_dispatch'
    | 'schedule'
    | 'issue_comment';
  /** `owner/name`. */
  repo: string;
  payload: Record<string, unknown>;
}

/**
 * Whether a commit's message keeps a push's workflows from starting, as GitHub reads it of a push's head commit
 * ("Skipping workflow runs"): any of its five words. The runner starts no `push` workflow for it, and the build of our
 * images, `build.yml`'s, makes none: the revert of a merged move (`acts.ts`'s `revertOnMain`) says `[skip ci]`, so it
 * is scanned only when the campaign asks.
 */
export const skipsWorkflows = (message: string): boolean =>
  /\[(skip ci|ci skip|no ci|skip actions|actions skip)\]/i.test(message);

export type Permission = 'read' | 'write' | 'none';

export interface RunRecord {
  id: number;
  runNumber: number;
  attempt: number;
}

export interface ArtifactFile {
  /** The file's path inside the artifact. */
  path: string;
  bytes: Uint8Array;
}

/** What the fake GitHub offers the runner: the parts of GitHub Actions that are GitHub's and not the runner's. */
export interface RunnerGitHub {
  /** The bare repository on disk, `<run>/git/<owner>/<name>.git`. */
  gitDir(repo: string): string;
  /** Every event, as it happens, in order. Returns what stops listening. */
  onEvent(listener: (event: GitHubEvent) => void): () => void;
  /** A job's `GITHUB_TOKEN`, with the permissions its workflow and job name, good for the run alone. */
  jobToken(repo: string, permissions: Record<string, Permission>, runId: number): string;
  /** A run of a workflow, queued, as GitHub lists it (`/actions/runs`). */
  createRun(
    repo: string,
    run: {
      workflowPath: string;
      name: string;
      event: GitHubEvent['name'];
      headSha: string;
      headBranch: string;
      actor: string;
    },
  ): RunRecord;
  startRun(runId: number): void;
  createJob(runId: number, name: string): { id: number };
  completeJob(
    jobId: number,
    conclusion: 'success' | 'failure' | 'cancelled' | 'skipped',
    steps: { name: string; conclusion: string }[],
    log: string,
  ): void;
  /** Ends the run, and says so as `workflow_run` completed. */
  completeRun(runId: number, conclusion: 'success' | 'failure' | 'cancelled'): void;
  /** Each annotation a run's steps wrote (`::error::`, `::warning::`), as the check run's annotations hold them. */
  annotate(runId: number, annotations: { level: 'failure' | 'warning' | 'notice'; message: string }[]): void;
  uploadArtifact(runId: number, name: string, files: ArtifactFile[]): void;
  /** An artifact of a run, by name; undefined when the run kept none of that name. */
  artifact(repo: string, runId: number, name: string): ArtifactFile[] | undefined;
  /**
   * As `github/codeql-action/upload-sarif` sends a SARIF file: an analysis for each run, and the alerts they open and
   * fix. Gives the upload's id, which its analyses are listed by.
   */
  uploadSarif(repo: string, upload: { commitSha: string; ref: string; sarif: unknown; category?: string }): string;
  /** A check run on a commit, posted as the App named (`github-actions` for a job's own). */
  setCheck(
    repo: string,
    sha: string,
    check: {
      name: string;
      app: string;
      status: 'queued' | 'in_progress' | 'completed';
      conclusion?: 'success' | 'failure' | 'neutral' | 'cancelled' | 'skipped' | 'action_required';
      title?: string;
      summary?: string;
    },
  ): void;
  /** The repository's secrets, and an environment's where the job names one: an environment's win. */
  secrets(repo: string, environment?: string): Record<string, string>;
  /** The repository's variables (`vars.`). */
  variables(repo: string): Record<string, string>;
}

/** What the world offers the runner and the orchestrator. */
export interface WorldPort {
  /** A fake for each host the scan, the pin step and the gate ask, by host. */
  handlers(): Map<string, HostHandler>;
  /** A folder of fake tools, put first on a job's `PATH`. */
  shimDir(): string;
}

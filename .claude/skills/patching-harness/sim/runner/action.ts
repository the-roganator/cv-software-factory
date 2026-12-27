/**
 * What a `uses:` step done natively is given and gives back: the job's folders, its token, the run's GitHub and the
 * fakes' router, and its inputs as `with:` evaluated them; its outputs, or a failure that says why, as the action's own
 * `::error::` would.
 */
import type { RunnerGitHub, SimClock } from '../ports.ts';

export interface ActionContext {
  /** The repository the run is in, `owner/name`, and its default branch. */
  repo: string;
  defaultBranch: string;
  runId: number;
  github: RunnerGitHub;
  clock: SimClock;
  /** `GITHUB_SHA` and `GITHUB_REF` of the run, and a pull request's base branch (`GITHUB_BASE_REF`), or ''. */
  sha: string;
  ref: string;
  baseRef: string;
  /** `GITHUB_WORKSPACE`, `RUNNER_TEMP` and the job's `HOME`. */
  workspace: string;
  temp: string;
  home: string;
  /** The runner's folder for what lasts between runs: Actions' cache. */
  state: string;
  /** The job's `GITHUB_TOKEN`. */
  token: string;
  /** The step's inputs, each a string as `with:` gave it; an input not given is absent. */
  inputs: Record<string, string>;
  /** The job's `PATH`, for an action that looks for a tool on it. */
  path: string;
  /** Puts folders on the `PATH` of the job's later steps, before what it holds, as `core.addPath` does. */
  addPaths(dirs: string[]): void;
  /** The folder holding each bare repository, `owner/name.git`, which `https://github.com/` is rewritten to. */
  gitRoot: string;
  /** The fakes, by host, in this process: never the network. */
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  log(line: string): void;
  warn(message: string): void;
  /** Keeps a value out of the log, as `::add-mask::` does. */
  mask(value: string): void;
}

/** A native action's failure: the job's step fails with this message, as the action's own error. */
export class ActionFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ActionFailed';
  }
}

export interface NativeAction {
  /** Every input the action has; one the step gives that is not here fails the step, naming it. */
  inputs: string[];
  run(context: ActionContext): Promise<Record<string, string>>;
}

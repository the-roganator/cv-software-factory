/**
 * What a deploy watch proposes, and what it keeps of it for the line to read: a pin moved to a newer build, the open
 * pull request that moves it, and how the newest build stands when it is not signed
 * (docs/COMPONENTS/GITHUB-WORKER.md#deploys).
 */
import type { DeployTarget, Pin } from './deploy-targets.ts';

/** What a deploy proposes: the commit, and each image's digest built from it. */
export interface Proposal {
  commit: string;
  /** The commit the pinned images were built from, when their labels say. */
  pinned?: string | undefined;
  digests: { name: string; image: string; digest: string }[];
}

/** A newer build of one of a deploy's pins, which its pull request moves the pin to. */
export interface Move {
  pin: Pin;
  proposal: Proposal;
  /** The pin file on main's head, which the move changes. */
  pinFile: string;
}

/** A deploy of one pin file's open pull request, as its watch last saw or made it. */
export interface DeployProposal {
  number: number;
  /** The commit it runs, and the one pinned on main now, when the pinned images' labels say. */
  commit: string;
  pinned: string | null;
  digests: { name: string; image: string; digest: string }[];
}

/** The build workflow's job on a commit that did not succeed, by its run's and its own ids, as its check run gives them. */
export interface FailedJob {
  run: number;
  id: number;
  name: string;
}

/**
 * The newest build main has of a deploy of one pin file, beyond the commit it pins, and whether its pipeline signed
 * it, as the watch last found it: `signing` while a signature may yet come, `signed`, `unsigned` once it has waited
 * `SIGNING_GRACE_MS` with none, or `refused` when it has signatures but none the check accepts as its pipeline's. For a build not signed, the image without its
 * signature and what the check said, and the build's job that failed, once the watch has read the check runs.
 */
export interface DeployBuild {
  commit: string;
  pinned: string | null;
  signature: 'signing' | 'signed' | 'unsigned' | 'refused';
  /** The image the signature is checked on, and its digest: the first without one, or the first of a signed build. */
  image: string;
  digest: string;
  reason?: string;
  job?: FailedJob;
}

/**
 * The open deploy pull request of each deploy of one pin file, by repository and branch, as the watches last saw or
 * made them: what the line reads to say what the app's deploy carries. The watch of a deploy of several pin files,
 * which has no one range of commits, keeps none. It lives as long as the worker; a worker started again knows each one after its watch's
 * first pass that finds the newest build signed. For a minute after Martin merges one, it is still here, until the
 * watch's next pass.
 */
export class DeployProposals {
  readonly #open = new Map<string, DeployProposal>();
  readonly #builds = new Map<string, DeployBuild>();

  set(target: DeployTarget, proposal: DeployProposal | undefined): void {
    const key = `${target.repo} ${target.branch}`;
    if (proposal) this.#open.set(key, proposal);
    else this.#open.delete(key);
  }

  get(repo: string, branch: string): DeployProposal | null {
    return this.#open.get(`${repo} ${branch}`) ?? null;
  }

  /**
   * The newest build of a deploy of one pin file, and whether it is signed (`DeployBuild`), which the line reads to say
   * why a work item no pull request carries yet waits; none when main has no build newer than the pin.
   */
  setBuild(target: DeployTarget, build: DeployBuild | undefined): void {
    const key = `${target.repo} ${target.branch}`;
    if (build) this.#builds.set(key, build);
    else this.#builds.delete(key);
  }

  build(repo: string, branch: string): DeployBuild | null {
    return this.#builds.get(`${repo} ${branch}`) ?? null;
  }
}

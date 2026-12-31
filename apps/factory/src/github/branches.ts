/**
 * The branches the factory owns, and so the only ones the GitHub worker will move, delete or commit to: those under
 * `factory/`, and the deploy branches (docs/COMPONENTS/GITHUB-WORKER.md#its-branches-only). Any other, `main` and
 * Martin's above all, is refused before GitHub is asked. The rulesets guard `main` too, and this does not lean on them.
 */
import { DEPLOYS } from './deploy-targets.ts';
import { PIN_PREFIX } from './pin-branch.ts';

/** Where every branch the line makes starts. */
export const FACTORY_PREFIX = 'factory/';

/**
 * Where every branch a red-team attack makes starts (`attacks.ts`): the factory's own, so the worker may make and
 * delete it, and never merged. A fix's branch starts with its work item's number, so none starts here.
 */
export const RED_TEAM_PREFIX = `${FACTORY_PREFIX}red-team-`;

export const redTeamBranch = (branch: string): boolean => branch.startsWith(RED_TEAM_PREFIX);

export class BranchRefused extends Error {
  override name = 'BranchRefused';
}

export const ownsBranch = (branch: string): boolean =>
  (branch.startsWith(FACTORY_PREFIX) && branch.length > FACTORY_PREFIX.length) ||
  DEPLOYS.some((target) => target.branch === branch);

/** Where the pin watch's branches start (`pins.ts`), and where each of its commits is made before its branch moves. */
export { PIN_PREFIX };
export const PIN_NEXT_PREFIX = `${FACTORY_PREFIX}pin-next/`;

/** Whether a branch is one only `commitPins` writes, or the prefix of one, which no branch of anyone else's may be. */
export const pinBranch = (branch: string): boolean =>
  branch.startsWith(PIN_PREFIX) ||
  branch.startsWith(PIN_NEXT_PREFIX) ||
  `${branch}/` === PIN_PREFIX ||
  `${branch}/` === PIN_NEXT_PREFIX;

/** The release pull request's branch, and where its commit is made before that branch moves (`releases.ts`). */
export const RELEASE_BRANCH = `${FACTORY_PREFIX}release`;
export const RELEASE_NEXT_BRANCH = `${FACTORY_PREFIX}release-next`;

/** Whether a branch is one only the release watch writes, or is under one, as git keeps one ref of a path. */
export const releaseBranch = (branch: string): boolean =>
  [RELEASE_BRANCH, RELEASE_NEXT_BRANCH].some((own) => `${branch}/`.startsWith(`${own}/`));

/**
 * Whether a branch's name is plain: letters, digits, dots, dashes and slashes alone, and no segment empty or starting
 * with a dot, as git refuses. A `.` segment, a tab or a line break is taken out of a URL before it is sent, and GitHub
 * decodes an escape, so `factory/./pin/x` or `factory/%70in/x` would name `factory/pin/x` to GitHub and nothing a
 * guard compares; no such name is acted on.
 */
export const plainBranch = (branch: string): boolean =>
  /^[A-Za-z0-9._/-]+$/.test(branch) && branch.split('/').every((s) => s !== '' && !s.startsWith('.'));

/**
 * The commit each of the worker's own watches last wrote to a branch of its own, by repository and branch: what that
 * watch's queue may add to the merge queue, and nothing else. A branch at any other commit, however it got there, is
 * not the watch's work; the watch puts its own back on its next pass. While the answer to a move of the branch is not
 * known, it holds the commit the branch moves from too. Kept in memory: a worker that starts again knows none, and its queues add nothing until each watch has looked. Each watch then records a head that is already the
 * commit it would write (`own-commit.ts`), and writes its own over any other.
 */
export class WatchedHeads {
  readonly #heads = new Map<string, readonly [string, ...string[]]>();
  /** `or`: the head it may be at instead, while the answer to the move from it is not known. */
  set(repo: string, branch: string, sha: string, or?: string): void {
    this.#heads.set(`${repo} ${branch}`, or === undefined ? [sha] : [sha, or]);
  }
  get(repo: string, branch: string): string | undefined {
    return this.#heads.get(`${repo} ${branch}`)?.[0];
  }
  has(repo: string, branch: string, sha: string): boolean {
    return this.#heads.get(`${repo} ${branch}`)?.includes(sha) ?? false;
  }
  /** Whether any is kept of a branch now seen at `sha`: of two it may have been at, that one alone is kept. */
  seen(repo: string, branch: string, sha: string): boolean {
    if (this.has(repo, branch, sha)) this.set(repo, branch, sha);
    return this.get(repo, branch) !== undefined;
  }
  delete(repo: string, branch: string): void {
    this.#heads.delete(`${repo} ${branch}`);
  }
}

/**
 * Where Dependabot opens its pull requests for GitHub Actions from: the workflows' pins, the commit the factory's own
 * workflows are called at among them. Dependabot's branches are never the factory's to move, delete or commit to; a
 * pull request from one of these is the only one of anyone else's it adds to the merge queue (`guardDependabotPin`).
 */
export const DEPENDABOT_ACTIONS_PREFIX = 'dependabot/github_actions/';

/** Whether a branch is one of Dependabot's for GitHub Actions, by its name: plain, and under that prefix. */
export const dependabotActionsBranch = (branch: string): boolean =>
  plainBranch(branch) &&
  branch.startsWith(DEPENDABOT_ACTIONS_PREFIX) &&
  branch.length > DEPENDABOT_ACTIONS_PREFIX.length;

/**
 * Throws `BranchRefused` unless a pull request of Dependabot's may be added to the merge queue by where it is from
 * and into: from one of its GitHub Actions branches, into `main`. Any other ecosystem's branch (`npm_and_yarn`,
 * `docker`), a group's across ecosystems, or another base is refused: those wait for Martin, or are the scan's moves,
 * which the factory makes itself.
 */
export function guardDependabotPin(branch: string, base: string): void {
  if (!dependabotActionsBranch(branch)) {
    throw new BranchRefused(
      `${branch} is not one of Dependabot's branches under ${DEPENDABOT_ACTIONS_PREFIX}: the factory adds no other pull request of Dependabot's to the merge queue.`,
    );
  }
  if (base !== 'main') {
    throw new BranchRefused(
      `Dependabot's ${branch} is into ${base}, not main: the factory does not add it to the merge queue.`,
    );
  }
}

/** Throws `BranchRefused` for a branch the factory does not own, or one whose name is not plain. */
export function guardBranch(branch: string): void {
  if (!plainBranch(branch)) {
    throw new BranchRefused(`${branch} is not a plain branch name: no segment may be empty or start with a dot.`);
  }
  if (!ownsBranch(branch)) {
    throw new BranchRefused(
      `${branch} is not the factory's: it acts only on branches under ${FACTORY_PREFIX} and its deploy branches.`,
    );
  }
}

/**
 * Throws `BranchRefused` for a branch the factory does not own, or one of the pin watch's, which only `commitPins`
 * writes: what every other action that moves, deletes or commits to a branch asks.
 */
export function guardWritable(branch: string): void {
  guardBranch(branch);
  if (pinBranch(branch)) {
    throw new BranchRefused(
      `${branch} is the pin watch's: only a pin move's own commit, which replaces a version or digest at each pin and nothing else, goes on it.`,
    );
  }
}

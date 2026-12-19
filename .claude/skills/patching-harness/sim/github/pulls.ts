/** Pull requests and issues (being written). */
import type { FakeGitHub } from './github.ts';
import type { Issue, Repository } from './state.ts';
import type { Account } from './tokens.ts';

export class Pulls {
  readonly #gh: FakeGitHub;
  constructor(gh: FakeGitHub) {
    this.#gh = gh;
  }
  label(_repo: Repository, _name: string, _color: string, _description: string | null): void {}
  branchMoved(
    _repo: Repository,
    _branch: string,
    _before: string,
    _after: string,
    _pusher: Account | undefined,
  ): void {}
  /** Open pull requests of the repository whose head is at a commit. */
  openAt(repo: Repository, sha: string): Issue[] {
    void this.#gh;
    return [...repo.issues.values()].filter((i) => i.pull && i.state === 'open' && i.pull.head.sha === sha);
  }
}

/** The merge queue (being written). */
import type { FakeGitHub } from './github.ts';
import type { Repository } from './state.ts';

export class MergeQueue {
  readonly #gh: FakeGitHub;
  constructor(gh: FakeGitHub) {
    this.#gh = gh;
  }
  checksChanged(_repo: Repository, _sha: string): void {
    void this.#gh;
  }
  settleAll(): void {}
}

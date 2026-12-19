/** Code scanning (being written by another hand). */
import type { FakeGitHub } from './github.ts';
import type { Route } from './http.ts';
import type { Repository } from './state.ts';

export class Scanning {
  readonly #gh: FakeGitHub;
  constructor(gh: FakeGitHub) {
    this.#gh = gh;
  }
  routes(): Route[] {
    return [];
  }
  upload(
    _repo: Repository,
    _upload: {
      commitSha: string;
      ref: string;
      sarif: unknown;
      category?: string | undefined;
      analysisKey?: string | undefined;
    },
  ): string {
    void this.#gh;
    return '';
  }
}

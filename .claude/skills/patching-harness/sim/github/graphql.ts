/** GraphQL (being written). */
import type { FakeGitHub } from './github.ts';
import { json } from './http.ts';
import type { Caller } from './tokens.ts';

export class GraphQL {
  readonly #gh: FakeGitHub;
  constructor(gh: FakeGitHub) {
    this.#gh = gh;
  }
  answer(_caller: Caller, _body: unknown): Response {
    void this.#gh;
    return json({ errors: [{ type: 'INVALID', message: 'not yet' }] });
  }
}

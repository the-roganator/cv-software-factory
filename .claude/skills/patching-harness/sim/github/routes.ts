/** The REST routes (being written). */
import type { FakeGitHub } from './github.ts';
import type { Route } from './http.ts';

export function routes(gh: FakeGitHub): Route[] {
  return [...gh.checks.routes()];
}

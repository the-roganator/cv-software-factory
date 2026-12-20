import { afterEach, expect, it } from 'vitest';
import { FACTORY, type World, world } from './fixture.ts';

let w: World | undefined;
afterEach(() => w?.close());

it('seeds the copies and applies the settings', () => {
  w = world();
  const repo = w.gh.repo(FACTORY);
  expect(repo.rulesets.map((r) => r.name)).toEqual(['main', 'branches', 'tag main']);
  expect(w.gh.checks.required(repo).map((c) => c.context)).toContain('review');
});

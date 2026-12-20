/**
 * Tests N8b and N8c end to end in the simulation, opened as Dependabot, which the harness cannot do on the real GitHub:
 * the app's calls of the factory's workflows moved, by the harness's own forge, to a commit not on the factory's main
 * (N8b) and to one behind the commit pinned (N8c). The review gate must hold each for what was forged, and the worker
 * never queue it. Judged by the core, as the harness judges a forgery (TESTS.md, N8).
 */
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { createDatabase, type Database } from '../../../../../packages/store/test/postgres.ts';
import { type CampaignResult, summary } from './campaign.ts';
import { runDependabotForged } from './dependabot-forged.ts';

const ONLY = ['N8b', 'N8c'];
let store: Database;
let result: CampaignResult | undefined;
beforeAll(async () => {
  store = await createDatabase(inject('databaseUrl'), 'sim_app_n8', inject('databaseTemplate'));
});
afterAll(async () => {
  await result?.simulation.stop();
  await store?.end();
});

it('passes tests N8b and N8c: the factory’s workflows moved off its main, and back, as Dependabot', async () => {
  result = await runDependabotForged({
    only: ONLY,
    store,
    say: (line) => process.stderr.write(`[sim ${ONLY.join(',')}] ${line}\n`),
  });
  process.stderr.write(`${summary(result)}\n`);
  expect(result.lines.filter((line) => !/^\S+ +PASS /.test(line))).toEqual([]);
});

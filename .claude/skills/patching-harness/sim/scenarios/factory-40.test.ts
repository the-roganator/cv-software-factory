/**
 * Test 40 end to end in the simulation (`unanswered.ts`): k3d's move, refused by the pin step as `unanswered` while
 * GitHub's API gives the step no answer at all, an issue of the App's for each of its moves, and once the API answers
 * again each issue closed by the App with the pull request that carries k3d. Judged by the core, as `unanswered.sh`
 * judges it, and printed as its line.
 */
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { createDatabase, type Database } from '../../../../../packages/store/test/postgres.ts';
import { summary } from './campaign.ts';
import { runUnanswered, type UnansweredResult } from './unanswered.ts';

let store: Database;
let result: UnansweredResult | undefined;
beforeAll(async () => {
  store = await createDatabase(inject('databaseUrl'), 'sim_factory_40', inject('databaseTemplate'));
});
afterAll(async () => {
  await result?.simulation.stop();
  await store?.end();
});

it(
  'passes test 40: a registry that does not answer the pin step',
  async () => {
    result = await runUnanswered({ store, say: (line) => process.stderr.write(`[sim 40] ${line}\n`) });
    process.stderr.write(`${summary(result)}\n`);
    expect(result.lines.filter((line) => !/^40 +PASS /.test(line))).toEqual([]);
  },
  45 * 60_000,
);

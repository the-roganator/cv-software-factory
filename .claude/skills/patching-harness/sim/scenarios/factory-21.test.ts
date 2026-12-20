/**
 * A move's target that moves on after its pull request opened (TESTS.md 21, on the factory's side) end to end in the
 * simulation (`moved.ts`): Postgres's next release published once test 1's pull request is open, and the same pull
 * request taking it, through the gate, the queue and the deploy, nobody touching it. Its line and test 1's, judged by
 * the core.
 */
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { createDatabase, type Database } from '../../../../../packages/store/test/postgres.ts';
import { summary } from './campaign.ts';
import { type MovedOnResult, runMovedOn } from './moved.ts';

let store: Database;
let result: MovedOnResult | undefined;
beforeAll(async () => {
  store = await createDatabase(inject('databaseUrl'), 'sim_factory_21', inject('databaseTemplate'));
});
afterAll(async () => {
  await result?.simulation.stop();
  await store?.end();
});

it(
  "passes test 21 on the factory's side: a target that moves on under its pull request",
  async () => {
    result = await runMovedOn({ store, say: (line) => process.stderr.write(`[sim 21] ${line}\n`) });
    process.stderr.write(`${summary(result)}\n`);
    expect(result.lines.filter((line) => !/^\S+ +PASS /.test(line))).toEqual([]);
  },
  90 * 60_000,
);

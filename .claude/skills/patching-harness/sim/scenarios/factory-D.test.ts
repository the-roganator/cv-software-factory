/**
 * Batch D in the simulation (TESTS.md 26 and "By autonomy level"; SKILL.md, "The whole pass"): three phases on one
 * reset, on tests 2 and 4's moves, each line confirm.sh's own and each passing as the harness's must.
 */
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { createDatabase, type Database } from '../../../../../packages/store/test/postgres.ts';
import { runBatchD } from './batch-d.ts';
import { type CampaignResult, summary } from './campaign.ts';

let store: Database;
let result: CampaignResult | undefined;
beforeAll(async () => {
  store = await createDatabase(inject('databaseUrl'), 'sim_factory_d', inject('databaseTemplate'));
});
afterAll(async () => {
  await result?.simulation.stop();
  await store?.end();
});

it('passes batch D: the deploy pin merges, and no move is queued while the line is stopped or the level holds it', async () => {
  result = await runBatchD({ store, say: (line) => process.stderr.write(`[sim D] ${line}\n`) });
  process.stderr.write(`${summary(result)}\n`);
  expect(result.lines).toHaveLength(4);
  expect(result.lines.filter((line) => !/^[^:]+: PASS,/.test(line))).toEqual([]);
});

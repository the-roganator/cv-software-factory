/**
 * Tests 33a, 33 and 34, as confirm.sh and `reopened.sh` run them: on the baseline with `staged/app-33/`, 33a's move of
 * `@grpc/grpc-js` by the line, at Guarded, and then, on the copies and the store as that run left them, at Lights-out,
 * the verified ticket's newer target (33) and that second fix put back on `main` (34). Each line must pass, as the
 * harness's must.
 */
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { createDatabase, type Database } from '../../../../../packages/store/test/postgres.ts';
import { runApp } from './app-campaign.ts';
import type { CampaignResult } from './campaign.ts';
import { summary } from './campaign.ts';
import { runReopened } from './reopened.ts';

let store: Database;
let result: CampaignResult | undefined;
beforeAll(async () => {
  store = await createDatabase(inject('databaseUrl'), 'sim_app_33', inject('databaseTemplate'));
});
afterAll(async () => {
  await result?.simulation.stop();
  await store?.end();
});

it(
  'passes 33a, then 33 and 34 on what it left',
  async () => {
    const say = (line: string) => process.stderr.write(`[sim app 33] ${line}\n`);
    result = await runApp({ test: '33a', store, say });
    process.stderr.write(`${summary(result)}\n`);
    const reopened = await runReopened(result.simulation, result.joined, { say });
    const lines = [...result.lines, ...reopened.lines];
    process.stderr.write(`${lines.join('\n')}\n`);
    expect(lines.filter((line) => !/^\S+ +PASS /.test(line))).toEqual([]);
    // Three runs of the line, end to end, one after another: 33a's, 33's and 34's.
  },
  60 * 60_000,
);

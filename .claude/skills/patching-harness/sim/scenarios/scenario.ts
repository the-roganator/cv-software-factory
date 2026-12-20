/**
 * A scenario file's one test: a factory campaign of the tests named, on a store of its own, each test's line passing
 * as the harness's must. Its lines and how long it took are written to the terminal as the run ends, whatever vitest
 * shows of a passing test, and kept with the run (`campaign.ts`'s `RUNS`).
 */
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { createDatabase, type Database } from '../../../../../packages/store/test/postgres.ts';
import { type CampaignOptions, type CampaignResult, runFactory, summary } from './campaign.ts';

export function factoryScenario(
  title: string,
  only: string[],
  options: Omit<CampaignOptions, 'only' | 'store'> = {},
): void {
  let store: Database;
  let result: CampaignResult | undefined;
  beforeAll(async () => {
    store = await createDatabase(
      inject('databaseUrl'),
      `sim_factory_${only.length > 4 ? 'campaign' : only.join('_').toLowerCase()}`,
      inject('databaseTemplate'),
    );
  });
  afterAll(async () => {
    await result?.simulation.stop();
    await store?.end();
  });
  it(
    title,
    async () => {
      result = await runFactory({
        only,
        store,
        say: (line) => process.stderr.write(`[sim ${only.join(',')}] ${line}\n`),
        ...options,
      });
      process.stderr.write(`${summary(result)}\n`);
      expect(result.lines.filter((line) => !/^\S+ +PASS /.test(line))).toEqual([]);
    },
    REAL_LIMIT_MS,
  );
}

/**
 * How long a scenario may take in real time: an hour, four times the campaign's on a quiet Mac, as one run beside
 * others shares the machine with them. Its virtual limit is the run's own.
 */
const REAL_LIMIT_MS = 60 * 60_000;

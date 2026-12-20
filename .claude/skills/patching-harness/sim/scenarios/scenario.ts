/**
 * A scenario file's one test: a factory campaign of the tests named, `stale-issue.sh`'s case, or an app's run
 * (`appScenario`), on a store of its own, each test's line passing as the harness's must. Its lines and how long it
 * took are written to the terminal as the run ends, whatever vitest
 * shows of a passing test, and kept with the run (`campaign.ts`'s `RUNS`).
 */
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { createDatabase, type Database } from '../../../../../packages/store/test/postgres.ts';
import { type AppRunOptions, runApp } from './app-campaign.ts';
import { type CampaignOptions, type CampaignResult, runFactory, summary } from './campaign.ts';
import { runStale, type StaleOptions, type StaleResult } from './stale.ts';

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

/**
 * A scenario file's one test of `stale-issue.sh`'s case: 31 on the shared baseline, where 32's line is NOT RUN, or 32 on
 * its own, where 31's is; the one it runs must pass, and neither may fail.
 */
export function staleScenario(title: string, options: Omit<StaleOptions, 'store'>): void {
  let store: Database;
  let result: StaleResult | undefined;
  const judged = options.own ? '32' : '31';
  beforeAll(async () => {
    store = await createDatabase(inject('databaseUrl'), `sim_stale_${judged}`, inject('databaseTemplate'));
  });
  afterAll(async () => {
    await result?.simulation.stop();
    await store?.end();
  });
  it(
    title,
    async () => {
      result = await runStale({
        store,
        say: (line) => process.stderr.write(`[sim stale ${judged}] ${line}\n`),
        ...options,
      });
      process.stderr.write(`${summary(result)}\n`);
      expect(result.lines.filter((line) => !/^\S+ +(PASS|NOT RUN) /.test(line))).toEqual([]);
      expect(result.lines.filter((line) => line.startsWith(`${judged}  PASS `))).toHaveLength(1);
    },
    REAL_LIMIT_MS,
  );
}

/**
 * A scenario file's one test of the app: an app's run of `test`, with the tests beside it, on a store of its own, each
 * test's line passing as the harness's must, printed and kept as `factoryScenario`'s are.
 */
export function appScenario(title: string, test: string, options: Omit<AppRunOptions, 'test' | 'store'> = {}): void {
  const ids = [test, ...(options.with ?? [])];
  let store: Database;
  let result: CampaignResult | undefined;
  beforeAll(async () => {
    store = await createDatabase(
      inject('databaseUrl'),
      `sim_app_${ids.join('_').toLowerCase()}`,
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
      result = await runApp({
        test,
        store,
        say: (line) => process.stderr.write(`[sim app ${ids.join(',')}] ${line}\n`),
        ...options,
      });
      process.stderr.write(`${summary(result)}\n`);
      expect(result.lines.filter((line) => !/^\S+ +PASS /.test(line))).toEqual([]);
    },
    REAL_LIMIT_MS,
  );
}

/**
 * A scenario file's one test: a factory campaign of the tests named, a case of one test's (31's, 32's), or an app's run
 * (`appScenario`), on a store of its own, each test's line passing as the harness's must. Its lines and how long it
 * took are written to the terminal as the run ends, whatever vitest
 * shows of a passing test, and kept with the run (`campaign.ts`'s `RUNS`).
 */
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { createDatabase, type Database } from '../../../../../packages/store/test/postgres.ts';
import { type AppRunOptions, runApp } from './app-campaign.ts';
import { type CampaignOptions, type CampaignResult, runFactory, summary } from './campaign.ts';
import type { CaseOptions, CaseResult } from './stale.ts';

export function factoryScenario(
  title: string,
  only: string[],
  { after, ...options }: Omit<CampaignOptions, 'only' | 'store'> & { after?: (result: CampaignResult) => void } = {},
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
      after?.(result);
    },
    REAL_LIMIT_MS,
  );
}

/**
 * How long a scenario may take in real time: an hour, four times the campaign's on a quiet Mac, as one run beside
 * others shares the machine with them. Its virtual limit is the run's own.
 */
const REAL_LIMIT_MS = 60 * 60_000;

/** A scenario file's one test of a case of one test's (`stale.ts`'s 31, `held-issue.ts`'s 32): its line must pass. */
export function caseScenario(
  title: string,
  id: string,
  run: (options: CaseOptions) => Promise<CaseResult>,
  options: Omit<CaseOptions, 'store'> = {},
): void {
  let store: Database;
  let result: CaseResult | undefined;
  beforeAll(async () => {
    store = await createDatabase(inject('databaseUrl'), `sim_case_${id}`, inject('databaseTemplate'));
  });
  afterAll(async () => {
    await result?.simulation.stop();
    await store?.end();
  });
  it(
    title,
    async () => {
      result = await run({ store, say: (line) => process.stderr.write(`[sim ${id}] ${line}\n`), ...options });
      process.stderr.write(`${summary(result)}\n`);
      expect(result.lines).toEqual([expect.stringMatching(new RegExp(`^${id}  PASS `))]);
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

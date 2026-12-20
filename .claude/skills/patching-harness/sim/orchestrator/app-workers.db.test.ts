/**
 * The app's workers in the loop, on a store of their own: the sense reading the scan's moves and sending none (the
 * App makes every move), each worker the product's own, and the clock the simulation's.
 *
 * Against a real Postgres, which the unit project does not start: these tests run where the store's global setup
 * provides one (`inject('databaseUrl')`), and are skipped elsewhere.
 */
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import type { Moves, ReadMove } from '../../../../../apps/factory/src/github/scanning.ts';
import type { ReadArgs, ReadName, ReadResult } from '../../../../../apps/factory/src/github/server.ts';
import { FakeGitHub } from '../../../../../apps/factory/test/line/fakes.ts';
import { APP, appMoves, appPulls, FACTORY, factoryMoves } from '../../../../../apps/factory/test/patching/fixtures.ts';
import { startLine } from '../../../../../packages/store/test/line.ts';
import { createDatabase, type Database } from '../../../../../packages/store/test/postgres.ts';
import { type AppProduct, type AppWorkers, loadAppProduct, startAppWorkers } from './app-workers.ts';
import { fakeDate, VirtualClock } from './clock.ts';
import { pino } from './deps.ts';
import { SimSteps } from './line.ts';
import { Logs } from './logs.ts';
import { EventLoop } from './loop.ts';

const url = inject('databaseUrl');
const MINUTE = 60_000;

const zero = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
/** The scan's move of a lockfile's package in the app, the App's: left-pad's fix of a High. */
const LEFT_PAD: ReadMove = {
  index: 1,
  repository: APP,
  name: 'a package in `pnpm-lock.yaml`',
  pins: [{ file: 'pnpm-lock.yaml', line: 0 }],
  from: '',
  to: '',
  major: false,
  clears: { ...zero, HIGH: 1 },
  leaves: zero,
  newToday: 0,
  lane: 'worker',
  lockfile: true,
  withheld: { package: 'left-pad', from: '1.2.3', to: 'version 1.2.4', pins: [{ file: 'pnpm-lock.yaml', line: 812 }] },
  findings: [
    {
      advisory: 'CVE-2026-1001',
      severity: 'HIGH',
      type: 'pnpm',
      package: 'left-pad',
      installed: '1.2.3',
      file: 'pnpm-lock.yaml',
      line: 812,
      fixed: '1.2.4',
      fix: 'version 1.2.4',
      firstSeen: '2026-11-10T04:59:00Z',
    },
  ],
};
/** The GitHub worker's door, as the line and the sense reach it: the line tests' fake, with the sense's reads. */
class Door extends FakeGitHub {
  appMoves: Moves = { ...appMoves(), moves: [LEFT_PAD] };
  override async read<K extends ReadName>(read: K, repo: string, args: ReadArgs[K]): Promise<ReadResult<K>> {
    if (read === 'moves') return (repo === FACTORY ? factoryMoves() : this.appMoves) as never;
    if (read === 'pulls') return (repo === FACTORY ? { repository: FACTORY, pulls: [] } : appPulls()) as never;
    return super.read(read, repo, args);
  }
}

describe.skipIf(!url)("the app's workers in the loop", () => {
  let database: Database;
  let product: AppProduct;
  let restore: () => void;
  let workers: AppWorkers | undefined;

  beforeEach(async () => {
    database = await createDatabase(url, 'sim_app', inject('databaseTemplate'));
    product = await loadAppProduct(APP);
    await startLine(database.admin);
  });
  afterEach(async () => {
    await workers?.stop();
    workers = undefined;
    restore?.();
    await database?.end();
  });

  it('reads the scan’s move and sends it nowhere, the App’s to make, with no cluster and no error', async () => {
    const clock = new VirtualClock(Date.now());
    restore = fakeDate(clock);
    const loop = new EventLoop(clock);
    const logs = new Logs();
    const door = new Door();
    workers = startAppWorkers({
      product,
      loop,
      logs,
      store: database,
      repositories: [FACTORY, APP],
      app: APP,
      door,
      steps: new SimSteps({
        jobName: product.jobs.jobName,
        log: pino({ level: 'silent' }),
      }),
    });
    await loop.advance(2 * 60 * MINUTE);
    // The sense read as it started, and an hour on.
    expect(loop.ran.filter((r) => r.name === 'the dependency sense').length).toBeGreaterThanOrEqual(2);
    expect(logs.errors()).toEqual([]);
    expect(await database.owner`select 1 from inbox`).toHaveLength(0);
  });
});

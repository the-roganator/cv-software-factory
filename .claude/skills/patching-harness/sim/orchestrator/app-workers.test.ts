/**
 * The app's workers in the loop, on a store of their own: an app's move from the scan's moves to the line's pull
 * request in the merge queue, with no model, each worker the product's own, and the clock the simulation's.
 *
 * Against a real Postgres, which the unit project does not start: these tests run where the store's global setup
 * provides one (`inject('databaseUrl')`), and are skipped elsewhere.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import type { Moves, ReadMove } from '../../../../../apps/factory/src/github/scanning.ts';
import type { ReadArgs, ReadName, ReadResult } from '../../../../../apps/factory/src/github/server.ts';
import { FakeGitHub } from '../../../../../apps/factory/test/line/fakes.ts';
import { APP, appMoves, appPulls, FACTORY, factoryMoves } from '../../../../../apps/factory/test/patching/fixtures.ts';
import { type NewEvent, VERSIONS } from '../../../../../packages/events/src/index.ts';
import { startLine } from '../../../../../packages/store/test/line.ts';
import { createDatabase, type Database } from '../../../../../packages/store/test/postgres.ts';
import { DEFAULT_CONTROLS } from '../../../../../policy/line.ts';
import { type AppProduct, type AppWorkers, loadAppProduct, startAppWorkers } from './app-workers.ts';
import { fakeDate, VirtualClock } from './clock.ts';
import { pino } from './deps.ts';
import { SimSteps } from './line.ts';
import { Logs } from './logs.ts';
import { EventLoop } from './loop.ts';

const url = inject('databaseUrl');
const MINUTE = 60_000;

const zero = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
/** The scan's move of a lockfile's package in the app, for the line: left-pad's fix of a High. */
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
  lane: 'line',
  lockfile: true,
  days: 3,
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
const PINS = [
  'diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml',
  '--- a/pnpm-lock.yaml',
  '+++ b/pnpm-lock.yaml',
  '@@ -1,1 +1,1 @@',
  '-  left-pad@1.2.3:',
  '+  left-pad@1.2.4:',
  '',
].join('\n');

/** The GitHub worker's door, as the line and the sense reach it: the line tests' fake, with the sense's reads. */
class Door extends FakeGitHub {
  appMoves: Moves = { ...appMoves(), moves: [LEFT_PAD] };
  override async read<K extends ReadName>(read: K, repo: string, args: ReadArgs[K]): Promise<ReadResult<K>> {
    if (read === 'moves') return (repo === FACTORY ? factoryMoves() : this.appMoves) as never;
    if (read === 'pulls') return (repo === FACTORY ? { repository: FACTORY, pulls: [] } : appPulls()) as never;
    return super.read(read, repo, args);
  }
}

const control = (autonomy: 'supervised' | 'guarded' | 'lights-out'): NewEvent =>
  ({
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    work_item: null,
    type: 'controls.changed',
    version: VERSIONS['controls.changed'],
    actor: 'martin',
    summary: 'The simulation sets the level',
    payload: { ...DEFAULT_CONTROLS, autonomy, change: { control: 'autonomy', before: 'supervised', after: autonomy } },
    artifacts: [],
  }) as NewEvent;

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

  it('takes the scan’s move to a pull request of the line’s in the merge queue, nobody touching it', async () => {
    const { EventWriter, DiskArtifacts } = product.store;
    await new EventWriter(database.admin, {
      kind: 'real',
      artifacts: new DiskArtifacts(mkdtempSync(join(tmpdir(), 'sim-'))),
    }).append([control('lights-out')]);

    const clock = new VirtualClock(Date.now());
    restore = fakeDate(clock);
    const loop = new EventLoop(clock);
    const logs = new Logs();
    const door = new Door();
    const prepared: string[] = [];
    const steps = new SimSteps({
      root: product.root,
      scratch: mkdtempSync(join(tmpdir(), 'sim-steps-')),
      jobName: product.jobs.jobName,
      log: logs.logger('runners'),
      // The prepare pod's pin step, as it prints the pins it wrote.
      run: async (_command, _args, { env }) => {
        prepared.push(JSON.parse(env.RUNNER_STEP ?? '{}').move?.name);
        return { code: 0, stdout: JSON.stringify({ msg: 'the pins', pins: PINS }), stderr: '' };
      },
    });
    workers = startAppWorkers({
      product,
      loop,
      logs,
      store: database,
      repositories: [FACTORY, APP],
      app: APP,
      door,
      steps,
      running: async () => [],
    });

    // The sense sends, triage opens the ticket, and the line plans the move and opens its pull request.
    const opened = await loop.run(() => door.pulls.size > 0, 30 * MINUTE);
    expect(opened.reached, JSON.stringify(logs.errors().map((l) => l.msg))).toBe(true);
    expect(prepared).toEqual(['left-pad']);
    const [ticket] = await database.owner<{ payload: { title: string } }[]>`
      select payload from events where type = 'ticket.opened'`;
    expect(ticket?.payload.title).toMatch(/left-pad/);
    expect(door.acts.map((a) => a.action)).toContain('openPullRequest');

    // Its required check passes on its head, as CI's would: the reviewer and describer answer, and it is queued.
    door.pass(12);
    const queued = await loop.run(() => door.queued.has(12), 30 * MINUTE);
    expect(queued.reached, JSON.stringify(logs.errors().map((l) => l.msg))).toBe(true);
    const types = await database.owner<{ type: string }[]>`select distinct type from events`;
    expect(types.map((t) => t.type)).toEqual(
      expect.arrayContaining(['spec.written', 'review.submitted', 'work-item.summarised']),
    );
    // The pins are the pin step's, as it printed them, and the pull request's title the line's own for the move.
    expect(door.acts.find((a) => a.action === 'applyPatch')?.args.pins).toBe(PINS);
    expect(door.acts.find((a) => a.action === 'openPullRequest')?.args.title).toMatch(/left-pad/);
    // No model was called, and no worker logged an error.
    expect(await database.owner`select 1 from model_calls`).toHaveLength(0);
    expect(logs.errors()).toEqual([]);
    // Each pass ran at the product's own times, on the simulation's clock.
    expect(loop.ran.some((r) => r.name === 'the line')).toBe(true);
    expect(clock.now()).toBeGreaterThan(Date.now() - 1);
  });

  it('reads no pod and watches no release without a cluster, and logs no error for it', async () => {
    const clock = new VirtualClock(Date.now());
    restore = fakeDate(clock);
    const loop = new EventLoop(clock);
    const logs = new Logs();
    const door = new Door();
    door.appMoves = { ...appMoves(), moves: [] };
    workers = startAppWorkers({
      product,
      loop,
      logs,
      store: database,
      repositories: [FACTORY, APP],
      app: APP,
      door,
      steps: new SimSteps({
        root: product.root,
        scratch: tmpdir(),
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

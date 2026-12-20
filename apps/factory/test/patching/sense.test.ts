import { createServer } from 'node:http';
import { type InboxSignal, MOVE_LANES } from '@software-factory/events';
import { publicView } from '@software-factory/events/public';
import { MOST_MOVES, MOST_PINS, MOST_PULLS, MOST_ROWS, PAYLOADS } from '@software-factory/events/schemas';
import { connect, DiskArtifacts, EventWriter } from '@software-factory/store';
import { listenLocal } from '@software-factory/testing';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Database, freshDatabase } from '../../../../packages/store/test/database.ts';
import type { Moves, ReadMove } from '../../src/github/scanning.ts';
import { GitHubWorker, GitHubWorkerError } from '../../src/github/worker-client.ts';
import { inbox } from '../../src/outbox.ts';
import { dayOf, type PatchPull, sameDay } from '../../src/patching/day.ts';
import { runningContainers } from '../../src/patching/running.ts';
import { SETTLED_MS, SETTLING_MS, waitAfter } from '../../src/patching/schedule.ts';
import {
  exitCode,
  MOST_REFUSED,
  nextAfter,
  type Pass,
  PatchingSense,
  refused,
  type Senses,
  settlingWords,
} from '../../src/patching/sense.ts';
import type { Kube } from '../../src/runners/kube.ts';
import { LANES } from '../../src/vulnerabilities/moves.ts';
import {
  APP,
  APP_COUNTS,
  agreeing,
  appMoves,
  appPulls,
  digest,
  FACTORY,
  FACTORY_COUNTS,
  FACTORY_SCANNED,
  factoryMoves,
  factoryPulls,
  pod,
} from './fixtures.ts';

let database: Database;
const logged: { level: number; msg: string; failed?: string[] }[] = [];
const log = pino({ level: 'info' }, { write: (line: string) => void logged.push(JSON.parse(line)) });

beforeEach(async () => {
  database = await freshDatabase('patching');
  logged.length = 0;
});
afterEach(() => database?.end());

const kube = (pods: unknown[]): Kube => ({
  get: async (_, schema) => schema.parse({ items: pods }),
  text: async () => undefined,
  create: async () => {},
  remove: async () => {},
});

/** The worker and the cluster as the recorded answers have them, with whatever a test changes. */
function senses(change: Partial<Senses> = {}, pods: unknown[] = agreeing()): Senses {
  return {
    moves: async (repo) => (repo === FACTORY ? factoryMoves() : appMoves()),
    pulls: async (repo) => (repo === FACTORY ? factoryPulls() : appPulls()),
    running: () => runningContainers(kube(pods)),
    ...change,
  };
}

const READ = '2026-11-11T05:30:00.000Z';
/** No finding at any rating, in the event's words. */
const NONE = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };

const sense = (s: Senses, sql = database.patching, at = READ) =>
  new PatchingSense({
    sql,
    events: new EventWriter(sql, { kind: 'real', artifacts: new DiskArtifacts('/nonexistent') }),
    senses: s,
    repositories: [FACTORY, APP],
    log,
    now: () => new Date(at),
  });

/** `hours` after the day's first read. */
const later = (hours: number) => new Date(Date.parse(READ) + hours * 3_600_000).toISOString();

const days = () =>
  database.owner<{ payload: unknown; public: { payload: unknown }; appended_by: string; summary: string }[]>`
    select payload, public, appended_by, summary from events where type = 'patching.read' order by seq`;

describe('the dependency sense', () => {
  it('appends the day for both repositories as one event, in its shape, as its own role', async () => {
    expect((await sense(senses()).pass()).pass).toBe('appended');
    const [day, ...more] = await days();
    expect(more).toEqual([]);
    expect(day?.appended_by).toBe('factory_patching');
    expect(day?.summary).toBe(
      "The day's moves: 2 in cv-software-factory, 0 in cv-worlds-worst-website; the cluster runs what the list says",
    );
    const payload = PAYLOADS['patching.read'].parse(day?.payload);
    expect(payload.repositories.map((r) => [r.repository, r.moves.length, r.scanned, r.failed])).toEqual([
      [FACTORY, 2, 4, []],
      [APP, 0, 1, []],
    ]);
    // The scan's own counts, copied as the read gives them, its open findings by severity in the event's words.
    const counted = (moves: Moves) => {
      const { open: _, routine: __, ...rest } = moves.file?.totals ?? ({} as NonNullable<Moves['file']>['totals']);
      return { ...rest, open: NONE };
    };
    expect(payload.repositories.map((r) => r.totals)).toEqual([
      { ...counted(factoryMoves()), ...FACTORY_COUNTS },
      { ...counted(appMoves()), ...APP_COUNTS },
    ]);
    expect(payload.repositories[0]?.totals).toMatchObject({ noFix: 412, dueWithinDay: 2, newHighWithoutFix: 5 });
    expect(payload.compared).toBe(true);
    expect(payload.containers).toBe(5);
    expect(payload.rows).toEqual([]);
    expect(payload.repositories[0]?.moves[0]).toEqual({
      name: 'quay.io/example/k8s-sidecar',
      pins: [{ file: 'deploy/base/telemetry/values/grafana.yaml', line: 12 }],
      from: '2.0.0',
      to: `image 2.0.1@${digest(11)}`,
      major: false,
      clears: { critical: 0, high: 1, medium: 1, low: 0, unknown: 0 },
      leaves: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
      deadline: '2026-11-18T04:57:00Z',
      newToday: 0,
      lane: 'worker',
      lockfile: false,
    });
  });

  it('carries each repository’s waiting pins and the pull requests and issues of its moves, and when it read', async () => {
    expect((await sense(senses()).pass()).pass).toBe('appended');
    const [day] = await days();
    const payload = PAYLOADS['patching.read'].parse(day?.payload);
    expect(payload.read).toBe(READ);
    const [factory, app] = payload.repositories;
    expect(factory?.waiting).toEqual([
      {
        name: 'docker.io/example/cache',
        pins: [{ file: 'deploy/base/cache/statefulset.yaml', line: 21 }],
        from: '8.2.1',
        why: 'no-better',
        clears: { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
        leaves: NONE,
        deadline: '2026-11-25T04:57:00Z',
      },
      {
        name: 'docker.io/example/queue',
        pins: [{ file: 'deploy/base/queue/deployment.yaml', line: 9 }],
        from: '7.4.0',
        why: 'content',
        to: `image 7.4.1@${digest(12)}`,
        until: '2026-11-12T04:57:00Z',
        clears: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
        leaves: NONE,
        routine: true,
      },
    ]);
    expect(factory?.pulls).toEqual(factoryPulls().pulls);
    expect(app).toMatchObject({ waiting: [], pulls: [] });
    // The public view keeps the lockfile's package, and what its issue waits for, out.
    expect(JSON.stringify(day?.public.payload)).not.toContain('example-parser');
    expect(JSON.stringify(day?.public.payload)).not.toContain('1211');
  });

  it('appends nothing when only the time it read changes, and the day again once the last is 12 hours old', async () => {
    expect((await sense(senses()).pass()).pass).toBe('appended');
    expect((await sense(senses(), database.patching, later(1)).pass()).pass).toBe('unchanged');
    expect((await sense(senses(), database.patching, later(11.99)).pass()).pass).toBe('unchanged');
    expect((await sense(senses(), database.patching, later(12)).pass()).pass).toBe('appended');
    expect((await sense(senses(), database.patching, later(13)).pass()).pass).toBe('unchanged');
    const reads = (await days()).map((d) => PAYLOADS['patching.read'].parse(d.payload).read);
    expect(reads).toEqual([READ, later(12)]);
  });

  it('appends a new day when a pull request’s state changes, though the scan’s moves do not', async () => {
    await sense(senses()).pass();
    const { repository, pulls } = factoryPulls();
    const passed = pulls.map((p) =>
      p.number === 1224
        ? { ...p, checks: { state: 'passed' as const, try: 1, of: 3, failed: [] }, hold: undefined, queued: true }
        : p,
    );
    const changed = senses({ pulls: async (repo) => (repo === FACTORY ? { repository, pulls: passed } : appPulls()) });
    expect((await sense(changed, database.patching, later(1)).pass()).pass).toBe('appended');
    expect((await sense(changed, database.patching, later(2)).pass()).pass).toBe('unchanged');
    expect(await days()).toHaveLength(2);
  });

  it('appends nothing when the pull requests’ read fails, or answers for another repository', async () => {
    for (const change of [
      { pulls: async () => Promise.reject(new GitHubWorkerError(500, 'failed', 'GitHub answered 502')) },
      { pulls: async (repo: string) => (repo === APP ? factoryPulls() : factoryPulls()) },
    ] satisfies Partial<Senses>[])
      expect(await sense(senses(change)).pass()).toMatchObject({ pass: 'failed' });
    expect(await days()).toEqual([]);
    const said = logged.filter((l) => l.level === 50);
    expect(said[0]?.failed).toEqual([
      `the pull requests of ${FACTORY}: GitHub answered 502`,
      `the pull requests of ${APP}: GitHub answered 502`,
    ]);
    expect(said[1]?.failed).toEqual([`the pull requests of ${APP}: the worker answered for ${FACTORY}`]);
  });

  it("reads again shortly when the worker's door refused only the pull requests' read", async () => {
    const door = Object.assign(new Error('connect ECONNREFUSED 10.43.117.70:8083'), { code: 'ECONNREFUSED' });
    const s = sense(senses({ pulls: async () => Promise.reject(door) }));
    expect(await s.pass()).toEqual({
      pass: 'refused',
      why: [
        `the pull requests of ${FACTORY}: connect ECONNREFUSED 10.43.117.70:8083`,
        `the pull requests of ${APP}: connect ECONNREFUSED 10.43.117.70:8083`,
      ],
    });
    expect(await days()).toEqual([]);
  });

  it('reads again shortly while the worker has not read the pull requests since it started', async () => {
    const unread = Object.assign(new Error('The pin watch has not made a pass yet'), {
      status: 503,
      kind: 'not-read-yet',
    });
    const s = sense(senses({ pulls: async () => Promise.reject(unread) }));
    expect((await s.pass()).pass).toBe('refused');
    expect(await days()).toEqual([]);
    // A worker from before the read was served, still answering while a deploy replaces it.
    const old = Object.assign(new Error('No such read.'), { status: 404, kind: 'not-found' });
    expect((await sense(senses({ pulls: async () => Promise.reject(old) })).pass()).pass).toBe('refused');
  });

  it('keeps a lockfile move’s package out of the public view', async () => {
    await sense(senses()).pass();
    const [before] = await days();
    const moveOf = (payload: unknown) =>
      PAYLOADS['patching.read'].parse(payload).repositories[0]?.moves.find((m) => m.lockfile);
    expect(moveOf(before?.payload)?.package?.name).toBe('example-parser');
    expect(moveOf(before?.public.payload)).not.toHaveProperty('package');
    expect(moveOf(before?.public.payload)?.name).toBe('a package in `pnpm-lock.yaml`');
    // The view of a view is the view.
    const view = { summary: 's', payload: PAYLOADS['patching.read'].parse(before?.payload), artifacts: [] };
    expect(publicView('patching.read', publicView('patching.read', view))).toEqual(publicView('patching.read', view));
  });

  it('appends a new day when only the scan’s counts change', async () => {
    await sense(senses()).pass();
    const moves = factoryMoves();
    const later = { ...moves, file: moves.file && { ...moves.file, totals: { ...moves.file.totals, noFix: 413 } } };
    expect((await sense(senses({ moves: async (repo) => (repo === FACTORY ? later : appMoves()) })).pass()).pass).toBe(
      'appended',
    );
    expect(await days()).toHaveLength(2);
  });

  it('copies every open finding by severity the scan counted', async () => {
    const moves = factoryMoves();
    const open = { CRITICAL: 2, HIGH: 1363, MEDIUM: 3321, LOW: 2727, UNKNOWN: 0 };
    const counted = { ...moves, file: moves.file && { ...moves.file, totals: { ...moves.file.totals, open } } };
    await sense(senses({ moves: async (repo) => (repo === FACTORY ? counted : appMoves()) })).pass();
    const [day] = await days();
    const payload = PAYLOADS['patching.read'].parse(day?.payload);
    expect(payload.repositories[0]?.totals?.open).toEqual({
      critical: 2,
      high: 1363,
      medium: 3321,
      low: 2727,
      unknown: 0,
    });
    expect(payload.repositories[1]?.totals?.open).toEqual(NONE);
  });

  it('appends nothing when nothing changed, a pod made again and a scale included', async () => {
    expect((await sense(senses()).pass()).pass).toBe('appended');
    const remade = [
      ...agreeing().map((p) =>
        p.metadata.name === 'line-7d9f-abcde' ? { ...p, metadata: { ...p.metadata, name: 'line-7d9f-zzzzz' } } : p,
      ),
    ];
    expect((await sense(senses({}, remade)).pass()).pass).toBe('unchanged');
    expect((await sense(senses({}, [...agreeing(), agreeing()[0]])).pass()).pass).toBe('unchanged');
    expect(await days()).toHaveLength(1);
  });

  it('appends a new day when a row comes, and another when it goes', async () => {
    const stray = pod('default', 'try', [
      { name: 'c', image: 'nginx:1.29', imageID: `docker.io/library/nginx@${digest(13)}` },
    ]);
    await sense(senses()).pass();
    await sense(senses({}, [...agreeing(), stray])).pass();
    await sense(senses({}, [...agreeing(), stray])).pass();
    await sense(senses()).pass();
    const rows = (await days()).map((d) => PAYLOADS['patching.read'].parse(d.payload).rows.map((r) => r.row));
    expect(rows).toEqual([[], ['unlisted-image'], []]);
  });

  it('appends nothing from a read that fails, and says which failed', async () => {
    const refused = new GitHubWorkerError(
      403,
      'refused',
      "The factory's App cannot read the scan's moves: it lacks `actions: read`.",
    );
    for (const change of [
      { moves: async () => Promise.reject(refused) },
      { moves: async (repo: string) => (repo === APP ? Promise.reject(new Error('GitHub failed')) : factoryMoves()) },
      { running: async () => Promise.reject(new Error('GET /api/v1/pods answered 403: forbidden')) },
    ] satisfies Partial<Senses>[]) {
      const result = await sense(senses(change)).pass();
      expect(result.pass).toBe('failed');
    }
    expect(await days()).toEqual([]);
    const said = logged.filter((l) => l.level === 50);
    expect(said).toHaveLength(3);
    expect(said[0]?.msg).toBe('patching: 2 of the reads failed, so the day is not appended');
    expect(said[0]?.failed?.[0]).toBe(
      "the moves of the-roganator/cv-software-factory: The factory's App cannot read the scan's moves: it lacks `actions: read`.",
    );
    expect(said[2]?.failed).toEqual(["the cluster's pods: GET /api/v1/pods answered 403: forbidden"]);
  });

  it("is a failed pass when GitHub's own 409 comes from the moves read", async () => {
    const conflict = new GitHubWorkerError(409, 'conflict', 'GitHub answered 409');
    const result = await sense(senses({ moves: async () => Promise.reject(conflict) })).pass();
    expect(result).toEqual({
      pass: 'failed',
      failed: [`the moves of ${FACTORY}: GitHub answered 409`, `the moves of ${APP}: GitHub answered 409`],
    });
    expect(await days()).toEqual([]);
  });

  /** The cluster a commit away from the list: the factory's image at a digest the scan never read of it. */
  const away = () =>
    agreeing().map((p) =>
      p.metadata.name === 'line-7d9f-abcde'
        ? pod('factory', 'line-7d9f-abcde', [
            {
              name: 'line',
              image: `ghcr.io/the-roganator/cv-software-factory/factory@${digest(12)}`,
              imageID: `ghcr.io/the-roganator/cv-software-factory/factory@${digest(12)}`,
            },
          ])
        : p,
    );
  const KEY = `not-running ${FACTORY} ghcr.io/the-roganator/cv-software-factory/factory@${digest(1)}`;
  const minutes = (n: number) => new Date(Date.parse(READ) + n * 60_000).toISOString();
  const storedRows = async () =>
    (await days()).map((d) => PAYLOADS['patching.read'].parse(d.payload).rows.map((r) => r.row));

  /** One sense, as one pod is, read at whatever minute after READ a test says, the cluster as it then is. */
  function running(first = agreeing()) {
    const at = { minute: 0, pods: first, fail: false };
    const s = new PatchingSense({
      sql: database.patching,
      events: new EventWriter(database.patching, { kind: 'real', artifacts: new DiskArtifacts('/nonexistent') }),
      senses: senses({
        running: () =>
          at.fail ? Promise.reject(new Error('the API server is away')) : runningContainers(kube(at.pods)),
      }),
      repositories: [FACTORY, APP],
      log,
      now: () => new Date(minutes(at.minute)),
    });
    const pass = async (minute: number, pods: unknown[] | 'fails') => {
      Object.assign(at, { minute, fail: pods === 'fails' }, pods === 'fails' ? {} : { pods });
      return (await s.pass()).pass;
    };
    return { s, pass };
  }

  it('appends nothing while a pin the cluster does not run yet is new, and one clean day when it goes', async () => {
    const { s, pass } = running();
    expect(await pass(0, agreeing())).toBe('appended');
    expect(await pass(5, away())).toBe('settling');
    const waiting = await s.pass();
    expect(waiting).toEqual({ pass: 'settling', rows: [KEY] });
    expect(waitAfter(nextAfter(waiting).next)).toBe(SETTLING_MS);
    expect(SETTLING_MS).toBe(300_000);
    expect(await pass(10, away())).toBe('settling');
    expect(logged.at(-1)).toMatchObject({
      level: 30,
      msg: 'patching: the cluster does not run a pin yet, so the day is read again in 5 minutes',
      rows: [KEY],
      stood: 5,
      of: 30,
    });
    expect(await pass(15, agreeing())).toBe('unchanged');
    // No day ever held the row, so the line counts nothing and the console shows nothing.
    expect(await storedRows()).toEqual([[]]);
  });

  it('appends the day with the row once it has stood half an hour, and waits no more for a row the last day has', async () => {
    const { pass } = running();
    await pass(0, agreeing());
    for (const minute of [5, 10, 15, 20, 25, 30, 34]) expect(await pass(minute, away())).toBe('settling');
    expect(SETTLED_MS).toBe(30 * 60_000);
    expect(await pass(35, away())).toBe('appended');
    expect(await storedRows()).toEqual([[], ['not-running']]);
    expect(await pass(40, away())).toBe('unchanged');
    // Restarted, as a deploy restarts it: the store's last day has the row, so there is nothing to wait for.
    expect((await sense(senses({}, away())).pass()).pass).toBe('unchanged');
    // And a row that goes is a day at once.
    expect((await sense(senses()).pass()).pass).toBe('appended');
    expect(await storedRows()).toEqual([[], ['not-running'], []]);
  });

  it('holds a row from when it was first read through a pass that fails: neither anew, nor sooner', async () => {
    const { pass } = running();
    await pass(0, agreeing());
    expect(await pass(5, away())).toBe('settling');
    expect(await pass(10, away())).toBe('settling');
    expect(await pass(15, 'fails')).toBe('failed');
    // Not sooner: the failed pass is no reason to append, and the row has stood 25 minutes, not 30.
    expect(await pass(30, away())).toBe('settling');
    // Not anew: half an hour from minute 5, where a count begun again at the failure would wait until minute 45.
    expect(await pass(35, away())).toBe('appended');
    expect(await storedRows()).toEqual([[], ['not-running']]);
  });

  it('holds each row its own half hour: one that comes as another goes does not take the first’s time', async () => {
    const behind = (name: string, container: string, image: string, d: number) => (p: ReturnType<typeof pod>) =>
      p.metadata.name === name
        ? pod(p.metadata.namespace, name, [
            { name: container, image, imageID: `${image.split(/[:@]/)[0]}@${digest(d)}` },
          ])
        : p;
    const b = agreeing().map(behind('postgres-0', 'postgres', 'postgres:17.5', 14));
    const B = `not-running ${FACTORY} postgres:17.6@${digest(4)}`;
    const { s, pass } = running();
    await pass(0, agreeing());
    for (const minute of [5, 10, 15]) expect(await pass(minute, away())).toBe('settling');
    // The first row gone and a second come at minute 20: the second has stood no time at all.
    expect(await pass(20, b)).toBe('settling');
    expect(await s.pass()).toEqual({ pass: 'settling', rows: [B] });
    for (const minute of [35, 45]) expect(await pass(minute, b)).toBe('settling');
    // Half an hour from minute 20, where one count for every row would have appended it at minute 35.
    expect(await pass(50, b)).toBe('appended');
    expect(PAYLOADS['patching.read'].parse((await days()).at(-1)?.payload).rows).toMatchObject([
      { row: 'not-running', item: `postgres:17.6@${digest(4)}` },
    ]);
  });

  it('waits by the store’s last day on a sense restarted at every pass, and no longer than the day is kept', async () => {
    await sense(senses()).pass();
    // Each a new sense, which has read the row for the first time: every one waits, far past half an hour, while the
    // last day is younger than 12 hours.
    for (let i = 1; i <= 12; i++)
      expect((await sense(senses({}, away()), database.patching, minutes(5 * i)).pass()).pass).toBe('settling');
    expect((await sense(senses({}, away()), database.patching, minutes(12 * 60 - 1)).pass()).pass).toBe('settling');
    expect((await sense(senses({}, away()), database.patching, later(12)).pass()).pass).toBe('appended');
    expect(await storedRows()).toEqual([[], ['not-running']]);
  });

  it('appends a first day with the row at once: an empty store has no day to wait by', async () => {
    expect((await sense(senses({}, away())).pass()).pass).toBe('appended');
    expect(await storedRows()).toEqual([['not-running']]);
  });

  it('waits for no other row, and for none beside a change that is not a new pin', async () => {
    const stray = pod('default', 'try', [
      { name: 'c', image: 'nginx:1.29', imageID: `docker.io/library/nginx@${digest(13)}` },
    ]);
    await sense(senses()).pass();
    // A new pin not running holds the whole day, the stray pod's row with it: a day is never made from part.
    expect((await sense(senses({}, [...away(), stray])).pass()).pass).toBe('settling');
    expect((await sense(senses({}, [...agreeing(), stray])).pass()).pass).toBe('appended');
    expect(await storedRows()).toEqual([[], ['unlisted-image']]);
  });

  /** A pod of the factory's image at `d`, as one Argo CD's rollout has or has not yet moved. */
  const factoryPod = (name: string, d: number) =>
    pod('factory', name, [
      {
        name: name.split('-')[0] ?? name,
        image: `ghcr.io/the-roganator/cv-software-factory/factory@${digest(d)}`,
        imageID: `ghcr.io/the-roganator/cv-software-factory/factory@${digest(d)}`,
      },
    ]);
  /** The factory's list with its image at `d`, as the scan of the commit that pins it gives it. */
  const listedAt = (d: number) =>
    FACTORY_SCANNED.map((image, i) =>
      i === 0
        ? {
            ...image,
            item: `ghcr.io/the-roganator/cv-software-factory/factory@${digest(d)}`,
            image: `ghcr.io/the-roganator/cv-software-factory/factory@${digest(d)}`,
            digests: [digest(d)],
          }
        : image,
    );

  it('waits through a deploy that restarts it mid-rollout while the scan is a commit behind, and appends no row', async () => {
    // As on 4 December: a deploy pin moved the factory's image from digest 1 to digest 12. Argo CD rolled the pods,
    // the sense's among them, and the new sense's first pass read them half moved, while the scan of the commit that
    // pins digest 12 had not ended, so its list still had digest 1.
    const others = agreeing().filter((p) => p.metadata.name !== 'line-7d9f-abcde');
    const at = { minute: 0, pods: agreeing(), scanned: FACTORY_SCANNED };
    const make = () =>
      new PatchingSense({
        sql: database.patching,
        events: new EventWriter(database.patching, { kind: 'real', artifacts: new DiskArtifacts('/nonexistent') }),
        senses: senses({
          moves: async (repo) => (repo === FACTORY ? factoryMoves(at.scanned) : appMoves()),
          running: () => runningContainers(kube(at.pods)),
        }),
        repositories: [FACTORY, APP],
        log,
        now: () => new Date(minutes(at.minute)),
      });
    expect((await make().pass()).pass).toBe('appended');

    const restarted = make();
    const pass = async (minute: number, pods: unknown[], scanned = at.scanned) => {
      Object.assign(at, { minute, pods, scanned });
      return restarted.pass();
    };
    // Mid-rollout: one pod moved, one not. The list names the image's repository at digest 1 only, so the moved pod is
    // an image the list does not have: it waits.
    const half = await pass(60, [...others, factoryPod('line-7d9f-abcde', 1), factoryPod('triage-6c-xyz', 12)]);
    expect(half).toMatchObject({ pass: 'settling', rows: [expect.stringMatching(/^unlisted-image factory .*@/)] });
    expect(logged.at(-1)?.msg).toBe(
      "patching: the cluster runs an image the scan's list does not have yet, so the day is read again in 5 minutes",
    );
    // Moved whole, the list still behind: the pin is the one the cluster does not run, a new row of its own.
    const moved = [...others, factoryPod('line-8a1b-abcde', 12), factoryPod('triage-7d-xyz', 12)];
    expect(await pass(65, moved)).toEqual({ pass: 'settling', rows: [KEY] });
    // The scan of the new commit ends: the cluster runs what the list says, and no day ever held a row.
    expect((await pass(70, moved, listedAt(12))).pass).not.toBe('settling');
    expect((await storedRows()).flat()).toEqual([]);
  });

  it('appends an image the list names at other references once it has stood half an hour', async () => {
    // The scan of the new commit could not read the new image, so its list never has it: a row, after the wait.
    const { pass } = running();
    await pass(0, agreeing());
    const both = [...agreeing(), factoryPod('triage-6c-xyz', 12)];
    for (const minute of [5, 10, 20, 34]) expect(await pass(minute, both)).toBe('settling');
    expect(await pass(35, both)).toBe('appended');
    expect(await storedRows()).toEqual([[], ['unlisted-image']]);
  });

  it('says what it waits on in its log, a pin and an image apart', () => {
    const pin = { row: 'not-running', repository: FACTORY, item: 'i', image: 'i', pin: { file: 'f', line: 1 } };
    const image = { row: 'unlisted-image', namespace: 'factory', pod: 'p', container: 'c', image: 'i', digest: 'd' };
    const words = (rows: unknown[]) => settlingWords(rows as Parameters<typeof settlingWords>[0]);
    expect(words([pin])).toBe('does not run a pin yet');
    expect(words([pin, pin])).toBe('does not run 2 pins yet');
    expect(words([image, image])).toBe("runs 2 images the scan's list does not have yet");
    expect(words([pin, image])).toBe("does not run a pin yet, and runs an image the scan's list does not have yet");
  });

  it('says when to read next and what --once exits with, for each pass', () => {
    expect(nextAfter({ pass: 'settling', rows: [] })).toEqual({ next: 'settling' });
    expect(exitCode({ pass: 'settling', rows: [] })).toBe(75);
    const day = { pass: 'appended', day: { repositories: [] } } as unknown as Pass;
    expect(nextAfter({ pass: 'refused', why: [] })).toEqual({ next: 'shortly' });
    expect(nextAfter({ pass: 'failed', failed: [] })).toEqual({ next: 'hour' });
    expect(nextAfter({ pass: 'not-real' })).toEqual({ next: 'hour' });
    expect(nextAfter(day)).toEqual({ next: 'hour' });
    expect(nextAfter({ pass: 'unchanged', day: day.pass === 'appended' ? day.day : (null as never) })).toEqual({
      next: 'hour',
    });
    expect([
      exitCode(day),
      exitCode({ pass: 'not-real' }),
      exitCode({ pass: 'failed', failed: [] }),
      exitCode({ pass: 'refused', why: [] }),
    ]).toEqual([0, 0, 1, 75]);
  });

  it('does not compare the cluster with a list a scan did not write, and says the scan failed', async () => {
    const failed = { ...appMoves([]), run: { ...appMoves().run, conclusion: 'failure' }, file: null };
    await sense(senses({ moves: async (repo) => (repo === FACTORY ? factoryMoves() : failed) })).pass();
    const [day] = await days();
    const payload = PAYLOADS['patching.read'].parse(day?.payload);
    expect(payload.compared).toBe(false);
    expect(payload.rows).toEqual([]);
    expect(payload.repositories[1]).toMatchObject({ judged: null, totals: null, failed: ['other'], scanned: 0 });
  });

  it('says why a scan failed from the scan’s own totals, not from its moves', async () => {
    const moves = factoryMoves();
    const totals = moves.file?.totals as NonNullable<Moves['file']>['totals'];
    // An overdue finding with no fix is in no move; a move with a new Low that also clears an old High is no new High.
    const failed = {
      ...moves,
      run: { ...moves.run, conclusion: 'failure' },
      file: {
        ...(moves.file as NonNullable<Moves['file']>),
        totals: { ...totals, overdue: 1, dueWithinDay: 0, newHighWithFix: 0 },
      },
      moves: moves.moves.map((m, i) => (i === 0 ? { ...m, newToday: 1, clears: { ...m.clears, HIGH: 1 } } : m)),
    };
    await sense(senses({ moves: async (repo) => (repo === FACTORY ? failed : appMoves()) })).pass();
    const payload = PAYLOADS['patching.read'].parse((await days())[0]?.payload);
    expect(payload.repositories[0]?.failed).toEqual(['overdue']);
  });

  it('refuses to read more repositories than a day holds', () => {
    expect(
      () =>
        new PatchingSense({
          sql: database.patching,
          events: new EventWriter(database.patching, { kind: 'real', artifacts: new DiskArtifacts('/nonexistent') }),
          senses: senses(),
          repositories: [FACTORY, APP, 'the-roganator/a-third'],
          log,
        }),
    ).toThrow('one or two repositories');
  });

  it("reads again shortly when the worker's door refused every read that failed, a few times in a row", async () => {
    const door = Object.assign(new Error('connect ECONNREFUSED 10.43.117.70:8083'), { code: 'ECONNREFUSED' });
    // As `fetch` gives it: its own error, the refusal its cause.
    const fetched = new TypeError('fetch failed', { cause: door });
    const s = sense(senses({ moves: async (repo) => Promise.reject(repo === FACTORY ? door : fetched) }));
    const passes: Pass[] = [];
    for (let i = 0; i < MOST_REFUSED; i++) passes.push(await s.pass());
    expect(passes.map((p) => p.pass)).toEqual([...Array(MOST_REFUSED - 1).fill('refused'), 'failed']);
    expect(passes[0]).toEqual({
      pass: 'refused',
      why: [`the moves of ${FACTORY}: connect ECONNREFUSED 10.43.117.70:8083`, `the moves of ${APP}: fetch failed`],
    });
    expect(await days()).toEqual([]);
    expect(logged.filter((l) => l.level === 50).map((l) => l.msg)).toEqual([
      `patching: 2 of the reads failed, refused by the GitHub worker's door ${MOST_REFUSED} times in a row, so the day is not appended`,
    ]);
  });

  it("is a failed pass when a refusal comes beside another failure, or from the cluster's read", async () => {
    const door = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6443'), { code: 'ECONNREFUSED' });
    for (const change of [
      {
        moves: async (repo: string) => Promise.reject(repo === FACTORY ? door : new Error('GitHub failed')),
      },
      { running: async () => Promise.reject(door) },
    ] satisfies Partial<Senses>[])
      expect((await sense(senses(change)).pass()).pass).toBe('failed');
    expect([refused(new Error('reset')), refused(Object.assign(new Error('x'), { code: 'ECONNRESET' }))]).toEqual([
      false,
      false,
    ]);
  });

  it('reads again shortly when the store refused the connection, and fails once the refusals reach the bound', async () => {
    const reserved = createServer();
    const { port } = await listenLocal(reserved);
    await new Promise((resolve) => reserved.close(resolve));
    const nowhere = connect(`postgres://factory_patching:x@127.0.0.1:${port}/factory`, { max: 1, connect_timeout: 1 });
    try {
      const s = sense(senses(), nowhere);
      const first = await s.pass();
      expect(first.pass).toBe('refused');
      expect((first as { why: string[] }).why[0]).toMatch(/^the store: .*ECONNREFUSED/);
      for (let i = 1; i < MOST_REFUSED - 1; i++) expect((await s.pass()).pass).toBe('refused');
      await expect(s.pass()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    } finally {
      await nowhere.end({ timeout: 0 });
    }
  });

  it('starts the count of refused passes anew after any other pass, on the same sense', async () => {
    const door = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    let listening = false;
    const s = sense(
      senses({
        moves: async (repo) => (listening ? (repo === FACTORY ? factoryMoves() : appMoves()) : Promise.reject(door)),
      }),
    );
    for (let i = 0; i < MOST_REFUSED - 1; i++) expect((await s.pass()).pass).toBe('refused');
    listening = true;
    expect((await s.pass()).pass).toBe('appended');
    listening = false;
    for (let i = 0; i < MOST_REFUSED - 1; i++) expect((await s.pass()).pass).toBe('refused');
  });

  it('reads the day from a worker whose door listens after the sense first reads', async () => {
    // The worker as a deploy restarts it: its door refuses until it listens. The refusal is a port the OS gave and took
    // back a moment before, which nothing here listens on again; the door listens on a port the OS gives then.
    const reserved = createServer();
    let { url } = await listenLocal(reserved);
    await new Promise((resolve) => reserved.close(resolve));
    const worker = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const { repo } = JSON.parse(body) as { repo: string };
        const result = req.url?.endsWith('/moves')
          ? repo === FACTORY
            ? factoryMoves()
            : appMoves()
          : req.url?.endsWith('/pulls')
            ? repo === FACTORY
              ? factoryPulls()
              : appPulls()
            : [];
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result }));
      });
    });
    const s = sense(
      senses({
        moves: (repo) => new GitHubWorker(url).read('moves', repo, {}),
        pulls: (repo) => new GitHubWorker(url).read('pulls', repo, {}),
      }),
    );
    try {
      // Listening only once the first pass is over, however long it took, so that pass is always refused.
      const first = await s.pass();
      expect(first.pass).toBe('refused');
      // Taken again within the minute, not the hour a failed pass waits.
      expect(waitAfter(nextAfter(first).next)).toBeLessThanOrEqual(60_000);
      ({ url } = await listenLocal(worker));
      expect((await s.pass()).pass).toBe('appended');
      expect(await days()).toHaveLength(1);
    } finally {
      if (worker.listening) await new Promise((resolve) => worker.close(resolve));
    }
  });

  it('acts on no sample store', async () => {
    await database.operator`insert into store (sample) values (true)`;
    expect((await sense(senses()).pass()).pass).toBe('not-real');
    expect(await days()).toEqual([]);
  });
});

describe("the event's lanes", () => {
  it('are the scan’s, in its order', () => {
    expect([...MOVE_LANES]).toEqual(LANES);
  });
});

describe('the day, made from the reads', () => {
  const read = (moves = factoryMoves()) => [
    { moves, pulls: factoryPulls().pulls },
    { moves: appMoves(), pulls: appPulls().pulls },
  ];
  const at = new Date(READ);
  const withMove = (change: Partial<ReadMove>) => {
    const moves = factoryMoves();
    return { ...moves, moves: [{ ...(moves.moves[0] as ReadMove), ...change }] };
  };

  it('is the same day when only the order of pods made again changes its rows', () => {
    const row = (namespace: string, pod: string, image: string) =>
      ({ row: 'unlisted-image', namespace, pod, container: 'c', image, digest: digest(13) }) as const;
    const before = dayOf(read(), 2, [row('factory', 'a-1', 'nginx:1'), row('factory', 'b-2', 'redis:7')], at);
    const after = dayOf(read(), 2, [row('factory', 'b-2', 'redis:7'), row('factory', 'c-3', 'nginx:1')], at);
    expect(sameDay(after, before)).toBe(true);
    expect(sameDay(dayOf(read(), 2, [row('factory', 'c-3', 'nginx:2')], at), before)).toBe(false);
  });

  it('holds a move pinned in more places than the day keeps, and a lockfile move with no version to move to', () => {
    const pins = Array.from({ length: MOST_PINS + 5 }, (_, i) => ({ file: `.github/workflows/w${i}.yml`, line: 3 }));
    const many = dayOf(read(withMove({ pins })), 0, [], at);
    expect(PAYLOADS['patching.read'].parse(many).repositories[0]?.moves[0]?.pins).toHaveLength(MOST_PINS);
    const moves = factoryMoves();
    const lockfile = moves.moves[1] as ReadMove;
    const none = {
      ...moves,
      moves: [{ ...lockfile, withheld: { ...(lockfile.withheld as NonNullable<ReadMove['withheld']>), to: '' } }],
    };
    expect(PAYLOADS['patching.read'].safeParse(dayOf(read(none), 0, [], at)).success).toBe(true);
  });

  it('holds a routine update, which clears nothing and has no deadline, and a lockfile’s with its package apart', () => {
    const none = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
    const moves = factoryMoves();
    const [image, lockfile] = moves.moves as [ReadMove, ReadMove];
    const { deadline: _, ...undated } = { ...lockfile, clears: none, leaves: none, findings: [] };
    const routine = {
      ...moves,
      moves: [{ ...image, clears: none, leaves: none, deadline: undefined, newToday: 0, findings: [] }, undated],
    };
    const day = dayOf(read(routine), 0, [], at);
    const parsed = PAYLOADS['patching.read'].parse(day).repositories.find((each) => each.repository === FACTORY);
    expect(parsed?.moves.map((move) => [move.clears, move.deadline])).toEqual([
      [{ critical: 0, high: 0, medium: 0, low: 0, unknown: 0 }, undefined],
      [{ critical: 0, high: 0, medium: 0, low: 0, unknown: 0 }, undefined],
    ]);
    expect(parsed?.moves[1]?.package).toEqual({
      name: lockfile.withheld?.package,
      from: lockfile.withheld?.from,
      to: lockfile.withheld?.to,
      pins: lockfile.withheld?.pins,
    });
    // The public view withholds a routine lockfile move's package as it does a finding's.
    const view = publicView('patching.read', {
      summary: 's',
      payload: PAYLOADS['patching.read'].parse(day),
      artifacts: [],
    });
    expect(JSON.stringify(view)).not.toContain(lockfile.withheld?.package);
    // A move that is a fix one day and merely behind the next is another day.
    expect(sameDay(day, dayOf(read(), 0, [], at))).toBe(false);
  });

  it('is the same day whatever copies of a row run: a Deployment scaled appends nothing', () => {
    const row = (pod: string) =>
      ({
        row: 'unlisted-image',
        namespace: 'default',
        pod,
        container: 'c',
        image: 'nginx:1',
        digest: digest(13),
      }) as const;
    const two = dayOf(read(), 2, [row('try-a'), row('try-b')], at);
    const three = dayOf(read(), 3, [row('try-a'), row('try-b'), row('try-c')], at);
    expect(sameDay(three, two)).toBe(true);
  });

  it('never builds a day that fails validation, whatever the reads hold', () => {
    const moves = factoryMoves();
    const lockfile = moves.moves[1] as ReadMove;
    const many = {
      ...moves,
      moves: [
        ...Array.from({ length: MOST_MOVES + 10 }, (_, i) => ({
          ...(moves.moves[0] as ReadMove),
          index: i + 1,
          name: `m${i}`,
        })),
        { ...lockfile, withheld: { ...(lockfile.withheld as NonNullable<ReadMove['withheld']>), from: '', to: '' } },
      ],
    };
    const rows = Array.from({ length: MOST_ROWS + 50 }, (_, i) => ({
      row: 'unlisted-image' as const,
      namespace: 'default',
      pod: `p${i}`,
      container: 'c',
      image: `nginx:1.${i}`,
      digest: digest(13),
    }));
    const day = dayOf(read(many), rows.length, rows, at);
    expect(PAYLOADS['patching.read'].safeParse(day).success).toBe(true);
    expect(day.repositories[0]?.moves).toHaveLength(MOST_MOVES);
    expect(day.rows).toHaveLength(MOST_ROWS);
    const empty = {
      ...moves,
      moves: [{ ...lockfile, withheld: { ...(lockfile.withheld as NonNullable<ReadMove['withheld']>), from: '' } }],
    };
    expect(PAYLOADS['patching.read'].safeParse(dayOf(read(empty), 0, [], at)).success).toBe(true);
  });

  it('holds the open pull requests and those settled in the last 28 days, the open first past its cap', () => {
    const [pin, , merged] = factoryPulls().pulls as [PatchPull, PatchPull, PatchPull];
    const old = { ...merged, number: 900, settled: '2026-10-13T05:29:00Z' };
    const recent = { ...merged, number: 901, settled: '2026-10-14T05:31:00Z' };
    const day = dayOf(
      [
        { moves: factoryMoves(), pulls: [pin, old, recent] },
        { moves: appMoves(), pulls: [] },
      ],
      0,
      [],
      at,
    );
    expect(day.repositories[0]?.pulls.map((p) => p.number)).toEqual([1224, 901]);
    const many = Array.from({ length: MOST_PULLS + 5 }, (_, i) => ({
      ...merged,
      number: 2000 + i,
      settled: new Date(Date.parse('2026-11-01T00:00:00Z') + i * 60_000).toISOString(),
    }));
    const full = dayOf(
      [
        { moves: factoryMoves(), pulls: [...many, pin] },
        { moves: appMoves(), pulls: [] },
      ],
      0,
      [],
      at,
    );
    const kept = full.repositories[0]?.pulls ?? [];
    expect(kept).toHaveLength(MOST_PULLS);
    expect(kept[0]?.number).toBe(1224);
    expect(kept[1]?.number).toBe(2000 + MOST_PULLS + 4);
    expect(PAYLOADS['patching.read'].safeParse(full).success).toBe(true);
  });

  it('says a cancelled or unfinished scan did not fail', () => {
    for (const conclusion of ['cancelled', 'skipped', null]) {
      const moves = factoryMoves();
      const day = dayOf(read({ ...moves, run: { ...moves.run, conclusion } }), 0, [], at);
      expect(day.repositories[0]?.failed, String(conclusion)).toEqual([]);
    }
  });

  it('keeps the same rows past its cap whatever the pods are called', () => {
    const rows = (prefix: string) =>
      Array.from({ length: MOST_ROWS + 40 }, (_, i) => ({
        row: 'unlisted-image' as const,
        namespace: 'default',
        pod: `${prefix}-${String((i * 7919) % (MOST_ROWS + 40)).padStart(5, '0')}`,
        container: 'c',
        image: `nginx:1.${i}`,
        digest: digest(13),
      }));
    const a = dayOf(read(), 0, rows('a'), at);
    const b = dayOf(read(), 0, rows('z'), at);
    expect(sameDay(b, a)).toBe(true);
    expect(a.rows).toHaveLength(MOST_ROWS);
  });
});

describe("the sense's sends to triage", () => {
  const line: ReadMove = {
    index: 1,
    repository: APP,
    name: 'a package in `pnpm-lock.yaml`',
    pins: [{ file: 'pnpm-lock.yaml', line: 0 }],
    from: '',
    to: '',
    major: false,
    clears: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, UNKNOWN: 0 },
    leaves: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 },
    newToday: 1,
    lane: 'line',
    lockfile: true,
    withheld: {
      package: 'left-pad',
      from: '1.2.3',
      to: 'version 1.2.4',
      pins: [{ file: 'pnpm-lock.yaml', line: 812 }],
    },
    findings: [
      {
        advisory: 'CVE-2026-1001',
        severity: 'HIGH',
        type: 'pnpm',
        package: 'left-pad',
        installed: '1.2.3',
        file: 'pnpm-lock.yaml',
        line: 812,
        fix: 'version 1.2.4',
        firstSeen: '2026-11-10T04:59:00Z',
      },
    ],
    days: 3,
  };
  const withLine = senses({
    moves: async (repo) => (repo === FACTORY ? factoryMoves() : { ...appMoves(), moves: [line] }),
  });
  const sending = (sql = database.patching) =>
    new PatchingSense({
      sql,
      events: new EventWriter(sql, { kind: 'real', artifacts: new DiskArtifacts('/nonexistent') }),
      outbox: inbox(sql, 'dependency'),
      senses: withLine,
      repositories: [FACTORY, APP],
      log,
    });
  const signals = () =>
    database.owner<{ sense: string; fingerprint: string }[]>`select sense, fingerprint from inbox order by received_at`;

  it('sends the app’s move for the line as its own role, and a restart sends it again under the same id, kept once', async () => {
    expect((await sending().pass()).pass).toBe('appended');
    expect(await signals()).toEqual([{ sense: 'dependency', fingerprint: 'move npm left-pad' }]);
    // Restarted, as every deploy restarts it: the day is unchanged and the send the same.
    expect((await sending().pass()).pass).toBe('unchanged');
    expect(await signals()).toHaveLength(1);
  });

  it('sends the moves from a pass that waits for a row to settle, and appends nothing', async () => {
    expect((await sending().pass()).pass).toBe('appended');
    await database.owner`delete from inbox`;
    const behind = pod('factory', 'line-7d9f-abcde', [
      {
        name: 'line',
        image: `ghcr.io/the-roganator/cv-software-factory/factory@${digest(12)}`,
        imageID: `ghcr.io/the-roganator/cv-software-factory/factory@${digest(12)}`,
      },
    ]);
    const waiting = new PatchingSense({
      sql: database.patching,
      events: new EventWriter(database.patching, { kind: 'real', artifacts: new DiskArtifacts('/nonexistent') }),
      outbox: inbox(database.patching, 'dependency'),
      senses: { ...withLine, running: () => runningContainers(kube([behind, ...agreeing().slice(1)])) },
      repositories: [FACTORY, APP],
      log,
    });
    expect((await waiting.pass()).pass).toBe('settling');
    expect(await signals()).toEqual([{ sense: 'dependency', fingerprint: 'move npm left-pad' }]);
    expect(await days()).toHaveLength(1);
  });

  it('may send only its own sense’s signals, and read none', async () => {
    const probe: InboxSignal = {
      sense: 'probe',
      check: 'pages load',
      route: '/',
      version: 'v0.9.4',
      symptom: 'server-error',
      observedAt: '2026-11-11T05:30:00Z',
      artifacts: [],
    };
    await expect(inbox(database.patching, 'probe').send(probe)).rejects.toThrow(/row-level security/);
    await expect(database.patching`select 1 from inbox`).rejects.toThrow(/permission denied/);
  });

  it('takes a send the store refused the connection to again shortly, the day appended', async () => {
    const refusing = new PatchingSense({
      sql: database.patching,
      events: new EventWriter(database.patching, { kind: 'real', artifacts: new DiskArtifacts('/nonexistent') }),
      outbox: {
        send: async () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })),
      },
      senses: withLine,
      repositories: [FACTORY, APP],
      log,
    });
    expect(await refusing.pass()).toMatchObject({ pass: 'refused' });
    expect(await days()).toHaveLength(1);
  });

  it('fails the pass, the day appended, when a send is refused, and sends again at the next', async () => {
    const refusing = new PatchingSense({
      sql: database.patching,
      events: new EventWriter(database.patching, { kind: 'real', artifacts: new DiskArtifacts('/nonexistent') }),
      outbox: { send: async () => Promise.reject(new Error('the inbox is closed')) },
      senses: withLine,
      repositories: [FACTORY, APP],
      log,
    });
    const result = await refusing.pass();
    expect(result).toEqual({ pass: 'failed', failed: [`a move of ${APP} to triage: the inbox is closed`] });
    expect(await days()).toHaveLength(1);
    expect((await sending().pass()).pass).toBe('unchanged');
    expect(await signals()).toHaveLength(1);
  });
});

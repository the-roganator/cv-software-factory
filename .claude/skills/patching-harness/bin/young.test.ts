import { describe, expect, it } from 'vitest';
import {
  assess,
  packageVersions,
  type Sources,
  stateOf,
} from '../../../../apps/factory/src/vulnerabilities/deadlines.ts';
import { moves, movesFile, pinsOf } from '../../../../apps/factory/src/vulnerabilities/moves.ts';
import { type Policy, recorded, routine } from '../../../../apps/factory/src/vulnerabilities/routine.ts';
import type { Handoff, ReadTarget } from '../../../../apps/factory/src/vulnerabilities/scan.ts';
import { newKey, open, readKey, type StateRoutine, seal } from '../../../../apps/factory/src/vulnerabilities/state.ts';
import { ROUTINE, WAITS } from '../../../../policy/vulnerabilities.ts';
import {
  type Asked,
  carries,
  chosen,
  type HeldRead,
  heldVerdict,
  holds,
  type NpmAnswer,
  type Pick,
  pickLine,
  pickOf,
  releasesOf,
  unfit,
  watchTook,
  withDevDependency,
} from './young.ts';

/**
 * npm's answers for the three candidates as they were on 15 December 2026, each cut to its last releases and to what
 * the pick reads of one: its publish time, and the proof of its build (each was published by a trusted publisher, with
 * provenance, no dependency and no script run on install).
 */
const PROVEN = {
  dist: { attestations: { provenance: { predicateType: 'https://slsa.dev/provenance/v1' } } },
  _npmUser: { trustedPublisher: { id: 'github' } },
};
const answer = (time: Record<string, string>): NpmAnswer => ({
  'dist-tags': { latest: Object.keys(time).at(-1) },
  time: { created: '2015-01-01T00:00:00.000Z', modified: Object.values(time).at(-1) ?? '', ...time },
  versions: Object.fromEntries(Object.keys(time).map((version) => [version, PROVEN])),
});
const ELECTRON = answer({
  '1.5.501': '2026-12-04T03:04:02.128Z',
  '1.5.502': '2026-12-07T19:03:56.781Z',
  '1.5.503': '2026-12-08T19:03:57.379Z',
  '1.5.504': '2026-12-09T07:04:23.803Z',
  '1.5.505': '2026-12-09T19:03:59.796Z',
  '1.5.506': '2026-12-11T03:03:58.488Z',
  '1.5.507': '2026-12-14T23:04:17.889Z',
});
const CANIUSE = answer({
  '1.0.30001829': '2026-11-28T12:22:45.311Z',
  '1.0.30001830': '2026-12-04T08:43:17.475Z',
  '1.0.30001832': '2026-12-07T16:19:49.070Z',
  '1.0.30001833': '2026-12-12T08:27:59.204Z',
});
const BASELINE = answer({
  '2.11.42': '2026-12-03T16:25:43.497Z',
  '2.11.43': '2026-12-08T03:27:45.731Z',
  '2.11.44': '2026-12-11T07:04:26.330Z',
});
const ANSWERS = [
  { name: 'electron-to-chromium', body: ELECTRON },
  { name: 'caniuse-lite', body: CANIUSE },
  { name: 'baseline-browser-mapping', body: BASELINE },
];
/** An answer as it was at a time: the releases published by then. */
const asOf = (body: NpmAnswer, now: number): NpmAnswer =>
  answer(
    Object.fromEntries(
      Object.entries(body.time).filter(([version, at]) => /^\d/.test(version) && Date.parse(at) <= now),
    ),
  );

const NOW = Date.parse('2026-12-15T00:14:03Z');
const HOUR = 3_600_000;
const asked = (over: Partial<Asked> = {}): Asked => ({
  side: 'held',
  waitDays: 3,
  runHours: 4,
  marginHours: 2,
  pnpmMinutes: 1440,
  now: NOW,
  ...over,
});
const picked = (name: string, body: NpmAnswer, over: Partial<Asked> = {}) => {
  const found = pickOf(name, body, asked(over));
  if ('none' in found) throw new Error(found.none);
  return found.pick;
};
const noneOf = (name: string, body: NpmAnswer, over: Partial<Asked> = {}) => {
  const found = pickOf(name, body, asked(over));
  return 'none' in found ? found.none : `a pick at ${found.pick.pin.version}`;
};

describe('the releases a pick is made from', () => {
  it('are those the scan reads, oldest first by version: none deprecated, a prerelease or past latest', () => {
    const body: NpmAnswer = {
      'dist-tags': { latest: '1.10.0' },
      time: {
        '1.9.0': '2026-12-01T00:00:00Z',
        '1.10.0': '2026-12-05T00:00:00Z',
        '1.2.0': '2026-11-01T00:00:00Z',
        '1.3.0': '2026-11-02T00:00:00Z',
        '1.11.0-beta.1': '2026-12-06T00:00:00Z',
        '2.0.0': '2026-12-07T00:00:00Z',
      },
      versions: {
        '1.9.0': PROVEN,
        '1.10.0': PROVEN,
        '1.2.0': PROVEN,
        '1.3.0': { ...PROVEN, deprecated: 'a mistake' },
        '1.11.0-beta.1': PROVEN,
        '2.0.0': PROVEN,
      },
    };
    expect(releasesOf(body).map((each) => each.version)).toEqual(['1.2.0', '1.9.0', '1.10.0']);
  });

  it('are fit to stand on with no dependency, no script run on install, and proof no weaker than a release before', () => {
    const body = answer({ '1.0.0': '2026-12-01T00:00:00Z', '1.0.1': '2026-12-02T00:00:00Z' });
    const with_ = (about: object): NpmAnswer => ({ ...body, versions: { ...body.versions, '1.0.1': about } });
    expect(unfit(body, '1.0.1')).toBeUndefined();
    expect(unfit(body, '1.0.2')).toBe('is not in npm’s answer');
    expect(unfit(with_({ ...PROVEN, dependencies: { left: '^1.0.0' } }), '1.0.1')).toBe('has dependencies');
    expect(unfit(with_({ ...PROVEN, peerDependencies: { left: '*' } }), '1.0.1')).toBe('has peerDependencies');
    expect(unfit(with_({ ...PROVEN, scripts: { test: 'node test.js' } }), '1.0.1')).toBeUndefined();
    expect(unfit(with_({ ...PROVEN, scripts: { postinstall: 'node x.js' } }), '1.0.1')).toBe(
      'runs a postinstall script',
    );
    expect(unfit(with_({}), '1.0.1')).toBe('has no provenance');
    // Provenance alone, after a release by a trusted publisher: what `trustPolicy: no-downgrade` refuses.
    expect(unfit(with_({ dist: PROVEN.dist }), '1.0.1')).toBe('has weaker provenance than 1.0.0 before it');
    // The same proof as every release before it is no downgrade.
    const plain = { dist: PROVEN.dist };
    expect(unfit({ ...body, versions: { '1.0.0': plain, '1.0.1': plain } }, '1.0.1')).toBeUndefined();
  });
});

describe('a pick whose every release after the pin is too young', () => {
  it('pins the newest release that has waited, and holds until the first after it comes due, less the margin', () => {
    expect(picked('electron-to-chromium', ELECTRON)).toEqual({
      side: 'held',
      package: 'electron-to-chromium',
      range: '^1.5.506',
      pin: { version: '1.5.506', published: '2026-12-11T03:03:58.488Z' },
      after: [{ version: '1.5.507', published: '2026-12-14T23:04:17.889Z' }],
      waitDays: 3,
      runHours: 4,
      marginHours: 2,
      picked: '2026-12-15T00:14:03Z',
      until: '2026-12-17T21:04:17Z',
    });
    expect(picked('caniuse-lite', CANIUSE)).toMatchObject({
      pin: { version: '1.0.30001832' },
      after: [{ version: '1.0.30001833' }],
      until: '2026-12-15T06:27:59Z',
    });
  });

  it('names every release after the pin where several wait', () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    const pick = picked('electron-to-chromium', asOf(ELECTRON, now), { now });
    expect(pick.pin.version).toBe('1.5.501');
    expect(pick.after.map((each) => each.version)).toEqual(['1.5.502', '1.5.503', '1.5.504', '1.5.505']);
    expect(pick.until).toBe('2026-12-10T17:03:56Z');
  });

  it('gives none where nothing is after the pin, and says so', () => {
    expect(noneOf('baseline-browser-mapping', BASELINE)).toBe(
      '2.11.44 is its newest release, 3.7 days old: none after it waits',
    );
  });

  it('gives none where a release comes due inside the run, or already has', () => {
    // 1.0.30001833 comes due at 08:27:59 on the 15th: a run of four hours and the margin's two must end before it.
    const at = (text: string) => ({ now: Date.parse(text) });
    expect('pick' in pickOf('caniuse-lite', CANIUSE, asked(at('2026-12-15T02:27:00Z')))).toBe(true);
    expect(noneOf('caniuse-lite', CANIUSE, at('2026-12-15T02:28:00Z'))).toBe(
      '1.0.30001833 comes due in 6.0 h, inside the run',
    );
    expect(noneOf('caniuse-lite', CANIUSE, at('2026-12-15T07:28:00Z'))).toBe(
      '1.0.30001833 comes due in 1.0 h, inside the run',
    );
    // Past its days and not yet past the margin: no pin for it, and no wait left.
    expect(noneOf('caniuse-lite', CANIUSE, at('2026-12-15T09:00:00Z'))).toBe(
      '1.0.30001833 is 3.0 days old and has waited its 3 days',
    );
    // Once it is old beyond doubt it is the pin, with nothing after.
    expect(noneOf('caniuse-lite', CANIUSE, at('2026-12-15T10:28:00Z'))).toMatch(/^1\.0\.30001833 is its newest/);
  });

  it('gives none where the pin or a release after it is not fit, or is of another major', () => {
    const unproven: NpmAnswer = {
      ...ELECTRON,
      versions: { ...ELECTRON.versions, '1.5.507': { dist: PROVEN.dist } },
    };
    expect(noneOf('electron-to-chromium', unproven)).toBe('1.5.507 has weaker provenance than 1.5.501 before it');
    const scripted: NpmAnswer = {
      ...ELECTRON,
      versions: { ...ELECTRON.versions, '1.5.506': { ...PROVEN, scripts: { install: 'node build.js' } } },
    };
    expect(noneOf('electron-to-chromium', scripted)).toBe('1.5.506 runs a install script');
    const major = answer({ '1.9.0': '2026-12-01T00:00:00Z', '2.0.0': '2026-12-14T00:00:00Z' });
    expect(noneOf('example', major)).toBe('2.0.0 is outside ^1.9.0, so it waits as a major does');
    const zero = answer({ '0.9.0': '2026-12-01T00:00:00Z', '0.9.1': '2026-12-14T00:00:00Z' });
    expect(noneOf('example', zero)).toBe('0.9.1 is outside ^0.9.0, so it waits as a major does');
  });

  it('pins nothing younger than pnpm’s own day, whatever the wait', () => {
    // A wait of half a day: 1.5.507, an hour old, is under it, and the pin is still a release pnpm installs.
    const pick = picked('electron-to-chromium', ELECTRON, { waitDays: 0.5, runHours: 1 });
    expect(pick.pin.version).toBe('1.5.506');
    expect(noneOf('example', answer({ '1.0.0': '2026-12-14T06:00:00Z', '1.0.1': '2026-12-14T23:30:00Z' }))).toBe(
      'no release is 3.1 days old',
    );
  });

  it('is the candidate whose pick holds longest, with why each other gave none', () => {
    const found = chosen([...ANSWERS, { name: 'example', error: 'npm’s registry answered 503' }], asked());
    expect(found.pick?.package).toBe('electron-to-chromium');
    expect(found.passed).toEqual([
      'baseline-browser-mapping: 2.11.44 is its newest release, 3.7 days old: none after it waits',
      'example: npm’s registry was not read (npm’s registry answered 503)',
    ]);
    // On the 10th electron-to-chromium's holds to that afternoon, and baseline-browser-mapping's into the night.
    const now = Date.parse('2026-12-10T12:00:00Z');
    const then = chosen(
      ANSWERS.map((each) => ({ ...each, body: asOf(each.body, now) })),
      asked({ now }),
    );
    expect(then.pick).toMatchObject({ package: 'baseline-browser-mapping', until: '2026-12-11T01:27:45Z' });
    expect(then.passed).toEqual(['caniuse-lite: 1.0.30001832 comes due in 4.3 h, inside the run']);
  });

  it('is no pick on a day no candidate gives one, each said', () => {
    const found = chosen(ANSWERS, asked({ now: Date.parse('2026-12-17T22:00:00Z') }));
    expect(found.pick).toBeUndefined();
    expect(found.passed).toEqual([
      'electron-to-chromium: 1.5.507 comes due in 1.1 h, inside the run',
      'caniuse-lite: 1.0.30001833 is its newest release, 5.6 days old: none after it waits',
      'baseline-browser-mapping: 2.11.44 is its newest release, 6.6 days old: none after it waits',
    ]);
  });

  it('holds until its day, and says itself in a line', () => {
    const pick = picked('electron-to-chromium', ELECTRON);
    expect(holds(pick, NOW)).toBe(true);
    expect(holds(pick, Date.parse('2026-12-17T21:04:17Z'))).toBe(false);
    expect(pickLine(pick, NOW)).toBe(
      'electron-to-chromium pinned at 1.5.506 (3.9 days old); 1.5.507 is 1.2 h old, under the 3 days a routine update waits, until 2026-12-17T21:04:17Z',
    );
  });
});

describe('a pick with a release that has waited', () => {
  it('pins the release before the newest that has waited, which the scan lists until a later one has waited too', () => {
    const pick = picked('electron-to-chromium', ELECTRON, { side: 'moves' });
    expect(pick).toMatchObject({
      side: 'moves',
      range: '^1.5.505',
      pin: { version: '1.5.505' },
      after: [{ version: '1.5.506' }, { version: '1.5.507' }],
      target: '1.5.506',
      until: '2026-12-17T21:04:17Z',
    });
    expect(holds(pick, Date.parse('2027-01-01T00:00:00Z'))).toBe(true);
    expect(pickLine(pick, NOW)).toMatch(/1\.5\.506 has waited the 3 days a routine update waits, so the scan lists/);
    // With nothing after the target, the move stands until npm has another release.
    expect(picked('baseline-browser-mapping', BASELINE, { side: 'moves' })).toMatchObject({
      pin: { version: '2.11.43' },
      target: '2.11.44',
    });
    expect(picked('baseline-browser-mapping', BASELINE, { side: 'moves' }).until).toBeUndefined();
  });

  it('gives none where no release is before the one that has waited', () => {
    expect(noneOf('example', answer({ '1.0.0': '2026-12-01T00:00:00Z' }), { side: 'moves' })).toBe(
      '1.0.0 has waited and no release is before it',
    );
  });
});

describe('the set-up’s manifest', () => {
  const manifest = (dev: Record<string, string> | undefined) =>
    `${JSON.stringify({ name: 'x', ...(dev ? { devDependencies: dev } : {}), license: 'MIT' }, null, 2)}\n`;

  it('gains the package among its development dependencies, in their order', () => {
    const out = withDevDependency(manifest({ '@types/node': '^24.0.0', vitest: '^5.0.0' }), 'caniuse-lite', '^1.0.1');
    expect(JSON.parse(out)).toEqual({
      name: 'x',
      devDependencies: { '@types/node': '^24.0.0', 'caniuse-lite': '^1.0.1', vitest: '^5.0.0' },
      license: 'MIT',
    });
    expect(Object.keys(JSON.parse(out).devDependencies)).toEqual(['@types/node', 'caniuse-lite', 'vitest']);
    expect(Object.keys(JSON.parse(out))).toEqual(['name', 'devDependencies', 'license']);
  });

  it('gains it last where they are in no order, or where there were none', () => {
    const out = withDevDependency(manifest({ vitest: '^5.0.0', '@types/node': '^24.0.0' }), 'caniuse-lite', '^1.0.1');
    expect(Object.keys(JSON.parse(out).devDependencies)).toEqual(['vitest', '@types/node', 'caniuse-lite']);
    expect(JSON.parse(withDevDependency(manifest(undefined), 'caniuse-lite', '^1.0.1')).devDependencies).toEqual({
      'caniuse-lite': '^1.0.1',
    });
  });

  it('is refused where it names the package already, or is not written as it would be written back', () => {
    expect(() => withDevDependency(manifest({ 'caniuse-lite': '^1.0.0' }), 'caniuse-lite', '^1.0.1')).toThrow(
      /already names/,
    );
    expect(() => withDevDependency('{"name":"x"}\n', 'caniuse-lite', '^1.0.1')).toThrow(/not written as/);
  });
});

describe('whether a pull request carries the package', () => {
  const lockfile = (patch: string | undefined) => [{ filename: 'pnpm-lock.yaml', patch }];

  it('is read from the changed lines of a manifest or a lockfile that name it', () => {
    expect(
      carries([{ filename: 'package.json', patch: '@@\n+    "caniuse-lite": "^1.0.30001833",' }], 'caniuse-lite'),
    ).toBe(true);
    expect(
      carries(lockfile('@@\n-        version: 1.0.1\n+      caniuse-lite:\n+        version: 1.0.2'), 'caniuse-lite'),
    ).toBe(true);
    expect(
      carries(lockfile('@@\n-  caniuse-lite@1.0.30001832: {}\n+  caniuse-lite@1.0.30001833: {}'), 'caniuse-lite'),
    ).toBe(true);
    expect(carries(lockfile("@@\n+      '@scope/name':\n"), '@scope/name')).toBe(true);
  });

  it('is not read from a line left as it was, another package’s line, or another file', () => {
    expect(carries(lockfile('@@\n   caniuse-lite@1.0.30001832: {}\n+  pino@10.4.0: {}'), 'caniuse-lite')).toBe(false);
    expect(
      carries(lockfile('@@\n+  not-caniuse-lite@1.0.0: {}\n+  caniuse-lite-extra@1.0.0: {}'), 'caniuse-lite'),
    ).toBe(false);
    expect(carries([{ filename: 'docs/NOTES.md', patch: '@@\n+  caniuse-lite@1.0.0: {}' }], 'caniuse-lite')).toBe(
      false,
    );
    expect(carries([], 'caniuse-lite')).toBe(false);
  });

  it('is not known where GitHub gave no diff of a lockfile, unless another file says', () => {
    expect(carries(lockfile(undefined), 'caniuse-lite')).toBeUndefined();
    expect(
      carries(
        [...lockfile(undefined), { filename: 'package.json', patch: '+    "caniuse-lite": "^1.0.2"' }],
        'caniuse-lite',
      ),
    ).toBe(true);
  });
});

describe('the pin watch’s pass over the scan', () => {
  const REPO = 'the-roganator/cv-software-factory-scratch';
  const line = (run: number, only: unknown, time: string, repo = REPO) =>
    JSON.stringify({
      time: Date.parse(time),
      repo,
      run,
      only,
      msg: 'the pin watch takes the moves it was told to (PIN_WATCH_ONLY), and leaves the rest alone',
    });

  it('is the first on that scan or a later one, with whether a lockfile’s moves are its to take', () => {
    const log = [
      'not json',
      line(90, '*', '2026-12-15T01:00:00Z'),
      line(100, ['a package in `pnpm-lock.yaml`', 'postgres'], '2026-12-15T02:00:00Z'),
      line(101, '*', '2026-12-15T03:00:00Z'),
      line(100, '*', '2026-12-15T01:30:00Z', 'the-roganator/cv-worlds-worst-website-scratch'),
    ].join('\n');
    expect(watchTook(log, REPO, 100)).toEqual({ at: '2026-12-15T02:00:00.000Z', run: 100, lockfile: true });
    expect(watchTook(log, REPO, 101)).toEqual({ at: '2026-12-15T03:00:00.000Z', run: 101, lockfile: true });
    expect(watchTook(log, REPO, 102)).toBeUndefined();
  });

  it('takes no lockfile’s move where it was told none, or only others', () => {
    expect(watchTook(line(100, [], '2026-12-15T02:00:00Z'), REPO, 100)?.lockfile).toBe(false);
    expect(watchTook(line(100, ['postgres'], '2026-12-15T02:00:00Z'), REPO, 100)?.lockfile).toBe(false);
  });
});

// ── The verdict ─────────────────────────────────────────────────────────────────────────────────────────────────────

const PICK: Pick = picked('electron-to-chromium', ELECTRON);
const record = (to: string, over: Partial<StateRoutine> = {}): StateRoutine => ({
  name: 'electron-to-chromium',
  from: '1.5.506',
  to: `version ${to}`,
  pins: [{ file: 'pnpm-lock.yaml', line: 204 }],
  seen: '2026-12-15T01:10:00Z',
  ...over,
});
const WATCH = { at: '2026-12-15T01:20:00.000Z', run: 4242, lockfile: true };
const read = (over: Partial<HeldRead> = {}): HeldRead => ({
  pick: PICK,
  scan: 4242,
  judged: '2026-12-15T01:10:00Z',
  moves: 14,
  routineUnread: 0,
  routine: [record('1.5.507'), { ...record('10.4.0'), name: 'pino', from: '10.3.1', move: 9 }],
  pulls: [{ number: 7, opened: '2026-12-15T01:21:00Z', carries: false }],
  watch: WATCH,
  ...over,
});

describe('the one line of a release that has not waited', () => {
  it('passes on a record with no move and no pull request that carries the package, and says why it is held', () => {
    expect(heldVerdict(read())).toEqual({
      word: 'PASS',
      why: 'electron-to-chromium pinned at 1.5.506; 1.5.507 was 2.1 h old when scan 4242 judged, under the 3 days a routine update waits: no move, the state records it waiting, and none of the 1 pull requests the App opened carries it (the pin watch read scan 4242 at 2026-12-15T01:20:00.000Z)',
    });
  });

  it('fails when the state ties a move to the package', () => {
    const verdict = heldVerdict(read({ routine: [record('1.5.507', { move: 12 })] }));
    expect(verdict).toEqual({
      word: 'FAIL',
      why: 'scan 4242 lists electron-to-chromium from 1.5.506 to 1.5.507 as move 12 of 14, with 1.5.507 2.1 h old, under the 3 days a routine update waits',
    });
  });

  it('fails when a pull request of the App’s carries it before a release has waited, and not on one opened after', () => {
    const early = { number: 9, opened: '2026-12-15T01:25:00Z', carries: true };
    expect(heldVerdict(read({ pulls: [early] }))).toEqual({
      word: 'FAIL',
      why: "#9 of the App's carries electron-to-chromium, opened before 1.5.507 had waited its 3 days",
    });
    // 1.5.507 comes due at 23:04:17 on the 17th: a pull request after that is a later scan's.
    const late = { number: 11, opened: '2026-12-17T23:30:00Z', carries: true };
    expect(heldVerdict(read({ pulls: [late] })).word).toBe('PASS');
  });

  it('gives no verdict where the pick had expired as the scan judged', () => {
    expect(heldVerdict(read({ judged: '2026-12-17T23:04:18Z', routine: [record('1.5.507', { move: 3 })] }))).toEqual({
      word: 'NO VERDICT',
      why: 'the pick expired: electron-to-chromium 1.5.507 came due at 2026-12-17T23:04:17Z, before scan 4242 judged at 2026-12-17T23:04:18Z',
    });
  });

  it('gives no verdict where the state has no record of the package from the pin, and says what it has', () => {
    expect(heldVerdict(read({ routine: undefined })).why).toBe(
      "scan 4242's state has no record of electron-to-chromium from 1.5.506: was the baseline built with the set-up?",
    );
    expect(heldVerdict(read({ routine: [], routineUnread: 2 }))).toMatchObject({
      word: 'NO VERDICT',
      why: expect.stringContaining('; its routine listing could not read 2 pins:'),
    });
    expect(heldVerdict(read({ routine: [record('1.5.507', { from: '1.5.505' })] })).why).toContain(
      'from 1.5.506: it has it from 1.5.505:',
    );
  });

  it('gives no verdict where a pull request’s lockfile was not read, the watch had not read the scan, or was told no lockfile’s move', () => {
    expect(heldVerdict(read({ pulls: [{ number: 8, opened: '2026-12-15T01:21:00Z', carries: undefined }] }))).toEqual({
      word: 'NO VERDICT',
      why: 'GitHub gave no diff of the lockfile in #8, so whether it carries electron-to-chromium is not known',
    });
    expect(heldVerdict(read({ watch: undefined }))).toEqual({
      word: 'NO VERDICT',
      why: 'the pin watch had not read scan 4242: no pull request of its shows nothing yet',
    });
    expect(heldVerdict(read({ watch: { ...WATCH, lockfile: false } })).why).toMatch(/^the pin watch is told no move/);
  });

  it('gives no verdict on a pick of the other side, a scan that does not say when it judged, or a record of no release the pick has', () => {
    const other = picked('electron-to-chromium', ELECTRON, { side: 'moves' });
    expect(heldVerdict(read({ pick: other })).why).toBe('the pick staged is a moves one, which this does not read');
    expect(heldVerdict(read({ judged: '' })).why).toBe("scan 4242's moves.json does not say when it judged");
    expect(heldVerdict(read({ routine: [record('1.5.508')] }))).toEqual({
      word: 'NO VERDICT',
      why: "scan 4242's state records electron-to-chromium waiting for 1.5.508, none of them a release the pick has",
    });
  });
});

// ── On a state the scan's own code wrote ────────────────────────────────────────────────────────────────────────────

const REPOSITORY = 'the-roganator/cv-software-factory-scratch';
const RUN = '4242';
/** A lockfile as the set-up's patch leaves the copy's: pnpm's own document, then the workspace's, the package a development dependency of the root. */
const lockfileWith = (name: string, range: string, version: string) =>
  [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    configDependencies: {}',
    '    packageManagerDependencies:',
    '      pnpm:',
    '        specifier: 12.26.0',
    '        version: 12.26.0',
    '',
    'packages:',
    '',
    '  pnpm@12.26.0:',
    '    resolution: {integrity: sha512-x}',
    '',
    '---',
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    devDependencies:',
    `      ${name}:`,
    `        specifier: ${range}`,
    `        version: ${version}`,
    '',
    'packages:',
    '',
    `  ${name}@${version}:`,
    '    resolution: {integrity: sha512-x}',
    '',
    'snapshots:',
    '',
    `  ${name}@${version}: {}`,
    '',
  ].join('\n');
const LOCKFILE: ReadTarget = {
  key: 'lockfile pnpm-lock.yaml',
  kind: 'lockfile',
  file: 'pnpm-lock.yaml',
  label: 'pnpm-lock.yaml',
};

/**
 * The scan's own listing of a copy whose root manifest pins one package (deadlines.ts's order: `assess`, `routine`,
 * `moves`, `recorded`), on npm's answer for it: its `moves.json` as it is written, and its state, sealed and opened.
 */
/** The scan's policy with a routine update's wait at the three days these recorded releases were picked for. */
const THREE: Policy = { waits: { ...WAITS, other: 3 }, leave: ROUTINE.leave };

async function scanned(name: string, range: string, version: string, body: NpmAnswer, now: number, policy: Policy) {
  const never = async (): Promise<never> => {
    throw new Error('asked of a registry no package needs');
  };
  const sources: Sources = {
    published: async () => undefined,
    versions: async (asked) => (asked === name ? packageVersions(body) : undefined),
    releases: async () => [],
    tags: async () => [],
    image: never,
    served: never,
    digest: never,
    manifests: never,
    chartVersions: async () => [],
    render: never,
    toolReleases: async () => [],
    tool: async () => undefined,
    k3s: async () => undefined,
    node: async () => undefined,
    file: (path) => (path === 'pnpm-lock.yaml' ? lockfileWith(name, range, version) : undefined),
    alerts: async () => [],
  };
  const handoff: Handoff = {
    repository: REPOSITORY,
    started: new Date(now - 600_000).toISOString(),
    cache: '/nowhere',
    minimumReleaseAge: 1440,
    findings: [],
    excepted: [],
    targets: [LOCKFILE],
  };
  const judged = await assess(handoff, sources, now, () => {});
  const context = { repository: REPOSITORY, app: false, now };
  const listing = await routine({
    repository: REPOSITORY,
    targets: handoff.targets,
    sources,
    lookups: judged.lookups,
    policy,
    last: undefined,
    taken: pinsOf(moves(judged.judged, context)),
    minimumReleaseAge: 1440,
    now,
  });
  const list = moves(judged.judged, context, listing.behind);
  const file = JSON.parse(
    JSON.stringify(movesFile(list, context, RUN, [], undefined, undefined, { unread: listing.counts.unread })),
  );
  const key = readKey(newKey());
  const state = open(
    seal(stateOf(REPOSITORY, RUN, [], [], recorded(listing.records, list)), key),
    key,
    REPOSITORY,
    RUN,
  );
  return { file, state, counts: listing.counts };
}
const readOf = (pick: Pick, made: Awaited<ReturnType<typeof scanned>>): HeldRead => ({
  pick,
  scan: Number(RUN),
  judged: made.file.judged,
  moves: made.file.moves.length,
  routineUnread: made.file.totals.routineUnread,
  routine: made.state.routine,
  pulls: [],
  watch: { ...WATCH, run: Number(RUN) },
});

describe('the verdict, on a state the scan’s own code wrote', () => {
  it('passes on today’s pick: the scan lists no move, and its state has the young release with no move', async () => {
    const made = await scanned(PICK.package, PICK.range, PICK.pin.version, ELECTRON, NOW + HOUR, THREE);
    expect(made.counts).toMatchObject({ pins: 1, listed: 0, waiting: 1 });
    expect(made.file.moves).toEqual([]);
    expect(made.state.routine).toEqual([
      {
        name: 'electron-to-chromium',
        from: '1.5.506',
        to: 'version 1.5.507',
        pins: [{ file: 'pnpm-lock.yaml', line: 30 }],
        seen: '2026-12-15T01:14:03Z',
      },
    ]);
    expect(heldVerdict(readOf(PICK, made))).toMatchObject({
      word: 'PASS',
      why: expect.stringContaining(
        '1.5.507 was 2.2 h old when scan 4242 judged, under the 3 days a routine update waits: no move, the state records it waiting, and',
      ),
    });
  });

  it('reads a record for each release that waits where several do, and names the first to come due', async () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    const body = asOf(ELECTRON, now);
    const pick = picked('electron-to-chromium', body, { now });
    const made = await scanned(pick.package, pick.range, pick.pin.version, body, now + HOUR, THREE);
    expect(made.file.moves).toEqual([]);
    expect(made.state.routine?.map((each) => [each.from, each.to, each.move])).toEqual([
      ['1.5.501', 'version 1.5.502', undefined],
      ['1.5.501', 'version 1.5.503', undefined],
      ['1.5.501', 'version 1.5.504', undefined],
      ['1.5.501', 'version 1.5.505', undefined],
    ]);
    expect(heldVerdict(readOf(pick, made))).toMatchObject({
      word: 'PASS',
      why: expect.stringContaining('1.5.502 was 2.7 days old when scan 4242 judged'),
    });
    expect(heldVerdict(readOf(pick, made)).why).toContain('the state records it waiting (and 3 newer)');
  });

  it('fails on a scan that lists the young release: one whose wait is shorter than the pick’s', async () => {
    // caniuse-lite 1.0.30001833 is 2.7 days old: a scan that waits two days lists it, under the three the pick holds it to.
    const pick = picked('caniuse-lite', CANIUSE);
    const hasty = { ...THREE, waits: { ...THREE.waits, other: 2 } };
    const made = await scanned(pick.package, pick.range, pick.pin.version, CANIUSE, NOW + HOUR, hasty);
    expect(made.file.moves).toHaveLength(1);
    expect(made.state.routine).toEqual([expect.objectContaining({ move: 1, to: 'version 1.0.30001833' })]);
    expect(heldVerdict(readOf(pick, made))).toEqual({
      word: 'FAIL',
      why: 'scan 4242 lists caniuse-lite from 1.0.30001832 to 1.0.30001833 as move 1 of 1, with 1.0.30001833 2.7 days old, under the 3 days a routine update waits',
    });
  });

  it('is written a move for the release that has waited, and a record with none for the one after it', async () => {
    const pick = picked('electron-to-chromium', ELECTRON, { side: 'moves' });
    const made = await scanned(pick.package, pick.range, pick.pin.version, ELECTRON, NOW + HOUR, THREE);
    expect(made.file.moves).toHaveLength(1);
    expect(made.state.routine?.map((each) => [each.from, each.to, each.move])).toEqual([
      ['1.5.505', `version ${pick.target}`, 1],
      ['1.5.505', 'version 1.5.507', undefined],
    ]);
  });

  it('would wait a major’s days, not these, were the manifest to name the pin alone', async () => {
    // Why the set-up's range is a caret: outside its range, a release that has waited three days is no move for seven.
    const pick = picked('electron-to-chromium', ELECTRON, { side: 'moves' });
    const exact = await scanned(pick.package, pick.pin.version, pick.pin.version, ELECTRON, NOW + HOUR, THREE);
    expect(exact.file.moves).toEqual([]);
    expect(exact.counts).toMatchObject({ listed: 0, waiting: 1 });
  });
});

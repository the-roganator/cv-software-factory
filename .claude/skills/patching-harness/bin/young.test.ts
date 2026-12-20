import { describe, expect, it } from 'vitest';
import {
  assess,
  packageVersions,
  type Sources,
  stateOf,
} from '../../../../apps/factory/src/vulnerabilities/deadlines.ts';
import { moves, movesFile, pinsOf } from '../../../../apps/factory/src/vulnerabilities/moves.ts';
import { sealedDay } from '../../../../apps/factory/src/vulnerabilities/read-moves.ts';
import { type Policy, recorded, routine } from '../../../../apps/factory/src/vulnerabilities/routine.ts';
import type { Finding } from '../../../../apps/factory/src/vulnerabilities/sarif.ts';
import { fingerprint } from '../../../../apps/factory/src/vulnerabilities/sarif.ts';
import type { Handoff, ReadTarget } from '../../../../apps/factory/src/vulnerabilities/scan.ts';
import { newKey, open, readKey, type StateRoutine, seal } from '../../../../apps/factory/src/vulnerabilities/state.ts';
import * as POLICY from '../../../../policy/vulnerabilities.ts';
import { ROUTINE, WAITS } from '../../../../policy/vulnerabilities.ts';
import {
  ADVISORIES,
  type Asked,
  addedIn,
  advisoriesOf,
  carries,
  chosen,
  type FixPick,
  fixLine,
  fixOf,
  type HeldRead,
  heldVerdict,
  holds,
  type LockedRead,
  lockedVerdict,
  locks,
  type MovedRead,
  movedVerdict,
  moveOfFinding,
  type NpmAnswer,
  type Pick,
  pickLine,
  pickOf,
  type Rating,
  ROUTINE_BRANCH,
  releasesOf,
  unfit,
  versionsOf,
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

describe('a pick that is itself the young release', () => {
  const exact = (over: Partial<Asked> = {}) => ({ side: 'exact' as const, waitDays: 7, ...over });

  it('pins the newest release by its version alone, where a frozen install takes it and it has not waited', () => {
    expect(picked('caniuse-lite', CANIUSE, exact())).toEqual({
      side: 'exact',
      package: 'caniuse-lite',
      range: '1.0.30001833',
      pin: { version: '1.0.30001833', published: '2026-12-12T08:27:59.204Z' },
      after: [],
      waitDays: 7,
      runHours: 4,
      marginHours: 2,
      picked: '2026-12-15T00:14:03Z',
      // Seven days from npm's time, less the margin.
      until: '2026-12-19T06:27:59Z',
    });
  });

  it('gives none where the newest release is under pnpm’s own day and the margin, and says so', () => {
    expect(noneOf('electron-to-chromium', ELECTRON, exact())).toBe(
      '1.5.507, its newest release, is 1.2 h old, under the 26.0 h a frozen install wants',
    );
    // 26 hours to the minute is enough.
    const at = Date.parse('2026-12-14T23:04:17.889Z') + 26 * HOUR;
    expect(picked('electron-to-chromium', ELECTRON, exact({ now: at })).pin.version).toBe('1.5.507');
    expect(noneOf('electron-to-chromium', ELECTRON, exact({ now: at - 1 }))).toMatch(/under the 26.0 h/);
  });

  it('gives none where the newest release has waited, or will inside the run', () => {
    const published = Date.parse('2026-12-12T08:27:59.204Z');
    expect(noneOf('caniuse-lite', CANIUSE, exact({ now: published + 7 * 24 * HOUR }))).toBe(
      '1.0.30001833, its newest release, is 7.0 days old and has waited its 7 days',
    );
    expect(noneOf('caniuse-lite', CANIUSE, exact({ now: published + 7 * 24 * HOUR - 5 * HOUR }))).toBe(
      '1.0.30001833, its newest release, has waited its 7 days in 5.0 h, inside the run',
    );
    // Six hours and a millisecond before: the run's four and the margin's two.
    expect(picked('caniuse-lite', CANIUSE, exact({ now: published + 7 * 24 * HOUR - 6 * HOUR })).range).toBe(
      '1.0.30001833',
    );
  });

  it('gives none where the newest release is not fit to stand on', () => {
    const body = { ...CANIUSE, versions: { ...CANIUSE.versions, '1.0.30001833': {} } };
    expect(noneOf('caniuse-lite', body, exact())).toBe('1.0.30001833 has no provenance');
  });

  it('is the candidate that stays young longest, holds until its day, and says itself in a line', () => {
    const { pick, passed } = chosen(ANSWERS, asked(exact()));
    expect(pick).toMatchObject({ package: 'caniuse-lite', until: '2026-12-19T06:27:59Z' });
    expect(passed).toEqual([
      'electron-to-chromium: 1.5.507, its newest release, is 1.2 h old, under the 26.0 h a frozen install wants',
    ]);
    if (!pick) throw new Error('no pick');
    expect(holds(pick, Date.parse('2026-12-19T06:27:58Z'))).toBe(true);
    expect(holds(pick, Date.parse('2026-12-19T06:27:59Z'))).toBe(false);
    expect(pickLine(pick, NOW)).toBe(
      "caniuse-lite pinned at 1.0.30001833 alone, its newest release, 2.7 days old: an entry of the lockfile younger than the 7 days a move's own waits, until 2026-12-19T06:27:59Z",
    );
  });
});

const fixAsked = (rating: Rating, over: Partial<Asked> = {}) => {
  const { side: _, ...rest } = asked({ waitDays: 7, ...over });
  return { ...rest, rating, fixDays: WAITS[rating] };
};
const fixed = (rating: Rating, over: Partial<Asked> = {}): FixPick => {
  const { pick } = fixOf(ANSWERS, fixAsked(rating, over));
  if (!pick) throw new Error('no pick');
  return pick;
};

describe('a fix staged on a real young release', () => {
  it('stages a High on two packages: a fix past its three days and under seven, and one under three', () => {
    const { pick, passed } = fixOf(ANSWERS, fixAsked('high'));
    expect(pick).toEqual({
      side: 'fix',
      rating: 'high',
      fixDays: 3,
      waitDays: 7,
      // The pin is the newest release seven days old, so no routine update competes: 1.5.506 is 3.9 days old.
      moves: {
        package: 'electron-to-chromium',
        range: '^1.5.502',
        pin: { version: '1.5.502', published: '2026-12-07T19:03:56.781Z' },
        after: [
          { version: '1.5.503', published: '2026-12-08T19:03:57.379Z' },
          { version: '1.5.504', published: '2026-12-09T07:04:23.803Z' },
          { version: '1.5.505', published: '2026-12-09T19:03:59.796Z' },
          { version: '1.5.506', published: '2026-12-11T03:03:58.488Z' },
          { version: '1.5.507', published: '2026-12-14T23:04:17.889Z' },
        ],
        target: { version: '1.5.506', published: '2026-12-11T03:03:58.488Z' },
        advisory: 'SCRATCH-38-MOVES',
      },
      // 1.0.30001833 is 2.7 days old, and stays under three for the run and the margin.
      waits: {
        package: 'caniuse-lite',
        range: '^1.0.30001832',
        pin: { version: '1.0.30001832', published: '2026-12-07T16:19:49.070Z' },
        after: [{ version: '1.0.30001833', published: '2026-12-12T08:27:59.204Z' }],
        target: { version: '1.0.30001833', published: '2026-12-12T08:27:59.204Z' },
        advisory: 'SCRATCH-38-WAITS',
      },
      runHours: 4,
      marginHours: 2,
      picked: '2026-12-15T00:14:03Z',
      // The first edge: the fix that waits has waited its three days, less the margin.
      until: '2026-12-15T06:27:59Z',
    });
    expect(passed).toEqual(['baseline-browser-mapping: 2.11.43 comes due in 3.2 h, inside the run']);
  });

  it('stages a Critical on the youngest fix a day old, and on one under a day where the day gives one', () => {
    const pick = fixed('critical');
    expect(pick.moves).toMatchObject({ package: 'caniuse-lite', target: { version: '1.0.30001833' } });
    expect(pick.waits).toMatchObject({ package: 'electron-to-chromium', target: { version: '1.5.507' } });
    expect(pick.until).toBe('2026-12-15T17:03:57Z');
    expect(pick.moves?.advisory).toBe('SCRATCH-37-MOVES');
  });

  it('never stages both halves on one package, and takes the half that moves where the day gives one alone', () => {
    const only = fixOf([ANSWERS[0] as (typeof ANSWERS)[0]], fixAsked('critical')).pick;
    expect(only?.moves).toMatchObject({ package: 'electron-to-chromium', target: { version: '1.5.506' } });
    expect(only?.waits).toBeUndefined();
    const waiting = fixOf([ANSWERS[1] as (typeof ANSWERS)[1]], fixAsked('high')).pick;
    expect(waiting?.moves).toBeUndefined();
    expect(waiting?.waits).toMatchObject({ package: 'caniuse-lite' });
  });

  it('is no pick where no candidate gives a half, each said', () => {
    const { pick, passed } = fixOf(
      [{ name: 'baseline-browser-mapping', body: BASELINE }, { name: 'unread' }],
      fixAsked('high'),
    );
    expect(pick).toBeUndefined();
    expect(passed).toEqual([
      'baseline-browser-mapping: 2.11.43 comes due in 3.2 h, inside the run',
      'unread: npm’s registry was not read (no answer)',
    ]);
    // A fix 70 hours old: under the three days and the margin that must move, and three days old inside the run.
    const body = answer({ '1.0.0': '2026-12-01T00:00:00Z', '1.0.1': new Date(NOW - 70 * HOUR).toISOString() });
    const quiet = fixOf([{ name: 'between', body }], fixAsked('high'));
    expect(quiet.pick).toBeUndefined();
    expect(quiet.passed).toEqual([
      'between: no release after 1.0.0 is 3.1 days old, and none stays under 3 days for the run',
    ]);
  });

  it('says itself in a line, each half or that the day gave none, and writes the scan its findings', () => {
    const pick = fixed('high');
    expect(fixLine(pick, NOW)).toBe(
      "electron-to-chromium pinned at 1.5.502, a High staged on it whose fix, 1.5.506, is 3.9 days old: past the 3 days it waits and under a routine update's 7, so the scan lists the move; caniuse-lite pinned at 1.0.30001832, a High staged on it whose fix, 1.0.30001833, is 2.7 days old: under the 3 days it waits, so no move; until 2026-12-15T06:27:59Z",
    );
    expect(fixLine({ ...pick, waits: undefined }, NOW)).toContain(
      'no release stays under 3 days for the run, so nothing is staged that must wait',
    );
    expect(ADVISORIES).toBe('scripts/staged/advisories.txt');
    expect(advisoriesOf(pick).split('\n').slice(2)).toEqual([
      'electron-to-chromium 1.5.502 HIGH 1.5.506 SCRATCH-38-MOVES',
      'caniuse-lite 1.0.30001832 HIGH 1.0.30001833 SCRATCH-38-WAITS',
      '',
    ]);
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
    kinds: judged.kinds,
    policy,
    last: undefined,
    taken: pinsOf(moves(judged.judged, context)),
    now,
  });
  const list = moves(judged.judged, context, listing.behind);
  const file = JSON.parse(
    JSON.stringify(movesFile(list, context, RUN, [], undefined, undefined, { unread: listing.counts.unread })),
  );
  const key = readKey(newKey());
  const state = open(
    seal(
      stateOf(REPOSITORY, RUN, [], [], sealedDay(file, list, [], judged.judged), recorded(listing.records, list)),
      key,
    ),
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

// ── The new forms' verdicts ─────────────────────────────────────────────────────────────────────────────────────────

const EXACT = picked('caniuse-lite', CANIUSE, { side: 'exact', waitDays: 7 });
const lockedRead = (over: Partial<LockedRead> = {}): LockedRead => ({
  pick: EXACT,
  scan: 4242,
  judged: '2026-12-15T01:10:00Z',
  routine: [{ ...record('10.4.0'), name: 'pino', from: '10.3.1', move: 9 }],
  findings: 0,
  merged: [{ number: 7, merged: '2026-12-15T01:40:00Z', carries: false, holds: true }],
  ...over,
});

describe('the one line of an entry younger than the wait', () => {
  it('passes where the entry was young as the scan judged and as the routine pull request merged, and stayed', () => {
    expect(lockedVerdict(lockedRead())).toEqual({
      word: 'PASS',
      why: "caniuse-lite@1.0.30001833 was 2.7 days old when scan 4242 judged and 2.7 days when #7 merged, under the 7 days a move's own waits: the lockfile held it throughout, the scan lists nothing of it, and the routine pull request does not carry it",
    });
  });

  it('gives no verdict where the entry had waited before the scan judged, or before the merge', () => {
    expect(lockedVerdict(lockedRead({ judged: '2026-12-19T08:28:00Z' })).why).toBe(
      'the pick expired: caniuse-lite@1.0.30001833 had waited its 7 days at 2026-12-19T08:27:59Z, before scan 4242 judged at 2026-12-19T08:28:00Z',
    );
    const late = [{ number: 7, merged: '2026-12-19T08:28:00Z', carries: false, holds: true }];
    expect(lockedVerdict(lockedRead({ merged: late }))).toEqual({
      word: 'NO VERDICT',
      why: 'the pick expired: caniuse-lite@1.0.30001833 had waited its 7 days at 2026-12-19T08:27:59Z, before #7 merged at 2026-12-19T08:28:00Z',
    });
  });

  it('gives no verdict before a routine pull request has merged, and says what to run', () => {
    expect(lockedVerdict(lockedRead({ merged: [] })).why).toBe(
      "no routine pull request of the App's has merged since the baseline: `node harness.ts factory --only 15` first",
    );
  });

  it('gives no verdict where the entry did not stay as it was, or that was not read', () => {
    const one = (over: object) => [{ number: 7, merged: '2026-12-15T01:40:00Z', carries: false, holds: true, ...over }];
    expect(lockedVerdict(lockedRead({ merged: one({ carries: true }) })).why).toBe(
      '#7 carries caniuse-lite, so its entry is not one left as it was',
    );
    expect(lockedVerdict(lockedRead({ merged: one({ holds: false }) })).why).toBe(
      '#7 merged a lockfile without caniuse-lite@1.0.30001833, so its entry is not one left as it was',
    );
    expect(lockedVerdict(lockedRead({ merged: one({ holds: undefined }) })).why).toMatch(
      /^GitHub gave no lockfile at the merge of #7/,
    );
    expect(lockedVerdict(lockedRead({ merged: one({ carries: undefined }) })).why).toMatch(
      /^GitHub gave no diff of the lockfile of #7/,
    );
    const moved = { ...record('1.0.30001834', { move: 3 }), name: 'caniuse-lite', from: '1.0.30001833' };
    expect(lockedVerdict(lockedRead({ routine: [moved] })).why).toBe(
      'scan 4242 lists a move of caniuse-lite to 1.0.30001834, so its entry is not one left as it was',
    );
    expect(lockedVerdict(lockedRead({ findings: 1 })).word).toBe('NO VERDICT');
    expect(lockedVerdict(lockedRead({ pick: PICK })).why).toBe(
      'the pick staged is a held one, which this does not read',
    );
    expect(lockedVerdict(lockedRead({ judged: '' })).word).toBe('NO VERDICT');
  });

  it('reads a routine pull request by its branch, and an entry by its key in the lockfile', () => {
    expect(ROUTINE_BRANCH.test('factory/pin/pnpm-lock.yaml-0a1b2c3d')).toBe(true);
    expect(ROUTINE_BRANCH.test('factory/pin/pnpm-lock.yaml-major-0a1b2c3d')).toBe(false);
    expect(ROUTINE_BRANCH.test('factory/deploy/local')).toBe(false);
    const lockfile = lockfileWith('caniuse-lite', '1.0.30001833', '1.0.30001833');
    expect(locks(lockfile, 'caniuse-lite', '1.0.30001833')).toBe(true);
    expect(locks(lockfile, 'caniuse-lite', '1.0.3000183')).toBe(false);
    expect(locks("packages:\n\n  '@scope/name@1.0.0':\n", '@scope/name', '1.0.0')).toBe(true);
  });
});

const HIGH = fixed('high');
const finding = (half: 'moves' | 'waits', over: object = {}) => {
  const its = HIGH[half];
  if (!its) throw new Error('no half');
  return {
    advisory: its.advisory,
    package: its.package,
    installed: its.pin.version,
    severity: 'HIGH',
    fix: `version ${its.target.version}`,
    ...(half === 'moves' ? { move: 4 } : {}),
    ...over,
  };
};
const OLD = '2026-11-01T00:00:00.000Z';
const movedRead = (over: Partial<MovedRead> = {}): MovedRead => ({
  pick: HIGH,
  scan: 4242,
  judged: '2026-12-15T01:10:00Z',
  moves: 14,
  findings: [finding('moves'), finding('waits')],
  pulls: [
    {
      number: 7,
      opened: '2026-12-15T01:21:00Z',
      carries: { 'electron-to-chromium': true, 'caniuse-lite': false },
      adds: [
        { name: 'electron-to-chromium', version: '1.5.506', published: '2026-12-11T03:03:58.488Z' },
        { name: 'hono', version: '4.13.26', published: '2026-12-12T00:00:00.000Z', let: 'target' },
        { name: 'content-disposition', version: '2.0.1', published: OLD },
      ],
    },
  ],
  watch: WATCH,
  ...over,
});

describe('the one line of a fix that waits its days and no more', () => {
  it('passes where the fix past its days is a move a pull request carries, and the one under them is none', () => {
    expect(movedVerdict(movedRead())).toEqual({
      word: 'PASS',
      why: "what must move, PASS: electron-to-chromium 1.5.506 was 3.9 days old when scan 4242 judged, past the 3 days a High's fix waits and under a routine update's 7: move 4 of 14, and #7 carries it, the 2 other entries it adds 7 days old (1) or other moves' own (1); what must wait, PASS: caniuse-lite 1.0.30001833 was 2.7 days old when scan 4242 judged, under the 3 days a High's fix waits: the state has its finding with no move, and no pull request of the App's carries it",
    });
  });

  it('fails where the scan lists no move of the fix past its days, or no pull request carries it after the watch’s pass', () => {
    const none = movedVerdict(movedRead({ findings: [finding('moves', { move: undefined }), finding('waits')] }));
    expect(none.word).toBe('FAIL');
    expect(none.why).toContain(
      "what must move, FAIL: scan 4242 lists no move of electron-to-chromium 1.5.506, 3.9 days old, past the 3 days a High's fix waits",
    );
    const bare = movedVerdict(movedRead({ pulls: [] }));
    expect(bare.word).toBe('FAIL');
    expect(bare.why).toContain("as move 4, and no pull request of the App's carries it (the pin watch read scan 4242");
    // Before the watch's pass, no pull request shows nothing.
    expect(movedVerdict(movedRead({ pulls: [], watch: undefined })).word).toBe('NO VERDICT');
  });

  it('fails where the pull request adds an entry younger than seven days that no move lets in', () => {
    const [pull] = movedRead().pulls;
    if (!pull?.adds) throw new Error('no pull');
    const young = { name: 'es-module-lexer', version: '3.0.6', published: '2026-12-14T05:22:48.000Z' };
    const verdict = movedVerdict(movedRead({ pulls: [{ ...pull, adds: [...pull.adds, young] }] }));
    expect(verdict.word).toBe('FAIL');
    expect(verdict.why).toContain(
      '#7 adds es-module-lexer@3.0.6, 19.8 h old, under the 7 days everything a move brings waits',
    );
    // What a listed fix names at an exact version is let in with it.
    const named = movedVerdict(movedRead({ pulls: [{ ...pull, adds: [...pull.adds, { ...young, let: 'named' }] }] }));
    expect(named.word).toBe('PASS');
    const dark = movedVerdict(movedRead({ pulls: [{ ...pull, adds: [{ name: 'gone', version: '1.0.0' }] }] }));
    expect(dark.why).toContain('npm gave no publish time for gone@1.0.0, which #7 adds');
    expect(movedVerdict(movedRead({ pulls: [{ ...pull, adds: undefined }] })).word).toBe('NO VERDICT');
  });

  it('fails where the fix under its days is a move, or a pull request opened before its day carries it', () => {
    const listed = movedVerdict(movedRead({ findings: [finding('moves'), finding('waits', { move: 5 })] }));
    expect(listed.word).toBe('FAIL');
    expect(listed.why).toContain(
      "what must wait, FAIL: scan 4242 lists caniuse-lite 1.0.30001833 as move 5 of 14, 2.7 days old, under the 3 days a High's fix waits",
    );
    const alone = { ...HIGH, moves: undefined };
    const early = [{ number: 9, opened: '2026-12-15T01:25:00Z', carries: { 'caniuse-lite': true }, adds: [] }];
    expect(movedVerdict(movedRead({ pick: alone, pulls: early }))).toMatchObject({
      word: 'FAIL',
      why: expect.stringContaining(
        "#9 of the App's carries caniuse-lite, opened before 1.0.30001833 had waited its 3 days",
      ),
    });
    // Its three days are up at 08:27:59: a pull request after that is a later scan's.
    const late = [{ number: 9, opened: '2026-12-15T08:28:00Z', carries: { 'caniuse-lite': true }, adds: [] }];
    expect(movedVerdict(movedRead({ pick: alone, pulls: late })).why).toContain('what must wait, PASS');
  });

  it('gives no verdict where a scan judged outside the window the pick was made for', () => {
    const late = movedVerdict(movedRead({ judged: '2026-12-18T03:04:00Z' }));
    expect(late.word).toBe('NO VERDICT');
    expect(late.why).toContain(
      'the pick expired: electron-to-chromium 1.5.506 was 7.0 days old when scan 4242 judged, past the 7 days anything waits',
    );
    expect(late.why).toContain('the pick expired: caniuse-lite 1.0.30001833 had waited its 3 days at');
    expect(movedVerdict(movedRead({ judged: '2026-12-14T03:03:58Z' })).why).toContain(
      'before electron-to-chromium 1.5.506 had waited its 3 days',
    );
    expect(movedVerdict(movedRead({ judged: '' })).why).toBe("scan 4242's moves.json does not say when it judged");
  });

  it('gives no verdict where the state has not the finding as staged', () => {
    expect(movedVerdict(movedRead({ findings: [] })).why).toContain(
      "scan 4242's state has no finding SCRATCH-38-MOVES on electron-to-chromium 1.5.502: was the baseline built with the set-up?",
    );
    const rated = movedVerdict(movedRead({ findings: [finding('moves', { severity: 'MEDIUM' }), finding('waits')] }));
    expect(rated.why).toContain('scan 4242 rated SCRATCH-38-MOVES MEDIUM, where it was staged HIGH');
    const other = movedVerdict(
      movedRead({ findings: [finding('moves', { fix: 'version 1.5.507' }), finding('waits')] }),
    );
    expect(other.why).toContain('lists electron-to-chromium to 1.5.507, not 1.5.506, the fix staged');
  });

  it('is a High’s verdict only with both halves, and a Critical’s with the half that moves', () => {
    const half = movedVerdict(movedRead({ pick: { ...HIGH, waits: undefined } }));
    expect(half.word).toBe('NO VERDICT');
    expect(half.why).toContain('what must move, PASS');
    expect(half.why).toContain('what must wait, NO VERDICT: the day gave no release to stage it on');
    const critical: FixPick = { ...HIGH, rating: 'critical', fixDays: 1, waits: undefined };
    const one = movedVerdict(movedRead({ pick: critical, findings: [finding('moves', { severity: 'CRITICAL' })] }));
    expect(one.word).toBe('PASS');
    expect(one.why).not.toContain('what must wait');
    expect(movedVerdict(movedRead({ pick: PICK as unknown as FixPick })).why).toBe(
      'the pick staged is a held one, which this does not read',
    );
  });

  it('reads what a lockfile’s diff adds, each entry once, and the versions a target names', () => {
    const patch = [
      '@@ -10,6 +10,9 @@ packages:',
      '+  electron-to-chromium@1.5.506:',
      '+    resolution: {integrity: sha512-x}',
      "+  '@scope/name@2.0.0':",
      '-  hono@4.13.18:',
      '+  hono@4.13.26:',
      '+      hono: 4.13.26',
      "+  '@scope/name@2.0.0(react@19.0.0)':",
      '+  electron-to-chromium@1.5.506: {}',
    ].join('\n');
    expect(addedIn([{ filename: 'pnpm-lock.yaml', patch }])).toEqual([
      { name: 'electron-to-chromium', version: '1.5.506' },
      { name: '@scope/name', version: '2.0.0' },
      { name: 'hono', version: '4.13.26' },
    ]);
    expect(addedIn([{ filename: 'pnpm-lock.yaml' }])).toBeUndefined();
    expect(addedIn([{ filename: 'package.json', patch: '+x' }])).toBeUndefined();
    expect(versionsOf('version 1.5.506')).toEqual(['1.5.506']);
    expect(versionsOf('versions 5.7.2 and 7.5.2')).toEqual(['5.7.2', '7.5.2']);
    expect(versionsOf('image postgres:18.7')).toEqual([]);
  });
});

/** A lockfile as a fix's set-up leaves the copy's: both packages development dependencies of the root. */
const lockfileOf = (pins: { name: string; range: string; version: string }[]) =>
  [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    devDependencies:',
    ...pins.flatMap((each) => [
      `      ${each.name}:`,
      `        specifier: ${each.range}`,
      `        version: ${each.version}`,
    ]),
    '',
    'packages:',
    '',
    ...pins.flatMap((each) => [`  ${each.name}@${each.version}:`, '    resolution: {integrity: sha512-x}', '']),
    'snapshots:',
    '',
    ...pins.flatMap((each) => [`  ${each.name}@${each.version}: {}`, '']),
  ].join('\n');

/**
 * The scan's own judgement of a copy with a fix's set-up (deadlines.ts's order, as its `main` writes the state): the
 * findings as the copy's scan makes them of the staged lines, npm's recorded answers, today's table of waits.
 */
async function scannedFix(pick: FixPick, now: number, waits = WAITS) {
  const halves = [pick.moves, pick.waits].flatMap((half) => (half ? [half] : []));
  const bodies = new Map(ANSWERS.map((each) => [each.name, each.body]));
  const pins = halves.map((half) => ({ name: half.package, range: half.range, version: half.pin.version }));
  const lockfile = lockfileOf(pins);
  const rated = pick.rating === 'high' ? 'HIGH' : 'CRITICAL';
  const findings: Finding[] = halves.map((half) => ({
    item: LOCKFILE.key,
    label: 'pnpm-lock.yaml',
    file: 'pnpm-lock.yaml',
    line: lockfile.split('\n').indexOf(`  ${half.package}@${half.pin.version}:`) + 1,
    type: 'pnpm',
    package: half.package,
    installed: half.pin.version,
    fixed: half.target.version,
    advisory: half.advisory,
    severity: rated,
    publisher: rated,
  }));
  const never = async (): Promise<never> => {
    throw new Error('asked of a registry no package needs');
  };
  const sources: Sources = {
    published: async (name, version) => bodies.get(name)?.time[version],
    versions: async (name) => {
      const body = bodies.get(name);
      return body ? packageVersions(body) : undefined;
    },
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
    file: (path) => (path === 'pnpm-lock.yaml' ? lockfile : undefined),
    alerts: async () => [],
  };
  const handoff: Handoff = {
    repository: REPOSITORY,
    started: new Date(now - 600_000).toISOString(),
    cache: '/nowhere',
    minimumReleaseAge: 1440,
    findings,
    excepted: [],
    targets: [LOCKFILE],
  };
  const policy: Policy = { waits, leave: ROUTINE.leave };
  const judged = await assess(handoff, sources, now, () => {}, { ...POLICY, WAITS: waits });
  const context = { repository: REPOSITORY, app: false, now };
  const listing = await routine({
    repository: REPOSITORY,
    targets: handoff.targets,
    kinds: judged.kinds,
    policy,
    last: undefined,
    taken: pinsOf(moves(judged.judged, context)),
    now,
  });
  const list = moves(judged.judged, context, listing.behind);
  const file = JSON.parse(JSON.stringify(movesFile(list, context, RUN, [], undefined, undefined, undefined)));
  const tags = new Map<string, { index: number; run: string }>();
  for (const [index, move] of list.entries())
    for (const each of move.results) tags.set(each, { index: index + 1, run: RUN });
  const tagged = judged.judged.map((each) => ({ ...each.finding, move: tags.get(fingerprint(each.finding)) }));
  const key = readKey(newKey());
  const state = open(
    seal(
      stateOf(
        REPOSITORY,
        RUN,
        judged.rows,
        tagged,
        sealedDay(file, list, [], judged.judged),
        recorded(listing.records, list),
        judged.waits,
      ),
      key,
    ),
    key,
    REPOSITORY,
    RUN,
  );
  return { file, state };
}
const movedOf = (
  pick: FixPick,
  made: Awaited<ReturnType<typeof scannedFix>>,
  pulls: MovedRead['pulls'],
): MovedRead => ({
  pick,
  scan: Number(RUN),
  judged: made.file.judged,
  moves: made.file.moves.length,
  findings: made.state.findings.map((each) => ({
    advisory: each.advisory,
    package: each.package,
    installed: each.installed,
    severity: each.severity,
    fix: each.fix?.target,
    move: moveOfFinding(made.state, each),
  })),
  pulls,
  watch: { ...WATCH, run: Number(RUN) },
});

describe('a fix’s verdict, on a state the scan’s own code wrote', () => {
  const carrying = (name: string, version: string, published: string) => [
    {
      number: 7,
      opened: '2026-12-15T01:21:00Z',
      carries: { 'electron-to-chromium': name === 'electron-to-chromium', 'caniuse-lite': name === 'caniuse-lite' },
      adds: [{ name, version, published }],
    },
  ];

  it('passes on a High: the scan lists the fix three days old as a move that clears it, and none of the one two days old', async () => {
    const made = await scannedFix(HIGH, NOW + HOUR);
    expect(made.file.moves).toHaveLength(1);
    expect(made.file.moves[0]).toMatchObject({
      name: 'a package in `pnpm-lock.yaml`',
      clears: { HIGH: 1 },
      major: false,
    });
    expect(
      made.state.findings.map((each) => [each.advisory, each.fix?.target, moveOfFinding(made.state, each)]),
    ).toEqual([
      ['SCRATCH-38-MOVES', 'version 1.5.506', 1],
      // A fix that is not installable yet is no fix of the state's: the finding is there, with neither.
      ['SCRATCH-38-WAITS', undefined, undefined],
    ]);
    // The lockfile's fix inside its wait is in no `waiting` entry: the state alone says it.
    expect(made.file.waiting ?? []).toEqual([]);
    const verdict = movedVerdict(
      movedOf(HIGH, made, carrying('electron-to-chromium', '1.5.506', '2026-12-11T03:03:58.488Z')),
    );
    expect(verdict.word).toBe('PASS');
    expect(verdict.why).toContain('move 1 of 1, and #7 carries it, adding no other entry');
  });

  it('passes on a Critical: a fix a day old moves, and one an hour old does not', async () => {
    const pick = fixed('critical');
    const made = await scannedFix(pick, NOW + HOUR);
    expect(made.file.moves).toHaveLength(1);
    expect(made.file.moves[0]).toMatchObject({ clears: { CRITICAL: 1 } });
    expect(made.state.findings.map((each) => [each.package, each.severity, moveOfFinding(made.state, each)])).toEqual([
      ['caniuse-lite', 'CRITICAL', 1],
      ['electron-to-chromium', 'CRITICAL', undefined],
    ]);
    const verdict = movedVerdict(
      movedOf(pick, made, carrying('caniuse-lite', '1.0.30001833', '2026-12-12T08:27:59.204Z')),
    );
    expect(verdict.word).toBe('PASS');
    expect(verdict.why).toContain("past the 1 day a Critical's fix waits and under a routine update's 7");
  });

  it('fails on a scan that holds a High’s fix as long as anything else: no move of the one three days old', async () => {
    const made = await scannedFix(HIGH, NOW + HOUR, { ...WAITS, high: WAITS.other });
    expect(made.file.moves).toEqual([]);
    const verdict = movedVerdict(movedOf(HIGH, made, []));
    expect(verdict.word).toBe('FAIL');
    expect(verdict.why).toContain('scan 4242 lists no move of electron-to-chromium 1.5.506, 3.9 days old');
  });

  it('fails on a scan that lets a High’s fix in at a day: a move of the one two days old', async () => {
    const made = await scannedFix(HIGH, NOW + HOUR, { ...WAITS, high: 1 });
    expect(made.file.moves).toHaveLength(2);
    const verdict = movedVerdict(
      movedOf(HIGH, made, carrying('electron-to-chromium', '1.5.506', '2026-12-11T03:03:58.488Z')),
    );
    expect(verdict.word).toBe('FAIL');
    expect(verdict.why).toMatch(
      /what must wait, FAIL: scan 4242 lists caniuse-lite 1.0.30001833 as move \d of 2, 2.7 days old/,
    );
  });
});

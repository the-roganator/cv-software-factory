import { describe, expect, it } from 'vitest';
import type { Target } from '../../../src/vulnerabilities/fixes.ts';
import type { Dated, Found } from '../../../src/vulnerabilities/kinds/release.ts';
import {
  asking,
  fixOf,
  type Newer,
  SLACK,
  sightings,
  targetOf,
  type Updates,
  waited,
} from '../../../src/vulnerabilities/kinds/wait.ts';
import { imageTarget } from './reading.ts';

/**
 * The one wait and the one target (kinds/wait.ts), on releases written out: no registry, no state and no kind of pin,
 * only what a release says of itself.
 */
const DAY = 86_400_000;
const NOW = Date.parse('2026-11-10T04:30:00Z');
const ago = (days: number) => NOW - days * DAY;
const version = (...versions: string[]): Target => ({ kind: 'version', versions });
/** A release of a version, so many days old, on another line than the pin's where `major`. */
const release = (each: string, days: number, major = false): Newer => ({
  target: version(each),
  day: ago(days),
  major,
});
const names = (found: Newer | undefined) => (found?.target.kind === 'version' ? found.target.versions : undefined);
const judge = (found: (Found | undefined)[]) => waited(found);

describe('the one target', () => {
  it('is the newest release on the pin’s own line that has waited seven days', () => {
    expect(names(targetOf([release('1.4.0', 2), release('1.3.0', 7), release('1.2.0', 30)], NOW))).toEqual(['1.3.0']);
    expect(targetOf([release('1.4.0', 6.9)], NOW)).toBeUndefined();
  });

  it('is the next major’s only once the pin’s own line has nothing newer', () => {
    // The own line's release has not waited: the pin waits for it, and never takes the major meanwhile.
    expect(targetOf([release('2.0.0', 30, true), release('1.4.0', 2)], NOW)).toBeUndefined();
    expect(names(targetOf([release('2.1.0', 2, true), release('2.0.0', 30, true)], NOW))).toEqual(['2.0.0']);
  });
});

describe('a finding’s fix', () => {
  const clears =
    (...fixed: string[]) =>
    (each: Newer) =>
      fixed.some((one) => names(each)?.includes(one));

  it('is the target where that clears it, else the oldest younger release that does, which comes due first', async () => {
    const releases = [release('1.4.0', 1), release('1.3.0', 3), release('1.2.0', 9)];
    expect(names(await fixOf(releases, NOW, clears('1.2.0', '1.3.0', '1.4.0')))).toEqual(['1.2.0']);
    expect(names(await fixOf(releases, NOW, clears('1.3.0', '1.4.0')))).toEqual(['1.3.0']);
  });

  it('is another line’s only where the pin’s own has none, by the same rule', async () => {
    const releases = [release('2.0.1', 1, true), release('2.0.0', 9, true), release('1.2.0', 9)];
    expect(names(await fixOf(releases, NOW, clears('2.0.0', '2.0.1', '1.2.0')))).toEqual(['1.2.0']);
    expect(names(await fixOf(releases, NOW, clears('2.0.0', '2.0.1')))).toEqual(['2.0.0']);
    expect(await fixOf(releases, NOW, clears('3.0.0'))).toBeUndefined();
  });
});

describe('a fix’s wait', () => {
  it('waits seven days from the release’s own day, whatever its major', () => {
    const own: Dated = { target: version('1.0.1'), day: ago(2) };
    expect(judge([{ release: own }])).toEqual({ fixes: [own.target], at: [ago(2) + 7 * DAY], began: [ago(2)] });
  });

  it('gives a line no longer built its target and no day, and a refusal nothing', () => {
    const judged = judge([{ unbuilt: ago(200) }, { refused: 'example 1.0.0' }, undefined]);
    expect(judged.fixes).toEqual([{ kind: 'unbuilt', built: ago(200) }, undefined, undefined]);
    expect(judged.at).toEqual([undefined, undefined, undefined]);
  });
});

describe('a kind’s pins, as the listing asks them', () => {
  it('is one pin of every place it is written, named as a finding on it would be', async () => {
    const updates: Updates<string> = {
      pins: (targets) => ({
        found: targets.map((target) => ({
          where: {
            kind: target.kind,
            name: 'example/image',
            pin: { file: target.file, line: target.line ?? 1 },
            from: '2.17.0',
          },
          part: target.image ?? '',
        })),
        left: 2,
      }),
      held: (parts) => [`held by ${parts.length}`],
      source: (pin) => `the registry of ${pin.name}`,
      releases: async () => [],
    };
    const targets = [
      imageTarget('example/image:2.17.0', { file: 'b/Dockerfile', line: 3 }),
      imageTarget('example/image:2.17.0', { file: 'a/Dockerfile', line: 1 }),
    ];
    const { pins, left } = asking(updates, targets);
    expect(left).toBe(2);
    expect(pins.map(({ pin, source, quiet }) => ({ pin, source, quiet }))).toEqual([
      {
        pin: {
          kind: 'third-party',
          name: 'example/image',
          from: '2.17.0',
          pins: [
            { file: 'a/Dockerfile', line: 1 },
            { file: 'b/Dockerfile', line: 3 },
          ],
          parts: ['example/image:2.17.0', 'example/image:2.17.0'],
          held: ['held by 2'],
        },
        source: 'the registry of example/image',
        quiet: false,
      },
    ]);
  });
});

describe('the scan’s first sights', () => {
  const DIGEST = `sha256:${'a'.repeat(64)}`;

  it('dates a release by the first sight the last state kept, or now, less a daily scan’s slack', () => {
    const book = sightings([{ what: DIGEST, seen: '2026-11-01T04:30:00Z' }], NOW);
    expect(book.day(DIGEST)).toBe(Date.parse('2026-11-01T04:30:00Z') - SLACK);
    expect(book.day('chart example 1.1.0')).toBe(NOW - SLACK);
    expect(SLACK).toBe(2 * 3_600_000);
  });

  it('keeps what was read today, and after a day some source did not answer every sighting the last state had', () => {
    const last = [
      { what: DIGEST, seen: '2026-11-01T04:30:00Z' },
      { what: 'chart example 1.0.0', seen: '2026-11-02T04:30:00Z' },
    ];
    const book = sightings(last, NOW);
    book.day('chart example 1.1.0');
    book.day(DIGEST);
    expect(book.kept(false)).toEqual([
      { what: 'chart example 1.1.0', seen: '2026-11-10T04:30:00Z' },
      { what: DIGEST, seen: '2026-11-01T04:30:00Z' },
    ]);
    expect(book.kept(true)).toEqual([
      { what: 'chart example 1.0.0', seen: '2026-11-02T04:30:00Z' },
      { what: 'chart example 1.1.0', seen: '2026-11-10T04:30:00Z' },
      { what: DIGEST, seen: '2026-11-01T04:30:00Z' },
    ]);
  });

  it('keeps a tag’s digests down to the newest that has waited, and none sighted before what the pin holds', () => {
    const tag = 'example:1.0';
    const on = (day: number) => ({ what: `${tag}@d${day}`, seen: new Date(ago(day)).toISOString() });
    const book = sightings([...Array.from({ length: 10 }, (_, day) => on(day + 1)), on(11)], NOW);
    const seven = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7'];
    expect(book.digests(tag, 'd1').map((each) => each.digest)).toEqual(seven);
    expect(book.kept(false).map((each) => each.what)).toEqual(seven.map((each) => `${tag}@${each}`));
    // On its own tag: a pin with no digest holds what the tag serves; one first sighted after it is still below it.
    expect(sightings([on(9)], NOW).digests(tag, 'd9', [])).toEqual([]);
    expect(
      sightings([on(9)], NOW)
        .digests(tag, 'd9', ['late'])
        .map((each) => each.digest),
    ).toEqual(['d9']);
    // First seen the same day as what the pin holds: the tag's digest comes first, and the cut is at the pin's.
    const tied = sightings([], NOW);
    expect(tied.digests(tag, 'new', ['held']).map((each) => each.digest)).toEqual(['new']);
    tied.digests(tag, 'newer', ['held']);
    expect(
      sightings(tied.kept(false), NOW + DAY)
        .digests(tag, 'newer', ['held'])
        .map((each) => each.digest),
    ).toEqual(['newer', 'new']);
  });

  it('offers two pins of one tag, at two digests first seen together, only what the tag serves since', () => {
    const tag = 'example:1.0';
    const on = (digest: string, days: number) => ({
      what: `${tag}@${digest}`,
      seen: new Date(ago(days)).toISOString(),
    });
    for (const pins of [
      ['one', 'other'],
      ['other', 'one'],
    ]) {
      const book = sightings([on('one', 7.5), on('other', 7.5), on('new', 2.5)], NOW);
      const offered = pins.map((held) => book.digests(tag, 'new', [held]).map((each) => each.digest));
      expect(offered).toEqual([['new'], ['new']]);
    }
  });

  it('offers nothing of a digest its publisher withdrew, by pointing the tag back at the one before', () => {
    const tag = 'example:1.0';
    /** The digests a pin behind them all is offered on each day, the tag serving each in turn. */
    const offered = (...serves: string[]) => {
      let last: ReturnType<ReturnType<typeof sightings>['kept']> = [];
      return serves.map((each, day) => {
        const book = sightings(last, NOW + day * DAY);
        const digests = book.digests(tag, each, ['old']).map((one) => one.digest);
        last = book.kept(false);
        return digests.join(' ');
      });
    };
    expect(offered('a', 'b', 'a')).toEqual(['a', 'b a', 'a']);
    // Nor once the tag has gone on to another; and one it is pointed at again waits from that day.
    expect(offered('a', 'b', 'a', 'c')).toEqual(['a', 'b a', 'a', 'c a']);
    expect(offered('a', ...Array(6).fill('b'), 'a', 'b').slice(-2)).toEqual(['a', 'b a']);
  });
});

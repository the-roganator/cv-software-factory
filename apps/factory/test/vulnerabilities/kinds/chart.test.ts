import { describe, expect, it } from 'vitest';
import { charts } from '../../../src/vulnerabilities/kinds/chart.ts';
import { comparison } from '../../../src/vulnerabilities/kinds/worth.ts';
import type { ReadTarget } from '../../../src/vulnerabilities/scan.ts';
import type { StateSeen } from '../../../src/vulnerabilities/state.ts';
import {
  ago,
  chartOf,
  DAY,
  digest,
  finding,
  imageTarget,
  NOW,
  reading,
  sighted,
  updated,
  type World,
} from './reading.ts';

/** A chart (kinds/chart.ts), on its index, its renderings and Trivy's reading of the image each runs. */
const IMAGE = `quay.io/example/server:2.0.0@${digest('a')}`;
const TARGET = imageTarget(IMAGE, { kind: 'chart', name: 'example-app', chart: chartOf('1.0.0') });
const HIGH = finding(IMAGE, 'CVE-2099-1');
const made = (world: World, targets: ReadTarget[] = [TARGET], last: StateSeen[] = [], now = NOW) => {
  const read = reading(world);
  const seen = sighted(last, now);
  const compare = comparison([HIGH], targets, new Set());
  return { ...read, seen, kind: charts({ answers: read.answers, compare, sightings: seen, targets, now }) };
};
const versions = (...list: string[]) => list.map((version, index) => ({ version, created: ago(20 - index) }));
/** The scan's first sight of each version, the days ago given. */
const seenAgo = (days: number, ...list: string[]) =>
  list.map((version) => ({ what: `chart example ${version}`, seen: ago(days) }));

describe('a chart', () => {
  it('is fixed by its target, the newest version on its major that has waited, alone scanned', async () => {
    const { kind, asked } = made(
      {
        charts: { example: versions('1.0.0', '1.1.0', '1.2.0', '2.0.0') },
        renders: { 'example@1.2.0': 'quay.io/example/server:2.1.0' },
        images: { 'quay.io/example/server:2.1.0': {} },
      },
      [TARGET],
      seenAgo(8, '1.1.0', '1.2.0', '2.0.0'),
    );
    expect(await kind.fix(HIGH, TARGET)).toEqual({
      release: {
        target: { kind: 'chart', chart: 'example', version: '1.2.0', major: false },
        day: Date.parse(ago(8)) - 2 * 3_600_000,
        major: false,
      },
    });
    expect(asked).toEqual(['chart example', 'render example@1.2.0', 'image quay.io/example/server:2.1.0']);
  });

  it('is fixed by the next major, marked so, only where its own has no fix', async () => {
    const { kind } = made({
      charts: { example: versions('1.0.0', '1.1.0', '2.0.0') },
      // The pinned major's newer version still runs the image the pin runs.
      renders: { 'example@1.1.0': IMAGE, 'example@2.0.0': 'quay.io/example/server:3.0.0' },
      images: { 'quay.io/example/server:3.0.0': {} },
    });
    expect(await kind.fix(HIGH, TARGET)).toMatchObject({ release: { target: { version: '2.0.0', major: true } } });
  });

  it('refuses versions whose image has not the finding and is no better than the pin’s, by the chart’s name', async () => {
    const { kind } = made({
      charts: { example: versions('1.0.0', '1.1.0') },
      renders: { 'example@1.1.0': 'quay.io/example/server:2.1.0' },
      images: { 'quay.io/example/server:2.1.0': { has: ['curl CVE-2099-9'] } },
    });
    expect(await kind.fix(HIGH, TARGET)).toEqual({ refused: 'the chart example 1.0.0, for quay.io/example/server' });
  });

  it('refuses its target where its image still has the finding and is worse than the pin’s, and not where it is not', async () => {
    const world = (has: string[]) =>
      made(
        {
          charts: { example: versions('1.0.0', '1.1.0') },
          renders: { 'example@1.1.0': 'quay.io/example/server:2.1.0' },
          images: { 'quay.io/example/server:2.1.0': { has } },
        },
        [TARGET],
        seenAgo(8, '1.1.0'),
      ).kind;
    const worse = world(['openssl CVE-2099-1', 'curl CVE-2099-9']);
    expect(await worse.fix(HIGH, TARGET)).toEqual({ refused: 'the chart example 1.0.0, for quay.io/example/server' });
    expect(await world(['openssl CVE-2099-1']).fix(HIGH, TARGET)).toBeUndefined();
  });

  it('never lists its own major’s target worse than the pin, where the next major fixes it: the major is the move', async () => {
    const { kind } = made(
      {
        charts: { example: versions('1.0.0', '1.1.0', '2.0.0') },
        renders: { 'example@1.1.0': 'quay.io/example/server:2.1.0', 'example@2.0.0': 'quay.io/example/server:3.0.0' },
        images: {
          'quay.io/example/server:2.1.0': { has: ['openssl CVE-2099-1', 'curl CVE-2099-9'] },
          'quay.io/example/server:3.0.0': {},
        },
      },
      [TARGET],
      seenAgo(8, '1.1.0', '2.0.0'),
    );
    expect(await kind.fix(HIGH, TARGET)).toMatchObject({ release: { target: { version: '2.0.0', major: true } } });
    // The routine listing, made after the fixes, does not take 1.1.0 either: the pin moves to 2.0.0 alone.
    expect((await updated(kind.updates, [TARGET])).behind).toEqual([]);
  });

  it('passes over a version its index dates in the future or not at all, and says so once the fixes are read', async () => {
    const { kind } = made({
      charts: {
        example: [
          ...versions('1.0.0', '1.1.0'),
          { version: '1.2.0', created: '' },
          { version: '1.3.0', created: new Date(NOW + 60_000).toISOString() },
        ],
      },
      renders: {
        'example@1.1.0': 'quay.io/example/server:2.1.0',
        'example@1.2.0': 'quay.io/example/server:2.2.0',
        'example@1.3.0': 'quay.io/example/server:2.3.0',
      },
      images: {
        'quay.io/example/server:2.1.0': {},
        'quay.io/example/server:2.2.0': {},
        'quay.io/example/server:2.3.0': {},
      },
    });
    expect(await kind.fix(HIGH, TARGET)).toMatchObject({ release: { target: { version: '1.1.0' } } });
    expect(kind.warnings()).toEqual([
      "::warning::The chart example 1.2.0 has no day its index says it was made, which Helm's own tooling never writes: passed over as a fix.",
      `::warning::The chart example 1.3.0 is dated ${new Date(NOW + 60_000).toISOString()} by its index, which Helm's own tooling never writes: passed over as a fix.`,
    ]);
  });

  it('is fixed by the oldest younger version that clears it, passing over one that does not render', async () => {
    const { kind, said } = made({
      charts: { example: versions('1.0.0', '1.1.0', '1.2.0') },
      renders: { 'example@1.2.0': 'quay.io/example/server:2.1.0' },
      images: { 'quay.io/example/server:2.1.0': {} },
    });
    expect(await kind.fix(HIGH, TARGET)).toMatchObject({ release: { target: { version: '1.2.0' } } });
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('example 1.1.0 does not render with our values: passed over');
  });

  it('is named by the chart where every Application pins one version, and by its Application where they differ', () => {
    const pin = { file: 'deploy/apps/example.yaml', line: 12 };
    const other = imageTarget(IMAGE, {
      key: 'other',
      kind: 'chart',
      chart: chartOf('1.0.0', { release: 'other-app' }),
    });
    expect(made({}, [TARGET, other]).kind.where(chartOf('1.0.0'), pin, 'example-app')).toEqual({
      kind: 'chart',
      name: 'example',
      pin,
      from: '1.0.0',
    });
    const behind = { ...other, chart: chartOf('0.9.0', { release: 'other-app' }) };
    expect(made({}, [TARGET, behind]).kind.where(chartOf('1.0.0'), pin, 'example-app').name).toBe('example-app');
  });

  it('says a kept fix is gone once its version is no longer among the chart’s', async () => {
    const { kind } = made({ charts: { example: versions('1.0.0', '1.2.0') } });
    expect(await kind.gone({ chart: 'example', version: '1.2.0' }, TARGET)).toBeUndefined();
    expect(await kind.gone({ chart: 'example', version: '1.1.0' }, TARGET)).toEqual({
      name: 'the chart example 1.1.0',
      what: 'listed',
    });
  });

  it('says a kept fix is gone once its index dates it ahead of the scan or not at all, as no fix found today is', async () => {
    const { kind } = made({
      charts: {
        example: [
          ...versions('1.0.0'),
          { version: '1.1.0', created: '' },
          { version: '1.2.0', created: new Date(NOW + 60_000).toISOString() },
        ],
      },
    });
    for (const version of ['1.1.0', '1.2.0'])
      expect(await kind.gone({ chart: 'example', version }, TARGET)).toEqual({
        name: `the chart example ${version}`,
        what: 'listed with a past day',
      });
    expect(kind.warnings()).toHaveLength(2);
  });
});

describe('a chart that is merely behind', () => {
  /** Each version renders with our values, but those given as not rendering. */
  const world = (list: string[], not: string[] = []): World => ({
    charts: { example: versions(...list) },
    renders: Object.fromEntries(list.filter((v) => !not.includes(v)).map((v) => [`example@${v}`, 'quay.io/x:1'])),
  });
  /** The chart's listing on two days, the second a week on with the first day's sightings. */
  const twice = async (given: World) => {
    const today = made(given);
    const first = await updated(today.kind.updates, [TARGET]);
    const week = made(given, [TARGET], today.seen.kept(false), NOW + 7 * DAY);
    return { first, later: await updated(week.kind.updates, [TARGET], { now: NOW + 7 * DAY }) };
  };

  it('waits from the day the scan first saw the version, whatever its index says', async () => {
    const { first, later } = await twice(world(['1.0.0', '1.1.0']));
    expect(first.outcomes).toEqual(['waiting']);
    expect(later.behind).toMatchObject([
      { name: 'example', from: '1.0.0', to: { kind: 'chart', version: '1.1.0', major: false } },
    ]);
  });

  it('moves within its own major first', async () => {
    const { later } = await twice(world(['1.0.0', '1.1.0', '1.2.0', '2.0.0']));
    expect(later.behind.map((each) => each.to)).toMatchObject([{ version: '1.2.0', major: false }]);
    // A newer version on its own major, however young, keeps another major out.
    const young = made(world(['1.0.0', '1.1.0', '2.0.0']), [TARGET], seenAgo(8, '2.0.0'));
    expect((await updated(young.kind.updates, [TARGET])).outcomes).toEqual(['waiting']);
  });

  it('moves to another major only where its own has nothing newer, at the newest that has waited', async () => {
    const { later } = await twice(world(['1.0.0', '2.0.0', '2.1.0', '3.0.0']));
    expect(later.behind.map((each) => each.to)).toEqual([
      { kind: 'chart', chart: 'example', version: '3.0.0', major: true },
    ]);
  });

  it('waits where its target does not render with our values, and tries no other', async () => {
    const { later } = await twice(world(['1.0.0', '1.1.0', '1.2.0'], ['1.2.0']));
    expect([later.behind, later.outcomes]).toEqual([[], ['waiting']]);
  });

  it('is current where its index lists nothing newer', async () => {
    expect((await updated(made(world(['0.9.0', '1.0.0'])).kind.updates, [TARGET])).outcomes).toEqual(['current']);
  });
});

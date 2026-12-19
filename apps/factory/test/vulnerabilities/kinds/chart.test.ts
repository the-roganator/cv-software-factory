import { describe, expect, it } from 'vitest';
import { charts } from '../../../src/vulnerabilities/kinds/chart.ts';
import { comparison } from '../../../src/vulnerabilities/kinds/worth.ts';
import type { ReadTarget } from '../../../src/vulnerabilities/scan.ts';
import { ago, chartOf, DAY, digest, finding, imageTarget, NOW, reading, updated, type World } from './reading.ts';

/** A chart (kinds/chart.ts), on its index, its renderings and Trivy's reading of the image each runs. */
const IMAGE = `quay.io/example/server:2.0.0@${digest('a')}`;
const TARGET = imageTarget(IMAGE, { kind: 'chart', name: 'example-app', chart: chartOf('1.0.0') });
const HIGH = finding(IMAGE, 'CVE-2099-1');
const made = (world: World, targets: ReadTarget[] = [TARGET]) => {
  const read = reading(world);
  return {
    ...read,
    kind: charts({ answers: read.answers, compare: comparison([HIGH], targets, new Set()), targets, now: NOW }),
  };
};
const versions = (...list: string[]) => list.map((version, index) => ({ version, created: ago(20 - index) }));

describe('a chart', () => {
  it('is fixed by the newest version on its major that runs the image without the finding', async () => {
    const { kind, asked } = made({
      charts: { example: versions('1.0.0', '1.1.0', '1.2.0', '2.0.0') },
      renders: { 'example@1.2.0': 'quay.io/example/server:2.1.0' },
      images: { 'quay.io/example/server:2.1.0': {} },
    });
    expect(await kind.fix(HIGH, TARGET)).toEqual({
      release: {
        target: { kind: 'chart', chart: 'example', version: '1.2.0', major: false },
        sighted: true,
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

  it('spends none of its few versions a major on one misdated: an older fix behind them is still found', async () => {
    const future = new Date(NOW + 60_000).toISOString();
    const { kind, asked } = made({
      charts: {
        example: [
          ...versions('1.0.0', '1.1.0', '2.0.0'),
          ...['1.2.0', '1.3.0', '1.4.0', '1.5.0'].map((version) => ({ version, created: future })),
        ],
      },
      renders: { 'example@1.1.0': 'quay.io/example/server:2.1.0', 'example@2.0.0': 'quay.io/example/server:3.0.0' },
      images: { 'quay.io/example/server:2.1.0': {}, 'quay.io/example/server:3.0.0': {} },
    });
    // On its own major, not the next: the four dated ahead are passed over before any is rendered.
    expect(await kind.fix(HIGH, TARGET)).toMatchObject({ release: { target: { version: '1.1.0', major: false } } });
    expect(asked).toEqual(['chart example', 'render example@1.1.0', 'image quay.io/example/server:2.1.0']);
    expect(kind.warnings()).toHaveLength(4);
  });

  it('passes over a version that does not render with our values', async () => {
    const { kind, said } = made({
      charts: { example: versions('1.0.0', '1.1.0', '1.2.0') },
      renders: { 'example@1.1.0': 'quay.io/example/server:2.1.0' },
      images: { 'quay.io/example/server:2.1.0': {} },
    });
    expect(await kind.fix(HIGH, TARGET)).toMatchObject({ release: { target: { version: '1.1.0' } } });
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('example 1.2.0 does not render with our values: passed over');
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
  const world = (list: string[], renders: string[] = list): World => ({
    charts: { example: versions(...list) },
    renders: Object.fromEntries(renders.map((version) => [`example@${version}`, IMAGE])),
  });
  /** The chart's listing on two days, the second a week on with the first day's records. */
  const twice = async (given: World) => {
    const first = await updated(made(given).kind.updates, [TARGET]);
    const later = await updated(made(given).kind.updates, [TARGET], { last: first.records, now: NOW + 7 * DAY });
    return { first, later };
  };

  it('waits from the day the scan first saw the version, whatever its index says', async () => {
    const { first, later } = await twice(world(['1.0.0', '1.1.0']));
    expect(first.outcomes).toEqual(['waiting']);
    expect(later.behind).toMatchObject([
      { name: 'example', from: '1.0.0', to: { kind: 'chart', version: '1.1.0', major: false } },
    ]);
  });

  it('moves to the newest on its major that renders with our values, and passes over one that does not', async () => {
    const { later } = await twice(world(['1.0.0', '1.1.0', '1.2.0', '2.0.0'], ['1.1.0']));
    expect(later.behind.map((each) => each.to)).toMatchObject([{ version: '1.1.0', major: false }]);
  });

  it('moves to the next major only where its own has nothing newer, and not before a major’s days', async () => {
    const given = world(['1.0.0', '2.0.0', '2.1.0', '3.0.0']);
    const { first, later } = await twice(given);
    // A week on is the routine days, not a major's.
    expect(later.outcomes).toEqual(['waiting']);
    const fortnight = await updated(made(given).kind.updates, [TARGET], { last: first.records, now: NOW + 14 * DAY });
    expect(fortnight.behind.map((each) => each.to)).toEqual([
      { kind: 'chart', chart: 'example', version: '2.1.0', major: true },
    ]);
  });

  it('is current where its index lists nothing newer', async () => {
    expect((await updated(made(world(['0.9.0', '1.0.0'])).kind.updates, [TARGET])).outcomes).toEqual(['current']);
  });
});

import { describe, expect, it } from 'vitest';
import { charts } from '../../../src/vulnerabilities/kinds/chart.ts';
import { comparison } from '../../../src/vulnerabilities/kinds/worth.ts';
import type { ReadTarget } from '../../../src/vulnerabilities/scan.ts';
import { ago, chartOf, digest, finding, imageTarget, reading, type World } from './reading.ts';

/** A chart (kinds/chart.ts), on its index, its renderings and Trivy's reading of the image each runs. */
const IMAGE = `quay.io/example/server:2.0.0@${digest('a')}`;
const TARGET = imageTarget(IMAGE, { kind: 'chart', name: 'example-app', chart: chartOf('1.0.0') });
const HIGH = finding(IMAGE, 'CVE-2099-1');
const made = (world: World, targets: ReadTarget[] = [TARGET]) => {
  const read = reading(world);
  return { ...read, kind: charts({ answers: read.answers, compare: comparison([HIGH], targets, new Set()), targets }) };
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
        day: Date.parse(ago(18)),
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
});

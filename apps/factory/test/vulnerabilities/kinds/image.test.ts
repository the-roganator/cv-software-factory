import { describe, expect, it } from 'vitest';
import { images, UNBUILT_DAYS } from '../../../src/vulnerabilities/kinds/image.ts';
import { comparison } from '../../../src/vulnerabilities/kinds/worth.ts';
import type { Finding } from '../../../src/vulnerabilities/sarif.ts';
import type { ReadTarget } from '../../../src/vulnerabilities/scan.ts';
import { ago, DAY, digest, finding, imageTarget, NOW, reading, updated, type World } from './reading.ts';

/** An image (kinds/image.ts), on its registry's tags and Trivy's reading of each candidate. */
const PIN = `postgres:18.6@${digest('a')}`;
const TARGET = imageTarget(PIN);
const HIGH = finding(PIN, 'CVE-2099-1');
const MEDIUM = finding(PIN, 'CVE-2099-2', 'MEDIUM', { package: 'zlib' });
const made = (
  world: World,
  findings: Finding[] = [HIGH, MEDIUM],
  targets: ReadTarget[] = [TARGET],
  /** The day the Node the image runs was released: 0 where it brings none, nothing where mise may not install it. */
  brought: () => number | undefined = () => 0,
) => {
  const read = reading(world);
  const compare = comparison(findings, targets, new Set());
  const node = { brought: async () => brought() };
  return { ...read, kind: images({ ...read, compare, now: NOW }, node) };
};
const TAGS = { postgres: ['18.5', '18.6', '18.7', '18.8', '19.0'] };

describe('an image', () => {
  it('is fixed by the newest tag on its line that has not the finding, at the digest it serves', async () => {
    const { kind, asked } = made({
      tags: TAGS,
      images: { 'postgres:18.8': { created: ago(4), has: ['zlib CVE-2099-2 MEDIUM'] } },
      digests: { 'postgres:18.8': digest('b') },
    });
    expect(await kind.fix(HIGH, TARGET)).toEqual({
      release: {
        target: { kind: 'image', tag: '18.8', digest: digest('b') },
        day: Date.parse(ago(4)),
        sighted: true,
        brings: 0,
      },
    });
    // What the newest still has is no fix of it there, and no other tag is scanned for it.
    expect(await kind.fix(MEDIUM, TARGET)).toBeUndefined();
    expect(asked).toEqual(['tags postgres', 'image postgres:18.8', 'digest postgres:18.8']);
  });

  it('takes the newest below it on the line that is better than the pin, where the newest is no better', async () => {
    const { kind } = made({
      tags: TAGS,
      images: {
        'postgres:18.8': { created: ago(1), has: ['openssl CVE-2099-1', 'zlib CVE-2099-2 MEDIUM'] },
        'postgres:18.7': { created: ago(9), has: ['zlib CVE-2099-2 MEDIUM'] },
      },
      digests: { 'postgres:18.7': digest('c') },
    });
    expect(await kind.fix(HIGH, TARGET)).toMatchObject({ release: { target: { kind: 'image', tag: '18.7' } } });
  });

  it('refuses releases that have not the finding and are no better than the pin, by the pin’s name', async () => {
    const { kind } = made({
      tags: { postgres: ['18.6', '18.7'] },
      images: { 'postgres:18.7': { created: ago(9), has: ['curl CVE-2099-9', 'zlib CVE-2099-2 MEDIUM'] } },
    });
    expect(await kind.fix(HIGH, TARGET)).toEqual({ refused: 'postgres 18.6' });
  });

  it('counts an image that gives no time it was made from today, and says so', async () => {
    const { kind, said } = made({
      tags: TAGS,
      images: { 'postgres:18.8': {} },
      digests: { 'postgres:18.8': digest('b') },
    });
    expect(await kind.fix(HIGH, TARGET)).toMatchObject({ release: { day: NOW } });
    expect(said).toEqual([
      '::warning::postgres:18.8 gives no time it was made: its fixes count from the day the scan first saw them.',
    ]);
  });

  it('brings the Node it runs, and is no fix while that Node is one mise may not install', async () => {
    const world = {
      tags: TAGS,
      images: { 'postgres:18.8': { created: ago(4) } },
      digests: { 'postgres:18.8': digest('b') },
    };
    const brings = made(world, [HIGH], [TARGET], () => Date.parse(ago(2)));
    expect(await brings.kind.fix(HIGH, TARGET)).toMatchObject({ release: { brings: Date.parse(ago(2)) } });
    const none = made(world, [HIGH], [TARGET], () => undefined);
    expect(await none.kind.fix(HIGH, TARGET)).toBeUndefined();
  });

  it('is a line no longer built where its tag is no version and nobody has made its image for half a year', async () => {
    const pin = `example/app:stable@${digest('a')}`;
    const [target, found] = [imageTarget(pin), finding(pin, 'CVE-2099-1')];
    const built = ago(UNBUILT_DAYS + 30);
    const { kind } = made(
      { images: { 'example/app:stable': { created: built, has: ['openssl CVE-2099-1'] } } },
      [found],
      [target],
    );
    expect(await kind.fix(found, target)).toEqual({ unbuilt: Date.parse(built) });
  });

  it('is pinned at the runtime stage of its Dockerfile, for an image of ours', () => {
    const ours = imageTarget('ghcr.io/example/factory/console@sha256:aa', { kind: 'ours' });
    const { kind } = made(
      {
        files: {
          'apps/console/Dockerfile': `FROM node:24 AS build\nFROM gcr.io/distroless/nodejs24:nonroot@${digest('d')}\n`,
        },
      },
      [],
      [ours],
    );
    expect(kind.where(ours, { file: 'deploy/base/console.yaml', line: 9 })).toEqual({
      kind: 'dockerfile',
      name: 'gcr.io/distroless/nodejs24',
      pin: { file: 'apps/console/Dockerfile', line: 2 },
      from: 'nonroot',
    });
  });

  it('is named with its chart where a values file pins it', () => {
    const { kind } = made({}, [], []);
    const target = imageTarget(PIN, {
      kind: 'chart',
      name: 'database',
      chart: {
        repo: 'https://charts.example.org',
        chart: 'example',
        version: '1.0.0',
        release: 'database',
        values: [],
      },
      pin: { file: 'deploy/values/database.yaml', line: 4 },
    });
    expect(kind.where(target, { file: 'deploy/apps/database.yaml', line: 12 })).toEqual({
      kind: 'chart',
      name: 'database: postgres',
      pin: { file: 'deploy/values/database.yaml', line: 4 },
      from: '18.6',
    });
  });

  it('says a kept fix is gone once its tag is no longer listed, or its digest no longer served', async () => {
    const { kind } = made({ tags: TAGS, digests: { [`postgres@${digest('b')}`]: digest('b') } });
    expect(await kind.gone({ tag: '18.8', digest: digest('b') }, TARGET)).toBeUndefined();
    expect(await kind.gone({ tag: '18.9', digest: digest('b') }, TARGET)).toEqual({
      name: 'postgres:18.9',
      what: 'listed',
    });
  });
});

describe('an image that is merely behind', () => {
  const served = (letter: string): World => ({ tags: TAGS, digests: { 'postgres:18.8': digest(letter) } });
  const on = (given: World, last?: Parameters<typeof updated>[2], brought?: () => number | undefined) =>
    updated(made(given, [], [TARGET], brought).kind.updates, [TARGET], last);

  it('waits from the day the scan first saw the pin behind the tag, and lists at the digest that has waited', async () => {
    const first = await on(served('b'));
    expect(first.outcomes).toEqual(['waiting']);
    expect(first.pins).toMatchObject([{ name: 'postgres', from: '18.6', held: [digest('a')], parts: [PIN] }]);
    const later = await on(served('b'), { last: first.records, now: NOW + 7 * DAY });
    expect(later.behind).toMatchObject([{ name: 'postgres', to: { kind: 'image', tag: '18.8', digest: digest('b') } }]);
  });

  it('lists a tag pushed again at what waited, and says a pin waits where only its content has not', async () => {
    const first = await on(served('b'));
    // The tag has waited its days and serves another digest today: the move is to the one that waited them.
    const pushed = await on(
      { ...served('c'), digests: { 'postgres:18.8': digest('c'), [`postgres@${digest('b')}`]: digest('b') } },
      { last: first.records, now: NOW + 7 * DAY },
    );
    expect(pushed.behind.map((each) => each.to)).toEqual([{ kind: 'image', tag: '18.8', digest: digest('b') }]);
    // A tag seen today for the first time, though the scan has long known the pin: nothing has waited.
    expect(first.waits).toBeUndefined();
  });

  it('is current while its own tag serves what it holds, and behind once that tag is pushed again', async () => {
    const own = (letter: string): World => ({
      tags: { postgres: ['18.6'] },
      digests: { 'postgres:18.6': digest(letter) },
    });
    expect((await on(own('a'))).outcomes).toEqual(['current']);
    expect((await on(own('e'))).outcomes).toEqual(['waiting']);
  });

  it('is never listed while the Node it brings is one mise may not install', async () => {
    const first = await on(served('b'));
    const later = await on(served('b'), { last: first.records, now: NOW + 7 * DAY }, () => undefined);
    expect(later.outcomes).toEqual(['waiting']);
    expect(later.behind).toEqual([]);
  });

  it('is no pin of an image’s where the image is ours, has no tag, or is k3s’s or mise’s', () => {
    const { kind } = made({}, [], []);
    const others = [
      imageTarget(`ghcr.io/the-roganator/cv-software-factory/console@${digest('a')}`),
      imageTarget(`example/untagged@${digest('a')}`),
      imageTarget('rancher/k3s:v1.37.1-k3s1', { kind: 'k3s' }),
      imageTarget('ghcr.io/k3d-io/k3d-proxy:5.8.3', { kind: 'k3d' }),
    ];
    expect(kind.updates.pins(others).found).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import { Unanswered } from '../../../src/vulnerabilities/kinds/answers.ts';
import { images, UNBUILT_DAYS } from '../../../src/vulnerabilities/kinds/image.ts';
import type { Found } from '../../../src/vulnerabilities/kinds/release.ts';
import { waited } from '../../../src/vulnerabilities/kinds/wait.ts';
import { comparison } from '../../../src/vulnerabilities/kinds/worth.ts';
import type { Finding } from '../../../src/vulnerabilities/sarif.ts';
import type { ReadTarget } from '../../../src/vulnerabilities/scan.ts';
import { ago, DAY, digest, finding, imageTarget, NOW, reading, updated, WAITS, type World } from './reading.ts';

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

  it('counts an image that gives no time it was made from the scan’s first sight, as any other', async () => {
    const { kind, said } = made({
      tags: TAGS,
      images: { 'postgres:18.8': {} },
      digests: { 'postgres:18.8': digest('b') },
    });
    expect(await kind.fix(HIGH, TARGET)).toEqual({
      release: { target: { kind: 'image', tag: '18.8', digest: digest('b') }, sighted: true, brings: 0 },
    });
    expect(said).toEqual([]);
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

/** Playwright's image, which is one release with its library (registry.ts's `LIBRARIES`): 1.66.0 pinned, 1.66.1 out. */
describe('an image that is one release with a library', () => {
  const IMAGE = 'mcr.microsoft.com/playwright';
  const LIBRARY = ['playwright', 'playwright-core', '@playwright/test'];
  const PINNED = `${IMAGE}:v1.66.0-noble@${digest('a')}`;
  const NEWER = `${IMAGE}:v1.66.1-noble`;
  const target = imageTarget(PINNED);
  const critical = finding(PINNED, 'CVE-2099-1', 'CRITICAL');
  const medium = finding(PINNED, 'CVE-2099-2', 'MEDIUM', { package: 'zlib' });
  /** A lockfile that resolves the library at a release, or none of it. */
  const lockfile = (release?: string) => ({
    'pnpm-lock.yaml': [
      "lockfileVersion: '9.0'\n\npackages:\n",
      ...(release ? LIBRARY.map((name) => (name.startsWith('@') ? `'${name}@${release}'` : `${name}@${release}`)) : [])
        .concat('semver@7.8.6')
        .map((entry) => `  ${entry}:\n    resolution: {integrity: sha512-x}\n`),
    ].join('\n'),
  });
  /** When npm published each package of the library at 1.66.1. */
  const npm = (at: string, over: Record<string, string> = {}) => ({
    ...Object.fromEntries(LIBRARY.map((name) => [`${name}@1.66.1`, at])),
    ...over,
  });
  const world = (more: World = {}): World => ({
    files: lockfile('1.66.0'),
    tags: { [IMAGE]: ['v1.66.0-noble', 'v1.66.1-noble'] },
    images: { [NEWER]: { created: ago(30) } },
    digests: { [NEWER]: digest('b') },
    ...more,
  });
  const fixed = (given: World, brought?: () => number | undefined) =>
    made(given, [critical, medium], [target], brought);
  /** The day a fix found for the Critical is installable, by the table of waits: its one day, from what it brings. */
  const installable = (found: Found | undefined) => {
    const place = { kind: target.kind, name: IMAGE, pin: { file: target.file, line: 1 }, from: 'v1.66.0-noble' };
    return waited([found], [critical], [place], new Set(), WAITS, NOW).at[0] ?? Number.NaN;
  };
  const hoursAgo = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
  const brings = (day: string) => ({ release: { target: { tag: 'v1.66.1-noble' }, brings: Date.parse(day) } });
  /** The routine update of the pin the day its tag and its content have waited, the scan having seen both at `NOW`. */
  const behind = async (given: World, brought?: () => number | undefined) => {
    const first = await updated(made(given, [], [target]).kind.updates, [target]);
    const kept = { last: first.records, now: NOW + 7 * DAY };
    return updated(made(given, [], [target], brought).kind.updates, [target], kept);
  };

  it('brings that release of its library, and is no fix until npm has had it the fix’s days', async () => {
    // Published eleven hours before the scan: a Critical's fix waits its one day from then, whatever the image's own.
    const young = fixed(world({ published: npm(hoursAgo(11)) }));
    const found = await young.kind.fix(critical, target);
    expect(found).toMatchObject(brings(hoursAgo(11)));
    expect(installable(found)).toBe(NOW + 13 * 3_600_000);
    // Published two days before it: the library has waited the day.
    const old = fixed(world({ published: npm(ago(2)) }));
    expect(installable(await old.kind.fix(critical, target))).toBeLessThanOrEqual(NOW);
  });

  it('counts from the latest of its packages’ publish times, each asked of npm once a run', async () => {
    const { kind, asked } = fixed(world({ published: npm(ago(5), { 'playwright-core@1.66.1': ago(2) }) }));
    expect(await kind.fix(critical, target)).toMatchObject(brings(ago(2)));
    expect(await kind.fix(medium, target)).toMatchObject(brings(ago(2)));
    expect(asked.filter((each) => each.startsWith('published'))).toEqual(
      LIBRARY.map((name) => `published ${name}@1.66.1`),
    );
  });

  it('is not listed as merely behind until npm has had its library a routine update’s days', async () => {
    // The tag and its content have waited their seven days; the library came out a day before the scan.
    const young = await behind(world({ published: npm(ago(-6)) }));
    expect(young.outcomes).toEqual(['waiting']);
    expect(young.behind).toEqual([]);
    const old = await behind(world({ published: npm(ago(1)) }));
    expect(old.behind).toMatchObject([
      { name: IMAGE, to: { kind: 'image', tag: 'v1.66.1-noble', digest: digest('b') } },
    ]);
  });

  it('waits for the later of its library and the Node it runs, where it brings both', async () => {
    const node = (day: string) => () => Date.parse(day);
    const library = fixed(world({ published: npm(ago(2)) }), node(ago(5)));
    expect(await library.kind.fix(critical, target)).toMatchObject(brings(ago(2)));
    const runs = fixed(world({ published: npm(ago(5)) }), node(ago(2)));
    expect(await runs.kind.fix(critical, target)).toMatchObject(brings(ago(2)));
    // A Node mise may not install is no fix, whatever its library, and npm is not asked.
    const none = fixed(world({ published: npm(ago(5)) }), () => undefined);
    expect(await none.kind.fix(critical, target)).toBeUndefined();
    expect(none.asked.filter((each) => each.startsWith('published'))).toEqual([]);
  });

  it('brings no library where the lockfile resolves none of it, or holds it at that release already', async () => {
    for (const files of [lockfile(), lockfile('1.66.1'), {}]) {
      const { kind, asked, said } = fixed(world({ files }));
      expect(await kind.fix(critical, target)).toMatchObject({ release: { brings: 0 } });
      expect(asked.filter((each) => each.startsWith('published'))).toEqual([]);
      expect(said).toEqual([]);
    }
    expect((await behind(world({ files: lockfile() }))).outcomes).toEqual(['listed']);
  });

  it('is never moved to a release of its library npm has not published, and the log says so once', async () => {
    const { 'playwright@1.66.1': _, ...partly } = npm(ago(9));
    const warning = `::warning::${NEWER} brings its library at 1.66.1, which npm has not published: no fix to count from.`;
    const { kind, said } = fixed(world({ published: partly }));
    expect(await kind.fix(critical, target)).toBeUndefined();
    expect(await kind.fix(medium, target)).toBeUndefined();
    expect(said).toEqual([warning]);
    const routine = await behind(world({ published: partly }));
    expect(routine.outcomes).toEqual(['waiting']);
    expect(routine.behind).toEqual([]);
  });

  it('is never moved to a tag that names no release of its library', async () => {
    const pin = `${IMAGE}:noble@${digest('a')}`;
    const [named, found] = [imageTarget(pin), finding(pin, 'CVE-2099-1')];
    const given = { images: { [`${IMAGE}:noble`]: { created: ago(30) } }, published: npm(ago(9)) };
    const { kind, said } = made(given, [found], [named]);
    expect(await kind.fix(found, named)).toBeUndefined();
    expect(said).toEqual([
      `::warning::${IMAGE}:noble names no release of its library the scan can read: no fix to count from.`,
    ]);
  });

  it('has no fix and no routine update the day npm does not answer, which the scan names as a source not read', async () => {
    const { kind, answers, said } = fixed(world({ npmDown: true }));
    await expect(kind.fix(critical, target)).rejects.toBeInstanceOf(Unanswered);
    await expect(kind.fix(medium, target)).rejects.toBeInstanceOf(Unanswered);
    expect([...answers.unanswered.keys()]).toEqual(["npm's registry"]);
    expect(said).toEqual([]);
    await expect(behind(world({ npmDown: true }))).rejects.toThrow("npm's registry could not be read");
  });
});

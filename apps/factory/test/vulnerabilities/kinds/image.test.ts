import { describe, expect, it } from 'vitest';
import { Unanswered } from '../../../src/vulnerabilities/kinds/answers.ts';
import { images, UNBUILT_DAYS } from '../../../src/vulnerabilities/kinds/image.ts';
import type { Found } from '../../../src/vulnerabilities/kinds/release.ts';
import { waited } from '../../../src/vulnerabilities/kinds/wait.ts';
import { comparison } from '../../../src/vulnerabilities/kinds/worth.ts';
import type { Finding } from '../../../src/vulnerabilities/sarif.ts';
import type { ReadTarget } from '../../../src/vulnerabilities/scan.ts';
import type { StateSeen } from '../../../src/vulnerabilities/state.ts';
import { ago, DAY, digest, finding, imageTarget, NOW, reading, sighted, updated, type World } from './reading.ts';

/** An image (kinds/image.ts), on its registry's tags and digests, the scan's first sights, and Trivy's reading. */
const PIN = `postgres:18.6@${digest('a')}`;
const TARGET = imageTarget(PIN);
const HIGH = finding(PIN, 'CVE-2099-1');
const MEDIUM = finding(PIN, 'CVE-2099-2', 'MEDIUM', { package: 'zlib' });
const SLACK = 2 * 3_600_000;
const made = (
  world: World,
  findings: Finding[] = [HIGH, MEDIUM],
  targets: ReadTarget[] = [TARGET],
  /** The day the Node the image runs was released: 0 where it brings none, nothing where mise may not install it. */
  brought: () => number | undefined = () => 0,
  last: StateSeen[] = [],
  now = NOW,
) => {
  const read = reading(world);
  const seen = sighted(last, now);
  const compare = comparison(findings, targets, new Set());
  const node = { brought: async () => brought() };
  return { ...read, seen, kind: images({ ...read, compare, sightings: seen, now }, node) };
};
/** The scan's first sight of each tag's digest (`<repository>:<tag>@<digest>`), the days ago given. */
const seenAgo = (days: number, served: Record<string, string>) =>
  Object.entries(served).map(([tag, letter]) => ({ what: `${tag}@${digest(letter)}`, seen: ago(days) }));
/** Postgres's 18 line, the pin's own tag serving what it holds. */
const LINE = (more: Record<string, string> = {}): World => ({
  tags: { postgres: ['18.5', '18.6', '18.7', '18.8', '19.0'] },
  digests: { 'postgres:18.6': digest('a'), 'postgres:18.7': digest('c'), 'postgres:18.8': digest('b'), ...more },
});

describe('an image', () => {
  it('pinned by its digest alone has no line, and asks its registry nothing', async () => {
    const bare = imageTarget(`postgres@${digest('a')}`);
    const { kind, asked } = made(LINE(), [HIGH], [bare]);
    expect([await kind.fix(HIGH, bare), asked]).toEqual([undefined, []]);
  });

  it('is fixed by its target, the newest tag on its line that has waited, at the digest it serves, alone scanned', async () => {
    const { kind, asked } = made(
      { ...LINE(), images: { 'postgres:18.8': { created: ago(4), has: ['zlib CVE-2099-2 MEDIUM'] } } },
      [HIGH, MEDIUM],
      [TARGET],
      () => 0,
      seenAgo(8, { 'postgres:18.8': 'b', 'postgres:18.7': 'c' }),
    );
    expect(await kind.fix(HIGH, TARGET)).toEqual({
      release: { target: { kind: 'image', tag: '18.8', digest: digest('b') }, day: Date.parse(ago(8)) - SLACK },
    });
    // What the target still has is no fix of it there, and no other tag is scanned for it.
    expect(await kind.fix(MEDIUM, TARGET)).toBeUndefined();
    expect(asked).toEqual(['tags postgres', 'digest postgres:18.8', 'image postgres:18.8']);
  });

  it('is fixed by the oldest younger tag that clears it, dated by first sight whatever the image says', async () => {
    const { kind } = made({
      ...LINE(),
      images: {
        'postgres:18.7': { created: ago(400), has: ['openssl CVE-2099-1'] },
        'postgres:18.8': { created: ago(400), has: ['zlib CVE-2099-2 MEDIUM'] },
      },
    });
    expect(await kind.fix(HIGH, TARGET)).toEqual({
      release: { target: { kind: 'image', tag: '18.8', digest: digest('b') }, day: NOW - SLACK },
    });
  });

  it('refuses releases that have not the finding and are no better than the pin, by the pin’s name', async () => {
    const { kind } = made({
      ...LINE(),
      tags: { postgres: ['18.6', '18.7'] },
      images: { 'postgres:18.7': { created: ago(9), has: ['curl CVE-2099-9', 'zlib CVE-2099-2 MEDIUM'] } },
    });
    expect(await kind.fix(HIGH, TARGET)).toEqual({ refused: 'postgres 18.6' });
  });

  it('refuses its target where it still has the finding and is worse than the pin, and leaves it routine if not', async () => {
    const world = (has: string[]) =>
      made(
        { ...LINE(), images: { 'postgres:18.8': { created: ago(4), has } } },
        [HIGH, MEDIUM],
        [TARGET],
        () => 0,
        seenAgo(8, { 'postgres:18.8': 'b', 'postgres:18.7': 'c' }),
      ).kind;
    // A High more than the pin: the pin waits for a better release.
    const worse = world(['openssl CVE-2099-1', 'curl CVE-2099-9', 'zlib CVE-2099-2 MEDIUM']);
    expect(await worse.fix(HIGH, TARGET)).toEqual({ refused: 'postgres 18.6' });
    // As many as the pin at each severity: no fix, and the routine listing moves the pin there.
    const same = world(['openssl CVE-2099-1', 'curl CVE-2099-9 MEDIUM']);
    expect(await same.fix(HIGH, TARGET)).toBeUndefined();
  });

  it('waits for the Node it brings as well, and is never moved to one that runs a Node mise may not install', async () => {
    const world = { ...LINE(), tags: { postgres: ['18.6', '18.8'] }, images: { 'postgres:18.8': { created: ago(4) } } };
    const brings = made(world, [HIGH], [TARGET], () => Date.parse(ago(2)), seenAgo(8, { 'postgres:18.8': 'b' }));
    expect(await brings.kind.fix(HIGH, TARGET)).toMatchObject({ release: { day: Date.parse(ago(2)) } });
    const none = made(world, [HIGH], [TARGET], () => undefined, seenAgo(8, { 'postgres:18.8': 'b' }));
    expect(await none.kind.fix(HIGH, TARGET)).toBeUndefined();
  });

  it('is a line no longer built where its tag is no version and nobody has made its image for half a year', async () => {
    const pin = `example/app:stable@${digest('a')}`;
    const [target, found] = [imageTarget(pin), finding(pin, 'CVE-2099-1')];
    const built = ago(UNBUILT_DAYS + 30);
    const { kind } = made(
      {
        digests: { 'example/app:stable': digest('a') },
        images: { 'example/app:stable': { created: built, has: ['openssl CVE-2099-1'] } },
      },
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
    const { kind } = made({ ...LINE(), digests: { [`postgres@${digest('b')}`]: digest('b') } });
    expect(await kind.gone({ tag: '18.8', digest: digest('b') }, TARGET)).toBeUndefined();
    expect(await kind.gone({ tag: '18.9', digest: digest('b') }, TARGET)).toEqual({
      name: 'postgres:18.9',
      what: 'listed',
    });
  });
});

describe('an image that is merely behind', () => {
  const served = (letter: string): World => ({
    tags: { postgres: ['18.6', '18.8'] },
    digests: { 'postgres:18.6': digest('a'), 'postgres:18.8': digest(letter) },
  });
  /** The pin's listing at a time, over the first sights given. */
  const on = (given: World, last: StateSeen[] = [], now = NOW, brought?: () => number | undefined) =>
    updated(made(given, [], [TARGET], brought, last, now).kind.updates, [TARGET], { now });
  /** The first sights a day's listing keeps for the next. */
  const keeps = async (given: World) => {
    const today = made(given, [], [TARGET]);
    await updated(today.kind.updates, [TARGET]);
    return today.seen.kept(false);
  };

  it('waits from the day the scan first saw the digest its tag serves, and lists at it once that has waited', async () => {
    const first = await on(served('b'));
    expect(first.outcomes).toEqual(['waiting']);
    expect(first.pins).toMatchObject([{ name: 'postgres', from: '18.6', held: [digest('a')], parts: [PIN] }]);
    const later = await on(served('b'), await keeps(served('b')), NOW + 7 * DAY);
    expect(later.behind).toMatchObject([{ name: 'postgres', to: { kind: 'image', tag: '18.8', digest: digest('b') } }]);
  });

  it('moves to the digest a tag served a week ago where it is pushed again, while its registry still serves it', async () => {
    const still = { ...served('e'), digests: { ...served('e').digests, [`postgres@${digest('b')}`]: digest('b') } };
    const pushed = await on(still, await keeps(served('b')), NOW + 7 * DAY);
    expect(pushed.behind).toMatchObject([
      { name: 'postgres', to: { kind: 'image', tag: '18.8', digest: digest('b') } },
    ]);
    // One the registry no longer serves is no target: the wait is the new digest's own.
    const gone = await on(served('e'), await keeps(served('b')), NOW + 7 * DAY);
    expect(gone.outcomes).toEqual(['waiting']);
    expect(gone.behind).toEqual([]);
  });

  /** The pin's own tag, pushed again every three days from the first: b on day 0, c on day 3, d on day 6, and on. */
  const repushed = (day: number): World => {
    const letters = 'bcdefgh'.slice(0, Math.floor(day / 3) + 1);
    return {
      tags: { postgres: ['18.6'] },
      digests: {
        'postgres:18.6': digest(letters.at(-1) ?? ''),
        ...Object.fromEntries([...letters].map((letter) => [`postgres@${digest(letter)}`, digest(letter)])),
      },
    };
  };
  const own = (letter: string) => `postgres:18.6@${digest(letter)}`;

  it('moves, where its tag is pushed again more often than the wait, to the digest first seen seven days before', async () => {
    // What the pin holds is what the tag served the day before.
    let last: StateSeen[] = [{ what: own('a'), seen: ago(1) }];
    const days: (string | undefined)[] = [];
    for (let day = 0; day <= 13; day++) {
      const today = made(repushed(day), [], [TARGET], undefined, last, NOW + day * DAY);
      const { behind } = await updated(today.kind.updates, [TARGET], { now: NOW + day * DAY });
      const [to] = behind.map((each) => each.to);
      days.push(to?.kind === 'image' && to.tag === '18.6' ? to.digest.slice(7, 8) : undefined);
      last = today.seen.kept(false);
    }
    // Never what the pin holds, and from the seventh day the newest digest that has waited, though the tag serves another.
    expect(days).toEqual([...Array(7).fill(undefined), 'b', 'b', 'b', 'c', 'c', 'c', 'd']);
    // The tag's digests are kept down to the newest that has waited, with what the pin holds: older ones drop out.
    expect(last.map((each) => each.what)).toEqual(['a', 'd', 'e', 'f'].map(own));
  });

  it('never moves to a digest of its own tag the scan saw before what the pin holds, however long it has waited', async () => {
    const before = [
      { what: own('z'), seen: ago(10) },
      { what: own('a'), seen: ago(9) },
    ];
    const world = { ...repushed(0), digests: { ...repushed(0).digests, [`postgres@${digest('z')}`]: digest('z') } };
    const listed = await on(world, before);
    expect(listed.outcomes).toEqual(['waiting']);
    expect(listed.behind).toEqual([]);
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
    expect((await on(served('b'), seenAgo(8, { 'postgres:18.8': 'b' }), NOW, () => undefined)).behind).toEqual([]);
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
    digests: { [NEWER]: digest('b'), [`${IMAGE}:v1.66.0-noble`]: digest('a') },
    ...more,
  });
  /** The scan first saw the newer tag's digest eight days ago: the image itself has waited. */
  const SEEN = seenAgo(8, { [NEWER]: 'b' });
  const fixed = (given: World, brought?: () => number | undefined) =>
    made(given, [critical, medium], [target], brought, SEEN);
  /** The day a fix found for the Critical is installable: seven days from what it brings. */
  const installable = (found: Found | undefined) => {
    return waited([found]).at[0] ?? Number.NaN;
  };
  const hoursAgo = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
  const brings = (day: string) => ({ release: { target: { tag: 'v1.66.1-noble' }, day: Date.parse(day) } });
  /** The routine update of the pin, the image itself having waited. */
  const behind = (given: World) => updated(made(given, [], [target], undefined, SEEN).kind.updates, [target]);

  it('brings that release of its library, and is no fix until npm has had it seven days', async () => {
    // Published eleven hours before the scan: a Critical's fix waits seven days from then, whatever the image's own.
    const young = fixed(world({ published: npm(hoursAgo(11)) }));
    const found = await young.kind.fix(critical, target);
    expect(found).toMatchObject(brings(hoursAgo(11)));
    expect(installable(found)).toBe(NOW + 7 * DAY - 11 * 3_600_000);
    // Published eight days before it: the library has waited.
    const old = fixed(world({ published: npm(ago(8)) }));
    expect(installable(await old.kind.fix(critical, target))).toBeLessThanOrEqual(NOW);
  });

  it('counts from the latest of its packages’ publish times, each asked of npm once a run', async () => {
    const { kind, asked } = fixed(world({ published: npm(ago(5), { 'playwright-core@1.66.1': ago(2) }) }));
    expect(await kind.fix(critical, target)).toMatchObject(brings(ago(2)));
    expect(await kind.fix(medium, target)).toMatchObject(brings(ago(2)));
    expect(asked.filter((each) => each.startsWith('versions'))).toEqual(LIBRARY.map((name) => `versions ${name}`));
  });

  it('is not listed as merely behind until npm has had its library seven days', async () => {
    // The image has waited its seven days; the library came out eleven hours before the scan.
    const young = await behind(world({ published: npm(hoursAgo(11)) }));
    expect(young.outcomes).toEqual(['waiting']);
    expect(young.behind).toEqual([]);
    const old = await behind(world({ published: npm(ago(8)) }));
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
    expect(none.asked.filter((each) => each.startsWith('versions'))).toEqual([]);
  });

  it('brings no library where the lockfile resolves none of it, or holds it at that release already', async () => {
    for (const files of [lockfile(), lockfile('1.66.1'), {}]) {
      const { kind, asked, said } = fixed(world({ files }));
      expect(await kind.fix(critical, target)).toMatchObject({ release: { day: Date.parse(ago(8)) - SLACK } });
      expect(asked.filter((each) => each.startsWith('versions'))).toEqual([]);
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
    expect((await behind(world({ published: partly }))).behind).toEqual([]);
  });

  it('is never moved to a tag that names no release of its library', async () => {
    const pin = `${IMAGE}:noble@${digest('a')}`;
    const [named, found] = [imageTarget(pin), finding(pin, 'CVE-2099-1')];
    const given = {
      digests: { [`${IMAGE}:noble`]: digest('b') },
      images: { [`${IMAGE}:noble`]: { created: ago(30) } },
      published: npm(ago(9)),
    };
    // The tag served what the pin holds before it was pushed again eight days ago.
    const seen = [...seenAgo(9, { [`${IMAGE}:noble`]: 'a' }), ...seenAgo(8, { [`${IMAGE}:noble`]: 'b' })];
    const { kind, said } = made(given, [found], [named], undefined, seen);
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
    expect((await behind(world({ npmDown: true }))).outcomes).toEqual(['unread']);
  });
});

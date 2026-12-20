import { describe, expect, it } from 'vitest';
import type { Left } from '../../../../policy/vulnerabilities.ts';
import * as policy from '../../../../policy/vulnerabilities.ts';
import { REPOSITORIES } from '../../src/github/config.ts';
import { assess, packageVersions, type Sources, stateOf, verdict } from '../../src/vulnerabilities/deadlines.ts';
import { readTarget } from '../../src/vulnerabilities/fixes.ts';
import type { PackageVersions } from '../../src/vulnerabilities/kinds/answers.ts';
import { TAGS } from '../../src/vulnerabilities/kinds/image.ts';
import { directs } from '../../src/vulnerabilities/kinds/package.ts';
import { APP, isRoutine, moves, movesFile, pinsOf, table } from '../../src/vulnerabilities/moves.ts';
import { sealedDay } from '../../src/vulnerabilities/read-moves.ts';
import { leftAlone, type Policy, recorded, routine, summary } from '../../src/vulnerabilities/routine.ts';
import type { Finding } from '../../src/vulnerabilities/sarif.ts';
import type { Handoff, ReadTarget } from '../../src/vulnerabilities/scan.ts';
import {
  newKey,
  open,
  readKey,
  STATE_VERSION,
  type State,
  type StateRoutine,
  seal,
} from '../../src/vulnerabilities/state.ts';

/**
 * The pins that are merely behind (routine.ts), on an invented list and the registries' recorded answers, read through
 * the scan's own judgement (`assess`), so each pin is named as a finding on it would be.
 */
const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = Date.parse('2026-11-10T04:30:00Z');
const REPOSITORY = 'the-roganator/cv-software-factory';
const ago = (days: number, now = NOW) => new Date(now - days * DAY).toISOString();
const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
/** The policy's listing, leaving nothing alone: every release waits the policy's seven days. */
const POLICY: Policy = { leave: [] };
/** The tag a record's target names. */
const readTag = (to: string) => {
  const target = readTarget(to);
  return target?.kind === 'image' ? target.tag : undefined;
};

interface World {
  targets: ReadTarget[];
  findings?: Finding[];
  files?: Record<string, string>;
  tags?: Record<string, string[]>;
  /** Each tag's index digest, by `<repository>:<tag>`. */
  digests?: Record<string, string>;
  /** How many days ago the scan first ran over this world: that run's records are the last state's. */
  waited?: number | undefined;
  /** Each package's releases, by its name. */
  packages?: Record<string, PackageVersions>;
  charts?: Record<string, { version: string; created: string }[]>;
  renders?: Record<string, string>;
  k3s?: Record<string, { published: string; images: string[] }>;
  /** The Node release the image at `<repository>@<digest>` runs, and Node's releases. */
  runs?: Record<string, string>;
  releases?: { version: string; date: string }[];
  /** Lookups that fail, by what is asked (`tags example/image`). */
  down?: string[];
  /** Digests the registry no longer has, asked for by themselves. */
  gone?: string[];
  policy?: Policy | undefined;
  last?: StateRoutine[];
  repository?: string;
  minimumReleaseAge?: number;
}

function sourcesOf(world: World) {
  const asked: string[] = [];
  const ask = (what: string) => {
    asked.push(what);
    if (world.down?.includes(what)) throw new Error(`${what}: 503 for example-secret`);
  };
  // A digest asked for by itself is that digest, while the registry has it; a tag's is what the world serves.
  const digestOf = (reference: string) => {
    const own = /@(sha256:[0-9a-f]{64})$/.exec(reference)?.[1];
    if (own && world.gone?.includes(own)) throw new Error(`${reference}: MANIFEST_UNKNOWN`);
    return own ?? world.digests?.[reference] ?? digest('d');
  };
  const sources: Sources = {
    published: async () => undefined,
    async versions(name) {
      ask(`versions ${name}`);
      return world.packages?.[name];
    },
    releases: async () => world.releases ?? [],
    async tags(repository) {
      ask(`tags ${repository}`);
      return world.tags?.[repository] ?? [];
    },
    async image(reference) {
      throw new Error(`${reference} was scanned for a routine move`);
    },
    async served(reference) {
      ask(`served ${reference}`);
      return digestOf(reference);
    },
    async digest(reference) {
      ask(`digest ${reference}`);
      return digestOf(reference);
    },
    manifests: async () => ({ digest: digest('f'), platforms: [] }),
    async chartVersions(_repo, chart) {
      ask(`chart ${chart}`);
      return world.charts?.[chart] ?? [];
    },
    async render(chart) {
      ask(`render ${chart.chart}@${chart.version}`);
      const text = world.renders?.[`${chart.chart}@${chart.version}`];
      if (text === undefined) throw new Error(`${chart.chart} ${chart.version}: does not render`);
      return text;
    },
    toolReleases: async () => [],
    tool: async () => undefined,
    async k3s(release) {
      ask(`k3s ${release}`);
      return world.k3s?.[release];
    },
    async node(image, at) {
      ask(`node ${image}@${at}`);
      return world.runs?.[`${image}@${at}`];
    },
    file: (path) => world.files?.[path],
    alerts: async () => [],
  };
  return { sources, asked };
}

/**
 * The scan over the world: what it judged, the pins it found behind, and the day's moves. Where the world says how
 * long ago the scan first ran over it, that run comes first, and its records are the last state's.
 */
async function listed(world: World, now = NOW) {
  if (world.waited === undefined || world.last) return run(world, now, world.last);
  const first = await run(world, now - world.waited * DAY, undefined);
  return run(world, now, first.records);
}

async function run(world: World, now: number, last: StateRoutine[] | undefined) {
  const repository = world.repository ?? REPOSITORY;
  const handoff: Handoff = {
    repository,
    started: new Date(now - 600_000).toISOString(),
    cache: '/nowhere',
    minimumReleaseAge: world.minimumReleaseAge,
    findings: world.findings ?? [],
    excepted: [],
    targets: world.targets,
  };
  const { sources, asked } = sourcesOf(world);
  const lines: string[] = [];
  const judged = await assess(handoff, sources, now, (line) => lines.push(line));
  const context = { repository, app: repository === APP, now };
  const before = asked.length;
  const listing = await routine({
    repository,
    targets: world.targets,
    kinds: judged.kinds,
    policy: 'policy' in world ? world.policy : POLICY,
    last,
    taken: pinsOf(moves(judged.judged, context)),
    now,
    log: (line) => lines.push(line),
  });
  const list = moves(judged.judged, context, listing.behind);
  return {
    judged,
    listing,
    list,
    routine: list.filter(isRoutine),
    records: recorded(listing.records, list),
    asked: asked.slice(before),
    lines,
    context,
  };
}

/** A third-party image under deploy/, pinned by tag and digest. */
const image = (reference: string, over: Partial<ReadTarget> = {}): ReadTarget => ({
  key: `deploy/x.yaml ${reference.split(/[:@]/)[0]}`,
  kind: 'third-party',
  file: 'deploy/x.yaml',
  label: reference,
  image: reference,
  name: reference,
  line: 12,
  ...over,
});
const PINNED = image(`example/image:2.17.0@${digest('a')}`);
/** A registry with a newer tag on the line, which the scan first saw the days ago given. */
const newer = (days: number): Partial<World> => ({
  tags: { 'example/image': ['2.16.9', '2.17.0', '2.18.1', '3.0.0', '2.19.0-rc1'] },
  digests: { 'example/image:2.18.1': digest('b') },
  waited: days,
});

describe('an image’s pin that is behind', () => {
  it('moves to the newest tag on its line, with the digest the registry serves, and scans nothing', async () => {
    const { routine: found, asked } = await listed({ targets: [PINNED], ...newer(8) });
    expect(found).toEqual([
      expect.objectContaining({
        name: 'example/image',
        pins: [{ file: 'deploy/x.yaml', line: 12 }],
        from: '2.17.0',
        to: { kind: 'image', tag: '2.18.1', digest: digest('b') },
        major: false,
        lane: 'worker',
        lockfile: false,
        results: [],
      }),
    ]);
    expect(asked).toEqual(['tags example/image', 'served example/image:2.18.1']);
  });

  it('is not behind at the line’s newest tag and the digest it has now, or with nothing newer listed', async () => {
    const current = {
      tags: { 'example/image': ['2.16.0', '2.17.0'] },
      digests: { 'example/image:2.17.0': digest('a') },
    };
    expect((await listed({ targets: [PINNED], ...current })).listing.counts).toMatchObject({ current: 1, listed: 0 });
    // A registry that no longer lists the pin's tag moves nothing back.
    const gone = { tags: { 'example/image': ['2.16.0'] } };
    expect((await listed({ targets: [PINNED], ...gone })).routine).toEqual([]);
    // A tag alone, with no digest to compare, is behind only for a newer tag.
    const bare = image('example/image:2.17.0');
    expect((await listed({ targets: [bare], ...current, digests: {} })).routine).toEqual([]);
  });

  it('is behind at the same tag once the registry serves another digest: a version’s, and a tag that is none', async () => {
    const rebuilt = {
      tags: { 'example/image': ['2.17.0'] },
      digests: { 'example/image:2.17.0': digest('c'), 'example/base:stable': digest('c') },
    };
    const first = await listed({ targets: [PINNED], ...rebuilt });
    expect(first.routine).toEqual([]);
    expect(first.records).toEqual([
      expect.objectContaining({ to: `image 2.17.0@${digest('c')}`, seen: '2026-11-10T04:30:00Z' }),
    ]);
    const later = await listed({ targets: [PINNED], ...rebuilt, last: first.records }, NOW + 7 * DAY);
    expect(later.routine[0]?.to).toEqual({ kind: 'image', tag: '2.17.0', digest: digest('c') });
    // The digest alone is asked, with the request no registry counts as a pull: no manifest, and no configuration.
    expect(later.asked).toEqual(['tags example/image', 'served example/image:2.17.0']);
    const named = image(`example/base:stable@${digest('a')}`);
    const seen = await listed({ targets: [named], ...rebuilt });
    const { routine: found, asked } = await listed({ targets: [named], ...rebuilt, last: seen.records }, NOW + 7 * DAY);
    expect(found[0]).toMatchObject({ from: 'stable', to: { kind: 'image', tag: 'stable', digest: digest('c') } });
    // A tag that is not a version has no line to list.
    expect(asked).toEqual(['served example/base:stable']);
  });

  it('lists a tag rebuilt every day on the seventh day, at the newest digest it has known its days', async () => {
    const rolling = image(`gcr.io/distroless/static:nonroot@${digest('a')}`);
    const serving = (letter: string, last?: StateRoutine[]): World => ({
      targets: [rolling],
      digests: { 'gcr.io/distroless/static:nonroot': digest(letter) },
      ...(last ? { last } : {}),
    });
    const seen = (letter: string, day: number) => ({
      target: `image nonroot@${digest(letter)}`,
      seen: new Date(NOW + day * DAY).toISOString().replace('.000Z', 'Z'),
    });
    // A new digest each day for the first seven days.
    const days = [await listed(serving('b'))];
    for (const [day, letter] of [...'cdef12'].entries())
      days.push(await listed(serving(letter, days.at(-1)?.records), NOW + (day + 1) * DAY));
    expect(days.map((day) => day.routine.length)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    // One record, with the day the pin was first seen behind its tag, and the first few digests the tag served, all
    // waiting.
    const day6 = days[6];
    expect(day6?.records).toEqual([
      {
        name: 'gcr.io/distroless/static',
        from: 'nonroot',
        to: `image nonroot@${digest('2')}`,
        pins: [{ file: 'deploy/x.yaml', line: 12 }],
        held: [digest('a')],
        seen: '2026-11-10T04:30:00Z',
        content: [seen('b', 0), seen('c', 1), seen('d', 2), seen('e', 3)],
      },
    ]);
    // The seventh day's digest is minutes old: the move lists at the first day's, which has waited, asked for by itself.
    const day7 = await listed(serving('3', day6?.records), NOW + 7 * DAY);
    expect(day7.routine[0]).toMatchObject({ to: { kind: 'image', tag: 'nonroot', digest: digest('b') } });
    expect(day7.asked).toEqual([
      'served gcr.io/distroless/static:nonroot',
      `served gcr.io/distroless/static@${digest('b')}`,
    ]);
    expect(day7.records).toEqual([
      {
        move: 1,
        ...day6?.records[0],
        to: `image nonroot@${digest('b')}`,
        content: [seen('b', 0), seen('c', 1), seen('d', 2), seen('e', 3), seen('3', 7)],
      },
    ]);
    // Still listed the next day, its days behind the tag, while the pin has not moved.
    const day8 = await listed(serving('4', day7.records), NOW + 8 * DAY);
    expect(day8.routine[0]?.to).toMatchObject({ digest: digest('c') });
    // A tag that stops being rebuilt lists at what it serves once that has waited its days.
    const day9 = await listed(serving('4', day8.records), NOW + 9 * DAY);
    const day10 = await listed(serving('4', day9.records), NOW + 10 * DAY);
    expect([day9, day10].map((day) => day.routine[0]?.to)).toMatchObject([
      { digest: digest('d') },
      { digest: digest('e') },
    ]);
    const day14 = await listed(serving('4', day10.records), NOW + 14 * DAY);
    expect(day14.routine[0]?.to).toMatchObject({ digest: digest('3') });
    const day15 = await listed(serving('4', day14.records), NOW + 15 * DAY);
    expect(day15.routine[0]?.to).toMatchObject({ digest: digest('4') });
    expect(day15.asked).toEqual(['served gcr.io/distroless/static:nonroot']);
  });

  it('never lists at a digest pushed after the tag’s wait: at the one it has known a day, or not yet', async () => {
    const world = (letter: string, last?: StateRoutine[], over: Partial<World> = {}): World => ({
      targets: [PINNED],
      tags: { 'example/image': ['2.17.0', '2.18.1'] },
      digests: { 'example/image:2.18.1': digest(letter) },
      ...(last ? { last } : {}),
      ...over,
    });
    const day0 = await listed(world('b'));
    const day7 = await listed(world('b', day0.records), NOW + 7 * DAY);
    expect(day7.routine[0]?.to).toEqual({ kind: 'image', tag: '2.18.1', digest: digest('b') });
    // The tag is pushed again, its seven days served: the move stays at what waited them.
    const pushed = await listed(world('c', day7.records), NOW + 7.5 * DAY);
    expect(pushed.routine.map((move) => move.to)).toEqual([{ kind: 'image', tag: '2.18.1', digest: digest('b') }]);
    // Where the registry no longer has that digest there is no move that day, and the new one lists once it has
    // waited its own.
    const dropped = await listed(world('c', day7.records, { gone: [digest('b')] }), NOW + 7.5 * DAY);
    expect(dropped.routine).toEqual([]);
    expect(dropped.listing.counts).toMatchObject({ waiting: 1, unread: 0 });
    // A registry that does not answer for it has not dropped it: the pin is unread that day, its record keeps the
    // digest, and the move lists at it once the registry is back.
    const silent = await listed(
      world('c', day7.records, { down: [`served example/image@${digest('b')}`] }),
      NOW + 7.5 * DAY,
    );
    expect(silent.routine).toEqual([]);
    expect(silent.listing.counts).toMatchObject({ waiting: 0, unread: 1 });
    expect(silent.listing.waits).toBeUndefined();
    expect(silent.records[0]?.content?.map((seen) => seen.target)).toContain(`image 2.18.1@${digest('b')}`);
    const back = await listed(world('c', silent.records), NOW + 8 * DAY);
    expect(back.routine.map((move) => move.to)).toEqual([{ kind: 'image', tag: '2.18.1', digest: digest('b') }]);
    // The listing says the pin waits for its content, by the digest that comes due first, and when.
    expect(dropped.listing.waits).toEqual([
      {
        kind: 'third-party',
        name: 'example/image',
        pins: [{ file: PINNED.file, line: PINNED.line }],
        from: '2.17.0',
        to: { kind: 'image', tag: '2.18.1', digest: digest('c') },
        until: NOW + 14.5 * DAY - 2 * HOUR,
      },
    ]);
    // A tag still inside its own days waits for those, not for its content; and a move listed waits for nothing.
    expect(day0.listing.waits).toBeUndefined();
    expect(day7.listing.waits).toBeUndefined();
    // A state written before it kept each digest's day has none: the tag has waited, and its content waits from now.
    const old = day0.records.map(({ content: _, ...record }) => record);
    const first = await listed(world('b', old), NOW + 7 * DAY);
    expect(first.routine).toEqual([]);
    expect(first.listing.waits).toEqual([
      expect.objectContaining({
        name: 'example/image',
        to: { kind: 'image', tag: '2.18.1', digest: digest('b') },
        until: NOW + 14 * DAY - 2 * HOUR,
      }),
    ]);
    expect(dropped.records[0]?.content).toEqual([
      { target: `image 2.18.1@${digest('c')}`, seen: '2026-11-17T16:30:00Z' },
    ]);
    expect((await listed(world('c', dropped.records), NOW + 14 * DAY)).routine).toEqual([]);
    const next = await listed(world('c', dropped.records), NOW + 14.5 * DAY);
    expect(next.routine[0]?.to).toEqual({ kind: 'image', tag: '2.18.1', digest: digest('c') });
  });

  it('counts a digest’s day from wherever the state first has it, and gives one from a state without them a day', async () => {
    const old: StateRoutine[] = [
      {
        name: 'example/image',
        from: '2.17.0',
        to: `image 2.18.1@${digest('b')}`,
        pins: [{ file: 'deploy/x.yaml', line: 12 }],
        held: [digest('a')],
        seen: ago(8),
      },
    ];
    const world: World = { targets: [PINNED], ...newer(0), waited: undefined, last: old };
    // A record written before the digests were kept: the tag has waited, and its digest is first seen today.
    const first = await listed(world);
    expect(first.routine).toEqual([]);
    expect(first.records[0]).toMatchObject({
      seen: '2026-11-02T04:30:00Z',
      content: [{ seen: '2026-11-10T04:30:00Z' }],
    });
    expect((await listed({ ...world, last: first.records }, NOW + 6 * DAY)).routine).toEqual([]);
    expect((await listed({ ...world, last: first.records }, NOW + 7 * DAY)).routine).toHaveLength(1);
    // A digest a finding's fix has waited on (state.ts's `sightings`) is no newer to the routine update.
    const { sources } = sourcesOf(world);
    const judged = await assess(
      { repository: REPOSITORY, started: ago(0), cache: '/nowhere', findings: [], excepted: [], targets: [PINNED] },
      sources,
      NOW,
    );
    const listing = await routine({
      repository: REPOSITORY,
      targets: [PINNED],
      kinds: judged.kinds,
      policy: POLICY,
      last: old,
      seen: new Map([[digest('b'), NOW - 7 * DAY]]),
      now: NOW,
    });
    expect(listing.behind.map((each) => each.to)).toEqual([{ kind: 'image', tag: '2.18.1', digest: digest('b') }]);
  });

  it('starts a rebuilt tag’s wait again only once the pin has moved', async () => {
    const at = (pin: string, serves: string, last: StateRoutine[] = []): World => ({
      targets: [image(`gcr.io/distroless/static:nonroot@${digest(pin)}`)],
      digests: { 'gcr.io/distroless/static:nonroot': digest(serves) },
      last,
    });
    const old: StateRoutine[] = [
      {
        move: 1,
        name: 'gcr.io/distroless/static',
        from: 'nonroot',
        to: `image nonroot@${digest('e')}`,
        pins: [{ file: 'deploy/x.yaml', line: 12 }],
        held: [digest('a')],
        seen: ago(3),
        content: [{ target: `image nonroot@${digest('e')}`, seen: ago(1) }],
      },
    ];
    // While the pin holds what it held, the record is its own: listed still, at the digest that has waited its days.
    expect((await listed(at('a', 'f', old))).routine[0]?.to).toMatchObject({ digest: digest('e') });
    // The pin moved to what was listed, and the tag serves that: nothing behind, and no record kept.
    const moved = await listed(at('e', 'e', old));
    expect(moved.listing.counts.current).toBe(1);
    expect(moved.records).toEqual([]);
    // Built again the day it moved: the record of the move made gives the new digest no day, and the wait is whole.
    const again = await listed(at('e', 'f', old));
    expect(again.routine).toEqual([]);
    expect(again.records[0]).toMatchObject({ to: `image nonroot@${digest('f')}`, seen: '2026-11-10T04:30:00Z' });
    expect((await listed(at('e', '1', again.records), NOW + 7 * DAY)).routine).toHaveLength(1);
    // The pin merged at day 3's digest while the state's last record is day 4's: the record is of the pin as it
    // was, by the digest it held, so the move is not listed again the day after it was made.
    const dayFour = [{ ...old[0], to: `image nonroot@${digest('f')}` } as StateRoutine];
    const merged = await listed(at('e', '2', dayFour));
    expect(merged.routine).toEqual([]);
    expect(merged.records).toEqual([
      expect.objectContaining({
        to: `image nonroot@${digest('2')}`,
        held: [digest('e')],
        seen: '2026-11-10T04:30:00Z',
      }),
    ]);
    // A newer tag is a release of its own, and takes no day from the tag it replaces.
    const tagged = await listed({
      targets: [PINNED],
      ...newer(1),
      last: [{ ...old[0], name: 'example/image', from: '2.17.0', to: `image 2.17.0@${digest('c')}` } as StateRoutine],
    });
    expect(tagged.routine).toEqual([]);
  });

  it('never crosses a major: a line keeps its first number, so Node’s and Postgres’s majors are no routine move', async () => {
    const node = image(`node:24.22.3-alpine3.24@${digest('a')}`, { kind: 'dockerfile', file: 'Dockerfile', line: 1 });
    const postgres = image(`postgres:18.7-alpine3.24@${digest('a')}`, { key: 'deploy/x.yaml postgres', line: 30 });
    const { routine: found, listing } = await listed({
      targets: [node, postgres],
      tags: {
        node: ['24.22.3-alpine3.24', '25.1.0-alpine3.24', '26.0.0-alpine3.24', '24.22.3-alpine3.25'],
        postgres: ['18.7-alpine3.24', '19.0-alpine3.24', '19.1-alpine3.24'],
      },
      digests: { 'node:24.22.3-alpine3.24': digest('a'), 'postgres:18.7-alpine3.24': digest('a') },
    });
    expect(found).toEqual([]);
    expect(listing.counts).toMatchObject({ pins: 2, current: 2 });
  });

  it('leaves an image the policy leaves, by its repository’s name, and asks nothing for it', async () => {
    const leave: Left[] = [
      { repository: 'all', image: 'example/image', reason: 'Its release moves a definition beside it, by hand.' },
    ];
    const {
      routine: found,
      asked,
      listing,
    } = await listed({
      targets: [PINNED],
      ...newer(9),
      policy: { ...POLICY, leave },
    });
    expect(found).toEqual([]);
    expect(asked).toEqual([]);
    expect(listing.counts.left).toBe(1);
    // A package of the same name is another thing.
    expect(leftAlone({ ...POLICY, leave }, REPOSITORY, { package: 'example/image' }, false)).toBeUndefined();
  });

  it('waits seven days from the day the scan first saw the pin behind the tag', async () => {
    const young = await listed({ targets: [PINNED], ...newer(6) });
    expect(young.routine).toEqual([]);
    expect(young.listing.counts).toMatchObject({ waiting: 1, listed: 0 });
    expect((await listed({ targets: [PINNED], ...newer(7) })).routine).toHaveLength(1);
  });

  it('counts the seventh day though that day’s scan starts minutes early, by two hours and no more', async () => {
    // First seen at 04:32 seven days ago and read at 04:30 today: seven of the daily scan's days.
    const early = await listed({ targets: [PINNED], ...newer(7 - 2 / 1440) });
    expect(early.routine).toHaveLength(1);
    expect((await listed({ targets: [PINNED], ...newer(7 - 3 / 24) })).routine).toEqual([]);
  });

  it('keeps the day it first saw a tag in the state, and lists nothing with no state to read', async () => {
    const world = { targets: [PINNED], ...newer(0), waited: undefined };
    const first = await listed(world);
    expect(first.routine).toEqual([]);
    expect(first.records).toEqual([
      {
        name: 'example/image',
        from: '2.17.0',
        to: `image 2.18.1@${digest('b')}`,
        pins: [{ file: 'deploy/x.yaml', line: 12 }],
        held: [digest('a')],
        seen: '2026-11-10T04:30:00Z',
        content: [{ target: `image 2.18.1@${digest('b')}`, seen: '2026-11-10T04:30:00Z' }],
      },
    ]);
    // The next days' runs read the record back: listed on the seventh day, never before, and the day never moves.
    const second = await listed({ ...world, last: first.records }, NOW + 6 * DAY);
    expect(second.routine).toEqual([]);
    expect(second.records[0]?.seen).toBe('2026-11-10T04:30:00Z');
    const third = await listed({ ...world, last: second.records }, NOW + 7 * DAY);
    expect(third.routine).toHaveLength(1);
    expect(third.records).toEqual([{ move: 1, ...first.records[0] }]);
    // With no state (a proving run, a state lost) the wait starts that day, however long the tag has been there.
    expect((await listed(world, NOW + 30 * DAY)).routine).toEqual([]);
  });

  it('never takes the day a publisher writes: an image that says it was made long ago waits from first sight', async () => {
    // Nothing of the image's configuration is asked, so a backdated one cannot list the day it appears.
    const { routine: found, asked } = await listed({ targets: [PINNED], ...newer(0) });
    expect(found).toEqual([]);
    expect(asked).toEqual(['tags example/image', 'served example/image:2.18.1']);
  });

  it('lists a newer tag that is built again while it waits, at the newest digest it has known its days', async () => {
    const serving = (letter: string, last?: StateRoutine[]): World => ({
      targets: [PINNED],
      tags: { 'example/image': ['2.17.0', '2.18.1'] },
      digests: { 'example/image:2.18.1': digest(letter) },
      ...(last ? { last } : {}),
    });
    const day0 = await listed(serving('b'));
    const day1 = await listed(serving('c', day0.records), NOW + DAY);
    const day2 = await listed(serving('1', day1.records), NOW + 2 * DAY);
    const day6 = await listed(serving('1', day2.records), NOW + 6 * DAY);
    expect([day0, day1, day2, day6].map((day) => day.routine.length)).toEqual([0, 0, 0, 0]);
    expect(day6.records).toEqual([
      expect.objectContaining({ to: `image 2.18.1@${digest('1')}`, seen: '2026-11-10T04:30:00Z' }),
    ]);
    const day7 = await listed(serving('e', day6.records), NOW + 7 * DAY);
    expect(day7.routine[0]?.to).toEqual({ kind: 'image', tag: '2.18.1', digest: digest('b') });
    // A tag newer still is another release, first seen the day it appears: the pin takes the newest that has waited.
    const next = serving('e', day7.records);
    next.tags = { 'example/image': ['2.17.0', '2.18.1', '2.19.0'] };
    const day8 = await listed(next, NOW + 8 * DAY);
    expect(day8.routine.map((move) => move.to)).toEqual([{ kind: 'image', tag: '2.18.1', digest: digest('c') }]);
    expect(day8.records.map((record) => [record.to, record.seen, record.move])).toEqual([
      [`image 2.18.1@${digest('c')}`, '2026-11-10T04:30:00Z', 1],
      [`image 2.19.0@${digest('d')}`, '2026-11-18T04:30:00Z', undefined],
    ]);
    // Once the newer tag has waited the pin takes it, and the older tag's record is dropped.
    const day15 = await listed({ ...next, last: day8.records }, NOW + 15 * DAY);
    expect(day15.routine.map((move) => move.to)).toEqual([{ kind: 'image', tag: '2.19.0', digest: digest('d') }]);
    expect(day15.records.map((record) => record.to)).toEqual([`image 2.19.0@${digest('d')}`]);
  });

  it('moves a line that tags every day to the newest tag that has waited seven days', async () => {
    const tagged = (count: number, last?: StateRoutine[]): World => ({
      targets: [PINNED],
      tags: { 'example/image': ['2.17.0', ...Array.from({ length: count }, (_, i) => `2.17.${i + 1}`)] },
      ...(last ? { last } : {}),
    });
    let last: StateRoutine[] | undefined;
    const days: (string | undefined)[] = [];
    for (let day = 0; day < 9; day++) {
      const found = await listed(tagged(day + 1, last), NOW + day * DAY);
      days.push(found.routine[0]?.to?.kind === 'image' ? found.routine[0].to.tag : undefined);
      last = found.records;
    }
    // The first day's tag on the eighth day, and each day after the tag seven days old: never the line's newest.
    expect(days).toEqual([...Array.from({ length: 7 }, () => undefined), '2.17.1', '2.17.2']);
    // The state has the tag listed and those that wait, and no tag older.
    expect(last?.map((record) => readTag(record.to))).toEqual(Array.from({ length: 7 }, (_, i) => `2.17.${i + 2}`));
    // A tag the registry no longer lists is waited on no longer.
    const pulled = tagged(9, last);
    pulled.tags = { 'example/image': (pulled.tags?.['example/image'] ?? []).filter((tag) => tag !== '2.17.2') };
    const without = await listed(pulled, NOW + 8 * DAY);
    expect(without.routine).toEqual([]);
    expect(without.records.map((record) => readTag(record.to))).toEqual(
      Array.from({ length: 7 }, (_, i) => `2.17.${i + 3}`),
    );
  });

  it('keeps a pin no more tags than a few: a line that tags faster takes no newer one up until one comes due', async () => {
    const at = (count: number, last?: StateRoutine[]): World => ({
      targets: [PINNED],
      tags: { 'example/image': ['2.17.0', ...Array.from({ length: count }, (_, i) => `2.17.${i + 1}`)] },
      ...(last ? { last } : {}),
    });
    // A new tag every run, twelve runs in two days.
    let last: StateRoutine[] | undefined;
    for (let run = 0; run < 12; run++) last = (await listed(at(run + 1, last), NOW + (run / 6) * DAY)).records;
    expect(last?.map((record) => readTag(record.to))).toEqual(Array.from({ length: TAGS }, (_, i) => `2.17.${i + 1}`));
    // The newest of those that has waited lists, and the next run takes the line's newest up in the room it left.
    const due = await listed(at(13, last), NOW + (7 + 3 / 6) * DAY);
    expect(due.routine.map((move) => move.to)).toMatchObject([{ tag: '2.17.4' }]);
    expect(due.records.map((record) => readTag(record.to))).toEqual(['2.17.4', '2.17.5', '2.17.6', '2.17.7', '2.17.8']);
    const after = await listed(at(13, due.records), NOW + (7 + 4 / 6) * DAY);
    expect(after.records.map((record) => readTag(record.to))).toContain('2.17.13');
  });

  it('waits, for an image that runs another Node, until mise may install that Node, as its fix does', async () => {
    const node = image(`node:24.22.1-trixie-slim@${digest('a')}`, { kind: 'dockerfile', file: 'Dockerfile', line: 1 });
    const world = (released: string): World => ({
      targets: [node],
      files: { 'mise.toml': 'minimum_release_age = "7d"\n[tools]\nnode = "24.22.1"\n' },
      tags: { node: ['24.22.1-trixie-slim', '24.23.0-trixie-slim', '24.23.0-alpine', '25.0.0-trixie-slim'] },
      digests: { 'node:24.23.0-trixie-slim': digest('b') },
      waited: 8,
      runs: { [`node@${digest('b')}`]: '24.23.0' },
      releases: [{ version: 'v24.23.0', date: released }],
    });
    expect((await listed(world('2026-11-08'))).routine).toEqual([]);
    const { routine: found } = await listed(world('2026-11-02'));
    expect(found[0]).toMatchObject({ name: 'node', from: '24.22.1-trixie-slim', lane: 'worker' });
    expect(found[0]?.to).toMatchObject({ tag: '24.23.0-trixie-slim' });
  });

  it('names the runtime stage of an image of ours by its Dockerfile, and never the image of ours itself', async () => {
    const ours: ReadTarget = {
      key: 'deploy/overlays/local/image/kustomization.yaml ghcr.io/the-roganator/cv-software-factory/console',
      kind: 'ours',
      file: 'deploy/overlays/local/image/kustomization.yaml',
      label: `ghcr.io/the-roganator/cv-software-factory/console@${digest('9')}`,
      image: `ghcr.io/the-roganator/cv-software-factory/console@${digest('9')}`,
      line: 9,
    };
    const runtime = `gcr.io/distroless/static:1.2.0@${digest('a')}`;
    const world: World = {
      targets: [ours, image(`ghcr.io/the-roganator/cv-software-factory/runner:1.0.0@${digest('9')}`)],
      files: { 'apps/console/Dockerfile': `FROM build:1 AS build\nFROM ${runtime}\n` },
      tags: { 'gcr.io/distroless/static': ['1.2.0', '1.3.0'] },
      digests: { 'gcr.io/distroless/static:1.3.0': digest('b') },
      waited: 9,
    };
    const { routine: found, asked } = await listed(world);
    expect(found).toEqual([
      expect.objectContaining({
        name: 'gcr.io/distroless/static',
        pins: [{ file: 'apps/console/Dockerfile', line: 2 }],
        from: '1.2.0',
      }),
    ]);
    expect(asked.filter((each) => each.includes('the-roganator'))).toEqual([]);
  });

  it('has the name, the pin and the `from` a finding on the same pin has, and no move where a finding’s has it', async () => {
    const finding: Finding = {
      item: PINNED.key,
      listed: PINNED.name,
      label: PINNED.label,
      file: PINNED.file,
      line: 12,
      type: 'debian',
      package: 'libexample',
      installed: '1.0-1',
      advisory: 'CVE-2099-20002',
      severity: 'HIGH',
    };
    // A finding with no fix: no move of its own, and the pin's routine move is named as its place.
    const open = await listed({ targets: [PINNED], findings: [finding], ...newer(8) });
    const [where] = open.judged.judged;
    expect(open.routine[0]).toMatchObject({ name: where?.name, from: where?.from, pins: [where?.pin] });
    expect(open.routine[0]?.leaves.HIGH).toBe(1);
    // With a fix, the finding's move has the pin: nothing is asked for a routine one.
    const fixed = { ...finding, fixed: '1.0-2' };
    const { sources } = sourcesOf({ targets: [PINNED] });
    const served: string[] = [];
    // The digest the fix is at, first seen eight days ago: its content has waited, which this run alone could not show.
    const target = `image 2.18.1@${digest('d')}`;
    const state = {
      version: STATE_VERSION,
      repository: REPOSITORY,
      run: '1',
      findings: [],
      routine: [{ ...where, to: target, pins: [where?.pin], seen: ago(8), content: [{ target, seen: ago(8) }] }],
    } as unknown as State;
    const scanned: Sources = {
      ...sources,
      state: async () => ({ state }),
      tags: async () => ['2.17.0', '2.18.1'],
      image: async () => ({ Metadata: { ImageConfig: { created: ago(9) } }, Results: [] }),
      served: async (reference) => {
        served.push(reference);
        return sources.digest(reference);
      },
    };
    const handoff: Handoff = {
      repository: REPOSITORY,
      started: ago(0),
      cache: '/nowhere',
      findings: [fixed],
      excepted: [],
      targets: [PINNED],
    };
    const judged = await assess(handoff, scanned, NOW);
    const context = { repository: REPOSITORY, app: false, now: NOW };
    const taken = pinsOf(moves(judged.judged, context));
    const before = served.length;
    const listing = await routine({
      repository: REPOSITORY,
      targets: [PINNED],
      kinds: judged.kinds,
      policy: POLICY,
      taken,
      now: NOW,
    });
    expect(taken.size).toBe(1);
    expect(listing.behind).toEqual([]);
    expect(served.slice(before)).toEqual([]);
    expect(moves(judged.judged, context, listing.behind)).toHaveLength(1);
  });

  it('is one move of every pin of one image, an issue’s for a workflow’s pin, and the line’s in the app', async () => {
    const workflow = image(`example/image:2.17.0@${digest('a')}`, {
      kind: 'workflow',
      file: '.github/workflows/check.yml',
      line: 30,
    });
    const both = await listed({ targets: [PINNED, workflow], ...newer(8) });
    expect(both.routine).toHaveLength(1);
    expect(both.routine[0]).toMatchObject({
      pins: [
        { file: '.github/workflows/check.yml', line: 30 },
        { file: 'deploy/x.yaml', line: 12 },
      ],
      lane: 'issue',
    });
    expect((await listed({ targets: [workflow], ...newer(8) })).routine[0]?.lane).toBe('issue');
    expect((await listed({ targets: [PINNED], ...newer(8), repository: APP })).routine[0]?.lane).toBe('line');
  });

  it('lists nothing mise pins: k3d’s images move with the toolchain', async () => {
    const k3d = image('ghcr.io/k3d-io/k3d-proxy:5.8.3', { kind: 'k3d', file: 'mise.lock', line: 40 });
    const { routine: found, asked } = await listed({
      targets: [k3d],
      tags: { 'ghcr.io/k3d-io/k3d-proxy': ['5.8.3', '5.9.0'] },
    });
    expect(found).toEqual([]);
    expect(asked).toEqual([]);
  });
});

const CHART = { repo: 'https://charts.example', chart: 'grafana', version: '13.2.7', release: 'grafana', values: [] };
const chartTarget = (over: Partial<ReadTarget> = {}): ReadTarget => ({
  key: 'chart grafana docker.io/grafana/grafana',
  kind: 'chart',
  file: 'deploy/base/telemetry/grafana.yaml',
  label: 'docker.io/grafana/grafana:12.0.0',
  image: 'docker.io/grafana/grafana:12.0.0',
  name: 'grafana',
  line: 14,
  chart: CHART,
  ...over,
});
const RENDERED = 'image: docker.io/grafana/grafana:12.1.0\n';

describe('a chart that is behind', () => {
  it('moves to the newest version on its major that has waited and renders with our values', async () => {
    const targets = [
      chartTarget(),
      chartTarget({ key: 'chart grafana busybox', image: 'busybox:1.37', label: 'busybox:1.37' }),
    ];
    const index = (...versions: string[]) => ({
      // Every version says it was published long ago: the index's day is its publisher's, and is not taken.
      grafana: versions.map((version) => ({ version, created: ago(400) })),
    });
    // 13.8.0 does not render with our values: passed over, and said.
    const renders = { 'grafana@13.7.0': RENDERED, 'grafana@13.6.0': RENDERED };
    const first = await listed({ targets, renders, charts: index('13.2.7', '13.6.0', '13.7.0', '14.0.0') });
    expect(first.routine).toEqual([]);
    expect(first.listing.counts.waiting).toBe(1);
    expect(first.asked).toEqual(['chart grafana']);
    const later = index('13.2.7', '13.6.0', '13.7.0', '13.8.0', '13.9.1-beta.1', '14.0.0');
    const second = await listed({ targets, renders, charts: later, last: first.records }, NOW + DAY);
    later.grafana.push({ version: '13.9.0', created: ago(400) });
    const {
      routine: found,
      asked,
      lines,
      records,
    } = await listed({ targets, renders, charts: later, last: second.records }, NOW + 8 * DAY);
    expect(found).toEqual([
      expect.objectContaining({
        name: 'grafana',
        pins: [{ file: 'deploy/base/telemetry/grafana.yaml', line: 14 }],
        from: '13.2.7',
        to: { kind: 'chart', chart: 'grafana', version: '13.7.0', major: false },
        major: false,
        lane: 'worker',
      }),
    ]);
    expect(asked).toEqual(['chart grafana', 'render grafana@13.8.0', 'render grafana@13.7.0']);
    expect(lines.filter((line) => line.includes('does not render'))).toHaveLength(1);
    // Each release is kept with the day it was first seen; one still waiting, or passed over, has no move.
    expect(records.map((record) => [record.to, record.seen, record.move])).toEqual([
      ['chart grafana 13.7.0', '2026-11-10T04:30:00Z', 1],
      ['chart grafana 13.8.0', '2026-11-11T04:30:00Z', undefined],
      ['chart grafana 13.9.0', '2026-11-18T04:30:00Z', undefined],
    ]);
  });

  it('takes the next major only when its own has nothing newer, once it has waited a week', async () => {
    const world = (waited: number, ...more: string[]): World => ({
      targets: [chartTarget()],
      charts: { grafana: ['14.0.0', '14.3.1', '15.0.0', ...more].map((version) => ({ version, created: ago(400) })) },
      renders: { 'grafana@14.3.1': RENDERED, 'grafana@14.0.0': RENDERED, 'grafana@15.0.0': RENDERED },
      waited,
    });
    const major = await listed(world(7));
    expect(major.routine[0]).toMatchObject({
      to: { kind: 'chart', chart: 'grafana', version: '14.3.1', major: true },
      major: true,
      lane: 'worker',
    });
    // Its record says so, sealed, for a reader to hold the public move to.
    expect(major.records.find((record) => record.move === 1)).toMatchObject({
      to: 'chart grafana 14.3.1 (a major)',
      major: true,
    });
    expect((await listed(world(6))).routine).toEqual([]);
    // A newer release on the pinned major, however young, keeps the major out.
    const waiting = await listed(world(7, '13.3.0'));
    expect(waiting.routine).toEqual([]);
    expect(waiting.listing.counts.waiting).toBe(1);
  });

  it('takes a major at its newest release that has waited, as any release', async () => {
    const world = (waited: number[]): World => ({
      targets: [chartTarget()],
      charts: { grafana: ['13.2.7', '14.0.0', '14.0.1', '14.0.2'].map((version) => ({ version, created: ago(400) })) },
      renders: { 'grafana@14.0.0': RENDERED, 'grafana@14.0.1': RENDERED, 'grafana@14.0.2': RENDERED },
      // The days ago the scan first saw each of 14.0.0, 14.0.1 and 14.0.2.
      last: waited.map((days, at) => ({
        name: 'grafana',
        from: '13.2.7',
        to: `chart grafana 14.0.${at} (a major)`,
        pins: [{ file: 'deploy/base/telemetry/grafana.yaml', line: 14 }],
        seen: ago(days),
      })),
    });
    expect((await listed(world([6.9, 5, 2]))).routine).toEqual([]);
    expect((await listed(world([8, 7, 2]))).routine[0]?.to).toMatchObject({ version: '14.0.1', major: true });
    // A major that releases faster than the wait still comes due, at whichever release has waited.
    expect((await listed(world([7, 2, 1]))).routine[0]?.to).toMatchObject({ version: '14.0.0', major: true });
  });

  it('reads a pin written with a `v` as a fix for it does, and a major of any size', async () => {
    const pin = chartTarget({ chart: { ...CHART, version: 'v13.2.7' } });
    const { routine: found } = await listed({
      targets: [pin],
      charts: { grafana: ['13.2.7', '13.3.0'].map((version) => ({ version, created: ago(9) })) },
      renders: { 'grafana@13.3.0': RENDERED },
      waited: 7,
    });
    expect(found[0]).toMatchObject({ from: 'v13.2.7', to: { kind: 'chart', version: '13.3.0', major: false } });
    const big = '90071992547409930';
    const huge = chartTarget({ chart: { ...CHART, version: `${big}.0.0` } });
    const next = await listed({
      targets: [huge],
      charts: {
        grafana: [`${big}1.0.0`, `${big}2.0.0`, `${big}.0.1`].map((version) => ({ version, created: ago(9) })),
      },
      renders: { [`grafana@${big}.0.1`]: RENDERED },
      waited: 7,
    });
    expect(next.routine[0]?.to).toMatchObject({ version: `${big}.0.1`, major: false });
  });

  it('names the Makefile’s chart as its Applications’ are named, in the worker’s lane', async () => {
    const argocd = chartTarget({
      key: 'chart argocd quay.io/argoproj/argocd',
      file: 'Makefile',
      line: 7,
      name: 'argocd',
      image: 'quay.io/argoproj/argocd:v3.6.1',
      label: 'quay.io/argoproj/argocd:v3.6.1',
      chart: {
        repo: 'https://argoproj.github.io/argo-helm',
        chart: 'argo-cd',
        version: '10.9.5',
        release: 'argocd',
        values: [],
      },
    });
    const { routine: found } = await listed({
      targets: [argocd],
      charts: { 'argo-cd': [{ version: '10.9.6', created: ago(4) }] },
      waited: 7,
      renders: { 'argo-cd@10.9.6': 'image: quay.io/argoproj/argocd:v3.6.2\n' },
    });
    expect(found[0]).toMatchObject({
      name: 'argo-cd',
      pins: [{ file: 'Makefile', line: 7 }],
      from: '10.9.5',
      to: { kind: 'chart', chart: 'argo-cd', version: '10.9.6', major: false },
      lane: 'worker',
    });
  });

  it('moves an image one of its values files pins on the image’s own line, at that pin', async () => {
    const valued = chartTarget({
      image: `example/image:2.17.0@${digest('a')}`,
      label: `example/image:2.17.0@${digest('a')}`,
      pin: { file: 'deploy/base/telemetry/values.yaml', line: 5 },
    });
    const { routine: found } = await listed({ targets: [valued], ...newer(8) });
    expect(found).toEqual([
      expect.objectContaining({
        name: 'grafana: example/image',
        pins: [{ file: 'deploy/base/telemetry/values.yaml', line: 5 }],
        from: '2.17.0',
        to: { kind: 'image', tag: '2.18.1', digest: digest('b') },
      }),
    ]);
  });
});

describe('k3s behind', () => {
  const node: ReadTarget = image('rancher/k3s:v1.37.1-k3s1', { kind: 'k3s', file: 'deploy/k3d/cluster.yaml', line: 6 });
  const brought: ReadTarget = image('rancher/mirrored-pause:3.6', {
    kind: 'k3s-release',
    file: 'deploy/k3d/cluster.yaml',
    line: 6,
    list: 'https://github.com/k3s-io/k3s/releases/download/v1.37.1%2Bk3s1/k3s-images.txt',
  });
  const tags = {
    'rancher/k3s': ['v1.36.9-k3s1', 'v1.37.1-k3s1', 'v1.37.2-k3s1', 'v1.37.3-k3s1', 'v1.37.4-rc1-k3s1', 'v1.38.0-k3s1'],
  };

  it('moves to the newest published release on its line that has waited, in the cluster’s lane', async () => {
    const world: World = {
      targets: [node, brought],
      tags,
      k3s: {
        'v1.37.2+k3s1': { published: ago(10), images: [] },
        'v1.37.3+k3s1': { published: ago(2), images: [] },
      },
    };
    const { routine: found, asked } = await listed(world);
    expect(found).toEqual([
      expect.objectContaining({
        name: 'k3s',
        pins: [{ file: 'deploy/k3d/cluster.yaml', line: 6 }],
        from: 'v1.37.1+k3s1',
        to: { kind: 'k3s', release: 'v1.37.2+k3s1' },
        lane: 'cluster',
      }),
    ]);
    // What its release brings comes with it: no image of the list is looked up.
    expect(asked).toEqual(['tags rancher/k3s', 'k3s v1.37.3+k3s1', 'k3s v1.37.2+k3s1']);
  });

  it('comes due on a line that releases faster than the wait, at the newest release old enough', async () => {
    // Six releases after the pin, the five newest inside the wait: more than a count from the newest would reach.
    const line = ['v1.37.2', 'v1.37.3', 'v1.37.4', 'v1.37.5', 'v1.37.6', 'v1.37.7'];
    const world: World = {
      targets: [node],
      tags: { 'rancher/k3s': ['v1.37.1-k3s1', ...line.map((each) => `${each}-k3s1`)] },
      k3s: Object.fromEntries(line.map((each, at) => [`${each}+k3s1`, { published: ago(7 - at * 0.5), images: [] }])),
    };
    expect((await listed(world)).routine[0]?.to).toEqual({ kind: 'k3s', release: 'v1.37.2+k3s1' });
    expect((await listed(world, NOW - 0.1 * DAY)).routine).toEqual([]);
    // The same line half a day on: the next release has waited too, and is the move.
    expect((await listed(world, NOW + 0.5 * DAY)).routine[0]?.to).toEqual({ kind: 'k3s', release: 'v1.37.3+k3s1' });
  });

  it('is not behind at its line’s newest, and waits for a tag with no published release', async () => {
    expect(
      (await listed({ targets: [node], tags: { 'rancher/k3s': ['v1.37.1-k3s1', 'v1.38.0-k3s1'] } })).routine,
    ).toEqual([]);
    const unpublished = await listed({ targets: [node], tags });
    expect(unpublished.routine).toEqual([]);
    expect(unpublished.listing.counts.waiting).toBe(1);
  });
});

/** A lockfile as pnpm writes one: pnpm's own document first, then the workspace's. */
const lockfile = (importers: string, packages: string[]) =>
  [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    configDependencies: {}',
    '    packageManagerDependencies:',
    '      pnpm:',
    '        specifier: 12.16.1',
    '        version: 12.16.1',
    '',
    'packages:',
    '',
    '  pnpm@12.16.1:',
    '    resolution: {integrity: sha512-x}',
    '',
    '---',
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    importers,
    'packages:',
    '',
    ...packages.flatMap((each) => [`  ${each}:`, '    resolution: {integrity: sha512-x}', '']),
    'snapshots:',
    '',
    ...packages.flatMap((each) => [`  ${each}: {}`, '']),
  ].join('\n');
const dependency = (name: string, specifier: string, version: string) =>
  [`      ${name}:`, `        specifier: ${specifier}`, `        version: ${version}`].join('\n');
const LOCKFILE: ReadTarget = {
  key: 'lockfile pnpm-lock.yaml',
  kind: 'lockfile',
  file: 'pnpm-lock.yaml',
  label: 'pnpm-lock.yaml',
};
const releases = (versions: Record<string, number>, latest?: string): PackageVersions => ({
  ...(latest ? { latest } : {}),
  versions: Object.entries(versions).map(([version, days]) => ({ version, published: ago(days) })),
});
/** A workspace with one direct dependency, `example-a`, and what it brings. */
const direct = (specifier: string, version: string, packages: World['packages']): World => ({
  targets: [LOCKFILE],
  files: {
    'pnpm-lock.yaml': lockfile(
      ['  .:', '    dependencies:', dependency('example-a', specifier, `${version}(example-peer@1.0.0)`), ''].join(
        '\n',
      ),
      [`example-a@${version}`, 'example-indirect@1.0.0'],
    ),
  },
  packages: { 'example-indirect': releases({ '1.0.0': 90, '1.9.0': 30 }), ...packages },
});

describe('a lockfile’s package that is behind', () => {
  it('is a direct dependency alone, moved to the newest release its range admits that has waited', async () => {
    const world = direct('^1.2.0', '1.2.0', {
      'example-a': releases({ '1.2.0': 90, '1.3.0': 20, '1.4.0': 8, '1.5.0': 2, '2.0.0': 40, '1.6.0-beta.1': 30 }),
    });
    const { routine: found, asked } = await listed(world);
    expect(found).toEqual([
      expect.objectContaining({
        name: 'example-a',
        pins: [{ file: 'pnpm-lock.yaml', line: 30 }],
        from: '1.2.0',
        to: { kind: 'version', versions: ['1.4.0'] },
        major: false,
        lane: 'worker',
        lockfile: true,
      }),
    ]);
    // Neither pnpm itself, which mise pins, nor a package no importer names is asked for.
    expect(asked).toEqual(['versions example-a']);
  });

  it('waits seven days, and pnpm’s own wait where that is longer', async () => {
    const world = (days: number, minimumReleaseAge?: number): World => ({
      ...direct('^1.2.0', '1.2.0', { 'example-a': releases({ '1.2.0': 90, '1.3.0': days }) }),
      ...(minimumReleaseAge === undefined ? {} : { minimumReleaseAge }),
    });
    expect((await listed(world(6.99))).routine).toEqual([]);
    expect((await listed(world(7))).routine).toHaveLength(1);
    // npm's day is the registry's, not the scan's first sight: the slack of a scan that starts early is not taken off.
    expect((await listed(world(7 - 1 / 24))).routine).toEqual([]);
    expect((await listed(world(8, 10 * 1440))).routine).toEqual([]);
    expect((await listed(world(10, 10 * 1440))).routine).toHaveLength(1);
  });

  it('takes a release outside its range only when the range admits nothing newer: a major, after a week', async () => {
    const world = (days: number) =>
      direct('^1.2.0', '1.2.0', { 'example-a': releases({ '1.2.0': 90, '2.0.0': 30, '2.1.0': days }) });
    expect((await listed(world(7))).routine[0]).toMatchObject({
      to: { kind: 'version', versions: ['2.1.0'] },
      major: true,
    });
    // The major's newest still inside its wait: the move is to the newest that has waited.
    expect((await listed(world(3))).routine[0]).toMatchObject({
      to: { kind: 'version', versions: ['2.0.0'] },
      major: true,
    });
    // Below 1.0 a new minor is outside a caret range, and so is anything past a tilde's minor or an exact version.
    const zero = direct('^0.5.3', '0.5.3', { 'example-a': releases({ '0.5.3': 90, '0.6.0': 6 }) });
    expect((await listed(zero)).routine).toEqual([]);
    zero.packages = { 'example-a': releases({ '0.5.3': 90, '0.6.0': 8 }) };
    expect((await listed(zero)).routine[0]).toMatchObject({
      to: { kind: 'version', versions: ['0.6.0'] },
      major: true,
    });
    const tilde = direct('~1.2.0', '1.2.0', { 'example-a': releases({ '1.2.0': 90, '1.3.0': 8 }) });
    expect((await listed(tilde)).routine[0]?.major).toBe(true);
    const exact = direct('1.2.0', '1.2.0', { 'example-a': releases({ '1.2.0': 90, '1.2.1': 8 }) });
    expect((await listed(exact)).routine[0]?.major).toBe(true);
  });

  it('moves across a major at its newest release that has waited, as any release', async () => {
    const world = (versions: Record<string, number>) =>
      direct('^1.2.0', '1.2.0', { 'example-a': releases({ '1.2.0': 90, ...versions }) });
    // No release of the major has waited: nothing of it.
    expect((await listed(world({ '2.0.0': 6.9 }))).routine).toEqual([]);
    // The move is to the newest release that has waited, so a fix that followed in time is taken with the major, and
    // one still inside its wait is not waited for.
    expect((await listed(world({ '2.0.0': 8, '2.0.1': 2 }))).routine[0]?.to).toEqual({
      kind: 'version',
      versions: ['2.0.0'],
    });
    expect((await listed(world({ '2.0.0': 8, '2.0.1': 7 }))).routine[0]?.to).toEqual({
      kind: 'version',
      versions: ['2.0.1'],
    });
    // A major with one release, as @simplewebauthn/browser's 14.0.0, moves once it has waited its week.
    expect((await listed(world({ '2.0.0': 7 }))).routine[0]?.to).toEqual({ kind: 'version', versions: ['2.0.0'] });
    // A major that releases faster than the wait comes due all the same, at the newest that has waited.
    const busy = { '2.0.0': 14, '2.0.1': 11, '2.0.2': 8, '2.0.3': 5, '2.0.4': 2 };
    expect((await listed(world(busy))).routine[0]?.to).toEqual({ kind: 'version', versions: ['2.0.2'] });
    // A newer major still settling leaves the move on the last major that has.
    expect((await listed(world({ '2.0.0': 30, '2.1.0': 10, '3.0.0': 2 }))).routine[0]?.to).toEqual({
      kind: 'version',
      versions: ['2.1.0'],
    });
  });

  it('never moves to a prerelease, or past the release the registry calls latest', async () => {
    const world = direct('^1.2.0', '1.2.0', {
      'example-a': releases({ '1.2.0': 90, '1.3.0': 30, '1.4.0': 30, '1.5.0-rc.1': 30 }, '1.3.0'),
    });
    expect((await listed(world)).routine[0]?.to).toEqual({ kind: 'version', versions: ['1.3.0'] });
    const current = direct('^1.2.0', '1.2.0', { 'example-a': releases({ '1.2.0': 90, '1.1.0': 100 }) });
    expect((await listed(current)).listing.counts).toMatchObject({ current: 1, listed: 0 });
  });

  it('lists a package a parent also brings from the importers’ copy, and leaves alone one the importers resolve at two versions, a range the pin step does not move, and a fixture’s lockfile', async () => {
    const importers = [
      '  .:',
      '    dependencies:',
      dependency('example-two', '^1.0.0', '1.0.0'),
      dependency("'@example/workspace'", 'workspace:*', 'link:packages/x'),
      dependency('example-alias', 'npm:example-other@^1.0.0', 'example-other@1.0.0'),
      dependency('example-git', 'github:example/git', 'https://codeload.github.com/example/git/tar.gz/abc'),
      dependency('example-wide', "'>=1.0.0'", '1.0.0'),
      dependency('example-pre', '^1.0.0-rc.1', '1.0.0-rc.1'),
      '',
      '  apps/x:',
      '    devDependencies:',
      dependency('example-split', '^1.0.0', '1.0.0'),
      '',
      '  apps/y:',
      '    optionalDependencies:',
      dependency('example-split', '^1.0.0', '1.1.0'),
      '',
    ].join('\n');
    const text = lockfile(importers, [
      'example-two@1.0.0',
      'example-two@1.0.1',
      'example-split@1.0.0',
      'example-split@1.1.0',
      'example-wide@1.0.0',
    ]);
    const fixture: ReadTarget = { ...LOCKFILE, key: 'lockfile f', file: 'apps/x/test/fixtures/pnpm-lock.yaml' };
    const branch: ReadTarget = { ...LOCKFILE, key: 'lockfile b', file: 'pnpm-lock.next.yaml' };
    const {
      routine: found,
      asked,
      listing,
    } = await listed({
      targets: [LOCKFILE, fixture, branch],
      files: {
        'pnpm-lock.yaml': text,
        'apps/x/test/fixtures/pnpm-lock.yaml': direct('^1.2.0', '1.2.0', {}).files?.['pnpm-lock.yaml'] ?? '',
        'pnpm-lock.next.yaml': direct('^1.2.0', '1.2.0', {}).files?.['pnpm-lock.yaml'] ?? '',
      },
      packages: { 'example-two': releases({ '1.0.0': 90, '1.0.1': 9 }) },
    });
    // The importer's copy is the pin, at its own entry, though a parent's copy is at the target already.
    expect(found).toEqual([
      expect.objectContaining({
        name: 'example-two',
        pins: [{ file: 'pnpm-lock.yaml', line: text.split('\n').indexOf('  example-two@1.0.0:') + 1 }],
        from: '1.0.0',
        to: { kind: 'version', versions: ['1.0.1'] },
      }),
    ]);
    expect(asked).toEqual(['versions example-two']);
    expect(listing.counts).toMatchObject({ pins: 7, listed: 1, left: 6 });
  });

  it('is one move of a package two lockfiles resolve at one version, to what every range admits', async () => {
    const one = direct('^1.2.0', '1.2.0', {}).files?.['pnpm-lock.yaml'] ?? '';
    const other = direct('~1.2.0', '1.2.0', {}).files?.['pnpm-lock.yaml'] ?? '';
    const { routine: found } = await listed({
      targets: [LOCKFILE, { ...LOCKFILE, key: 'lockfile site', file: 'site/pnpm-lock.yaml' }],
      files: { 'pnpm-lock.yaml': one, 'site/pnpm-lock.yaml': other },
      packages: { 'example-a': releases({ '1.2.0': 90, '1.2.4': 9, '1.3.0': 9 }) },
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      pins: [
        { file: 'pnpm-lock.yaml', line: 30 },
        { file: 'site/pnpm-lock.yaml', line: 30 },
      ],
      to: { kind: 'version', versions: ['1.2.4'] },
    });
  });

  it('leaves what the policy leaves: every move of a package, or its majors alone, in a repository or in all', async () => {
    const leave: Left[] = [
      { repository: 'all', package: 'example-a', major: true, reason: 'It follows something else.' },
    ];
    const within = direct('^1.2.0', '1.2.0', { 'example-a': releases({ '1.2.0': 90, '1.3.0': 9, '2.0.0': 30 }) });
    expect((await listed({ ...within, policy: { ...POLICY, leave } })).routine).toHaveLength(1);
    const major = direct('^1.2.0', '1.2.0', { 'example-a': releases({ '1.2.0': 90, '2.0.0': 30 }) });
    const held = await listed({ ...major, policy: { ...POLICY, leave } });
    expect(held.routine).toEqual([]);
    expect(held.listing.counts.left).toBe(1);
    const whole = {
      ...POLICY,
      leave: [{ repository: REPOSITORY, package: 'example-a', reason: 'It moves with its image.' }],
    };
    const never = await listed({ ...within, policy: whole });
    expect(never.routine).toEqual([]);
    expect(never.asked).toEqual([]);
    // Another repository's entry leaves nothing here.
    expect((await listed({ ...within, policy: whole, repository: APP })).routine).toHaveLength(1);
    expect(leftAlone(whole, REPOSITORY, { package: 'example-b' }, true)).toBeUndefined();
    expect(leftAlone(whole, REPOSITORY, { image: 'example-a' }, true)).toBeUndefined();
  });

  it('names nothing of it in moves.json, the table or the log, and keeps what is withheld in the state', async () => {
    const world = direct('^1.2.0', '1.2.0', { 'example-a': releases({ '1.2.0': 90, '1.4.0': 8 }) });
    world.files = {
      'pnpm-lock.yaml': (world.files?.['pnpm-lock.yaml'] ?? '').replaceAll('example-a', 'example-secret'),
    };
    world.packages = { 'example-secret': releases({ '1.2.0': 90, '1.4.0': 8, '1.5.0': 1 }) };
    const { list, records, lines, listing, context } = await listed(world);
    const file = movesFile(list, context, '19234567890');
    const said = [JSON.stringify(file), ...table(file), ...lines, summary(listing, POLICY, { made: 1, kept: 0 })].join(
      '\n',
    );
    for (const word of ['example-secret', '1.2.0', '1.4.0', '1.5.0', '"line":30']) expect(said).not.toContain(word);
    expect(file.moves).toEqual([
      expect.objectContaining({
        name: 'a package in `pnpm-lock.yaml`',
        from: '',
        to: '',
        lockfile: true,
        lane: 'worker',
      }),
    ]);
    expect(file.totals).toMatchObject({ fixed: 0, moves: 1, routine: 1 });
    expect(records).toEqual([
      {
        move: 1,
        name: 'example-secret',
        from: '1.2.0',
        to: 'version 1.4.0',
        pins: [{ file: 'pnpm-lock.yaml', line: 30 }],
        seen: '2026-11-10T04:30:00Z',
      },
      {
        name: 'example-secret',
        from: '1.2.0',
        to: 'version 1.5.0',
        pins: [{ file: 'pnpm-lock.yaml', line: 30 }],
        seen: '2026-11-10T04:30:00Z',
      },
    ]);
    // Sealed with the findings, and read back by the next run and the worker.
    const key = readKey(newKey());
    const state = stateOf(REPOSITORY, '19234567890', [], [], sealedDay(file, list, [], []), records);
    expect(open(seal(state, key), key, REPOSITORY, '19234567890').routine).toEqual(records);
  });

  it('reads an importer’s direct dependencies, each with its range and its version without its peers', () => {
    const text = direct('^1.2.0', '1.2.0', {}).files?.['pnpm-lock.yaml'] ?? '';
    expect(directs(text)).toEqual([{ name: 'example-a', specifier: '^1.2.0', version: '1.2.0' }]);
    const scoped = lockfile(
      ['  apps/x:', '    devDependencies:', dependency("'@example/a'", "'>=1 <3'", '2.0.0'), ''].join('\n'),
      [],
    );
    expect(directs(scoped)).toEqual([{ name: '@example/a', specifier: '>=1 <3', version: '2.0.0' }]);
  });

  it('reads a package’s releases from npm’s document: no prerelease, none deprecated or unpublished', () => {
    expect(
      packageVersions({
        'dist-tags': { latest: '1.1.0' },
        versions: { '1.0.0': {}, '1.1.0': {}, '1.2.0-rc.1': {}, '0.9.0': { deprecated: 'use 1.x' } },
        time: {
          created: '2026-01-01T00:00:00Z',
          '1.0.0': '2026-01-01T00:00:00Z',
          '1.1.0': '2026-02-01T00:00:00Z',
          '1.2.0-rc.1': '2026-03-01T00:00:00Z',
          '0.9.0': '2025-12-01T00:00:00Z',
          '1.0.1': '2026-01-02T00:00:00Z',
        },
      }),
    ).toEqual({
      latest: '1.1.0',
      versions: [
        { version: '1.0.0', published: '2026-01-01T00:00:00Z' },
        { version: '1.1.0', published: '2026-02-01T00:00:00Z' },
      ],
    });
  });
});

describe('the listing never fails the run', () => {
  const world = (): World => ({
    ...direct('^1.2.0', '1.2.0', { 'example-a': releases({ '1.2.0': 90, '1.4.0': 8 }) }),
    targets: [
      LOCKFILE,
      PINNED,
      image(`example/other:1.0.0@${digest('a')}`, { key: 'deploy/x.yaml example/other', line: 20 }),
    ],
    tags: { 'example/image': ['2.17.0', '2.18.1'], 'example/other': ['1.0.0', '1.1.0'] },
    digests: { 'example/image:2.18.1': digest('b'), 'example/other:1.1.0': digest('c') },
    waited: 8,
  });

  it('costs a pin whose lookup fails its move alone, with one warning for its source and no package named', async () => {
    const whole = await listed(world());
    // The lockfile's move, whose name is withheld, comes after every move that is named.
    expect(whole.routine.map((move) => move.name)).toEqual(['example/image', 'example/other', 'example-a']);
    // Every routine move listed has its record, with its place.
    expect(whole.records.map((record) => record.move).sort()).toEqual([1, 2, 3]);
    const down = await listed({ ...world(), down: ['tags example/other', 'versions example-a'] });
    expect(down.routine.map((move) => move.name)).toEqual(['example/image']);
    expect(down.listing.counts).toMatchObject({ listed: 1, unread: 2 });
    expect(down.lines.filter((line) => line.startsWith('::warning::'))).toEqual([
      "::warning::npm's registry could not be read for 1 pin: no routine move is listed for it today.",
      '::warning::the registry of example/other could not be read for 1 pin (The tags of example/other could not be read): no routine move is listed for it today.',
    ]);
    // What the run judged is what it judges with nothing listed.
    expect(verdict(down.judged.rows, false, down.list)).toEqual(verdict(whole.judged.rows));
    expect(verdict(whole.judged.rows, false, whole.list).lines).toEqual(verdict(whole.judged.rows).lines);
  });

  it('keeps a waiting release’s first day through a day its registry could not be read', async () => {
    const undated: World = { targets: [PINNED], ...newer(0), last: [] };
    const first = await listed(undated);
    const faulty = await listed({ ...undated, last: first.records, down: ['tags example/image'] }, NOW + DAY);
    expect(faulty.routine).toEqual([]);
    expect(faulty.records).toEqual(first.records);
    const seventh = await listed({ ...undated, last: faulty.records }, NOW + 7 * DAY);
    expect(seventh.routine).toHaveLength(1);
  });

  it('lists nothing without the policy’s listing, or where the sources cannot date a release', async () => {
    const none = await listed({ ...world(), policy: undefined });
    expect(none.routine).toEqual([]);
    expect(none.asked).toEqual([]);
    expect(summary(none.listing, undefined, { made: 0, kept: 0 })).toContain('so none is listed');
    // Sources that list no package's releases: the scan's own, before it could.
    const { versions: _, ...undated } = sourcesOf(world()).sources;
    const judged = await assess(
      {
        repository: REPOSITORY,
        started: ago(0),
        cache: '/nowhere',
        findings: [],
        excepted: [],
        targets: world().targets,
      },
      undated,
      NOW,
    );
    const listing = await routine({
      repository: REPOSITORY,
      targets: world().targets,
      kinds: judged.kinds,
      policy: POLICY,
      now: NOW,
    });
    expect(listing.behind).toEqual([]);
  });

  it('says what it read in counts alone', async () => {
    const { listing } = await listed(world());
    expect(summary(listing, POLICY, { made: 7, kept: 3 })).toBe(
      "Routine moves: 3 pins read, 3 behind and listed, 0 waiting for a release to be 7 days old, 0 left alone, 0 not read. Lookups: 7 made, 3 of them answered from the day's.",
    );
  });
});

describe('a move once listed stands', () => {
  // A routine update the last run listed stays listed though today's count would not list it (a wait that grew, a
  // registry's day that moved), so no pull request is taken back and opened again.
  const listedBy = (records: StateRoutine[]) => records.map((record) => ({ ...record, move: 1 }));

  it('keeps a package’s update the last run listed, though it has not waited', async () => {
    const world = direct('^1.2.0', '1.2.0', { 'example-a': releases({ '1.2.0': 90, '1.3.0': 4 }) });
    const before = await listed(world);
    expect(before.routine).toEqual([]);
    expect((await listed({ ...world, last: listedBy(before.records) }, NOW + DAY)).routine[0]?.to).toEqual({
      kind: 'version',
      versions: ['1.3.0'],
    });
    // One the last run did not list waits, from that state or none.
    expect((await listed({ ...world, last: before.records }, NOW + DAY)).routine).toEqual([]);
    expect((await listed(world, NOW + DAY)).routine).toEqual([]);
  });

  it('keeps an image’s update at the digest it was listed at', async () => {
    const tagged = { targets: [PINNED], ...newer(4) };
    const before = await listed(tagged);
    expect(before.routine).toEqual([]);
    const after = await listed(
      {
        ...tagged,
        waited: undefined,
        digests: { 'example/image:2.18.1': digest('c') },
        last: listedBy(before.records),
      },
      NOW + DAY,
    );
    expect(after.routine[0]?.to).toEqual({ kind: 'image', tag: '2.18.1', digest: digest('b') });
    expect(after.listing.waits).toBeUndefined();
  });

  it('gives way to a newer release once that has waited', async () => {
    const world = direct('^1.2.0', '1.2.0', {
      'example-a': releases({ '1.2.0': 90, '1.3.0': 5, '1.4.0': 1 }),
    });
    const before = await listed(world);
    const last = listedBy(before.records.filter((record) => record.to === 'version 1.3.0'));
    expect((await listed({ ...world, last }, NOW + 5.9 * DAY)).routine[0]?.to).toEqual({
      kind: 'version',
      versions: ['1.3.0'],
    });
    expect((await listed({ ...world, last }, NOW + 6 * DAY)).routine[0]?.to).toEqual({
      kind: 'version',
      versions: ['1.4.0'],
    });
  });
});

describe('what the policy leaves alone', () => {
  it('gives each thing left a repository and a reason', () => {
    const { leave } = policy.ROUTINE;
    for (const entry of leave) {
      expect(['all', ...REPOSITORIES]).toContain(entry.repository);
      // A package, or an image's repository with neither tag nor digest: one or the other.
      expect([typeof entry.package, typeof entry.image].sort()).toEqual(['string', 'undefined']);
      if (entry.package !== undefined) expect(entry.package).toMatch(/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/);
      else expect(entry.image).toMatch(/^[a-z0-9.-]+(\/[a-z0-9._-]+)+$/);
      expect(entry.reason.trim().length).toBeGreaterThan(20);
      expect(
        Object.keys(entry).filter((key) => !['repository', 'package', 'image', 'major', 'reason'].includes(key)),
      ).toEqual([]);
      if ('major' in entry) expect(entry.major === true && entry.package !== undefined).toBe(true);
    }
    const keys = leave.map((entry) => `${entry.repository} ${entry.package ?? ''} ${entry.image ?? ''}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('leaves Node’s types at a major, what Playwright’s image brings, flagd and the agent SDK', () => {
    for (const repository of REPOSITORIES) {
      expect(leftAlone(policy.ROUTINE, repository, { package: '@types/node' }, true)).toBeDefined();
      expect(leftAlone(policy.ROUTINE, repository, { package: '@types/node' }, false)).toBeUndefined();
      for (const library of ['playwright', 'playwright-core', '@playwright/test', '@anthropic-ai/claude-agent-sdk'])
        expect(leftAlone(policy.ROUTINE, repository, { package: library }, false)).toBeDefined();
      // flagd, whose FeatureFlag definition moves with it by hand.
      expect(leftAlone(policy.ROUTINE, repository, { image: 'ghcr.io/open-feature/flagd' }, false)).toBeDefined();
    }
  });
});

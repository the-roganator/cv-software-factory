import { describe, expect, it } from 'vitest';
import { APP_REPOSITORY } from '../../src/repositories.ts';
import { assess, leftToFindings, packageVersions, type Sources, verdict } from '../../src/vulnerabilities/deadlines.ts';
import type { PackageVersions } from '../../src/vulnerabilities/kinds/answers.ts';
import { directs } from '../../src/vulnerabilities/kinds/package.ts';
import { routine, summary } from '../../src/vulnerabilities/kinds/wait.ts';
import { isRoutine, moves, movesFile, table } from '../../src/vulnerabilities/moves.ts';
import type { Finding } from '../../src/vulnerabilities/sarif.ts';
import type { Handoff, ReadTarget } from '../../src/vulnerabilities/scan.ts';
import { STATE_VERSION, type State, type StateSeen } from '../../src/vulnerabilities/state.ts';

/**
 * The pins that are merely behind (kinds/wait.ts), on an invented list and the registries' recorded answers, read through
 * the scan's own judgement (`assess`), so each pin is named as a finding on it would be.
 */
const DAY = 86_400_000;
const NOW = Date.parse('2026-11-10T04:30:00Z');
const REPOSITORY = 'the-roganator/cv-software-factory';
const ago = (days: number, now = NOW) => new Date(now - days * DAY).toISOString();
const digest = (letter: string) => `sha256:${letter.repeat(64)}`;

interface World {
  targets: ReadTarget[];
  findings?: Finding[];
  files?: Record<string, string>;
  tags?: Record<string, string[]>;
  /** Each tag's index digest, by `<repository>:<tag>`. */
  digests?: Record<string, string>;
  /** How many days ago the scan first ran over this world: that run's sightings are the last state's. */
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
  /** The first sights the last state kept. */
  last?: StateSeen[];
  repository?: string;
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
      // A world that gives no renderings renders every version, with no image.
      const text = world.renders ? world.renders[`${chart.chart}@${chart.version}`] : '';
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
 * long ago the scan first ran over it, that run comes first, and its sightings are the last state's.
 */
async function listed(world: World, now = NOW) {
  if (world.waited === undefined || world.last) return run(world, now, world.last);
  const first = await run(world, now - world.waited * DAY, undefined);
  return run(world, now, first.sighted);
}

/** The last state, holding only its first sights. */
const stateOf = (sighted: StateSeen[]) =>
  ({ version: STATE_VERSION, repository: REPOSITORY, run: '1', findings: [], sighted }) as unknown as State;

async function run(world: World, now: number, last: StateSeen[] | undefined) {
  const repository = world.repository ?? REPOSITORY;
  const handoff: Handoff = {
    repository,
    started: new Date(now - 600_000).toISOString(),
    cache: '/nowhere',
    findings: world.findings ?? [],
    excepted: [],
    targets: world.targets,
  };
  const { sources: read, asked } = sourcesOf(world);
  const sources: Sources = last ? { ...read, state: async () => ({ state: stateOf(last) }) } : read;
  const lines: string[] = [];
  const judged = await assess(handoff, sources, now, (line) => lines.push(line));
  const context = { repository, now };
  const before = asked.length;
  const listing = await routine({
    targets: world.targets,
    kinds: judged.kinds,
    taken: leftToFindings(judged, context),
    now,
    log: (line) => lines.push(line),
  });
  const list = moves(judged.judged, context, listing.behind);
  return {
    judged,
    listing,
    list,
    routine: list.filter(isRoutine),
    sighted: judged.sightings.kept(listing.counts.unread > 0),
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
  digests: { 'example/image:2.17.0': digest('a'), 'example/image:2.18.1': digest('b') },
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
    // Each digest by its tag: what the pin holds, a second before what the tag serves now.
    expect(first.sighted).toEqual([
      { what: `example/image:2.17.0@${digest('a')}`, seen: '2026-11-10T04:29:59Z' },
      { what: `example/image:2.17.0@${digest('c')}`, seen: '2026-11-10T04:30:00Z' },
    ]);
    const later = await listed({ targets: [PINNED], ...rebuilt, last: first.sighted }, NOW + 7 * DAY);
    expect(later.routine[0]?.to).toEqual({ kind: 'image', tag: '2.17.0', digest: digest('c') });
    // The digest alone is asked, with the request no registry counts as a pull: no manifest, and no configuration.
    expect(later.asked).toEqual(['tags example/image', 'served example/image:2.17.0']);
    const named = image(`example/base:stable@${digest('a')}`);
    const { routine: found, asked } = await listed({ targets: [named], ...rebuilt, waited: 7 });
    expect(found[0]).toMatchObject({ from: 'stable', to: { kind: 'image', tag: 'stable', digest: digest('c') } });
    // A tag that is not a version has no line to list.
    expect(asked).toEqual(['served example/base:stable']);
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

  it('keeps the day it first saw a digest in the state, and lists nothing with no state to read', async () => {
    const world = { targets: [PINNED], ...newer(0), waited: undefined };
    const first = await listed(world);
    expect(first.routine).toEqual([]);
    expect(first.sighted).toEqual([
      { what: `example/image:2.17.0@${digest('a')}`, seen: '2026-11-10T04:30:00Z' },
      { what: `example/image:2.18.1@${digest('b')}`, seen: '2026-11-10T04:30:00Z' },
    ]);
    // The next days' runs read it back: listed on the seventh day, never before, and the day never moves.
    const second = await listed({ ...world, last: first.sighted }, NOW + 6 * DAY);
    expect(second.routine).toEqual([]);
    expect(second.sighted).toEqual(first.sighted);
    expect((await listed({ ...world, last: second.sighted }, NOW + 7 * DAY)).routine).toHaveLength(1);
    // With no state (a proving run, a state lost) the wait starts that day, however long the tag has been there.
    expect((await listed(world, NOW + 30 * DAY)).routine).toEqual([]);
  });
  it('keeps its line’s first sights on a day a Node advisory has its pin, so no wait starts again', async () => {
    const pinned = image(`node:24.22.0-alpine3.24@${digest('a')}`);
    const world = {
      targets: [pinned],
      tags: { node: ['24.22.0-alpine3.24', '24.23.0-alpine3.24'] },
      digests: { 'node:24.22.0-alpine3.24': digest('a'), 'node:24.23.0-alpine3.24': digest('b') },
    };
    const first = await listed(world);
    const node: Finding = {
      item: pinned.key,
      listed: pinned.name,
      label: pinned.label,
      file: pinned.file,
      line: 12,
      type: 'node',
      package: 'node',
      installed: '24.22.0',
      fixed: '^24.22.1',
      advisory: 'CVE-2099-20004',
      severity: 'HIGH',
    };
    const releases = [{ version: 'v24.22.1', date: '2026-10-01' }];
    const taken = await listed({ ...world, findings: [node], releases, last: first.sighted }, NOW + DAY);
    expect(taken.list.map((move) => [move.name, move.major])).toEqual([['node', false]]);
    expect(taken.sighted).toEqual(first.sighted);
  });

  it('never takes the day a publisher writes: an image that says it was made long ago waits from first sight', async () => {
    // Nothing of the image's configuration is asked, so a backdated one cannot list the day it appears.
    const { routine: found, asked } = await listed({ targets: [PINNED], ...newer(0) });
    expect(found).toEqual([]);
    expect(asked).toEqual(['tags example/image', 'served example/image:2.18.1', 'served example/image:2.17.0']);
  });

  it('moves a line that tags every day to the newest tag that has waited seven days', async () => {
    const tagged = (count: number, last?: StateSeen[]): World => {
      const tags = Array.from({ length: count }, (_, i) => `2.17.${i + 1}`);
      return {
        targets: [PINNED],
        tags: { 'example/image': ['2.17.0', ...tags] },
        digests: Object.fromEntries(tags.map((tag, i) => [`example/image:${tag}`, digest(`${i + 1}`)])),
        ...(last ? { last } : {}),
      };
    };
    let last: StateSeen[] | undefined;
    const days: (string | undefined)[] = [];
    for (let day = 0; day < 9; day++) {
      const found = await listed(tagged(day + 1, last), NOW + day * DAY);
      days.push(found.routine[0]?.to?.kind === 'image' ? found.routine[0].to.tag : undefined);
      last = found.sighted;
    }
    // The first day's tag on the eighth day, and each day after the tag seven days old: never the line's newest.
    expect(days).toEqual([...Array.from({ length: 7 }, () => undefined), '2.17.1', '2.17.2']);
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
    // The digest the fix is at, first seen eight days ago: it has waited, which this run alone could not show.
    const scanned: Sources = {
      ...sources,
      state: async () => ({ state: stateOf([{ what: `example/image:2.18.1@${digest('d')}`, seen: ago(8) }]) }),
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
    const taken = leftToFindings(judged, context);
    const before = served.length;
    const listing = await routine({ targets: [PINNED], kinds: judged.kinds, taken, now: NOW });
    expect(taken.size).toBe(1);
    expect(listing.behind).toEqual([]);
    expect(served.slice(before)).toEqual([]);
    expect(moves(judged.judged, context, listing.behind)).toHaveLength(1);
  });

  it('has no routine move while it waits: its target no better than the pin, by a finding the pin has not', async () => {
    const finding: Finding = {
      item: PINNED.key,
      listed: PINNED.name,
      label: PINNED.label,
      file: PINNED.file,
      line: 12,
      type: 'debian',
      package: 'libexample',
      installed: '1.0-1',
      fixed: '1.0-2',
      advisory: 'CVE-2099-20002',
      severity: 'HIGH',
    };
    const { sources } = sourcesOf({ targets: [PINNED] });
    // The target, first seen eight days ago, has not the finding but a High the pin has not: no better than the pin.
    const scanned: Sources = {
      ...sources,
      state: async () => ({ state: stateOf([{ what: `example/image:2.18.1@${digest('d')}`, seen: ago(8) }]) }),
      tags: async () => ['2.17.0', '2.18.1'],
      image: async () => ({
        Metadata: { ImageConfig: { created: ago(9) } },
        Results: [
          {
            Type: 'debian',
            Vulnerabilities: [{ PkgName: 'libother', VulnerabilityID: 'CVE-2099-20003', Severity: 'HIGH' }],
          },
        ],
      }),
    };
    const handoff: Handoff = {
      repository: REPOSITORY,
      started: ago(0),
      cache: '/nowhere',
      findings: [finding],
      excepted: [],
      targets: [PINNED],
    };
    const judged = await assess(handoff, scanned, NOW);
    const context = { repository: REPOSITORY, app: false, now: NOW };
    expect(judged.held).toEqual([{ why: 'no-better' }]);
    const listing = await routine({
      targets: [PINNED],
      kinds: judged.kinds,
      taken: leftToFindings(judged, context),
      now: NOW,
    });
    expect(listing.behind).toEqual([]);
    expect(listing.counts).toMatchObject({ waiting: 1, listed: 0 });
    expect(moves(judged.judged, context, listing.behind)).toEqual([]);
  });

  it('never moves to a target that still has the finding and is worse than the pin; no worse, it is routine', async () => {
    const finding: Finding = {
      item: PINNED.key,
      listed: PINNED.name,
      label: PINNED.label,
      file: PINNED.file,
      line: 12,
      type: 'debian',
      package: 'libexample',
      installed: '1.0-1',
      fixed: '1.0-2',
      advisory: 'CVE-2099-20002',
      severity: 'HIGH',
    };
    const { sources } = sourcesOf({ targets: [PINNED] });
    const listedWith = async (more: (readonly [string, string])[]) => {
      // The target, first seen eight days ago, still has the finding, with what more is given.
      const scanned: Sources = {
        ...sources,
        state: async () => ({ state: stateOf([{ what: `example/image:2.18.1@${digest('d')}`, seen: ago(8) }]) }),
        tags: async () => ['2.17.0', '2.18.1'],
        image: async () => ({
          Metadata: { ImageConfig: { created: ago(9) } },
          Results: [
            {
              Type: 'debian',
              Vulnerabilities: [['libexample', 'CVE-2099-20002'] as const, ...more].map(
                ([PkgName, VulnerabilityID]) => ({
                  PkgName,
                  VulnerabilityID,
                  Severity: 'HIGH',
                }),
              ),
            },
          ],
        }),
      };
      const handoff: Handoff = {
        repository: REPOSITORY,
        started: ago(0),
        cache: '/nowhere',
        findings: [finding],
        excepted: [],
        targets: [PINNED],
      };
      const judged = await assess(handoff, scanned, NOW);
      const context = { repository: REPOSITORY, app: false, now: NOW };
      const taken = leftToFindings(judged, context);
      const listing = await routine({ targets: [PINNED], kinds: judged.kinds, taken, now: NOW });
      return { held: judged.held, list: moves(judged.judged, context, listing.behind) };
    };
    // A High the pin has not besides: the pin waits for a better release.
    const worse = await listedWith([['libother', 'CVE-2099-20003']]);
    expect(worse.held).toEqual([{ why: 'no-better' }]);
    expect(worse.list).toEqual([]);
    // As bad as the pin: a routine update, leaving the finding.
    const same = await listedWith([]);
    expect(same.held).toEqual([undefined]);
    expect(same.list).toEqual([
      expect.objectContaining({
        name: 'example/image',
        to: expect.objectContaining({ tag: '2.18.1' }),
        deadline: undefined,
      }),
    ]);
    expect(same.list[0]?.leaves.HIGH).toBe(1);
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
    expect((await listed({ targets: [PINNED], ...newer(8), repository: APP_REPOSITORY })).routine[0]?.lane).toBe(
      'worker',
    );
  });

  it('lists no image k3d brings: its images move with the k3d mise pins', async () => {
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

describe('a chart that is behind', () => {
  it('moves to the newest version on its major that has waited, and keeps each first sight', async () => {
    const index = (...versions: string[]) => ({
      // Every version says it was published long ago: the index's day is its publisher's, and is not taken.
      grafana: versions.map((version) => ({ version, created: ago(400) })),
    });
    const targets = [
      chartTarget(),
      chartTarget({ key: 'chart grafana busybox', image: 'busybox:1.37', label: 'busybox:1.37' }),
    ];
    const first = await listed({ targets, charts: index('13.2.7', '13.6.0', '13.7.0', '14.0.0') });
    expect(first.routine).toEqual([]);
    expect(first.listing.counts.waiting).toBe(1);
    expect(first.asked).toEqual(['chart grafana']);
    const later = index('13.2.7', '13.6.0', '13.7.0', '13.8.0', '13.9.1-beta.1', '14.0.0');
    const second = await listed({ targets, charts: later, last: first.sighted }, NOW + DAY);
    later.grafana.push({ version: '13.9.0', created: ago(400) });
    const {
      routine: found,
      asked,
      sighted,
    } = await listed({ targets, charts: later, last: second.sighted }, NOW + 7 * DAY);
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
    expect(asked).toEqual(['chart grafana', 'render grafana@13.7.0']);
    expect(sighted.map((each) => [each.what, each.seen])).toEqual([
      ['chart grafana 13.6.0', '2026-11-10T04:30:00Z'],
      ['chart grafana 13.7.0', '2026-11-10T04:30:00Z'],
      ['chart grafana 13.8.0', '2026-11-11T04:30:00Z'],
      ['chart grafana 13.9.0', '2026-11-17T04:30:00Z'],
      ['chart grafana 14.0.0', '2026-11-10T04:30:00Z'],
    ]);
  });
  it('takes another major only when its own has nothing newer, at the newest that has waited a week', async () => {
    const world = (waited: number, ...more: string[]): World => ({
      targets: [chartTarget()],
      charts: { grafana: ['14.0.0', '14.3.1', '15.0.0', ...more].map((version) => ({ version, created: ago(400) })) },
      waited,
    });
    expect((await listed(world(7))).routine[0]).toMatchObject({
      to: { kind: 'chart', chart: 'grafana', version: '15.0.0', major: true },
      major: true,
      lane: 'worker',
    });
    expect((await listed(world(6))).routine).toEqual([]);
    // A newer release on the pinned major, however young, keeps the major out.
    const waiting = await listed({ ...world(0, '13.3.0'), last: (await listed(world(0))).sighted }, NOW + 7 * DAY);
    expect(waiting.routine).toEqual([]);
    expect(waiting.listing.counts.waiting).toBe(1);
  });
  it('takes a major at its newest release that has waited, as any release', async () => {
    const world = (waited: number[]): World => ({
      targets: [chartTarget()],
      charts: { grafana: ['13.2.7', '14.0.0', '14.0.1', '14.0.2'].map((version) => ({ version, created: ago(400) })) },
      // The days ago the scan first saw each of 14.0.0, 14.0.1 and 14.0.2.
      last: waited.map((days, at) => ({ what: `chart grafana 14.0.${at}`, seen: ago(days) })),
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
      charts: { 'argo-cd': [{ version: '10.9.6', created: ago(9) }] },
      waited: 7,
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

  it('is not behind at its line’s newest, nor at a tag with no published release', async () => {
    expect(
      (await listed({ targets: [node], tags: { 'rancher/k3s': ['v1.37.1-k3s1', 'v1.38.0-k3s1'] } })).routine,
    ).toEqual([]);
    const unpublished = await listed({ targets: [node], tags });
    expect(unpublished.routine).toEqual([]);
    expect(unpublished.listing.counts.current).toBe(1);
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
  it('is a direct dependency alone, moved to the newest release on its major that has waited', async () => {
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

  it('waits seven days', async () => {
    const world = (days: number): World =>
      direct('^1.2.0', '1.2.0', { 'example-a': releases({ '1.2.0': 90, '1.3.0': days }) });
    expect((await listed(world(6.99))).routine).toEqual([]);
    expect((await listed(world(7))).routine).toHaveLength(1);
    // npm's day is the registry's, not the scan's first sight: the slack of a scan that starts early is not taken off.
    expect((await listed(world(7 - 1 / 24))).routine).toEqual([]);
  });

  it('moves on its line, its major or below 1.0 its minor, whatever its manifest’s range', async () => {
    // Below 1.0 a new minor is another line; a tilde's next minor or an exact version's next patch is not.
    const zero = direct('^0.5.3', '0.5.3', { 'example-a': releases({ '0.5.3': 90, '0.6.0': 6 }) });
    expect((await listed(zero)).routine).toEqual([]);
    zero.packages = { 'example-a': releases({ '0.5.3': 90, '0.6.0': 8 }) };
    expect((await listed(zero)).routine[0]).toMatchObject({
      to: { kind: 'version', versions: ['0.6.0'] },
      major: true,
    });
    const tilde = direct('~1.2.0', '1.2.0', { 'example-a': releases({ '1.2.0': 90, '1.3.0': 8 }) });
    expect((await listed(tilde)).routine[0]?.major).toBe(false);
    const exact = direct('1.2.0', '1.2.0', { 'example-a': releases({ '1.2.0': 90, '1.2.1': 8 }) });
    expect((await listed(exact)).routine[0]?.major).toBe(false);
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

  it('is one move of a package two lockfiles resolve at one version, whatever their ranges', async () => {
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
      to: { kind: 'version', versions: ['1.3.0'] },
    });
  });

  it('leaves a library an image it pins brings to the image’s move, and asks nothing for it', async () => {
    const world = direct('^1.2.0', '1.2.0', {});
    world.targets = [LOCKFILE, image('mcr.microsoft.com/playwright:v1.2.0-noble')];
    world.files = {
      'pnpm-lock.yaml': (world.files?.['pnpm-lock.yaml'] ?? '').replaceAll('example-a', '@playwright/test'),
    };
    world.packages = { '@playwright/test': releases({ '1.2.0': 90, '1.3.0': 9 }) };
    const { routine: found, asked, listing } = await listed(world);
    expect(found).toEqual([]);
    // The image is read for its own move; nothing is asked of npm for the library.
    expect(asked).toEqual(['tags mcr.microsoft.com/playwright']);
    expect(listing.counts).toMatchObject({ left: 1 });
  });

  it('moves `@types/node` within the major of the Node mise.toml pins, and to the next once Node’s moves', async () => {
    const types = (node: string, version: string): World => ({
      targets: [LOCKFILE],
      files: {
        'mise.toml': `[tools]\nnode = "${node}"\n`,
        'pnpm-lock.yaml': lockfile(
          ['  .:', '    devDependencies:', dependency('@types/node', `^${version}`, version), ''].join('\n'),
          [`@types/node@${version}`],
        ),
      },
      packages: {
        '@types/node': releases({ '24.19.5': 90, '24.20.1': 30, '25.3.0': 60, '26.1.0': 50, '26.2.4': 20 }),
      },
    });
    // On Node's major, the newest of that major, and never a later one on its own.
    expect((await listed(types('24.24.0', '24.19.5'))).routine[0]).toMatchObject({
      to: { kind: 'version', versions: ['24.20.1'] },
      major: false,
    });
    const current = await listed(types('24.24.0', '24.20.1'));
    expect(current.routine).toEqual([]);
    expect(current.listing.counts).toMatchObject({ listed: 0, current: 1 });
    // Once mise.toml pins another major, the newest of that major, as a major, and none between.
    expect((await listed(types('26.3.0', '24.20.1'))).routine[0]).toMatchObject({
      to: { kind: 'version', versions: ['26.2.4'] },
      major: true,
    });
  });

  it('names nothing of it in moves.json, the table, the log or the state', async () => {
    const world = direct('^1.2.0', '1.2.0', { 'example-a': releases({ '1.2.0': 90, '1.4.0': 8 }) });
    world.files = {
      'pnpm-lock.yaml': (world.files?.['pnpm-lock.yaml'] ?? '').replaceAll('example-a', 'example-secret'),
    };
    world.packages = { 'example-secret': releases({ '1.2.0': 90, '1.4.0': 8, '1.5.0': 1 }) };
    const { list, sighted, lines, listing, context } = await listed(world);
    const file = movesFile(list, context, '19234567890');
    const said = [JSON.stringify(file), ...table(file), ...lines, summary(listing, { made: 1, kept: 0 })].join('\n');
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
    expect(sighted).toEqual([]);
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

  it('keeps a waiting release’s first sight through a day its registry could not be read', async () => {
    const undated: World = { targets: [PINNED], ...newer(0), last: [] };
    const first = await listed(undated);
    const faulty = await listed({ ...undated, last: first.sighted, down: ['tags example/image'] }, NOW + DAY);
    expect(faulty.routine).toEqual([]);
    expect(faulty.sighted).toEqual(first.sighted);
    expect((await listed({ ...undated, last: faulty.sighted }, NOW + 7 * DAY)).routine).toHaveLength(1);
  });

  it('says what it read in counts alone', async () => {
    const { listing } = await listed(world());
    expect(summary(listing, { made: 7, kept: 3 })).toBe(
      "Routine moves: 3 pins read, 3 behind and listed, 0 waiting for a release to be 7 days old, 0 left alone, 0 not read. Lookups: 7 made, 3 of them answered from the day's.",
    );
  });
});

/**
 * Small worlds of registries, and the daily scan run over them: what `history.test.ts` holds the scan's rules over.
 *
 * A world is one image pinned by version, one by a floating tag, one npm package and one tool of mise's, with the
 * releases each has over the days and the advisories that come out against them. Each day the scan's own judgement
 * (`assess`, `routine`, `moves`) reads the world as its registries would answer that day, and the state it keeps
 * (`stateOf`) is the next day's. Numbers are small on purpose, so that releases, pushes and advisories collide.
 */
import * as fc from 'fast-check';
import { assess, leftToFindings, type Sources, stateOf } from '../../src/vulnerabilities/deadlines.ts';
import { dayText, type Target } from '../../src/vulnerabilities/fixes.ts';
import { routine } from '../../src/vulnerabilities/kinds/wait.ts';
import { moves, waiting } from '../../src/vulnerabilities/moves.ts';
import type { SealedDay } from '../../src/vulnerabilities/read-moves.ts';
import type { Finding, Severity } from '../../src/vulnerabilities/sarif.ts';
import type { ReadTarget } from '../../src/vulnerabilities/scan.ts';
import type { State } from '../../src/vulnerabilities/state.ts';
import { compareVersions } from '../../src/vulnerabilities/versions.ts';

export const DAY = 86_400_000;
const HOUR = 3_600_000;
/** The first scan. The scan of day `n` is `n` days after it. */
export const START = Date.parse('2026-11-01T04:17:00Z');
/** How many days the world changes for, a scan each. */
export const DAYS = 26;
const REPOSITORY = 'the-roganator/cv-software-factory';

/** A release: an image's push of a tag (its version) at a digest, a package's version, or a tool's. */
export interface Release {
  name: string;
  version: string;
  digest?: string;
  /** When it came out. */
  at: number;
  /** The advisories it has, by their place in the world's. */
  has: number[];
}

export interface World {
  advisories: { at: number; severity: Severity }[];
  /** In the order they came out, for each name. */
  releases: Release[];
}

/** What the repository pins: a release for each name. */
export type Pins = Record<string, Release>;

export const VERSIONED = 'example/versioned';
export const FLOATING = 'example/floating';
const PACKAGE = 'alpha';
const TOOL = 'zed';
/** Every pin's name, which is also its source's, for a day it does not answer. */
export const NAMES = [VERSIONED, FLOATING, PACKAGE, TOOL];

const advisoryId = (index: number) => `CVE-2099-${1000 + index}`;
export const advisoryOf = (finding: Finding) => Number(finding.advisory.slice('CVE-2099-'.length)) - 1000;

/** Every release of a name that is out, in the order they came out. */
export const out = (world: World, name: string, now: number) =>
  world.releases.filter((each) => each.name === name && each.at <= now);

/** The advisories known by a time that a release has. */
export const known = (world: World, release: Release, now: number) =>
  release.has.filter((index) => (world.advisories[index]?.at ?? Number.POSITIVE_INFINITY) <= now);

const report = (world: World, release: Release, now: number) => ({
  Metadata: { ImageConfig: { created: dayText(release.at) } },
  Results: [
    {
      Target: 'image',
      Type: 'debian',
      Vulnerabilities: known(world, release, now).map((index) => ({
        PkgName: `lib${index}`,
        VulnerabilityID: advisoryId(index),
        Severity: world.advisories[index]?.severity ?? 'UNKNOWN',
      })),
    },
  ],
});

/** The files the scan reads the package's and the tool's pins from. */
function filesOf(pins: Pins): Record<string, string> {
  const at = pins[PACKAGE]?.version;
  return {
    'mise.toml': `[tools]\n${TOOL} = "1"\n`,
    'mise.lock': `[[tools.${TOOL}]]\nversion = "${pins[TOOL]?.version}"\nbackend = "aqua:x/${TOOL}"\n`,
    'pnpm-lock.yaml': `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      ${PACKAGE}:
        specifier: ^${at}
        version: ${at}

packages:

  ${PACKAGE}@${at}:
    resolution: {integrity: sha512-x}

snapshots:
`,
  };
}

/** The world as its registries answer at a time. A source that is down answers nothing. */
function sourcesOf(world: World, pins: Pins, now: number, down: readonly string[], state?: State): Sources {
  const listed = (name: string) => {
    if (down.includes(name)) throw new Error(`${name}: 503`);
    return out(world, name, now);
  };
  const pushed = (reference: string) => {
    const [tagged = '', digest] = reference.split('@');
    const [name = '', tag] = tagged.split(':');
    const push = listed(name).findLast((each) => (digest ? each.digest === digest : each.version === tag));
    if (!push) throw new Error(`${reference}: MANIFEST_UNKNOWN`);
    return push;
  };
  const published = (name: string) =>
    listed(name).map((each) => ({ version: each.version, published: new Date(each.at).toISOString() }));
  return {
    versions: async (name) => ({ versions: published(name) }),
    releases: async () => [],
    tags: async (name) => [...new Set(listed(name).map((each) => each.version))],
    image: async (reference) => report(world, pushed(reference), now),
    digest: async (reference) => pushed(reference).digest ?? '',
    manifests: async () => ({ digest: '', platforms: [] }),
    chartVersions: async () => [],
    render: async () => '',
    toolReleases: async (tool) => published(tool),
    tool: async () => undefined,
    k3s: async () => undefined,
    node: async () => undefined,
    file: (path) => filesOf(pins)[path],
    alerts: async () => [],
    ...(state ? { state: async () => ({ state }) } : {}),
  };
}

/** What the scan's own reading of the pins hands its judgement: each target, and the findings it has. */
function read(world: World, pins: Pins, now: number) {
  const targets: ReadTarget[] = [];
  const findings: Finding[] = [];
  const found = (release: Release, finding: (index: number) => Omit<Finding, 'advisory' | 'severity'>) => {
    for (const index of known(world, release, now))
      findings.push({
        ...finding(index),
        advisory: advisoryId(index),
        severity: world.advisories[index]?.severity ?? 'UNKNOWN',
      });
  };
  for (const pin of Object.values(pins)) {
    if (pin.digest) {
      const image = `${pin.name}:${pin.version}@${pin.digest}`;
      const file = `deploy/${pin.name}.yaml`;
      const item = `${file} ${pin.name}`;
      targets.push({ key: item, kind: 'third-party', file, label: image, image, name: image, line: 10 });
      const at = { item, listed: image, label: image, file, line: 10, type: 'debian', installed: '1', fixed: '2' };
      found(pin, (index) => ({ ...at, package: `lib${index}` }));
    } else if (pin.name === PACKAGE) {
      const file = 'pnpm-lock.yaml';
      const item = `lockfile ${file}`;
      targets.push({ key: item, kind: 'lockfile', file, label: file, name: file, line: 1 });
      const at = { item, listed: file, label: file, file, line: 13, type: 'pnpm', package: pin.name };
      found(pin, (index) => ({ ...at, installed: pin.version, fixed: fixedIn(world, pin, index) }));
    }
  }
  return { targets, findings };
}

/** The first later version without an advisory, which is what the advisory says fixes it. */
export const fixedIn = (world: World, pin: Release, index: number) =>
  world.releases.find(
    (each) => each.name === pin.name && compareVersions(each.version, pin.version) > 0 && !each.has.includes(index),
  )?.version;

/** The state's day, which only those who act on a move read, never the next scan. */
const NO_DAY = { moves: [], waiting: [] } as unknown as SealedDay;

/** One daily scan, as `deadlines.ts` makes it: its moves, what waits, what it judged and the state it keeps. */
export async function scan(world: World, pins: Pins, now: number, last?: State, down: readonly string[] = []) {
  const { targets, findings } = read(world, pins, now);
  const handoff = { repository: REPOSITORY, started: dayText(now), cache: '', findings, excepted: [], targets };
  const judged = await assess(handoff, sourcesOf(world, pins, now, down, last), now);
  const context = { repository: REPOSITORY, now };
  const listing = await routine({ targets, kinds: judged.kinds, taken: leftToFindings(judged, context), now });
  const sighted = judged.sightings.kept(judged.missed.length + listing.counts.unread > 0);
  return {
    moves: moves(judged.judged, context, listing.behind),
    waits: waiting(judged.judged, judged.held),
    judged: judged.judged,
    state: stateOf(
      REPOSITORY,
      '1',
      judged.rows,
      judged.judged.map((each) => each.finding),
      NO_DAY,
      sighted,
    ),
  };
}

export type Scan = Awaited<ReturnType<typeof scan>>;

/** The release a move goes to, by the first time it came out. */
export function releaseOf(world: World, name: string, to: Target | undefined): Release | undefined {
  const is = (each: Release) =>
    (to?.kind === 'image' && each.version === to.tag && each.digest === to.digest) ||
    (to?.kind === 'version' && each.version === to.versions.at(-1)) ||
    (to?.kind === 'tool' && each.version === to.version);
  return world.releases.find((each) => each.name === name && is(each));
}

/** The pins once every move the scan listed is merged. */
export function merged(world: World, pins: Pins, list: Scan['moves']): Pins {
  const moved = list.flatMap((move) => releaseOf(world, move.name, move.to) ?? []);
  return { ...pins, ...Object.fromEntries(moved.map((release) => [release.name, release])) };
}

/** An hour from twenty days before the first scan to the last. */
const hour = fc.integer({ min: -20 * 24, max: DAYS * 24 }).map((hours) => START + hours * HOUR);
const has = fc.uniqueArray(fc.nat(4), { maxLength: 4 });
const inOrder = <T extends { at: number }>(each: fc.Arbitrary<T>, maxLength: number) =>
  fc.array(each, { maxLength }).map((list) => list.sort((a, b) => a.at - b.at));

/** A world, and what the repository pins at its start: the first release of each name, out long before. */
export const worlds: fc.Arbitrary<{ world: World; pins: Pins }> = fc
  .record({
    advisories: fc.array(
      fc.record({ at: hour, severity: fc.constantFrom<Severity[]>('CRITICAL', 'HIGH', 'MEDIUM', 'LOW') }),
      { minLength: 5, maxLength: 5 },
    ),
    first: fc.tuple(has, has, has),
    // Each version of the image, and what the same tag has once it is pushed again, where it is.
    versioned: inOrder(fc.record({ at: hour, has, again: fc.option(has) }), 5),
    // Each push of the floating tag: one in five points it back at the digest it served before the last.
    floating: inOrder(fc.record({ at: hour, has, back: fc.nat(4).map((n) => n === 4) }), 8),
    versions: inOrder(fc.record({ at: hour, has, part: fc.constantFrom(2, 1, 0) }), 6),
    tools: inOrder(fc.record({ at: hour }), 4),
  })
  .map((given) => {
    const releases: Release[] = [];
    const push = (name: string, version: string, at: number, its: number[], digest = releases.length + 1) =>
      releases.push({ name, version, digest: `sha256:${digest.toString(16).padStart(64, '0')}`, at, has: its });
    const before = START - 60 * DAY;
    const [ofVersioned, ofFloating, ofPackage] = given.first;
    push(VERSIONED, '1.0.0', before, ofVersioned);
    given.versioned.forEach(({ at, has, again }, index) => {
      push(VERSIONED, `1.0.${index + 1}`, at, has);
      if (again) push(VERSIONED, `1.0.${index + 1}`, at + 50 * HOUR, again);
    });
    push(FLOATING, 'stable', before, ofFloating);
    for (const { at, has, back } of given.floating) {
      const earlier = back ? releases.filter((each) => each.name === FLOATING).at(-2) : undefined;
      if (earlier) releases.push({ ...earlier, at });
      else push(FLOATING, 'stable', at, has);
    }
    releases.push({ name: PACKAGE, version: '1.0.0', at: before, has: ofPackage });
    let version = [1, 0, 0];
    for (const { at, has, part } of given.versions) {
      version = version.map((each, index) => (index < part ? each : index === part ? each + 1 : 0));
      releases.push({ name: PACKAGE, version: version.join('.'), at, has });
    }
    releases.push({ name: TOOL, version: '1.0.0', at: before, has: [] });
    given.tools.forEach(({ at }, index) => {
      releases.push({ name: TOOL, version: `1.0.${index + 1}`, at, has: [] });
    });
    const world = { advisories: given.advisories, releases };
    const pins = Object.fromEntries(
      NAMES.flatMap((name) => releases.find((each) => each.name === name) ?? []).map((each) => [each.name, each]),
    );
    return { world, pins, [fc.toStringMethod]: () => told(world) };
  });

/** A world as a failure prints it: each release and each advisory with its day, counted from the first scan. */
function told({ advisories, releases }: World) {
  const day = (at: number) => `day ${Number(((at - START) / DAY).toFixed(2))}`;
  const lines = releases.map(
    ({ name, version, digest, at, has }) =>
      `${name}:${version}${digest ? `@${digest.replace(/:0+/, ':')}` : ''}, ${day(at)}, has [${has}]`,
  );
  const known = advisories.map(({ at, severity }, index) => `advisory ${index}, ${severity}, ${day(at)}`);
  return `\n  ${[...lines, ...known].join('\n  ')}\n`;
}

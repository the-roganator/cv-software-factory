import type { Chart } from '../../../src/vulnerabilities/inventory.ts';
import { type Answers, answering, type Registries } from '../../../src/vulnerabilities/kinds/answers.ts';
import { asking, routine, sightings, type Updates } from '../../../src/vulnerabilities/kinds/wait.ts';
import type { Finding, Severity } from '../../../src/vulnerabilities/sarif.ts';
import type { ReadTarget, TrivyReport } from '../../../src/vulnerabilities/scan.ts';
import type { StateSeen } from '../../../src/vulnerabilities/state.ts';

/**
 * What a kind's own tests read: a handful of answers written out, and nothing of the scan. Anything a test did not
 * write is an answer that is none, so a kind that asks for more than its test gave it fails on what it found.
 */
export const DAY = 86_400_000;
export const NOW = Date.parse('2026-11-10T04:30:00Z');
export const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
export const digest = (letter: string) => `sha256:${letter.repeat(64)}`;

/** The registries' answers, each by what is asked. */
export interface World {
  files?: Record<string, string>;
  tags?: Record<string, string[]>;
  /** Each reference's index digest; one asked for by a digest it does not name is one the registry no longer serves. */
  digests?: Record<string, string>;
  /** Each image as Trivy reads it: when it was made, and the findings it has, as `<package> <advisory> [severity]`. */
  images?: Record<string, { created?: string; has?: string[] }>;
  /** When npm published `<name>@<version>`. */
  published?: Record<string, string>;
  /** Set where npm's registry does not answer. */
  npmDown?: true;
  releases?: { version: string; date: string }[];
  /** The Node release the image at `<repository>@<digest>` runs. */
  runs?: Record<string, string>;
  charts?: Record<string, { version: string; created: string }[]>;
  /** What `<chart>@<version>` renders: its images, one a line. */
  renders?: Record<string, string>;
  toolReleases?: Record<string, { version: string; published: string }[]>;
  /** What the download of `<tool>@<version>` has. */
  tools?: Record<string, string[]>;
  k3s?: Record<string, { published: string; images: string[] }>;
}

const report = (image: { created?: string; has?: string[] }): TrivyReport => ({
  Metadata: { ImageConfig: image.created === undefined ? {} : { created: image.created } },
  Results: [
    {
      Target: 'image',
      Type: 'debian',
      Vulnerabilities: (image.has ?? []).map((each) => {
        const [PkgName = '', VulnerabilityID = '', Severity = 'HIGH'] = each.split(' ');
        return { PkgName, VulnerabilityID, Severity };
      }),
    },
  ],
});

/** The world as the registries answer it, with everything asked of them, in order. */
export function registries(world: World): { sources: Registries; asked: string[] } {
  const asked: string[] = [];
  const answer = <T>(what: string, found: T | undefined): T => {
    asked.push(what);
    if (found === undefined) throw new Error(`${what}: nothing answers`);
    return found;
  };
  const sources: Registries = {
    versions: async (name) => {
      asked.push(`versions ${name}`);
      if (world.npmDown) throw new Error("npm's registry answered 503");
      const versions = Object.entries(world.published ?? {})
        .filter(([key]) => key.startsWith(`${name}@`))
        .map(([key, published]) => ({ version: key.slice(name.length + 1), published }));
      return versions.length ? { versions } : undefined;
    },
    releases: async () => answer('releases', world.releases),
    tags: async (repository) => answer(`tags ${repository}`, world.tags?.[repository]),
    image: async (reference) => report(answer(`image ${reference}`, world.images?.[reference])),
    digest: async (reference) => {
      // Asked for by a digest it was not given, a registry answers that it has no such manifest.
      if (reference.includes('@') && !world.digests?.[reference]) {
        asked.push(`digest ${reference}`);
        throw new Error(`HEAD ${reference}: MANIFEST_UNKNOWN: manifest unknown`);
      }
      return answer(`digest ${reference}`, world.digests?.[reference]);
    },
    chartVersions: async (_repo, chart) => answer(`chart ${chart}`, world.charts?.[chart]),
    render: async (chart) =>
      `${answer(`render ${chart.chart}@${chart.version}`, world.renders?.[`${chart.chart}@${chart.version}`])
        .split('\n')
        .map((image) => `image: ${image}`)
        .join('\n')}\n`,
    toolReleases: async (tool) => answer(`releases ${tool}`, world.toolReleases?.[tool]),
    tool: async (tool, version) => {
      asked.push(`tool ${tool}@${version}`);
      const has = world.tools?.[`${tool}@${version}`];
      return has && report({ has });
    },
    k3s: async (release) => {
      asked.push(`k3s ${release}`);
      return world.k3s?.[release];
    },
    node: async (image, at) => {
      asked.push(`node ${image}@${at}`);
      return world.runs?.[`${image}@${at}`];
    },
    file: (path) => world.files?.[path],
  };
  return { sources, asked };
}

/** The day's answers over a world, with what was asked and what the log was told. */
export function reading(world: World): { answers: Answers; asked: string[]; said: string[]; log(line: string): void } {
  const { sources, asked } = registries(world);
  const said: string[] = [];
  const log = (line: string) => void said.push(line);
  return { answers: answering(sources, log), asked, said, log };
}

/** A finding of a package in an item. */
export const finding = (
  item: string,
  advisory: string,
  severity: Severity = 'HIGH',
  more: Partial<Finding> = {},
): Finding => ({
  item,
  label: item,
  file: 'deploy/base/example.yaml',
  line: 1,
  type: 'debian',
  package: 'openssl',
  installed: '3.0.0',
  fixed: '3.0.1',
  advisory,
  severity,
  ...more,
});

/** A third-party image on the scan's list, pinned where it is named. */
export const imageTarget = (image: string, more: Partial<ReadTarget> = {}): ReadTarget => ({
  key: image,
  kind: 'third-party',
  file: 'deploy/base/example.yaml',
  label: image,
  image,
  line: 1,
  ...more,
});

export const chartOf = (version: string, more: Partial<Chart> = {}): Chart => ({
  repo: 'https://charts.example.org',
  chart: 'example',
  version,
  release: 'example-app',
  values: [],
  ...more,
});

/** The scan's first sights a last state kept (kinds/wait.ts's `sightings`), at a time: none, every one is then. */
export const sighted = (last: StateSeen[] = [], now = NOW) => sightings(last, now);

/**
 * A kind's routine updates over the targets given, listed as the scan lists them (kinds/wait.ts's `routine`): what
 * became of each pin, and the day's listing.
 */
export async function updated<Part>(
  updates: Updates<Part>,
  targets: readonly ReadTarget[],
  kept: { now?: number } = {},
) {
  const updating = (all: readonly ReadTarget[]) => asking(updates, all);
  const { pins, left } = updating(targets);
  const listing = await routine({
    targets: [...targets],
    kinds: { updating },
    now: kept.now ?? NOW,
  });
  const { counts } = listing;
  const outcomes = (['listed', 'waiting', 'current', 'unread'] as const).flatMap((each) =>
    Array<typeof each>(counts[each]).fill(each),
  );
  return { outcomes, left, pins: pins.map((each) => each.pin), ...listing };
}

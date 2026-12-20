/**
 * An image: a tag and its digest, wherever one is pinned.
 *
 * - **Where its pin is**: its own line (a third-party image under `deploy/`, a Dockerfile's `FROM`, an image a
 *   workflow names); for an image of ours, the `FROM` of its Dockerfile's runtime stage, which brings what the image
 *   has; for a chart's image one of its values files pins, that line.
 * - **Its releases**: the tags on its line above its own (the same first number, as many numbers, the same prefix and
 *   suffix: 24.21.0-alpine3.24 → 24.x.y-alpine3.24), and its own; for a tag not a version, that tag alone. A tag's
 *   releases are the digests the scan sighted it serve, newest first, down to the pin's, each dated by its first sight
 *   with a request no registry counts as a pull (an image's own date is its publisher's to write), so a tag pushed
 *   again within the wait has an earlier digest that has waited. A line keeps its first number: an image has no major.
 * - **What fixes a finding**: the one target (wait.ts's `fixOf`), scanned, where it has not the finding and is better
 *   than the pin (`worth.ts`); one no better is refused, and the pin waits. A tag that is not a version, whose image
 *   was last made, by its own say, `UNBUILT_DAYS` ago, is a line no longer built: a move with no target.
 * - **What it brings**: a release of its own, which the pin step moves with it, and which a move waits for from its
 *   own day as well, the later of two. One that runs Node brings its Node (`node.ts`'s `brought`).
 *   One that is one release with a library (registry.ts's `libraryOf`) brings that release of it, where the lockfile
 *   resolves a copy at another, dated by npm's publish time. A tag that names no release of its library, and a release
 *   npm has not published, is never moved to.
 * - **Whether a kept fix is still there**: its tag among its repository's tags, and its digest still served, asked
 *   for by the digest itself as the pin step asks (apps/runner/src/pins.ts's `servedAt`).
 * - **How its move is written**: by an edit of its line (github/pin-edit.ts), a tag and its digest; by the pin step
 *   where it brings another pin with it (registry.ts's `bringsPins`: `moveImage`, with the Node it runs or its
 *   library); and an image of ours never, which `build.yml` pins.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import { repositoryOfImage } from '../../repositories.ts';
import { writable } from '../fixes.ts';
import { nameAndTag, pinned, repositoryOf, splitReference } from '../reference.ts';
import { libraryOf } from '../registry.ts';
import type { Finding } from '../sarif.ts';
import { isAnswer, type ReadTarget } from '../scan.ts';
import { compareTags } from '../versions.ts';
import { type Answers, findingKey, firstLine, time } from './answers.ts';
import type { Node } from './node.ts';
import type { Dated, Found, Where } from './release.ts';
import { fixOf, hasWaited, type Sightings, type Updates } from './wait.ts';
import type { Comparison } from './worth.ts';

const DAY = 86_400_000;

/** How old a non-version tag's image may be and still be a line someone builds. */
export const UNBUILT_DAYS = 180;

/** Text as it stands, in a regular expression. */
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A tag's line, or undefined for a tag that is not a version. */
function tagLine(tag: string) {
  const head = tag.split('-')[0] ?? '';
  const prefix = /^\D*/.exec(head)?.[0] ?? '';
  const version = head.slice(prefix.length);
  if (!/^v?$/.test(prefix) || !/^\d+(\.\d+)*$/.test(version)) return undefined;
  const suffix = tag.slice(prefix.length + version.length);
  const [major, ...rest] = version.split('.');
  return {
    prefix,
    pattern: new RegExp(`^${prefix}${major}${rest.map(() => '\\.[0-9]+').join('')}${literal(suffix)}$`),
  };
}

/** The image a Dockerfile's last stage is built on, following its stages back to the one that names an image. */
export function runtimeStage(dockerfile: string) {
  const joined = dockerfile.replace(/\\\r?\n/g, ' ');
  const stages: { image: string; alias?: string | undefined }[] = [];
  for (const line of joined.split('\n')) {
    const from = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?\s*$/i.exec(line);
    if (from?.[1]) stages.push({ image: from[1], alias: from[2]?.toLowerCase() });
  }
  let image = stages.at(-1)?.image;
  for (let hops = 0; image && hops < stages.length; hops++) {
    const earlier = stages.find((stage) => stage.alias === image?.toLowerCase());
    if (!earlier) return image;
    image = earlier.image;
  }
  return undefined;
}

/**
 * The Dockerfile that builds an image of ours, by the names `build.yml` gives them: `<name>` from `apps/<name>/Dockerfile`,
 * `<a>-<b>` from `apps/<a>/Dockerfile.<b>` or `apps/<b>/Dockerfile`, or the repository's own `Dockerfile`.
 */
export function dockerfileOf(image: string, exists: (path: string) => boolean) {
  const name = repositoryOf(image).split('/').at(-1) ?? '';
  const [a, ...b] = name.split('-');
  const rest = b.join('-');
  const candidates = [
    `apps/${name}/Dockerfile`,
    ...(rest ? [`apps/${a}/Dockerfile.${rest}`, `apps/${rest}/Dockerfile`] : []),
    'Dockerfile',
  ];
  return candidates.find(exists);
}

/** The line a Dockerfile's `FROM <image>` is on, or 0. */
const fromLine = (dockerfile: string, image: string) =>
  dockerfile
    .split('\n')
    .findIndex((line) => new RegExp(`^\\s*FROM\\s+(?:--\\S+\\s+)*${literal(image)}(\\s|$)`, 'i').test(line)) + 1;

/** The release of its library a tag names (`v1.65.1-noble` is 1.65.1), as the pin step's `moveLibrary` reads it. */
const libraryRelease = (tag: string) => /^v?(\d+\.\d+\.\d+)(?![\d.])/.exec(tag)?.[1];

/** The versions a pnpm lockfile resolves a package at, as the pin step's `lockedVersions` reads them. */
const lockedAt = (lockfile: string, name: string) =>
  [...lockfile.matchAll(new RegExp(`^ {2}'?${literal(name)}@(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)'?:`, 'gm'))].map(
    (entry) => entry[1],
  );

/** The runtime stage of an image of ours: the image it is built on, and where its Dockerfile names it. */
export interface Stage {
  image: string;
  dockerfile: string;
  line: number;
}

/** What an image is made over: the day's answers, the comparison with the pin, the sightings, the time and the log. */
export interface ImageReading {
  answers: Pick<Answers, 'file' | 'tags' | 'digest' | 'head' | 'scanned' | 'versions'>;
  compare: Pick<Comparison, 'better'>;
  sightings: Pick<Sightings, 'digests'>;
  now: number;
  log(line: string): void;
}

export function images({ answers, compare, sightings, now, log }: ImageReading, node: Pick<Node, 'brought'>) {
  const stages = new Map<string, Stage | undefined>();
  /** The pin whose line brings a target's image findings: its Dockerfile's runtime stage, for an image of ours. */
  const stageOf = (target: ReadTarget) => {
    if (stages.has(target.key)) return stages.get(target.key);
    let stage: Stage | undefined;
    if (target.kind === 'ours') {
      const dockerfile = dockerfileOf(target.image ?? '', (path) => answers.file(path) !== undefined);
      const text = dockerfile ? (answers.file(dockerfile) ?? '') : '';
      const image = dockerfile ? runtimeStage(text) : undefined;
      if (dockerfile && image) stage = { image, dockerfile, line: fromLine(text, image) || 1 };
      else
        log(
          `::warning::No Dockerfile's runtime stage was found for ${repositoryOf(target.image ?? '')}: its image findings have no fix to count from.`,
        );
    }
    stages.set(target.key, stage);
    return stage;
  };
  /** The reference a target's pin holds: its own, or its runtime stage's for an image of ours. */
  const pinOf = (target: ReadTarget) => (target.kind === 'ours' ? stageOf(target)?.image : target.image);
  const served = new Map<string, Promise<boolean>>();
  /** Whether a registry still serves a digest: false only on its answer that it does not, or with another. */
  const serves = (repository: string, digest: string) => {
    const reference = `${repository}@${digest}`;
    let once = served.get(reference);
    if (!once) {
      once = answers.head(reference).then(
        (answer) => answer === digest,
        (error: unknown) => {
          if (isAnswer(error)) return false;
          log(
            `::warning::The digest of ${reference} could not be read (${firstLine(error) ?? ''}): a fix kept there stands today.`,
          );
          return true;
        },
      );
      served.set(reference, once);
    }
    return once;
  };
  const libraries = new Map<string, Promise<number | undefined>>();
  /**
   * The day npm published the release of its library an image's tag names, which its move waits its days from: the
   * latest of the library's packages' publish times. 0 for an image with no library, and where the lockfile resolves
   * none of it, or every copy at that release already, so the pin step has nothing to move with the image
   * (apps/runner/src/pins.ts's `moveLibrary`). None for a tag that names no release, or a release npm has not
   * published, which is never moved to; each said once.
   */
  const library = (reference: string, tag: string) => {
    const image = repositoryOf(reference);
    const names = libraryOf(image);
    if (!names) return 0;
    let once = libraries.get(`${image}:${tag}`);
    if (!once) {
      once = (async () => {
        const release = libraryRelease(tag);
        if (!release) {
          log(`::warning::${image}:${tag} names no release of its library the scan can read: no fix to count from.`);
          return undefined;
        }
        const lockfile = answers.file('pnpm-lock.yaml') ?? '';
        if (names.flatMap((name) => lockedAt(lockfile, name)).every((version) => version === release)) return 0;
        const published = async (name: string) =>
          time((await answers.versions(name))?.versions.find((one) => one.version === release)?.published);
        const day = Math.max(0, ...(await Promise.all(names.map(published))));
        if (Number.isNaN(day)) {
          log(
            `::warning::${image}:${tag} brings its library at ${release}, which npm has not published: no fix to count from.`,
          );
          return undefined;
        }
        return day;
      })();
      libraries.set(`${image}:${tag}`, once);
    }
    return once;
  };
  /**
   * The day what the image at a reference brings came out, its tag given: the Node it runs and its library, the later
   * of the two. 0 where it brings neither, and none where either is one it is never moved to.
   */
  const brought = async (reference: string, tag: string) => {
    const runs = await node.brought(reference);
    if (runs === undefined) return undefined;
    const its = await library(reference, tag);
    return its === undefined ? undefined : Math.max(runs, its);
  };
  /** A digest a tag serves, or served and its registry still serves, dated by its first sight and what it brings. */
  const dated = async (repository: string, tag: string, current: string, seen: { digest: string; day: number }) => {
    const target = { kind: 'image', tag, digest: seen.digest } as const;
    const earlier = seen.digest !== current;
    if (!writable({ target, day: seen.day }) || (earlier && !(await serves(repository, seen.digest)))) return undefined;
    if (!hasWaited(seen.day, now)) return { target, day: seen.day };
    const brings = await brought(earlier ? `${repository}@${seen.digest}` : `${repository}:${tag}`, tag);
    return { target, day: brings === undefined ? Number.POSITIVE_INFINITY : Math.max(seen.day, brings) };
  };
  const releases = new Map<string, Promise<Dated[]>>();
  /** A pin's releases, newest first, read down to the first that has waited (what it brings too): its target. */
  const releasesOf = (reference: string, held: string[]) => {
    const key = JSON.stringify([reference, held]);
    let once = releases.get(key);
    if (!once) {
      once = (async () => {
        const { repository, tag = '' } = splitReference(reference);
        if (!tag) return []; // A pin with no tag names no line to be behind on.
        const line = tagLine(tag);
        const tags = line
          ? (await answers.tags(repository))
              .filter((each) => line.pattern.test(each) && compareTags(each, tag) >= 0)
              .sort((a, b) => compareTags(b, a))
          : [tag];
        const out: Dated[] = [];
        for (const each of tags) {
          const current = await answers.digest(`${repository}:${each}`);
          for (const sighted of sightings.digests(`${repository}:${each}`, current, each === tag ? held : undefined)) {
            const release = await dated(repository, each, current, sighted);
            if (release && out.push(release) && hasWaited(release.day, now)) return out;
          }
        }
        return out;
      })();
      releases.set(key, once);
    }
    return once;
  };
  /**
   * Where a target's image is pinned, and what it pins now. `own` is the item's pin, and `listed` its name on the
   * list: a chart's image one of its values files pins is named with its chart.
   */
  const where = (target: ReadTarget, own: Where['pin'], listed = target.name): Where => {
    const stage = target.kind === 'ours' ? stageOf(target) : undefined;
    if (stage)
      return {
        kind: 'dockerfile',
        name: repositoryOf(stage.image),
        pin: { file: stage.dockerfile, line: stage.line },
        from: pinned(stage.image),
      };
    if (target.kind === 'chart' && target.chart && target.pin)
      return {
        kind: 'chart',
        name: `${listed ?? target.chart.release}: ${repositoryOf(target.image ?? '')}`,
        pin: target.pin,
        from: pinned(target.image ?? ''),
      };
    return { kind: target.kind, name: repositoryOf(target.image ?? ''), pin: own, from: pinned(target.image ?? '') };
  };
  /** An image's routine updates: each pin by the reference it holds. */
  const updates: Updates<string> = {
    pins(targets) {
      const found: { where: Where; part: string }[] = [];
      for (const target of targets) {
        // A lockfile is a package's; what mise pins (k3d's images, at its version in mise.lock) moves with the
        // toolchain; k3s is its release's; and a chart's image no values file pins is the chart's.
        if (['lockfile', 'k3d', 'k3s', 'k3s-release'].includes(target.kind)) continue;
        if (target.kind === 'chart' && !target.pin) continue;
        const reference = pinOf(target);
        // An image of ours is build.yml's to pin; one with no tag names no line to be behind on.
        if (!reference || repositoryOfImage(repositoryOf(reference)) || !splitReference(reference).tag) continue;
        found.push({ where: where(target, { file: target.file, line: target.line ?? 1 }), part: reference });
      }
      return { found, left: 0 };
    },
    held: (references) => [...new Set(references.flatMap((each) => splitReference(each).digest ?? []))].sort(),
    source: (pin) => `the registry of ${repositoryOf(pin.parts[0] ?? pin.name)}`,
    releases: (pin) => releasesOf(pin.parts[0] ?? '', pin.held),
  };
  return {
    stageOf,
    pinOf,
    where,
    updates,

    /** The release that fixes a finding of a target's pin, or why none does. */
    async fix(finding: Finding, target: ReadTarget): Promise<Found | undefined> {
      const pin = pinOf(target) ?? '';
      const { repository, tag = '', digest } = splitReference(pin);
      const key = findingKey(finding.package, finding.advisory);
      let noBetter = false;
      const fix = await fixOf(await releasesOf(pin, digest ? [digest] : []), now, async ({ target }) => {
        if (target.kind !== 'image') return false;
        const current = (await answers.digest(`${repository}:${target.tag}`)) === target.digest;
        const image = await answers.scanned(current ? `${repository}:${target.tag}` : `${repository}@${target.digest}`);
        if (image.has.has(key)) return false;
        const better = compare.better(pin, image);
        noBetter ||= !better;
        return better;
      });
      if (fix) return { release: fix };
      if (noBetter) return { refused: `${repositoryOf(pin)} ${pinned(pin)}` };
      // A tag that is not a version, whose image nobody has made for half a year: a line no longer built.
      if (!tag || tagLine(tag)) return undefined;
      const image = await answers.scanned(`${repository}:${tag}`);
      const old = image.has.has(key) && image.created !== undefined && now - image.created > UNBUILT_DAYS * DAY;
      return old ? { unbuilt: image.created ?? 0 } : undefined;
    },

    /**
     * What of a fix the last run kept its registry no longer has, or nothing: its tag, no longer listed, or its
     * digest, no longer served under the pin's repository.
     */
    async gone(kept: { tag: string; digest: string }, target: ReadTarget) {
      const { repository } = nameAndTag(pinOf(target) ?? '');
      if (!repository) return undefined;
      if (!(await answers.tags(repository)).includes(kept.tag))
        return { name: `${repository}:${kept.tag}`, what: 'listed' };
      if (await serves(repository, kept.digest)) return undefined;
      return { name: `${repository}@${kept.digest}`, what: 'served' };
    },
  };
}

export type Images = ReturnType<typeof images>;

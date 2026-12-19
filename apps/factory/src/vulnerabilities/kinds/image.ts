/**
 * An image: a tag and its digest, wherever one is pinned.
 *
 * - **Where its pin is**: its own line (a third-party image under `deploy/`, a Dockerfile's `FROM`, an image a
 *   workflow names); for an image of ours, the `FROM` of its Dockerfile's runtime stage, which brings what the image
 *   has; for a chart's image one of its values files pins, that line.
 * - **What fixes a finding**: the newest tag on the pin's line (`newestOnLine`), found as `scripts/ci-images.sh`'s
 *   `newest` finds it, or for a tag that is not a version the image it names now, once that image has not the finding
 *   and is better than the pin (`worth.ts`); else the newest below it on the line that is, `TRIED` scanned at most.
 *   Its wait counts from the scan's first sight of its digest alone: the day it says it was made is its publisher's
 *   to write. A tag that is not a version, whose image was last made, by its own say, `UNBUILT_DAYS` ago, is a line
 *   no longer built: a move with no target. Only a finding Trivy says is fixed has its line's newest scanned, and
 *   nothing is uploaded for it.
 * - **Which release it is behind** (a routine update): the newest tag on its line, or for a tag that is not a version
 *   the image it names now. Behind when the tag differs, or the tag is the same and a pin's digest is not the index
 *   digest the registry serves, asked with a request no registry counts as a pull. A newer tag on the line is never
 *   another major: the line keeps its first number. It has no day but the scan's first sight, of the tag and of the
 *   digest it serves (`ledger.ts`'s content): each run reads the line's newest tag and the tags the state has
 *   waiting for the pin, `TAGS` at most, and while they are that many no newer tag is taken up, so a line that tags
 *   faster than the wait still comes due. A digest the tag no longer serves is asked for by itself before it is
 *   listed: one the registry answers that it no longer has is forgotten, and the pin waits for the next.
 * - **What it brings**: a release of its own, which the pin step moves with it, and which a fix and a routine update
 *   alike wait their days for from its own day as well (`Release.brings`), the later where it brings two. One that
 *   runs Node brings its Node (`node.ts`'s `brought`). One that is one release with a library (registry.ts's
 *   `libraryOf`) brings that release of it, where the lockfile resolves a copy at another: its day is npm's publish
 *   time, the latest of the library's packages'. A tag that names no release of its library, and a release npm has
 *   not published, is never moved to.
 * - **Whether a kept fix is still there**: its tag among its repository's tags, and its digest still served, asked
 *   for by the digest itself as the pin step asks (apps/runner/src/pins.ts's `servedAt`).
 * - **How its move is written**: by an edit of its line (github/pin-edit.ts), a tag and its digest; by the pin step
 *   where it brings another pin with it (registry.ts's `bringsPins`: `moveImage`, with the Node it runs or its
 *   library); and an image of ours never, which `build.yml` pins.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import { repositoryOfImage } from '../../repositories.ts';
import { readTarget, type Target } from '../fixes.ts';
import { nameAndTag, pinned, repositoryOf, splitReference } from '../reference.ts';
import { libraryOf } from '../registry.ts';
import type { Finding } from '../sarif.ts';
import { isAnswer, type ReadTarget } from '../scan.ts';
import { compareTags } from '../versions.ts';
import { type Answers, findingKey, firstLine, type Scanned } from './answers.ts';
import type { Updates } from './ledger.ts';
import type { Node } from './node.ts';
import { type Found, TRIED, type Where } from './release.ts';
import type { Comparison } from './worth.ts';

const DAY = 86_400_000;

/** How old a non-version tag's image may be and still be a line someone builds. */
export const UNBUILT_DAYS = 180;

/** The most tags of one image's line the state keeps for a pin: the newest that has waited and those still waiting. */
export const TAGS = 8;

/** A tag's line, or undefined for a tag that is not a version. */
function tagLine(tag: string) {
  const head = tag.split('-')[0] ?? '';
  const prefix = /^\D*/.exec(head)?.[0] ?? '';
  const version = head.slice(prefix.length);
  if (!/^v?$/.test(prefix) || !/^\d+(\.\d+)*$/.test(version)) return undefined;
  const suffix = tag.slice(prefix.length + version.length);
  const [major, ...rest] = version.split('.');
  const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return {
    prefix,
    pattern: new RegExp(`^${prefix}${major}${rest.map(() => '\\.[0-9]+').join('')}${literal(suffix)}$`),
  };
}

/**
 * The newest tag on a tag's line, as `scripts/ci-images.sh`'s `newest` finds it: the same first number, as many
 * numbers, and the same prefix (none or `v`) and suffix (24.21.0-alpine3.24 → 24.x.y-alpine3.24), the tag Dependabot
 * would move the pin to. Undefined for a tag that is not a version.
 */
export function newestOnLine(tag: string, tags: string[]) {
  const line = tagLine(tag);
  if (!line) return undefined;
  return tags
    .filter((each) => line.pattern.test(each))
    .sort(compareTags)
    .at(-1);
}

/**
 * What a pin's tag names now: for a version, the newest tag on its line (`newestOnLine`), and for any other tag, that
 * tag, whose image is what it names today; undefined for a pin with no tag. The one way a target is resolved: the scan
 * takes a fix from it, and the pin watch writes the target it names.
 */
export async function newestOf(pin: string, listTags: (repository: string) => Promise<string[]>) {
  const { repository, tag } = nameAndTag(pin);
  if (!tag) return undefined;
  // A version's newest on its line; any other tag, the image it names now.
  if (!tagLine(tag)) return { reference: `${repository}:${tag}`, tag, version: false };
  const latest = newestOnLine(tag, await listTags(repository)) ?? tag;
  return { reference: `${repository}:${latest}`, tag: latest, version: true };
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
    .findIndex((line) =>
      new RegExp(`^\\s*FROM\\s+(?:--\\S+\\s+)*${image.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`, 'i').test(line),
    ) + 1;

/** The release of its library a tag names (`v1.65.1-noble` is 1.65.1), as the pin step's `moveLibrary` reads it. */
const libraryRelease = (tag: string) => /^v?(\d+\.\d+\.\d+)(?![\d.])/.exec(tag)?.[1];

/** The versions a pnpm lockfile resolves a package at, as the pin step's `lockedVersions` reads them. */
const lockedAt = (lockfile: string, name: string) =>
  [
    ...lockfile.matchAll(
      new RegExp(
        `^ {2}'?${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)'?:`,
        'gm',
      ),
    ),
  ].map((entry) => entry[1]);

/** The runtime stage of an image of ours: the image it is built on, and where its Dockerfile names it. */
export interface Stage {
  image: string;
  dockerfile: string;
  line: number;
}

/** What an image is made over: the day's answers, the comparison with the pin, the time and the log. */
export interface ImageReading {
  answers: Pick<Answers, 'file' | 'tags' | 'digest' | 'head' | 'scanned' | 'published'>;
  compare: Pick<Comparison, 'counted' | 'better'>;
  now: number;
  log(line: string): void;
}

type Candidate = NonNullable<Awaited<ReturnType<typeof newestOf>>>;

export function images({ answers, compare, now, log }: ImageReading, node: Pick<Node, 'brought'>) {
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
  /**
   * The tags a pin's fix is looked for at, newest first: what its tag names now (`newestOf`), then for a version the
   * tags below that on its line and above the pin's own, `TRIED` in all at most.
   */
  const candidatesOf = async (pin: string): Promise<Candidate[]> => {
    const first = await newestOf(pin, answers.tags);
    if (!first) return [];
    const { repository, tag = '' } = nameAndTag(pin);
    const line = first.version ? tagLine(tag) : undefined;
    if (!line) return [first];
    const below = (await answers.tags(repository))
      .filter((each) => line.pattern.test(each) && compareTags(each, first.tag) < 0 && compareTags(each, tag) > 0)
      .sort((a, b) => compareTags(b, a))
      .slice(0, TRIED - 1);
    return [first, ...below.map((each) => ({ reference: `${repository}:${each}`, tag: each, version: true }))];
  };
  const picks = new Map<
    string,
    Promise<{ latest: Candidate; image: Scanned; tried: Scanned[]; better: boolean } | undefined>
  >();
  /**
   * The image a pin's fix is: the newest of its candidates that is better than the pin, each pin once. Where none is,
   * the newest, marked so, with every image tried. A pin with nothing counted has nothing a candidate could have
   * fewer of, so only the newest is read.
   */
  const pickOf = (pin: string) => {
    let once = picks.get(pin);
    if (!once) {
      once = (async () => {
        const all = await candidatesOf(pin);
        const candidates = compare.counted(pin) ? all : all.slice(0, 1);
        const tried: Scanned[] = [];
        for (const latest of candidates) {
          const image = await answers.scanned(latest.reference);
          tried.push(image);
          if (compare.better(pin, image)) return { latest, image, tried, better: true };
        }
        const [latest] = candidates;
        const [image] = tried;
        return latest && image ? { latest, image, tried, better: false } : undefined;
      })();
      picks.set(pin, once);
    }
    return once;
  };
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
        // A time npm does not give is not a number, and the latest of any with it is none.
        let day = 0;
        for (const name of names) day = Math.max(day, await answers.published(name, release));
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
    async behind(pin, page) {
      const [reference = ''] = pin.parts;
      const { repository: name, tag = '' } = splitReference(reference);
      if (page.left({ image: name }, false)) return 'left';
      const latest = await newestOf(reference, answers.tags);
      // A registry that lists nothing as new as the pin moves nothing back.
      if (!latest || (latest.version && compareTags(latest.tag, tag) < 0)) return 'current';
      // The tags the state has for the pin that the line still lists, and the newest while they are fewer than `TAGS`.
      const listed = latest.version ? await answers.tags(name) : [latest.tag];
      const had = page
        .tags()
        .filter(
          (each) =>
            listed.includes(each) && (!latest.version || newestOnLine(tag, [each])) && compareTags(each, tag) >= 0,
        );
      const tags = had.includes(latest.tag) || had.length >= TAGS ? had : [...had, latest.tag];
      let behindTag = false;
      for (const each of tags.sort((a, b) => compareTags(b, a))) {
        // The digest alone is wanted: asked with a request a registry does not count as a pull.
        const digest = await answers.head(`${name}:${each}`);
        // The pin's own tag, serving what the pin holds: nothing there, or older, to move to.
        if (each === tag && pin.held.every((held) => held === digest)) break;
        const today: Target & { kind: 'image' } = { kind: 'image', tag: each, digest };
        if (!page.usable(today)) continue;
        // The digests the tag has served, and the one a move lists at.
        const content = page.content(today);
        const due = content.due && readTarget(content.due.target);
        const target = due?.kind === 'image' ? due : today;
        // The wait is from the first day the scan saw the pin behind this tag, whatever digest the tag served then: the
        // day an image says it was made is its publisher's to write. A newer tag that waits still leaves the older ones.
        behindTag = true;
        if (!page.waited({ target, sighted: true }, undefined, content.kept)) continue;
        // The newest tag that has waited: it lists at a digest that has waited its own day, or not yet.
        if (!due) return page.waitsForContent(content.kept);
        const at = target.digest === digest ? `${name}:${each}` : `${name}@${target.digest}`;
        // Only the registry's answer says a digest is gone (`isAnswer`): a fault is thrown on, the pin is unread today,
        // and its record stands.
        const gone =
          target.digest !== digest &&
          (await answers.head(at).then(
            () => false,
            (error: unknown) => {
              if (isAnswer(error)) return true;
              throw error;
            },
          ));
        if (gone) {
          // A digest the tag has moved on from and the registry no longer has: forgotten, and the next is waited for.
          const left = content.kept.filter((seen) => seen !== content.due);
          page.waited({ target: today, sighted: true }, undefined, left);
          return page.waitsForContent(left);
        }
        // What it brings is a release of its own, its Node or its library; one it is never moved to is never listed.
        const brings = await brought(at, each);
        return brings === undefined ? 'waiting' : page.list({ target, sighted: true, brings });
      }
      return behindTag ? 'waiting' : 'current';
    },
  };
  return {
    stageOf,
    pinOf,
    where,
    updates,

    /** The image that fixes a finding of a target's pin, and the day of what it brings. */
    async fix(finding: Finding, target: ReadTarget): Promise<Found | undefined> {
      const pin = pinOf(target) ?? '';
      const pick = await pickOf(pin);
      if (!pick) return undefined;
      const { latest, image } = pick;
      const key = findingKey(finding.package, finding.advisory);
      // No candidate better than the pin is no fix today: said by the pin's name where one no longer has the finding.
      if (!pick.better && pick.tried.some((each) => !each.has.has(key)))
        return { refused: `${repositoryOf(pin)} ${pinned(pin)}` };
      if (!image.has.has(key)) {
        // What it brings, its Node or its library, waits its days from its own release.
        const brings = await brought(latest.reference, latest.tag);
        if (brings === undefined) return undefined;
        return {
          release: {
            target: { kind: 'image', tag: latest.tag, digest: await answers.digest(latest.reference) },
            sighted: true,
            brings,
          },
        };
      }
      // A tag that is not a version, whose image nobody has made for half a year: a line no longer built.
      if (!latest.version && image.created !== undefined && now - image.created > UNBUILT_DAYS * DAY)
        return { unbuilt: image.created };
      return undefined;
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

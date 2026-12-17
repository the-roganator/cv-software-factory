/**
 * k3s: the release `deploy/k3d/cluster.yaml` pins, by its node image.
 *
 * - **Where its pin is**: the node image's line, named `k3s`, at its release (`v1.37.1+k3s1`, which the image's tag
 *   writes `v1.37.1-k3s1`). An image that arrives only with a k3s release (its `k3s-images.txt`) is pinned there too.
 * - **What fixes a finding**: a release, never a tag. Of the node image's: a published release after the pin on its
 *   Kubernetes minor (`k3sLine`) whose image has not the finding and is better than the pin (`worth.ts`), chosen by
 *   age among those read (`Found.among`). Of an image a release brings: the first release after the pin that lists a
 *   copy without the finding. Each from the day GitHub says it was published. Moving to another minor is an upgrade
 *   of Kubernetes, not the fix.
 * - **Which release it is behind** (a routine update): the newest published release on its line that has waited,
 *   from the day GitHub says it was published.
 * - **Whether a kept fix is still there**: its release among the node image's tags.
 * - **How its move is written**: by an edit of its line (github/pin-edit.ts), in the lane `cluster`: only the
 *   cluster's own command applies it (`make upgrade-cluster`).
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import type { Waits } from '../../../../../policy/vulnerabilities.ts';
import { repositoryOf } from '../reference.ts';
import type { Finding } from '../sarif.ts';
import type { ReadTarget } from '../scan.ts';
import { compareTags } from '../versions.ts';
import { type Answers, findingKey, type Scanned, time } from './answers.ts';
import { nameAndTag, pinned, sameImage, sameRepository } from './image.ts';
import type { Updates } from './ledger.ts';
import { byAge, type Found, TRIED, type Where } from './release.ts';
import type { Comparison } from './worth.ts';

/** k3s's node image, whose tags name its releases (`v1.37.1-k3s1` for `v1.37.1+k3s1`). */
export const K3S_IMAGE = 'rancher/k3s';

/**
 * The k3s releases after a pinned one on its line, oldest first, from the node image's tags (`v1.37.2-k3s1` is
 * `v1.37.2+k3s1`): the same Kubernetes minor, any build, no release candidate. Moving to another minor is an upgrade
 * of Kubernetes, not the fix.
 */
export function k3sLine(pinnedRelease: string, tags: string[]) {
  const [, minor] = /^(v\d+\.\d+)\.\d+\+k3s\d+$/.exec(pinnedRelease) ?? [];
  if (!minor) return [];
  const pinnedTag = pinnedRelease.replace('+k3s', '-k3s');
  return tags
    .filter((tag) => /^v\d+\.\d+\.\d+-k3s\d+$/.test(tag) && tag.startsWith(`${minor}.`))
    .filter((tag) => compareTags(tag, pinnedTag) > 0)
    .sort(compareTags)
    .map((tag) => tag.replace('-k3s', '+k3s'));
}

/** A k3s release's version, from the URL of its list of images (inventory.ts's `list`). */
export function k3sReleaseOf(list: string) {
  const version = /^https:\/\/github\.com\/k3s-io\/k3s\/releases\/download\/([^/]+)\/k3s-images\.txt$/.exec(list)?.[1];
  return version ? decodeURIComponent(version) : undefined;
}

/** What k3s is made over: the day's answers, the comparison with the pin, the table of waits, the time and the log. */
export interface K3sReading {
  answers: Pick<Answers, 'tags' | 'k3s' | 'scanned'>;
  compare: Pick<Comparison, 'better'>;
  waits: Waits;
  now: number;
  log(line: string): void;
}

export function k3s({ answers, compare, waits, now, log }: K3sReading) {
  /** How many results of an image a release brings a later release fixes, and how many none does yet: for the log. */
  const looked = { fixed: 0, none: 0 };
  const unpublished = new Set<string>();
  const dropped = new Set<string>();
  // The k3s releases after a pinned one on its line, oldest first, each list read once.
  const lines = new Map<string, Promise<string[]>>();
  const after = (list: string) => {
    let once = lines.get(list);
    if (!once) {
      once = (async () => {
        const pinnedRelease = k3sReleaseOf(list);
        if (!pinnedRelease) {
          log(`::warning::No k3s release could be read from ${list}: the images it lists have no fix to count from.`);
          return [];
        }
        return k3sLine(pinnedRelease, await answers.tags(K3S_IMAGE));
      })();
      lines.set(list, once);
    }
    return once;
  };
  /** The first k3s release after the pinned one whose copy of the image no longer has the finding, and its day. */
  const shipped = async (target: ReadTarget, finding: Finding): Promise<Found | undefined> => {
    if (!target.list) {
      log(
        `::warning::${repositoryOf(target.image ?? '')} came with a k3s release the scan named no list for: no fix to count from.`,
      );
      return undefined;
    }
    // Releases are walked in order: a pin is a release or two behind on its minor, so a few reads at most.
    let listedLast = true;
    for (const release of await after(target.list)) {
      const read = await answers.k3s(release);
      if (!read) {
        unpublished.add(release);
        continue;
      }
      const reference = read.images.find((image) => sameRepository(image, target.image ?? ''));
      listedLast = reference !== undefined;
      // The same image as the pin's is no fix, whatever the advisory database says of it today.
      if (!reference || sameImage(reference, target.image ?? '')) continue;
      const image = await answers.scanned(reference, false);
      const published = time(read.published);
      if (!image.has.has(findingKey(finding.package, finding.advisory)) && !Number.isNaN(published))
        return { release: { target: { kind: 'k3s', release }, day: published } };
    }
    if (!listedLast) dropped.add(repositoryOf(target.image ?? ''));
    return undefined;
  };
  const tried = new Map<string, Promise<{ release: string; day: number; image: Scanned; better: boolean }[]>>();
  /**
   * k3s's releases after the pin on its line that are a fix of a finding of its node image, newest first: each
   * published, its image without the finding and better than the pin. Chosen among by age, as a tool's are.
   */
  const own = async (pin: string, finding: Finding): Promise<Found> => {
    let once = tried.get(pin);
    if (!once) {
      once = (async () => {
        const { repository, tag = '' } = nameAndTag(pin);
        const published: { release: string; day: number }[] = [];
        for (const release of k3sLine(tag.replace('-k3s', '+k3s'), await answers.tags(K3S_IMAGE)).reverse()) {
          const read = await answers.k3s(release);
          const day = time(read?.published);
          if (!read) unpublished.add(release);
          else if (!Number.isNaN(day)) published.push({ release, day });
        }
        const scanned = [];
        for (const each of byAge(published, TRIED, waits, now)) {
          const image = await answers.scanned(`${repository}:${each.release.replace('+k3s', '-k3s')}`, true);
          scanned.push({ ...each, image, better: compare.better(pin, image) });
        }
        return scanned;
      })();
      tried.set(pin, once);
    }
    const clear = (await once).filter((each) => !each.image.has.has(findingKey(finding.package, finding.advisory)));
    // No release better than the pin is no fix today: said by the pin's name where one no longer has the finding.
    if (clear.length && !clear.some((each) => each.better)) return { refused: `${repositoryOf(pin)} ${pinned(pin)}` };
    return {
      among: clear
        .filter((each) => each.better)
        .map((each) => ({ day: each.day, target: { kind: 'k3s', release: each.release } })),
    };
  };
  /** Where k3s is pinned, and the release it pins: the node image's, or the one whose list brought the image. */
  const where = (target: ReadTarget, pin: Where['pin']): Where => ({
    kind: target.kind,
    name: 'k3s',
    pin,
    from:
      (target.list ? k3sReleaseOf(target.list) : nameAndTag(target.image ?? '').tag?.replace(/-(k3s\d+)$/, '+$1')) ??
      '',
  });
  /** k3s's routine updates: its pin holds nothing but its release. */
  const updates: Updates<null> = {
    pins: (targets) => ({
      found: targets.flatMap((target) =>
        target.kind === 'k3s' || target.kind === 'k3s-release'
          ? [{ where: where(target, { file: target.file, line: target.line ?? 1 }), part: null }]
          : [],
      ),
      left: 0,
    }),
    source: () => "k3s's releases",
    async behind(pin, page) {
      const after = k3sLine(pin.from, await answers.tags(K3S_IMAGE)).reverse();
      if (!after.length) return 'current';
      // The whole line, newest first, down to the first that has waited: a line that releases faster than the wait
      // still comes due, at the newest release old enough.
      for (const release of after) {
        // A tag with no published, stable release is nothing to install.
        const read = await answers.k3s(release);
        const found = { target: { kind: 'k3s', release } as const, day: time(read?.published) };
        if (read && page.usable(found.target) && page.waited(found)) return page.list(found);
      }
      return 'waiting';
    },
  };
  return {
    looked,
    where,
    updates,

    /**
     * The release that fixes a finding: of the node image's, those chosen among by age; of an image that arrives only
     * with a release, the first release after the pin that ships it fixed.
     */
    async fix(finding: Finding, target: ReadTarget): Promise<Found | undefined> {
      if (target.kind !== 'k3s-release') return own(target.image ?? '', finding);
      const fixed = await shipped(target, finding);
      looked[fixed === undefined ? 'none' : 'fixed']++;
      return fixed;
    },

    /** What of a fix the last run kept is gone, or nothing: its release, no longer among the node image's tags. */
    async gone(kept: { release: string }) {
      if ((await answers.tags(K3S_IMAGE)).includes(kept.release.replace('+k3s', '-k3s'))) return undefined;
      return { name: `k3s ${kept.release}`, what: 'listed' };
    },

    /** What the fixes found that the log says once they are all read. */
    warnings: () => [
      ...[...dropped].map(
        (repository) =>
          `::warning::The last k3s release read after the pin no longer lists ${repository}: its findings have no fix to count from.`,
      ),
      ...[...unpublished].map(
        (release) =>
          `::warning::k3s ${release} has a node image and no published, stable release with its list of images: passed over.`,
      ),
    ],
  };
}

export type K3s = ReturnType<typeof k3s>;

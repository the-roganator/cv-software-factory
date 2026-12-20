/**
 * k3s: the release `deploy/k3d/cluster.yaml` pins, by its node image.
 *
 * - **Where its pin is**: the node image's line, named `k3s`, at its release (`v1.37.1+k3s1`, which the image's tag
 *   writes `v1.37.1-k3s1`). An image that arrives only with a k3s release (its `k3s-images.txt`) is pinned there too.
 * - **Its releases**: the published releases after the pin on its Kubernetes minor (`k3sLine`), never a tag, each
 *   dated by GitHub's publication. Moving to another minor is an upgrade of Kubernetes, not the fix. What fixes a
 *   finding (wait.ts's `fixOf`) is one whose copy of the image the finding is in (the node image, or one its list of
 *   images names) has not the finding and is better than the pin's (`worth.ts`).
 * - **Whether a kept fix is still there**: its release among the node image's tags.
 * - **How its move is written**: by an edit of its line (github/pin-edit.ts), in the lane `cluster`: only the
 *   cluster's own command applies it (`make upgrade-cluster`).
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import { nameAndTag, pinned, repositoryOf, sameImage, sameRepository } from '../reference.ts';
import type { Finding } from '../sarif.ts';
import type { ReadTarget } from '../scan.ts';
import { compareTags } from '../versions.ts';
import { type Answers, findingKey, time } from './answers.ts';
import type { Found, Where } from './release.ts';
import { fixOf, type Newer, type Updates } from './wait.ts';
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

/** What k3s is made over: the day's answers, the comparison with the pin, the time and the log. */
export interface K3sReading {
  answers: Pick<Answers, 'tags' | 'k3s' | 'scanned'>;
  compare: Pick<Comparison, 'better'>;
  now: number;
  log(line: string): void;
}

export function k3s({ answers, compare, now, log }: K3sReading) {
  /** How many results of an image a release brings a later release fixes, and how many none does yet: for the log. */
  const looked = { fixed: 0, none: 0 };
  const unpublished = new Set<string>();
  const dropped = new Set<string>();
  // The published releases after a pinned one on its line, newest first, each with its day and its list of images,
  // each line read once.
  const lines = new Map<string, Promise<(Newer & { release: string; images: string[] })[]>>();
  const after = (pinnedRelease: string) => {
    let once = lines.get(pinnedRelease);
    if (!once) {
      once = (async () => {
        const published: (Newer & { release: string; images: string[] })[] = [];
        for (const release of k3sLine(pinnedRelease, await answers.tags(K3S_IMAGE)).reverse()) {
          const read = await answers.k3s(release);
          if (!read) unpublished.add(release);
          else
            published.push({
              target: { kind: 'k3s', release },
              release,
              day: time(read.published),
              images: read.images,
            });
        }
        return published;
      })();
      lines.set(pinnedRelease, once);
    }
    return once;
  };
  /** The release a target's pin holds: the node image's, or the one whose list brought the image. */
  const pinnedOf = (target: ReadTarget) =>
    target.list ? k3sReleaseOf(target.list) : nameAndTag(target.image ?? '').tag?.replace(/-(k3s\d+)$/, '+$1');
  /**
   * The release after the pin on its line that fixes a finding (`fixOf`): its copy of the image the finding is in has
   * not the finding and is better than the pin's. Where a copy has not the finding and none is better, the releases
   * are refused, said by the pin's name.
   */
  const fixing = async (finding: Finding, target: ReadTarget): Promise<Found | undefined> => {
    const pin = target.image ?? '';
    const pinnedRelease = pinnedOf(target);
    if (!pinnedRelease) {
      log(`::warning::${repositoryOf(pin)} came with a k3s release the scan could not read: no fix to count from.`);
      return undefined;
    }
    const releases = await after(pinnedRelease);
    const { repository } = nameAndTag(pin);
    const copyOf = (each: (typeof releases)[number]) =>
      target.kind === 'k3s-release'
        ? each.images.find((image) => sameRepository(image, pin))
        : `${repository}:${each.release.replace('+k3s', '-k3s')}`;
    // The newest release read no longer lists the image: said once the fixes are read.
    if (releases[0] && !copyOf(releases[0])) dropped.add(repositoryOf(pin));
    let noBetter = false;
    const fix = await fixOf(releases, now, async (each) => {
      const copy = copyOf(each);
      // The same image as the pin's is no fix, whatever the advisory database says of it today.
      if (!copy || sameImage(copy, pin)) return false;
      const image = await answers.scanned(copy);
      if (image.has.has(findingKey(finding.package, finding.advisory))) return false;
      if (compare.better(pin, image)) return true;
      noBetter = true;
      return false;
    });
    if (fix) return { release: { target: fix.target, day: fix.day } };
    return noBetter ? { refused: `${repositoryOf(pin)} ${pinned(pin)}` } : undefined;
  };
  /** Where k3s is pinned, and the release it pins: the node image's, or the one whose list brought the image. */
  const where = (target: ReadTarget, pin: Where['pin']): Where => ({
    kind: target.kind,
    name: 'k3s',
    pin,
    from: pinnedOf(target) ?? '',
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
    releases: (pin) => after(pin.from),
  };
  return {
    looked,
    where,
    updates,

    /** The release that fixes a finding, of the node image or of an image a release brings. */
    async fix(finding: Finding, target: ReadTarget): Promise<Found | undefined> {
      const fixed = await fixing(finding, target);
      if (target.kind === 'k3s-release') looked[fixed && 'release' in fixed ? 'fixed' : 'none']++;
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

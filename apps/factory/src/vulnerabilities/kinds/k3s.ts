/**
 * k3s: the release `deploy/k3d/cluster.yaml` pins, by its node image.
 *
 * - **Where its pin is**: the node image's line, named `k3s`, at its release (`v1.37.1+k3s1`, which the image's tag
 *   writes `v1.37.1-k3s1`). An image that arrives only with a k3s release (its `k3s-images.txt`) is pinned there too.
 * - **What fixes a finding**: a release, never a tag: a published release after the pin on its Kubernetes minor
 *   (`k3sLine`) whose copy of the image the finding is in (the node image, or one its list of images names) has not
 *   the finding and is better than the pin's (`worth.ts`), chosen by age among those read (`Found.among`), from the
 *   day GitHub says it was published. Moving to another minor is an upgrade of Kubernetes, not the fix.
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
import { type Answers, findingKey, time } from './answers.ts';
import { nameAndTag, pinned, sameImage, sameRepository } from './image.ts';
import type { Updates } from './ledger.ts';
import { byAge, type Dated, type Found, TRIED, type Where } from './release.ts';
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
  // The published releases after a pinned one on its line, newest first, each with its day and its list of images:
  // those read by age (`byAge`), each line read once.
  const lines = new Map<string, Promise<{ release: string; day: number; images: string[] }[]>>();
  const after = (pinnedRelease: string) => {
    let once = lines.get(pinnedRelease);
    if (!once) {
      once = (async () => {
        const published: { release: string; day: number; images: string[] }[] = [];
        for (const release of k3sLine(pinnedRelease, await answers.tags(K3S_IMAGE)).reverse()) {
          const read = await answers.k3s(release);
          const day = time(read?.published);
          if (!read) unpublished.add(release);
          else if (!Number.isNaN(day)) published.push({ release, day, images: read.images });
        }
        return byAge(published, TRIED, waits, now);
      })();
      lines.set(pinnedRelease, once);
    }
    return once;
  };
  /** The release a target's pin holds: the node image's, or the one whose list brought the image. */
  const pinnedOf = (target: ReadTarget) =>
    target.list ? k3sReleaseOf(target.list) : nameAndTag(target.image ?? '').tag?.replace(/-(k3s\d+)$/, '+$1');
  /**
   * The releases after the pin on its line that fix a finding, newest first, chosen among by age as a tool's are:
   * each one whose copy of the image the finding is in (the node image, or the one its list names) has not the
   * finding and is better than the pin's (`worth.ts`). Where a copy has not the finding and none is better, the
   * releases are refused, said by the pin's name.
   */
  const fixOf = async (finding: Finding, target: ReadTarget): Promise<Found | undefined> => {
    const pin = target.image ?? '';
    const pinnedRelease = pinnedOf(target);
    if (!pinnedRelease) {
      log(`::warning::${repositoryOf(pin)} came with a k3s release the scan could not read: no fix to count from.`);
      return undefined;
    }
    const releases = await after(pinnedRelease);
    const { repository } = nameAndTag(pin);
    const clear: Dated[] = [];
    let noBetter = false;
    for (const [index, each] of releases.entries()) {
      const copy =
        target.kind === 'k3s-release'
          ? each.images.find((image) => sameRepository(image, pin))
          : `${repository}:${each.release.replace('+k3s', '-k3s')}`;
      // The newest release read no longer lists the image: said once the fixes are read.
      if (!copy && index === 0) dropped.add(repositoryOf(pin));
      // The same image as the pin's is no fix, whatever the advisory database says of it today.
      if (!copy || sameImage(copy, pin)) continue;
      const image = await answers.scanned(copy);
      if (image.has.has(findingKey(finding.package, finding.advisory))) continue;
      if (!compare.better(pin, image)) noBetter = true;
      else clear.push({ day: each.day, target: { kind: 'k3s', release: each.release } });
    }
    if (!clear.length && noBetter) return { refused: `${repositoryOf(pin)} ${pinned(pin)}` };
    return { among: clear };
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

    /** The releases that fix a finding, of the node image or of an image a release brings, chosen among by age. */
    async fix(finding: Finding, target: ReadTarget): Promise<Found | undefined> {
      const fixed = await fixOf(finding, target);
      if (target.kind === 'k3s-release') looked[fixed && 'among' in fixed && fixed.among.length ? 'fixed' : 'none']++;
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

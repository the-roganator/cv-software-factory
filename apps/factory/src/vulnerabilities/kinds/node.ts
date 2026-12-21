/**
 * Node: the one release `mise.toml` pins for every image that runs it. Node runs this with no dependencies, from a
 * sparse checkout of this repository.
 *
 * - **Where its pin is**: none of its own on the list; its advisories are found in an image, at that image's pin.
 * - **Its releases**: Node's release index on the major installed, each dated by the end of the index's day, which
 *   says no time (`dayOf`); another major is not the fix. What fixes a finding is the one that satisfies its fixed range (wait.ts's `fixOf`).
 * - **What an image brings**: an image that runs Node moves Node with it (`brought`), and waits for that Node too.
 * - **Never merely behind**: Node moves with the toolchain, when someone upgrades it, with an image, or for a finding.
 * - **How its move is written**: by the pin step (apps/runner/src/pins.ts's `moveNode`): `mise.toml`, `mise.lock`
 *   and each `FROM` of a Node image.
 */
import { satisfies } from '../node.ts';
import { repositoryOf } from '../reference.ts';
import { runsNode } from '../registry.ts';
import type { Finding } from '../sarif.ts';
import { compareVersions, majorOf } from '../versions.ts';
import { type Answers, time } from './answers.ts';
import type { Found } from './release.ts';
import { fixOf } from './wait.ts';

/** What Node is made over: the day's answers, the time and the log. */
export interface NodeReading {
  answers: Pick<Answers, 'file' | 'digest' | 'node' | 'nodeReleases'>;
  now: number;
  log(line: string): void;
}

/** When a release of the index's day counts from: the end of that day, so its wait is never a day short. */
const dayOf = (date: string) => time(`${date}T00:00:00Z`) + 86_400_000;

export function node({ answers, now, log }: NodeReading) {
  // mise.toml pins the one Node every image of Node runs, and an image that runs another moves Node with it
  // (apps/runner/src/pins.ts's `moveImage`), in the app and here alike.
  const pinned = /^node\s*=\s*"(\d+\.\d+\.\d+)"\s*$/m.exec(answers.file('mise.toml') ?? '')?.[1];
  const brings = new Map<string, Promise<number | undefined>>();
  return {
    /** The release on the installed major that fixes a finding (`fixOf`). */
    async fix(finding: Finding): Promise<Found | undefined> {
      const major = majorOf(finding.installed);
      const newer = (await answers.nodeReleases())
        .map((release) => ({ version: release.version.replace(/^v/, ''), day: dayOf(release.date) }))
        .filter((each) => majorOf(each.version) === major && compareVersions(each.version, finding.installed) > 0)
        .sort((a, b) => compareVersions(b.version, a.version))
        .map((each) => ({ ...each, target: { kind: 'version' as const, versions: [each.version] } }));
      const fix = await fixOf(newer, now, (each) => satisfies(each.version, finding.fixed ?? ''), Infinity);
      return fix && { release: { target: fix.target, day: fix.day } };
    },

    /**
     * The day the Node the image at a reference runs was released, which its move waits its days from: 0 for the
     * release mise.toml pins (or an image that runs no Node), which waits for nothing; none for one behind, or one it
     * does not say, which is never moved to: it is no fix until that Node is one mise may install. The image's own
     * day still counts as well.
     */
    brought(reference: string) {
      let once = brings.get(reference);
      if (!once) {
        once = (async () => {
          if (!pinned || !runsNode(repositoryOf(reference))) return 0;
          const runs = await answers.node(reference, await answers.digest(reference));
          if (runs === pinned) return 0;
          const why = !runs
            ? 'names no release of Node the scan can read'
            : compareVersions(runs, pinned) < 0
              ? `runs Node ${runs}, behind the ${pinned} mise.toml pins`
              : undefined;
          const release =
            runs && !why ? (await answers.nodeReleases()).find((each) => each.version === `v${runs}`) : undefined;
          if (!runs || why || !release) {
            log(
              `::warning::${reference} ${why ?? `runs Node ${runs}, which Node's release index does not list`}: no fix to count from.`,
            );
            return undefined;
          }
          return dayOf(release.date);
        })();
        brings.set(reference, once);
      }
      return once;
    },
  };
}

export type Node = ReturnType<typeof node>;

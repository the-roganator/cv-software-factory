/**
 * Node: the one release `mise.toml` pins for every image that runs it.
 *
 * - **Where its pin is**: Node's own advisories are found in an image, and named at that image's pin (`image.ts`):
 *   Node has no pin of its own on the scan's list.
 * - **What fixes a finding**: the first patched release on the major installed, by the day of Node's release index;
 *   moving to another major is not the fix. Where no `mise.toml` pins Node, no pin step moves it, and nothing holds
 *   the release to a wait.
 * - **What an image brings**: an image that runs Node moves Node with it (`brought`), so its move waits for that
 *   Node's days as well.
 * - **Never merely behind**: Node moves with the toolchain, when someone upgrades it, with an image, or for a finding.
 * - **How its move is written**: by the pin step (apps/runner/src/pins.ts's `moveNode`): `mise.toml`, `mise.lock`
 *   and each `FROM` of a Node image.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import { satisfies } from '../node.ts';
import { repositoryOf } from '../reference.ts';
import { runsNode } from '../registry.ts';
import type { Finding } from '../sarif.ts';
import { compareVersions, majorOf } from '../versions.ts';
import { type Answers, time } from './answers.ts';
import type { Found } from './release.ts';

/** What Node is made over: the day's answers, and the log. */
export interface NodeReading {
  answers: Pick<Answers, 'file' | 'digest' | 'node' | 'nodeReleases'>;
  log(line: string): void;
}

export function node({ answers, log }: NodeReading) {
  // mise.toml pins the one Node every image of Node runs, and an image that runs another moves Node with it
  // (apps/runner/src/pins.ts's `moveImage`), in the app and here alike.
  const pinned = /^node\s*=\s*"(\d+\.\d+\.\d+)"\s*$/m.exec(answers.file('mise.toml') ?? '')?.[1];
  const brings = new Map<string, Promise<number | undefined>>();
  return {
    /** The first patched release on the installed major, and its day. */
    async fix(finding: Finding): Promise<Found | undefined> {
      const major = majorOf(finding.installed);
      const [first] = (await answers.nodeReleases())
        .filter(
          (release) =>
            majorOf(release.version) === major &&
            compareVersions(release.version, finding.installed) > 0 &&
            satisfies(release.version, finding.fixed ?? ''),
        )
        .map((release) => ({ version: release.version.replace(/^v/, ''), at: time(`${release.date}T00:00:00Z`) }))
        .filter((each) => !Number.isNaN(each.at))
        .sort((a, b) => a.at - b.at || compareVersions(a.version, b.version));
      if (!first) return undefined;
      return {
        release: {
          target: { kind: 'version', versions: [first.version] },
          day: first.at,
          // Where mise.toml pins Node, the pin step moves it, and the release waits its days.
          ...(pinned ? {} : { unheld: true as const }),
        },
      };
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
          return time(`${release.date}T00:00:00Z`);
        })();
        brings.set(reference, once);
      }
      return once;
    },
  };
}

export type Node = ReturnType<typeof node>;

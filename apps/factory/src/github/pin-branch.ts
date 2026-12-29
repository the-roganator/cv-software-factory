/**
 * The pin watch's branch for a group of moves (`pinBranchFor`), in a module that imports nothing but Node's own, so the
 * review gate, which loads no package, knows a pull request's group by its branch as the watch named it
 * (scripts/move.ts's `namedMoves`).
 */
import { createHash } from 'node:crypto';

/** Where the pin watch's branches start: under branches.ts's `FACTORY_PREFIX`, which re-exports it. */
export const PIN_PREFIX = 'factory/pin/';

/** The most characters a pin branch's one segment has. */
export const MAX_SEGMENT = 80;

/** A text made a plain segment of at most `most` characters: `docker.io/library/postgres` is `docker.io-library-postgres`. */
export function segmentOf(text: string, most = MAX_SEGMENT): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, most)
    .replace(/[-.]+$/, '');
}

/**
 * The branch of the pull request that carries the day's moves at these files: the first file's path, for whoever reads
 * it, and a digest of them all, so no two sets of files share a branch whatever their paths fold or are cut to.
 * `deploy/base/postgres/statefulset.yaml` is `factory/pin/deploy-base-postgres-statefulset.yaml-<8 hex>`. What waits
 * for Martin, the moves the review gate names `major`, is on a branch of its own, `…-major-<8 hex>`.
 */
export function pinBranchFor(files: readonly string[], major = false): string {
  const sorted = [...new Set(files)].sort();
  const digest = createHash('sha256').update(JSON.stringify(sorted)).digest('hex').slice(0, 8);
  // The path is cut so the whole is one segment the guard takes, with `-major-` and the digest after it.
  const path = segmentOf(sorted[0] ?? '', MAX_SEGMENT - 15);
  return `${PIN_PREFIX}${[path, ...(major ? ['major'] : []), digest].filter(Boolean).join('-')}`;
}

/** The other of a set of files' two branches, which a move goes to as the gate begins or ceases to name it `major`. */
export const otherBranch = (branch: string): string =>
  branch.replace(/(-major)?(-[0-9a-f]{8})$/, (_, major, digest) => (major ? digest : `-major${digest}`));

/** How the gate's words for a wait on a newer scan end (`scripts/moves.ts`): the worker runs no check again for one. */
export const SCAN_SETTLES = "the next scan's moves settle it";

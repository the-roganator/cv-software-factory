/**
 * What the kinds of pin share: a release a pin could move to, and how its wait is counted.
 *
 * The factory pins six kinds of thing, each with a home of its own in this folder: a package (`package.ts`), Node
 * (`node.ts`), a tool mise pins (`tool.ts`), an image (`image.ts`), a chart (`chart.ts`) and k3s (`k3s.ts`). A kind
 * says where its pin is and which releases it could move to, each with a day its publisher did not write (`Dated`). It never
 * says how long a release waits, or which it moves to: that is one rule for every kind (`wait.ts`).
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import type { Target } from '../fixes.ts';
import type { Kind } from '../inventory.ts';

/**
 * A release a pin could move to, with a day its publisher did not write: npm's publish time, GitHub's publication, the
 * day of Node's release index, or the scan's first sight of an image's digest or a chart's version.
 */
export interface Dated {
  /** What it is, as a move names it (fixes.ts). */
  target: Target;
  /** In milliseconds. */
  day: number;
}

/**
 * What a kind found for one result: the release that fixes it; nothing to move to, on a line nobody has built since
 * that day (`unbuilt`); or, named for the log, releases the pin waits past (`refused`, worth.ts's `judged`): one that no
 * longer has the finding where none is better than the pin, or a target that still has it and is worse. Nothing where
 * it has no fix.
 */
export type Found = { release: Dated } | { unbuilt: number } | { refused: string };

/** What moving a result writes: the kind of item the pin is, its name, where it is, and what it pins now (moves.ts). */
export interface Where {
  kind: Kind;
  name: string;
  pin: { file: string; line: number };
  from: string;
}

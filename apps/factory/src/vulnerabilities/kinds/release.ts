/**
 * What the kinds of pin share: a release a pin could move to, and how its wait is counted.
 *
 * The factory pins six kinds of thing, each with a home of its own in this folder: a package (`package.ts`), Node
 * (`node.ts`), a tool mise pins (`tool.ts`), an image (`image.ts`), a chart (`chart.ts`) and k3s (`k3s.ts`). A kind
 * says where its pin is and which releases it could move to, each with a day its publisher did not write. It never
 * says how long a release waits, or which it moves to: that is one rule for every kind (`wait.ts`).
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import type { Target } from '../fixes.ts';
import type { Kind } from '../inventory.ts';

/**
 * A release a pin could move to: dated by its registry (`Dated`), or counted from the scan's first sight of it
 * (`Sighted`).
 */
export type Release = Dated | Sighted;

/** A release its registry dates: a package's, Node's, a tool's, k3s's. */
export interface Dated {
  /** What it is, as a move names it (fixes.ts). */
  target: Target;
  /** The day it came out, in milliseconds: npm's publish time, GitHub's publication, the day of Node's release index. */
  day: number;
  sighted?: undefined;
  brings?: undefined;
}

/**
 * A release whose own day is its publisher's to write (an image's, a chart's): its wait counts from the day the scan
 * first saw it, which the state keeps, and from nothing its publisher says.
 */
export interface Sighted {
  target: Target;
  day?: undefined;
  sighted: true;
  /**
   * The day another release it brings came out, which waits the same days from its own day: the Node an image runs,
   * where that is a later one than `mise.toml` pins, and the library an image is one release with, where the lockfile
   * resolves it at another; the later where it brings both. Nothing, or 0, where it brings none.
   */
  brings?: number | undefined;
}

/**
 * What a kind found for one result: the release that fixes it; nothing to move to, on a line nobody has built since
 * that day (`unbuilt`); or, named for the log, a release that no longer has the finding where none is better than the
 * pin (`refused`). Nothing where it has no fix.
 */
export type Found = { release: Release } | { unbuilt: number } | { refused: string };

/** What moving a result writes: the kind of item the pin is, its name, where it is, and what it pins now (moves.ts). */
export interface Where {
  kind: Kind;
  name: string;
  pin: { file: string; line: number };
  from: string;
}

/** How many versions of one chart's major are tried for a fix, newest first, at most. */
export const CANDIDATES = 4;

/** How many tags of an image's line are tried for a fix, newest first, at most: each is a scan. */
export const TRIED = 3;

/**
 * What the kinds of pin share: a release a pin could move to, and how its wait is counted.
 *
 * The factory pins six kinds of thing, each with a home of its own in this folder: a package (`package.ts`), Node
 * (`node.ts`), a tool mise pins (`tool.ts`), an image (`image.ts`), a chart (`chart.ts`) and k3s (`k3s.ts`). A kind
 * says where its pin is, which release fixes a finding and which a pin is merely behind, and from what day each is
 * counted. It never says how long a release waits: that is one rule for every kind, written where the releases are
 * judged (`wait.ts` for a fix, `ledger.ts` for a routine update), which read what a release says of
 * itself here and name no kind.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import type { Waits } from '../../../../../policy/vulnerabilities.ts';
import type { Target } from '../fixes.ts';
import type { Kind } from '../inventory.ts';

const DAY = 86_400_000;

/**
 * A release a pin could move to: dated by its registry (`Dated`), or counted from the scan's first sight of it
 * (`Sighted`).
 */
export type Release = Dated | Sighted;

interface Each {
  /** What it is, as a move names it (fixes.ts). */
  target: Target;
  /** A time it is never moved to before, whatever it has waited: a package's publish time and pnpm's own release age. */
  notBefore?: number | undefined;
  /** Set where nothing holds it to a wait: Node's own fix where no `mise.toml` pins Node, and no pin step moves it. */
  unheld?: true | undefined;
}

/** A release its registry dates: a package's, Node's, a tool's, k3s's. */
export interface Dated extends Each {
  /**
   * The day it came out, in milliseconds: npm's publish time, GitHub's publication, the day of Node's release index.
   * Not a number where the registry gives none it can read, which never comes due.
   */
  day: number;
  sighted?: undefined;
  brings?: undefined;
}

/**
 * A release whose own day is its publisher's to write (an image's, a chart's): its wait counts from the day the scan
 * first saw it, which the state keeps, and from nothing its publisher says.
 */
export interface Sighted extends Each {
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
 * What a kind found for one result:
 *
 * - `release`: the release that fixes it;
 * - `among`: the releases that fix it, newest first, each dated, of which one is chosen by age once every result's
 *   are known (`wait.ts`);
 * - `unbuilt`: nothing to move to, on a line nobody has built since that day;
 * - `refused`: a release no longer has the finding and none is better than the pin, which is named for the log.
 *
 * Nothing where it has no fix.
 */
export type Found = { release: Release } | { among: Dated[] } | { unbuilt: number } | { refused: string };

/** What moving a result writes: the kind of item the pin is, its name, where it is, and what it pins now (moves.ts). */
export interface Where {
  kind: Kind;
  name: string;
  pin: { file: string; line: number };
  from: string;
}

/**
 * Of a pin's releases, newest first, those its fix is looked for among, newest first: for each wait a fix may have (a
 * Critical's, a High's, any other's), the newest few that have waited it and the oldest few that have not. Never the
 * newest few alone: where a project releases faster than a wait, those would all be too young every day, and the fix
 * would never come due. And not by the longest wait alone: a Critical's fix a day old would go unread behind a week
 * of older releases.
 */
export function byAge<T extends { day: number }>(newestFirst: T[], few: number, waits: Waits, now: number): T[] {
  const picked = new Set<T>();
  for (const days of new Set([waits.critical, waits.high, waits.other])) {
    const old = newestFirst.filter((each) => each.day + days * DAY <= now);
    const young = newestFirst.filter((each) => each.day + days * DAY > now);
    for (const each of [...young.slice(-few), ...old.slice(0, few)]) picked.add(each);
  }
  return newestFirst.filter((each) => picked.has(each));
}

/** How many versions of one chart's major, or of a tool's range, are tried for a fix, newest first, at most. */
export const CANDIDATES = 4;

/** How many tags of an image's line, or of k3s's releases, are tried for a fix, newest first, at most: each is a scan. */
export const TRIED = 3;

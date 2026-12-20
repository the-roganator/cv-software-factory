/**
 * A sighted kind's wait (an image's, a chart's): from the day the scan first saw the pin behind a release, which the
 * state keeps (`StateRoutine.seen`), never from a day its publisher writes. A kind asks the ledger, on that pin's page
 * (`Page`), whether a release has waited; the ledger keeps the day's listing, and the record of each release considered
 * for the next state. The rule of the wait itself is wait.ts's.
 *
 * - **What a wait is kept by**: the pin as it is (its name, what it pins, and the digests an image's pins hold) and the
 *   release, never a digest of it: a tag built again is the release it was, and once the pin moves its records go.
 * - **A move once listed stands** (`stands`) until a newer release has waited or the pin moves.
 * - **The content's days** (`content`): the digests each waiting tag served, each with the day it was first seen; a
 *   move lists at the digest the tag serves that day where that has waited, or else at the newest that has. A tag that
 *   has waited whose content has not is in the listing's `waits` (`waitsForContent`).
 * - **What a release brings** (`Sighted.brings`: the Node an image runs, or its library) waits from its own day.
 * - **A pin not read today** (`unread`) keeps the records of the last run: a day's fault restarts no wait.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import { waitDays } from '../../../../../policy/vulnerabilities.ts';
import { dayText, readTarget, type Target, targetText, writable } from '../fixes.ts';
import type { Behind, RoutineWait } from '../moves.ts';
import { SIGHTED_WAIT_MS, type StateRoutine, type StateSeen, settle } from '../state.ts';
import type { Sighted } from './release.ts';
import type { Outcome, Pinned } from './wait.ts';

const DAY = 86_400_000;

/** A release a pin is behind, as the state keeps it, before its move has a place. */
export type Seen = Omit<StateRoutine, 'move'>;

/** The ledger's page for one pin: what its kind asks while it reads the releases the pin is behind. */
export interface Page {
  /** Whether what leaves things alone (`ROUTINE.leave`) leaves a package, or an image by its repository, alone here. */
  left(what: { package: string } | { image: string }, major: boolean): boolean;
  /** Whether a target is one a move can name (fixes.ts's `writable`). */
  usable(target: Target): boolean;
  /**
   * Whether a release has waited since the scan first saw the pin behind it, or stands. Its record is kept either way,
   * with that day, and with `content`, the digests its tag has served.
   */
  waited(release: Sighted, content?: StateSeen[]): boolean;
  /** Whether the last run listed a move of the pin at this target, an image's at this digest. */
  stands(target: Target): boolean;
  /**
   * The releases the pin may move to today, of those given newest first, newest first: each that has waited. Each is
   * recorded down to the first that has waited, so a newer one's wait runs meanwhile.
   */
  due<R extends Sighted>(releases: R[]): Generator<R>;
  /** Lists the pin's move to a release that has waited, once what it brings has waited from its own day. */
  list(release: Sighted): Outcome;
  /** The tags the state has waiting for the pin. */
  tags(): string[];
  /**
   * Of the digests a tag has served, today's among them: the one a move lists at (`due`), where one has waited its
   * days or was listed, and those kept for the next state.
   */
  content(today: Target & { kind: 'image' }): { due?: StateSeen | undefined; kept: StateSeen[] };
  /** A tag that has waited and whose content has not: said in the listing's `waits`, with the first to come due. */
  waitsForContent(seen: StateSeen[]): Outcome;
}

/** What the ledger is made from: the time, and what the last state kept. */
export interface Kept {
  now: number;
  /** The records the last state kept (`State.routine`): when each release was first seen for its pin. */
  last?: StateRoutine[] | undefined;
  /** When the scan first saw each content any record of the last state has a day for (state.ts's `sightings`). */
  seen?: Map<string, number> | undefined;
  /** Whether something is left alone (wait.ts's `leftAlone`, over `ROUTINE.leave`). */
  left(what: { package: string } | { image: string }, major: boolean): boolean;
}

type Waiter = { name: string; from: string; held?: string[] | undefined };

export function ledger({ now, last = [], seen, left }: Kept) {
  const behind: Behind[] = [];
  const waiting: RoutineWait[] = [];
  const records = new Map<string, Seen>();
  /**
   * What a wait is kept by: the pin as it is (its name, what it pins, and for an image the digests it holds) and the
   * release, never a digest of the release, so a tag built again is the release it was, and a pin that has moved, to
   * another tag or on its own, is another pin, whose records are dropped.
   */
  const waitKey = (pin: Waiter, target: Target) =>
    JSON.stringify([
      pin.name,
      pin.from,
      pin.held ?? [],
      target.kind === 'image' ? `image ${target.tag}` : targetText(target),
    ]);
  const pinKey = (pin: Waiter) => JSON.stringify([pin.name, pin.from, pin.held ?? []]);
  /** The day each release was first seen for its pin, as the last state has it. */
  const before = new Map<string, number>();
  /** Each target the last run listed a move at, by the wait's key: a move once listed stands. */
  const listedAt = new Map<string, Set<string>>();
  /** The digests each waiting tag served, as the last state has them, and the tags it has for each pin. */
  const contents = new Map<string, StateSeen[]>();
  const known = new Map<string, Set<string>>();
  for (const each of last) {
    const day = Date.parse(each.seen);
    const target = readTarget(each.to);
    if (Number.isNaN(day) || !target) continue;
    const key = waitKey(each, target);
    before.set(key, Math.min(before.get(key) ?? day, day));
    if (each.move !== undefined) listedAt.set(key, (listedAt.get(key) ?? new Set()).add(each.to));
    if (target.kind !== 'image') continue;
    contents.set(key, [...(contents.get(key) ?? []), ...(each.content ?? [])]);
    known.set(pinKey(each), (known.get(pinKey(each)) ?? new Set()).add(target.tag));
  }
  /** The pins not read today, whose records of the last run stand. */
  const unread = new Set<string>();

  const page = (pin: Pinned): Page => {
    const usable = (target: Target) => writable({ target, day: now });
    const stands = (target: Target) => listedAt.get(waitKey(pin, target))?.has(targetText(target)) ?? false;
    const waited = ({ target }: Sighted, content?: StateSeen[]) => {
      const key = waitKey(pin, target);
      const had = before.get(key);
      const first = had !== undefined && had < now ? had : now;
      records.set(key, {
        name: pin.name,
        from: pin.from,
        to: targetText(target),
        pins: pin.pins,
        ...(pin.held.length ? { held: pin.held } : {}),
        seen: dayText(first),
        ...(content?.length ? { content } : {}),
      });
      // Counted from the scan's own first sight, less the slack of a scan that starts a little early.
      return stands(target) || first + SIGHTED_WAIT_MS <= now;
    };
    return {
      left,
      usable,
      stands,
      waited,
      *due(releases) {
        for (const release of releases) if (usable(release.target) && waited(release)) yield release;
      },
      list(release) {
        // What it brings is a release of its own, which waits its days from its own day: until then the pin waits,
        // and says so with the day it comes due, as a pin whose content has not waited does.
        const until = release.brings ? release.brings + waitDays * DAY : 0;
        if (until > now && !stands(release.target)) {
          waiting.push({ kind: pin.kind, name: pin.name, pins: pin.pins, from: pin.from, to: release.target, until });
          return 'waiting';
        }
        behind.push({ kind: pin.kind, name: pin.name, pins: pin.pins, from: pin.from, to: release.target });
        return 'listed';
      },
      tags: () => [...(known.get(pinKey(pin)) ?? [])],
      content(today) {
        const key = waitKey(pin, today);
        const had = contents.get(key) ?? [];
        const text = targetText(today);
        // Today's from the first day any record saw it.
        const first = Math.min(
          now,
          seen?.get(today.digest) ?? now,
          ...had.filter((each) => each.target === text).map((each) => Date.parse(each.seen)),
        );
        return settle(
          had,
          { target: text, seen: dayText(first) },
          (each) => Date.parse(each.seen) + SIGHTED_WAIT_MS <= now || (listedAt.get(key)?.has(each.target) ?? false),
        );
      },
      waitsForContent(served) {
        const [first] = served
          .map((each) => ({ to: readTarget(each.target), until: Date.parse(each.seen) + SIGHTED_WAIT_MS }))
          .filter((each) => each.to && !Number.isNaN(each.until))
          .sort((a, b) => a.until - b.until);
        if (first?.to)
          waiting.push({ kind: pin.kind, name: pin.name, pins: pin.pins, from: pin.from, ...first, to: first.to });
        return 'waiting';
      },
    };
  };

  return {
    page,
    /** Marks a pin not read today: its records of the last run stand. */
    unread: (pin: Pinned) => void unread.add(pinKey(pin)),
    /** The day's listing: each pin behind, each record, by name, pin and release, and each wait for content. */
    listing(): { behind: Behind[]; records: Seen[]; waits?: RoutineWait[] } {
      for (const { move: _, ...each } of last) {
        const target = readTarget(each.to);
        const key = target && waitKey(each, target);
        if (key && unread.has(pinKey(each)) && !records.has(key) && before.has(key)) records.set(key, each);
      }
      const order = (a: string, b: string) => (a < b ? -1 : 1);
      const sorted = [...records.values()].sort((a, b) =>
        a.name !== b.name ? order(a.name, b.name) : a.from !== b.from ? order(a.from, b.from) : order(a.to, b.to),
      );
      return { behind, records: sorted, ...(waiting.length ? { waits: waiting } : {}) };
    },
  };
}

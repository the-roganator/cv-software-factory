/**
 * A routine update's wait: one rule for every kind of pin, from what each release says of itself (release.ts), the
 * table of waits (policy/vulnerabilities.ts's `WAITS`) and the records the last state kept.
 *
 * A kind says which releases a pin is behind (`Updates.behind`) and asks the ledger, on that pin's page (`Page`),
 * whether one has waited; the ledger keeps the day's listing, and the record of each release considered for the next
 * state.
 *
 * - **The wait.** A release is listed once it has waited `WAITS.other` days. A major is one sentence (`due`): once
 *   the major's first release has waited `WAITS.major`, the move is to its newest release that has waited
 *   `WAITS.other`, so a fix that follows the first release is the move, not the release it fixed. A release's day is
 *   the one its registry gives (`Release.day`), never taken to be later than the day the scan first saw the pin
 *   behind it; one with none waits from that first sight, which the state keeps (`StateRoutine.seen`), and with no
 *   state to read the wait starts that day. A wait counted from first sight may be `WAITS.slackHours` less than its
 *   days (state.ts's `waitMs`): the daily scan starts minutes either side of its time.
 * - **What a wait is kept by**: the pin as it is (its name, what it pins, and the digests an image's pins hold) and
 *   the release, never a digest of the release: a tag built again while it waits, or after, is the release it was,
 *   and once the pin moves its records are dropped and the wait starts again.
 * - **A move once listed stands** (`stands`): a release the last run listed for the pin as it is stays listed, an
 *   image's at the digest it was listed at, until a newer one has waited its own days or the pin moves. So the day a
 *   wait grows takes no pull request back.
 * - **The content's days** (`content`). A tag is a name its publisher can push again: the state keeps the digests
 *   each waiting tag served, with the day each was first seen (`StateRoutine.content`), and a move lists at the
 *   digest the tag serves that day where that has waited `WAITS.other`, or else at the newest it has seen that has.
 *   A pin whose tag has waited and whose content has not is in the listing's `waits` (`waitsForContent`).
 * - **What a release brings** (`Release.brings`: the Node an image runs, or its library) waits its days from its own
 *   day.
 * - **A pin not read today** (`unread`) keeps the records of the last run: a day's fault restarts no release's wait.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import type { Waits } from '../../../../../policy/vulnerabilities.ts';
import { dayText, readTarget, type Target, targetText, writable } from '../fixes.ts';
import type { Kind } from '../inventory.ts';
import { type Behind, pinKey as moveKey, type Pin, type RoutineWait } from '../moves.ts';
import type { ReadTarget } from '../scan.ts';
import { type StateRoutine, type StateSeen, settle, waitMs } from '../state.ts';
import { EARLIEST } from './answers.ts';
import type { Release, Where } from './release.ts';

const DAY = 86_400_000;

/** One pin of the listing, wherever it is written: one name at one version. */
export interface Pinned<Part = unknown> {
  /** The kind of item the pin is, as a finding on it would have it. */
  kind: Kind;
  name: string;
  from: string;
  /** Every place it is written, in order of file and line. */
  pins: Pin[];
  /** What each place holds, as its kind reads it: an image's reference, a chart, a package's range in a manifest. */
  parts: Part[];
  /** The digests an image's pins hold, in order: what tells a pin from the same pin once it has moved on its tag. */
  held: string[];
}

/** What became of a pin: listed, waiting for a release's day, up to date, or left alone. */
export type Outcome = 'listed' | 'waiting' | 'current' | 'left';

/** What a kind that has routine updates answers. */
export interface Updates<Part> {
  /**
   * Its pins among the targets the scan read, each place one is written with what it holds there (`Pinned.parts`),
   * and how many it leaves as they are, which the pin step could not move.
   */
  pins(targets: readonly ReadTarget[]): { found: { where: Where; part: Part }[]; left: number };
  /** The digests a pin holds, from its parts: an image's alone. */
  held?(parts: Part[]): string[];
  /** The source the log names when a pin could not be read. */
  source(pin: Pinned<Part>): string;
  /** Set where the log never says why a source did not answer: what was asked would name a lockfile's package. */
  quiet?: true;
  /** What becomes of a pin today: the release it moves to listed, where one has waited. */
  behind(pin: Pinned<Part>, page: Page): Promise<Outcome>;
}

/** One pin as the listing asks it: the pin, the source the log names when it cannot be read, and its kind's answer. */
export interface Asking {
  pin: Pinned;
  source: string;
  /** Whether the log never says why its source did not answer. */
  quiet: boolean;
  behind(page: Page): Promise<Outcome>;
}

/**
 * A kind's pins among the targets, each once, wherever it is written: one image in three Dockerfiles is one pin of
 * three places, named as a finding on it would be (moves.ts's `pinKey`).
 */
export function asking<Part>(updates: Updates<Part>, targets: readonly ReadTarget[]): { pins: Asking[]; left: number } {
  const { found, left } = updates.pins(targets);
  const groups = new Map<string, { where: Where; places: Map<string, Pin>; parts: Part[] }>();
  for (const { where, part } of found) {
    const key = moveKey(where);
    const group = groups.get(key) ?? { where, places: new Map<string, Pin>(), parts: [] as Part[] };
    group.places.set(`${where.pin.file}:${where.pin.line}`, where.pin);
    group.parts.push(part);
    groups.set(key, group);
  }
  const pins = [...groups.values()].map(({ where, places, parts }) => {
    const pin: Pinned<Part> = {
      kind: where.kind,
      name: where.name,
      from: where.from,
      pins: [...places.values()].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line)),
      parts,
      held: updates.held?.(parts) ?? [],
    };
    return {
      pin,
      source: updates.source(pin),
      quiet: updates.quiet === true,
      behind: (page: Page) => updates.behind(pin, page),
    };
  });
  return { pins, left };
}

/**
 * A release `due` gave, with the days it was held (`held`): a major's where it waited for its major's first release,
 * else a routine update's. Carried on the release, never remembered beside it, so a copy keeps them.
 */
export type Due<R extends Release = Release> = R & { held: number };

/** A release a pin is behind, as the state keeps it, before its move has a place. */
export type Seen = Omit<StateRoutine, 'move'>;

/** The ledger's page for one pin: what its kind asks while it reads the releases the pin is behind. */
export interface Page {
  /** Whether what leaves things alone (`ROUTINE.leave`) leaves a package, or an image by its repository, alone here. */
  left(what: { package: string } | { image: string }, major: boolean): boolean;
  /** Whether a target is one a move can name (fixes.ts's `writable`). */
  usable(target: Target): boolean;
  /**
   * Whether a release has waited its days, a routine update's where none are given, and is past the time it names
   * (`Release.notBefore`); or stands. Its record is kept either way, with the day the scan first saw the pin behind
   * it, and with `content`, the digests its tag has served, where given.
   */
  waited(release: Release, days?: number, content?: StateSeen[]): boolean;
  /** Whether the last run listed a move of the pin at this target, an image's at this digest. */
  stands(target: Target): boolean;
  /**
   * The releases the pin may move to today, of those given newest first, newest first: each that has waited its
   * days. With `first`, they are a major's, and `first` its first release: none is due until that has waited a
   * major's days, but one the last run listed, which stands. Each is recorded down to the first that has waited, so a
   * newer one's wait runs meanwhile. Each is given with the days it was held (`Due`), which `list` writes.
   */
  due<R extends Release>(releases: R[], first?: Release): Generator<Due<R>>;
  /**
   * Lists the pin's move to a release that has waited, once what it brings has waited its own days from its own day,
   * with the days it was held (`Behind.days`): those `due` gave it with (`Due.held`), else a routine update's.
   * `outside` marks a package's release its manifest's range does not admit: a major whatever its numbers.
   */
  list(release: Release | Due, outside?: boolean): Outcome;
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

/** What the ledger is made from: the table of waits, the time, and what the last state kept. */
export interface Kept {
  waits: Waits;
  now: number;
  /** The records the last state kept (`State.routine`): when each release was first seen for its pin. */
  last?: StateRoutine[] | undefined;
  /** When the scan first saw each content any record of the last state has a day for (state.ts's `sightings`). */
  seen?: Map<string, number> | undefined;
  /** Whether something is left alone (routine.ts's `leftAlone`, over `ROUTINE.leave`). */
  left(what: { package: string } | { image: string }, major: boolean): boolean;
}

type Waiter = { name: string; from: string; held?: string[] | undefined };

export function ledger({ waits, now, last = [], seen, left }: Kept) {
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
    const waited = (release: Release, days = waits.other, content?: StateSeen[]) => {
      const { target } = release;
      const key = waitKey(pin, target);
      const had = before.get(key);
      const first = had !== undefined && had < now ? had : now;
      // The release's own day where its registry gives one, never taken to be later than that first sight.
      const own = release.day ?? Number.NaN;
      const day = Number.isFinite(own) && own >= EARLIEST && own < first ? own : first;
      records.set(key, {
        name: pin.name,
        from: pin.from,
        to: targetText(target),
        pins: pin.pins,
        ...(pin.held.length ? { held: pin.held } : {}),
        seen: dayText(first),
        ...(content?.length ? { content } : {}),
      });
      // Counted from the scan's own first sight, the days are less the slack of a scan that starts a little early.
      const wait = day === first ? waitMs(days, waits.slackHours) : days * DAY;
      return stands(target) || (day + wait <= now && (release.notBefore ?? 0) <= now);
    };
    return {
      left,
      usable,
      stands,
      waited,
      *due(releases, first) {
        let open = first ? undefined : true;
        for (const release of releases) {
          if (!usable(release.target)) continue;
          const ready = waited(release);
          // The major's first release waits a major's days from its own day, and nothing else.
          if (first && open === undefined)
            open = waited(
              first.sighted ? { target: first.target, sighted: true } : { target: first.target, day: first.day },
              waits.major,
            );
          if (!ready) continue;
          if (!open && !stands(release.target)) return;
          yield { ...release, held: first ? waits.major : waits.other };
        }
      },
      list(release, outside = false) {
        // What it brings is a release of its own, which waits its days from its own day: until then the pin waits,
        // and says so with the day it comes due, as a pin whose content has not waited does.
        const until = release.brings ? release.brings + waits.other * DAY : 0;
        if (until > now && !stands(release.target)) {
          waiting.push({ kind: pin.kind, name: pin.name, pins: pin.pins, from: pin.from, to: release.target, until });
          return 'waiting';
        }
        const days = 'held' in release ? release.held : waits.other;
        behind.push({
          kind: pin.kind,
          name: pin.name,
          pins: pin.pins,
          from: pin.from,
          to: release.target,
          outside,
          days,
        });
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
          (each) =>
            Date.parse(each.seen) + waitMs(waits.other, waits.slackHours) <= now ||
            (listedAt.get(key)?.has(each.target) ?? false),
        );
      },
      waitsForContent(served) {
        const wait = waitMs(waits.other, waits.slackHours);
        const [first] = served
          .map((each) => ({ to: readTarget(each.target), until: Date.parse(each.seen) + wait }))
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

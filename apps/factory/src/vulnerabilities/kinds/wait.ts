/**
 * The one wait and the one target, for every kind of pin. A release can be moved to once it has waited `waitDays`
 * (policy/vulnerabilities.ts), whatever it clears and whatever its major.
 *
 * - **The target** (`targetOf`): the newest release that has waited on the line the pin is on, and the newest of
 *   another line once its own has nothing newer. A routine update moves to it; a fix is the same target where it
 *   clears the finding (`fixOf`), else the first younger release that does, which comes due first. A finding adds a
 *   deadline and a turn, never another target or another wait.
 * - **A dated kind** (a package, Node, a tool, k3s) answers its releases, each with the day its registry gives. **A
 *   sighted kind** (an image, a chart) waits from the scan's first sight of a release, which the state keeps
 *   (ledger.ts).
 * - **The routine listing** (`routine`) names each pin merely behind and its target. A lookup that fails costs that
 *   pin's routine move for the day, said once for its source, never naming a lockfile's package: the log is public.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import { type Left, waitDays } from '../../../../../policy/vulnerabilities.ts';
import { type Target, targetText } from '../fixes.ts';
import type { Kind } from '../inventory.ts';
import { type Behind, isRoutine, type Move, type Pin, pinKey, type RoutineWait } from '../moves.ts';
import type { ReadTarget } from '../scan.ts';
import type { StateRoutine } from '../state.ts';
import { firstLine, pool } from './answers.ts';
import { type Kept, ledger, type Page, type Seen } from './ledger.ts';
import type { Dated, Found, Where } from './release.ts';

export type { Seen } from './ledger.ts';

const DAY = 86_400_000;

/** Whether a release of a day has waited its days by a time. */
export const hasWaited = (day: number, now: number) => day + waitDays * DAY <= now;

/** A dated release newer than the pin, marked where it is on another line than the pin's: a major. */
export interface Newer extends Dated {
  major?: boolean | undefined;
}

/** The pin's one target among its newer releases, newest first: its own line's newest that has waited, or another's. */
export function targetOf<R extends Newer>(newestFirst: readonly R[], now: number): R | undefined {
  const own = newestFirst.filter((each) => !each.major);
  return (own.length ? own : newestFirst).find((each) => hasWaited(each.day, now));
}

/**
 * What fixes a finding among the pin's newer releases, newest first: on the pin's own line first, the target where it
 * clears the finding, else the oldest younger release that does; and only then another line's, by the same rule.
 */
export async function fixOf<R extends Newer>(
  newestFirst: readonly R[],
  now: number,
  clears: (release: R) => boolean | Promise<boolean>,
): Promise<R | undefined> {
  for (const line of [newestFirst.filter((each) => !each.major), newestFirst.filter((each) => each.major)]) {
    const to = line.find((each) => hasWaited(each.day, now));
    if (to && (await clears(to))) return to;
    // A release with no day its registry gives never comes due.
    const young = line.filter((one) => Number.isFinite(one.day) && !hasWaited(one.day, now));
    for (const each of young.reverse()) if (await clears(each)) return each;
  }
  return undefined;
}

/** Each result's fix and its wait, by its index. */
export interface Waited {
  /** What fixes it: its release's target, or a line no longer built. */
  fixes: (Target | undefined)[];
  /** The day the fix is installable: its release's day and its wait; for a sighted release, what it brings, or none. */
  at: (number | undefined)[];
  /** The day the wait began: the release's own, or for a sighted one what it brings, or none (the state has it). */
  began: (number | undefined)[];
  /** Whether the fix's wait counts from the scan's first sight. */
  sighted: boolean[];
}

/** Each result's fix and the day it is installable, from what its kind found for it. */
export function waited(found: readonly (Found | undefined)[]): Waited {
  const releases = found.map((each) => (each && 'release' in each ? each.release : undefined));
  const began = releases.map((each) => (each?.sighted ? each.brings || undefined : each?.day));
  return {
    fixes: found.map((each, index) =>
      each && 'unbuilt' in each ? { kind: 'unbuilt', built: each.unbuilt } : releases[index]?.target,
    ),
    at: began.map((day) => (day === undefined ? undefined : day + waitDays * DAY)),
    began,
    sighted: releases.map((each) => each?.sighted === true),
  };
}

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

/** What a kind that has routine updates answers: a dated kind its releases, a sighted kind what becomes of a pin. */
export interface Updates<Part> {
  /** Its pins among the targets, each place one is written with what it holds there, and how many it leaves. */
  pins(targets: readonly ReadTarget[]): { found: { where: Where; part: Part }[]; left: number };
  /** The digests a pin holds, from its parts: an image's alone. */
  held?(parts: Part[]): string[];
  /** The source the log names when a pin could not be read. */
  source(pin: Pinned<Part>): string;
  /** Set where the log never says why a source did not answer: what was asked would name a lockfile's package. */
  quiet?: true;
  /** A dated kind's releases newer than the pin, newest first. */
  releases?(pin: Pinned<Part>): Promise<Newer[]>;
  /** A sighted kind's answer: what becomes of a pin today, its wait counted on the ledger's page. */
  behind?(pin: Pinned<Part>, page: Page): Promise<Outcome>;
}

/** One pin as the listing asks it. */
export interface Asking {
  pin: Pinned;
  source: string;
  quiet: boolean;
  releases?: (() => Promise<Newer[]>) | undefined;
  behind?: ((page: Page) => Promise<Outcome>) | undefined;
}

/** A kind's pins among the targets, each once, wherever it is written, named as a finding on it would be. */
export function asking<Part>(updates: Updates<Part>, targets: readonly ReadTarget[]): { pins: Asking[]; left: number } {
  const { found, left } = updates.pins(targets);
  const groups = new Map<string, { where: Where; places: Map<string, Pin>; parts: Part[] }>();
  for (const { where, part } of found) {
    const group = groups.get(pinKey(where)) ?? { where, places: new Map<string, Pin>(), parts: [] as Part[] };
    group.places.set(`${where.pin.file}:${where.pin.line}`, where.pin);
    group.parts.push(part);
    groups.set(pinKey(where), group);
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
    const { releases, behind } = updates;
    return {
      pin,
      source: updates.source(pin),
      quiet: updates.quiet === true,
      releases: releases && (() => releases(pin)),
      behind: behind && ((page: Page) => behind(pin, page)),
    };
  });
  return { pins, left };
}

/** What the listing is made from. */
export interface Asked extends Pick<Kept, 'last' | 'seen' | 'now'> {
  repository: string;
  targets: ReadTarget[];
  /** The kinds of pin, made over the run's answers (kinds.ts's `updating`). */
  kinds: { updating(all: readonly ReadTarget[]): { pins: Asking[]; left: number } };
  /** What is left alone, or none, and then nothing is listed. */
  policy: Policy | undefined;
  /** The pins a finding's move has (moves.ts's `pinsOf`): none of them is looked up. */
  taken?: Set<string> | undefined;
  log?: ((line: string) => void) | undefined;
}

/** What the listing reads of policy/vulnerabilities.ts: what is left alone (`ROUTINE.leave`). */
export interface Policy {
  leave: Left[];
}

export interface Listing {
  /** Each pin that is behind and whose release has waited. */
  behind: Behind[];
  /** Each release a sighted kind considered, listed or still waiting, with the day it was first seen. */
  records: Seen[];
  /** Each image whose tag has waited and whose content has not: the first of its digests to come due. */
  waits?: RoutineWait[] | undefined;
  /** The pins read, by what became of them. */
  counts: Record<Outcome | 'pins' | 'unread', number>;
}

/** The entry that leaves a package, or an image by its repository, alone in a repository: every move, or its majors. */
export function leftAlone(
  policy: Pick<Policy, 'leave'>,
  repository: string,
  what: { package: string } | { image: string },
  major: boolean,
) {
  return policy.leave.find(
    (entry) =>
      (entry.repository === 'all' || entry.repository === repository) &&
      ('image' in what ? entry.image === what.image : entry.package === what.package) &&
      (!entry.major || major),
  );
}

/** The day's pins that are behind, each with its target. A fault costs that pin's move, said once for its source. */
export async function routine(asked: Asked): Promise<Listing> {
  const { repository, policy, now } = asked;
  const counts = { pins: 0, listed: 0, waiting: 0, current: 0, left: 0, unread: 0 };
  if (!policy) return { behind: [], records: [], counts };
  const { pins, left } = asked.kinds.updating(asked.targets);
  counts.left = left;
  counts.pins = pins.length + left;
  const leaves = (what: { package: string } | { image: string }, major: boolean) =>
    leftAlone(policy, repository, what, major) !== undefined;
  const book = ledger({ now, last: asked.last, seen: asked.seen, left: leaves });
  const behind: Behind[] = [];
  const dated = async (pin: Pinned, releases: () => Promise<Newer[]>): Promise<Outcome> => {
    const left = (major: boolean) => pin.kind === 'lockfile' && leaves({ package: pin.name }, major);
    if (left(false)) return 'left';
    const newer = await releases();
    const to = targetOf(newer, now);
    if (to?.major && left(true)) return 'left';
    if (!to) return newer.length ? 'waiting' : 'current';
    behind.push({ kind: pin.kind, name: pin.name, pins: pin.pins, from: pin.from, to: to.target, outside: to.major });
    return 'listed';
  };
  const faults = new Map<string, { pins: number; why: string }>();
  await pool(
    pins.map(({ pin, source, quiet, releases, behind: sighted }) => async () => {
      // A pin a finding's move has is not looked up, and its records stand.
      if (asked.taken?.has(pinKey(pin))) {
        counts.current++;
        book.unread(pin);
        return;
      }
      try {
        counts[releases ? await dated(pin, releases) : sighted ? await sighted(book.page(pin)) : 'current']++;
      } catch (error) {
        counts.unread++;
        book.unread(pin);
        const fault = faults.get(source) ?? { pins: 0, why: quiet ? '' : (firstLine(error) ?? '') };
        fault.pins++;
        faults.set(source, fault);
      }
    }),
  );
  for (const [source, { pins: n, why }] of [...faults].sort(([a], [b]) => (a < b ? -1 : 1)))
    asked.log?.(
      `::warning::${source} could not be read for ${n} ${n === 1 ? 'pin' : 'pins'}${why ? ` (${why})` : ''}: no routine move is listed for ${n === 1 ? 'it' : 'them'} today.`,
    );
  const listing = book.listing();
  return { ...listing, behind: [...behind, ...listing.behind], counts };
}

/** The state's records of the day's listing: each release's, with its move's place where it has one, and a major. */
export function recorded(records: Seen[], list: Move[]): StateRoutine[] {
  return records.map((record) => {
    const at = list.findIndex(
      (move) =>
        isRoutine(move) &&
        move.name === record.name &&
        move.from === record.from &&
        move.to !== undefined &&
        targetText(move.to) === record.to,
    );
    return at < 0 ? record : { move: at + 1, ...record, ...(list[at]?.major ? { major: true } : {}) };
  });
}

/** What the log says of the listing: counts alone. */
export function summary(listing: Listing, policy: Policy | undefined, lookups: { made: number; kept: number }) {
  if (!policy)
    return "Routine moves: main's policy/vulnerabilities.ts leaves nothing alone by name, so none is listed.";
  const { counts } = listing;
  return `Routine moves: ${counts.pins} pins read, ${counts.listed} behind and listed, ${counts.waiting} waiting for a release to be ${waitDays} days old, ${counts.left} left alone, ${counts.unread} not read. Lookups: ${lookups.made} made, ${lookups.kept} of them answered from the day's.`;
}

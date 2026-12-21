/**
 * The one wait and the one target, for every kind of pin: a release can be moved to once it has waited `waitDays`
 * (policy/vulnerabilities.ts), whatever it clears and whatever its major. Node runs this with no dependencies.
 *
 * - **The target** (`targetOf`): the newest release that has waited on the pin's line, or of another line once its own
 *   has nothing newer. A fix is the same target where it clears the finding (`fixOf`), else the first younger release
 *   that does, which comes due first. A finding adds a deadline and a turn, never another target or another wait.
 * - **Every kind answers its releases**, newest first, each dated by its registry or the scan's first sight (`sightings`).
 * - **The routine listing** (`routine`) names each pin merely behind and its target. A failed lookup costs that pin's
 *   routine move for the day, said once for its source, never naming a lockfile's package: the log is public.
 */
import * as POLICY from '../../../../../policy/vulnerabilities.ts';
import { dayText, type Target } from '../fixes.ts';
import type { Kind } from '../inventory.ts';
import { type Behind, type Pin, pinKey } from '../moves.ts';
import type { ReadTarget } from '../scan.ts';
import type { StateSeen } from '../state.ts';
import { firstLine, pool } from './answers.ts';
import type { Dated, Found, Where } from './release.ts';

const DAY = 86_400_000;

/** Whether a release of a day has waited its days by a time. */
export const waitDays: number = typeof POLICY.waitDays === 'number' ? POLICY.waitDays : 7; // main's, else seven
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

/** The most younger releases of a line `fixOf` asks of, oldest first: an image to scan, a chart to render. */
const YOUNG = 3;

/**
 * What fixes a finding among the pin's newer releases, newest first: on the pin's own line first, the target where it
 * clears the finding, else the oldest younger release that does, of the `young` oldest; then another line's, alike.
 * `clears` is told which release is the pin's one target (`targetOf`), the release its routine update would take.
 */
export async function fixOf<R extends Newer>(
  newestFirst: readonly R[],
  now: number,
  clears: (release: R, target: boolean) => boolean | Promise<boolean>,
  young = YOUNG,
): Promise<R | undefined> {
  const target = targetOf(newestFirst, now);
  for (const line of [newestFirst.filter((each) => !each.major), newestFirst.filter((each) => each.major)]) {
    const to = line.find((each) => hasWaited(each.day, now));
    if (to && (await clears(to, to === target))) return to;
    // A release with no day its registry gives never comes due.
    const younger = line.filter((one) => Number.isFinite(one.day) && !hasWaited(one.day, now));
    for (const each of younger.reverse().slice(0, young)) if (await clears(each, false)) return each;
  }
  return undefined;
}

/** Each result's fix and its wait, by its index. */
export interface Waited {
  /** What fixes it: its release's target, or a line no longer built. */
  fixes: (Target | undefined)[];
  /** The day the fix is installable: its release's day and its wait. */
  at: (number | undefined)[];
  /** The day the wait began: the release's own. */
  began: (number | undefined)[];
}

/** Each result's fix and the day it is installable, from what its kind found for it. */
export function waited(found: readonly (Found | undefined)[]): Waited {
  const releases = found.map((each) => (each && 'release' in each ? each.release : undefined));
  const began = releases.map((each) => each?.day);
  return {
    fixes: found.map((each, index) =>
      each && 'unbuilt' in each ? { kind: 'unbuilt', built: each.unbuilt } : releases[index]?.target,
    ),
    at: began.map((day) => (day === undefined ? undefined : day + waitDays * DAY)),
    began,
  };
}

/** A daily scan's slack on a first sight: its runs are not a day apart to the minute, and one may start early. */
export const SLACK = 2 * 3_600_000;

/**
 * The scan's first sight of each image tag's digest (`<repository>:<tag>@<digest>`) and chart version, from the last
 * state's (`State.sighted`): the day a sighted release counts from, less the slack. The next state keeps what was read
 * today, and after a day some source did not answer every sighting the last kept, so a fault restarts no wait.
 */
export function sightings(last: readonly StateSeen[], now: number) {
  const before = new Map(last.map((each) => [each.what, Date.parse(each.seen)]));
  const today = new Map<string, number>();
  const day = (what: string) => {
    const first = Math.min(now, before.get(what) ?? now);
    today.set(what, first);
    return first - SLACK;
  };
  return {
    day,
    /**
     * The digests a tag serves today and served before, each dated by its own first sight, newest first, down to the
     * first that has waited or what the pin holds (on its own tag; one with no digest holds what the tag serves): a tag
     * pushed again within the wait has an earlier digest that has waited.
     */
    digests(tag: string, serves: string, pinned?: readonly string[]) {
      const held = pinned ? (pinned.length ? pinned : [serves]) : [];
      for (const what of [serves, ...held]) day(`${tag}@${what}`);
      const first = (digest: string) => today.get(`${tag}@${digest}`) ?? before.get(`${tag}@${digest}`) ?? now;
      // What the pin holds is never newer than what the tag serves, and on a day's tie what the tag serves is first.
      const at = (digest: string) => (held.includes(digest) ? Math.min(first(digest), first(serves)) : first(digest));
      const rank = (digest: string) => Number(digest !== serves) + Number(held.includes(digest));
      const newest = [...new Set([...today.keys(), ...before.keys()])]
        .filter((what) => what.startsWith(`${tag}@`))
        .map((what) => what.slice(tag.length + 1))
        .sort((a, b) => at(b) - at(a) || rank(a) - rank(b));
      const out: { digest: string; day: number }[] = [];
      for (const digest of newest) {
        if (held.includes(digest)) break;
        const when = day(`${tag}@${digest}`);
        out.push({ digest, day: when });
        if (hasWaited(when, now)) break;
      }
      return out;
    },
    kept(faulted: boolean): StateSeen[] {
      const all = faulted ? new Map([...before, ...today]) : today;
      return [...all].sort(([a], [b]) => (a < b ? -1 : 1)).map(([what, day]) => ({ what, seen: dayText(day) }));
    },
  };
}

export type Sightings = ReturnType<typeof sightings>;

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

/** What became of a pin: listed, waiting for a release's day, or up to date. */
export type Outcome = 'listed' | 'waiting' | 'current';

/** What a kind that has routine updates answers: its pins, and their releases. */
export interface Updates<Part> {
  /** Its pins among the targets, each place one is written with what it holds there, and how many it leaves. */
  pins(targets: readonly ReadTarget[]): { found: { where: Where; part: Part }[]; left: number };
  /** The digests a pin holds, from its parts: an image's alone. */
  held?(parts: Part[]): string[];
  /** The source the log names when a pin could not be read. */
  source(pin: Pinned<Part>): string;
  /** Set where the log never says why a source did not answer: what was asked would name a lockfile's package. */
  quiet?: true;
  /** The releases newer than the pin, newest first. */
  releases(pin: Pinned<Part>): Promise<Newer[]>;
}

/** One pin as the listing asks it. */
export interface Asking {
  pin: Pinned;
  source: string;
  quiet: boolean;
  releases: () => Promise<Newer[]>;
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
    return {
      pin,
      source: updates.source(pin),
      quiet: updates.quiet === true,
      releases: () => updates.releases(pin),
    };
  });
  return { pins, left };
}

/** What the listing is made from. */
export interface Asked {
  now: number;
  targets: ReadTarget[];
  /** The kinds of pin, made over the run's answers (kinds.ts's `updating`). */
  kinds: { updating(all: readonly ReadTarget[]): { pins: Asking[]; left: number } };
  /** The pins the findings have (deadlines.ts's `leftToFindings`), each with what it counts as: none is looked up. */
  taken?: Map<string, Outcome> | undefined;
  log?: ((line: string) => void) | undefined;
}

export interface Listing {
  /** Each pin that is behind and whose release has waited. */
  behind: Behind[];
  /** The pins read, by what became of them. */
  counts: Record<Outcome | 'left' | 'pins' | 'unread', number>;
}

/** The day's pins that are behind, each with its target. A fault costs that pin's move, said once for its source. */
export async function routine(asked: Asked): Promise<Listing> {
  const { now } = asked;
  const counts = { pins: 0, listed: 0, waiting: 0, current: 0, left: 0, unread: 0 };
  const { pins, left } = asked.kinds.updating(asked.targets);
  counts.left = left;
  counts.pins = pins.length + left;
  const behind: Behind[] = [];
  const listed = async ({ pin, releases }: Asking): Promise<Outcome> => {
    // A pin a finding's move has, or that waits for a release, is not looked up: it has no routine move.
    const taken = asked.taken?.get(pinKey(pin));
    if (taken) return taken;
    const newer = await releases();
    const to = targetOf(newer, now);
    if (!to) return newer.length ? 'waiting' : 'current';
    behind.push({ kind: pin.kind, name: pin.name, pins: pin.pins, from: pin.from, to: to.target, outside: to.major });
    return 'listed';
  };
  const faults = new Map<string, { pins: number; why: string }>();
  await pool(
    pins.map((asking) => async () => {
      try {
        counts[await listed(asking)]++;
      } catch (error) {
        counts.unread++;
        const fault = faults.get(asking.source) ?? { pins: 0, why: asking.quiet ? '' : (firstLine(error) ?? '') };
        fault.pins++;
        faults.set(asking.source, fault);
      }
    }),
  );
  for (const [source, { pins: n, why }] of [...faults].sort(([a], [b]) => (a < b ? -1 : 1)))
    asked.log?.(
      `::warning::${source} could not be read for ${n} ${n === 1 ? 'pin' : 'pins'}${why ? ` (${why})` : ''}: no routine move is listed for ${n === 1 ? 'it' : 'them'} today.`,
    );
  return { behind, counts };
}

/** What the log says of the listing: counts alone. */
export function summary({ counts }: Listing, lookups: { made: number; kept: number }) {
  return `Routine moves: ${counts.pins} pins read, ${counts.listed} behind and listed, ${counts.waiting} waiting for a release to be ${waitDays} days old, ${counts.left} left alone, ${counts.unread} not read. Lookups: ${lookups.made} made, ${lookups.kept} of them answered from the day's.`;
}

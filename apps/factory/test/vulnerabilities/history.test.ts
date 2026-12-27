/**
 * The scan's rules, held over any history: worlds of releases and advisories fast-check makes up (`history.ts`), each
 * scanned daily by the scan's own judgement, with every listed move merged the same day or none ever. The other tests
 * beside this one hold the examples. What the rules expect is written here from the design, never asked of the code.
 *
 * The seed is fixed, so a change is judged on the same worlds each time. `HISTORIES=20000` tries that many of each, on
 * another seed. A failure prints its seed and path, which `fc.assert(…, { seed, path })` replays, and the shortest
 * history that breaks the rule.
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SEVERITIES } from '../../src/vulnerabilities/sarif.ts';
import { compareVersions, majorOf } from '../../src/vulnerabilities/versions.ts';
import {
  advisoryOf,
  DAY,
  DAYS,
  fixedIn,
  known,
  merged,
  NAMES,
  out,
  type Pins,
  type Release,
  releaseOf,
  type Scan,
  START,
  scan,
  type World,
  worlds,
} from './history.ts';

const HISTORIES = Number(process.env.HISTORIES ?? 0);
const RUNS = HISTORIES ? { numRuns: HISTORIES } : { numRuns: 1000, seed: 7 };
const TIMEOUT = HISTORIES ? 0 : 60_000;
const WAIT = 7 * DAY;

/** The days each source does not answer, by its name. */
type Down = Record<string, number[]>;

/** One day of a history, as a rule reads it. */
interface Today {
  world: World;
  pins: Pins;
  now: number;
  scan: Scan;
  /** The day before's, where its pins were the same. */
  before?: Scan | undefined;
  down: Down;
}

/** A release a pin could move to, and the day its wait counts from. */
interface Dated {
  release: Release;
  day: number;
}

/**
 * The digests a tag has stood at, oldest first, as the daily scans saw them: each dated by the first scan that saw it.
 * A tag pointed back at one withdraws every digest it served since. But the scan forgets a digest the pin does not hold
 * once a later one has waited, so one the tag is pointed back at after that is new to it, and withdraws nothing.
 */
function stood({ world, pins, now, down }: Today, name: string, version: string) {
  const pin = pins[name] as Release;
  let seen = pin.version === version ? [{ release: pin, day: 0, last: 0 }] : [];
  for (let day = 0; START + day * DAY <= now; day++) {
    const last = START + day * DAY;
    const release = out(world, name, last).findLast((each) => each.version === version);
    if (!release || down[name]?.includes(day)) continue;
    const at = seen.findIndex((each) => each.release.digest === release.digest);
    seen = at < 0 ? [...seen, { release, day: last, last }] : seen.slice(0, at + 1);
    (seen.at(-1) as { last: number }).last = last;
    const waited = seen.findLastIndex((each) => each.day + WAIT <= last);
    seen = seen.filter((each, index) => index >= waited || each.release.digest === pin.digest);
  }
  return seen;
}

/** The releases newer than what a name pins, oldest first: later on its line, or what its own tag has served since. */
function newer(today: Today, name: string): Dated[] {
  const all = out(today.world, name, today.now);
  const pin = today.pins[name] as Release;
  const later = (each: Release) => compareVersions(each.version, pin.version);
  if (!pin.digest) return all.filter((each) => later(each) > 0).map((release) => ({ release, day: release.at }));
  const pushed = all.findLast((each) => each.version === pin.version && each.digest === pin.digest)?.at ?? 0;
  return [...new Set(all.map((each) => each.version))]
    .sort(compareVersions)
    .flatMap((version) => stood(today, name, version))
    .filter(({ release, last }) => later(release) > 0 || (later(release) === 0 && last > pushed))
    .filter(({ release }) => release.digest !== pin.digest);
}

/** The release a pin should be at: the newest of its own major that has waited, or, with none newer there, of the next. */
function due(today: Today, name: string) {
  const all = newer(today, name);
  const own = all.filter(({ release }) => majorOf(release.version) === majorOf((today.pins[name] as Release).version));
  return (own.length ? own : all).findLast((each) => each.day + WAIT <= today.now)?.release;
}

/** How many known advisories a release has at each severity, worst first: the lesser text is the better release. */
const worth = ({ world, now }: Today, release: Release) =>
  SEVERITIES.map(
    (each) => known(world, release, now).filter((i) => world.advisories[i]?.severity === each).length,
  ).join();

/** Whether a release clears a finding of the pin's: an image must be better than the pin as well. */
const clears = (today: Today, release: Release, index: number) =>
  !release.has.includes(index) &&
  (!release.digest || worth(today, release) < worth(today, today.pins[release.name] as Release));

const told = (release: Release) =>
  `${release.name}:${release.version} of day ${((release.at - START) / DAY).toFixed(2)}`;

/** Each rule says what breaks it on a day, or nothing. */
const rules: Record<string, (today: Today) => string[]> = {
  /** No move is to a release younger than the wait. */
  young: ({ world, now, scan }) =>
    scan.moves.flatMap((move) => {
      const to = releaseOf(world, move.name, move.to);
      if (!to) return `${move.name} moves to a release there is not`;
      return to.at + WAIT > now ? `moves to ${told(to)}` : [];
    }),

  /** No image moves to an older digest, unless its publisher pointed the tag back at it, nor to a withdrawn one. */
  older: (today) =>
    today.scan.moves.flatMap((move) => {
      const { world, pins, now } = today;
      const pin = pins[move.name] as Release;
      const to = releaseOf(world, move.name, move.to);
      if (!to?.digest) return [];
      const stands = stood(today, move.name, to.version).some((each) => each.release.digest === to.digest);
      if (!stands) return `moves to ${told(to)}, which its publisher withdrew`;
      if (compareVersions(to.version, pin.version) > 0) return [];
      const served = out(world, move.name, now);
      const first = served.find((each) => each.version === pin.version && each.digest === pin.digest) as Release;
      const last = served.findLast((each) => each.version === to.version && each.digest === to.digest) as Release;
      return last.at <= first.at ? `moves from ${told(first)} back to ${told(to)}` : [];
    }),

  /** An image with findings never moves to a worse release. A clean one may: its target is not scanned. */
  worse: (today) =>
    today.scan.moves.flatMap((move) => {
      const pin = today.pins[move.name] as Release;
      const to = releaseOf(today.world, move.name, move.to);
      if (!to?.digest || !known(today.world, pin, today.now).length) return [];
      return worth(today, to) > worth(today, pin) ? `moves from ${told(pin)} to the worse ${told(to)}` : [];
    }),

  /**
   * A finding the newest release clears is in a move or a wait, or its pin moves today and it is judged after. An image
   * with more than three younger releases is let off: the scan tries no more.
   */
  accounted: (today) =>
    today.scan.judged.flatMap(({ finding, name }) => {
      const all = newer(today, name);
      const newest = all.at(-1)?.release;
      const index = advisoryOf(finding);
      if (!newest || !clears(today, newest, index)) return [];
      const young = all.filter((each) => each.day + WAIT > today.now).length;
      if (newest.digest ? young > 3 : !reaches(today.world, today.pins[name] as Release, newest, index)) return [];
      const named = [...today.scan.moves, ...today.scan.waits].some((each) => each.name === name);
      return named ? [] : `${finding.advisory} of ${name}, which ${told(newest)} clears, is in no move and no wait`;
    }),

  /** A release that has waited, and that a scan saw, is listed, or its pin waits for what clears a finding. */
  listed: (today) =>
    NAMES.flatMap((name) => {
      const to = due(today, name);
      const day = (today.now - START) / DAY;
      if (!to || today.down[name]?.includes(day)) return [];
      if (to.digest && worth(today, to) > worth(today, today.pins[name] as Release)) return [];
      const named = [...today.scan.moves, ...today.scan.waits].some((each) => each.name === name);
      return named ? [] : `${told(to)} has waited and is not listed`;
    }),

  /** A deadline never moves later, and goes only when the target no longer clears the finding. */
  deadline: (today) =>
    today.scan.judged.flatMap(({ finding, name, due: at }) => {
      const same = (each: Scan['judged'][number]) => each.name === name && each.finding.advisory === finding.advisory;
      const was = today.before?.judged.find(same)?.due;
      if (was === undefined || (at !== undefined && at <= was)) return [];
      const to = due(today, name);
      if (at === undefined && !(to && clears(today, to, advisoryOf(finding)))) return [];
      return `${finding.advisory} of ${name} was due ${new Date(was).toISOString()}, and now ${at ? new Date(at).toISOString() : 'never'}`;
    }),
};

/** Whether a version is at or past the one an advisory says fixes it. */
function reaches(world: World, pin: Release, release: Release, index: number) {
  const fixed = fixedIn(world, pin, index);
  return fixed !== undefined && compareVersions(release.version, fixed) >= 0;
}

/** Scans a world daily, holding it to the rules named each day, and gives where it ends. */
async function history(world: World, start: Pins, held: string[], merges = false, down: Down = {}) {
  let pins = start;
  let last: Scan | undefined;
  let before: Scan | undefined;
  for (let day = 0; day < DAYS; day++) {
    const now = START + day * DAY;
    const silent = NAMES.filter((name) => down[name]?.includes(day));
    last = await scan(world, pins, now, last?.state, silent);
    const today = { world, pins, now, scan: last, before, down };
    const broken = held.flatMap((rule) => (rules[rule]?.(today) ?? []).map((why) => `day ${day}, ${rule}: ${why}`));
    if (broken.length) throw new Error(broken.join('\n'));
    before = last;
    if (merges && last.moves.length) {
      pins = merged(world, pins, last.moves);
      before = undefined;
    }
  }
  return { pins, state: last?.state };
}

describe('the scan, over any history', () => {
  it(
    `holds each day to its rules: ${Object.keys(rules).join(', ')}`,
    async () => {
      await fc.assert(
        fc.asyncProperty(worlds, fc.boolean(), async ({ world, pins }, merges) => {
          await history(world, pins, Object.keys(rules), merges);
        }),
        RUNS,
      );
    },
    TIMEOUT,
  );

  it(
    'fault: a source that does not answer delays a move by its own days alone',
    async () => {
      const days = fc.uniqueArray(fc.integer({ min: 0, max: DAYS - 1 }), { maxLength: 3 });
      const down = fc.record(Object.fromEntries(NAMES.map((name) => [name, days])));
      await fc.assert(
        fc.asyncProperty(worlds, down, async ({ world, pins }, silent) => {
          await history(world, pins, ['listed'], false, silent);
        }),
        RUNS,
      );
    },
    TIMEOUT,
  );

  it(
    'settles: making every listed move, on a world that stands still, ends with nothing listed',
    async () => {
      await fc.assert(
        fc.asyncProperty(worlds, async ({ world, pins: start }) => {
          let { pins, state } = await history(world, start, []);
          let left: string[] = [];
          for (let round = 0; round < 6; round++) {
            const last = await scan(world, pins, START + (DAYS + 9 + round) * DAY, state);
            left = last.moves.map((move) => move.name);
            if (!left.length) return;
            pins = merged(world, pins, last.moves);
            state = last.state;
          }
          expect(left).toEqual([]);
        }),
        RUNS,
      );
    },
    TIMEOUT,
  );
});

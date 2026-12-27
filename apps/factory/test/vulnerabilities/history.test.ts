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

/**
 * The releases newer than what a name pins, oldest first: later on its line, or its own tag pushed since. None is
 * expected of a tag pointed back at an earlier digest: the scan orders its digests by first sight, not by push.
 */
function newer({ world, pins, now }: Today, name: string): Release[] {
  const all = out(world, name, now);
  const pin = pins[name] as Release;
  if (pin.digest && new Set(all.map((each) => each.digest)).size < all.length) return [];
  return all
    .filter((each) => (compareVersions(each.version, pin.version) || each.at - pin.at) > 0)
    .sort((a, b) => compareVersions(a.version, b.version) || a.at - b.at);
}

/** The day the wait counts from: a registry's own, or for an image the first scan that saw it, none where none did. */
function dated({ world, down }: Today, release: Release) {
  if (!release.digest) return release.at;
  let day = Math.max(0, Math.ceil((release.at - START) / DAY));
  while (down[release.name]?.includes(day)) day++;
  const seen = START + day * DAY;
  const serves = out(world, release.name, seen).findLast((each) => each.version === release.version);
  return serves === release ? seen : Number.POSITIVE_INFINITY;
}

/** The release a pin should be at: the newest of its own major that has waited, or, with none newer there, of the next. */
function due(today: Today, name: string) {
  const all = newer(today, name);
  const own = all.filter((each) => majorOf(each.version) === majorOf((today.pins[name] as Release).version));
  return (own.length ? own : all).findLast((each) => dated(today, each) + WAIT <= today.now);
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

  /** No image moves to an older digest, unless its publisher pointed the tag back at it. */
  older: ({ world, pins, now, scan }) =>
    scan.moves.flatMap((move) => {
      const pin = pins[move.name] as Release;
      const to = releaseOf(world, move.name, move.to);
      if (!to?.digest || compareVersions(to.version, pin.version) > 0) return [];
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
      const newest = all.at(-1);
      const index = advisoryOf(finding);
      if (!newest || !clears(today, newest, index)) return [];
      const young = all.filter((each) => dated(today, each) + WAIT > today.now).length;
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

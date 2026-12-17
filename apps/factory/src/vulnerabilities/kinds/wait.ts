/**
 * A fix's wait: one rule for every kind of pin, from what each release says of itself (release.ts) and the table of
 * waits (policy/vulnerabilities.ts's `WAITS`).
 *
 * **A release waits the days of the worst finding on its pin it is the fix of**, by the rating the scan reports for
 * it (`Finding.severity`, which the state keeps and the pin step and the review gate read: the advisory source's own,
 * and Node's for Node's), the excepted counting for nothing (`waitDays`), and a major's days across a major that
 * clears no Critical.
 *
 * - A result chosen among a pin's releases (`Found.among`: a tool's, k3s's) takes, of those that have waited the days
 *   of the worst finding each fixes, the newest that has also waited a release's ordinary days (`waits.other`, a
 *   major's across one), else the oldest, public longest; where none has waited, the one that comes due first. So a
 *   Critical's fix is a release a week old where one is, the oldest it may be where none is, and the pick holds as
 *   the days pass: the oldest is the first to pass the ordinary days. The release taken then waits as any
 *   other does, below.
 * - A result with a release of its own (`Found.release`) waits by the worst finding that release is the fix of on its
 *   pin. One a nearer release fixes is not among them. A finding whose release another's move reaches is installable
 *   with that move, where that is sooner: a Medium an older version fixes rides a Critical's newer one, and a Medium
 *   only a newer version fixes waits its own days.
 * - A release counted from the scan's first sight (`sighted`: an image's, a chart's) takes its days here and no day:
 *   only the state has the day it was first seen (state.ts's `contentWaits`), and the day its publisher writes counts
 *   for nothing. What it brings (`brings`) waits the same days from its own day.
 * - A release is never installable before `notBefore`, and one nothing holds (`unheld`) is installable from its day.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import type { Waits } from '../../../../../policy/vulnerabilities.ts';
import * as POLICY from '../../../../../policy/vulnerabilities.ts';
import { type Target, targetText } from '../fixes.ts';
import { furthest, isMajor, pinKey } from '../moves.ts';
import { alertKey, type Finding } from '../sarif.ts';
import type { Dated, Found, Release, Where } from './release.ts';

const DAY = 86_400_000;

/** Whether moving to one target of a pin clears what another asks for: the furthest of the two is the first. */
const covers = (a: Target, b: Target) => {
  const far = furthest([a, b]);
  return far !== undefined && targetText(far) === targetText(a);
};

/** Each result's fix and its wait, by its index. */
export interface Waited {
  /** What fixes it: its release's target, the one chosen by age, or a line no longer built. */
  fixes: (Target | undefined)[];
  /**
   * The day the fix is installable: its release's own day and its wait. A release counted from the scan's first
   * sight has none here, or the day what it brings has waited, and the state counts the rest.
   */
  at: (number | undefined)[];
  /** The fix's wait in days. */
  days: (number | undefined)[];
  /**
   * The day the wait began: the release's own, or that of the release its move rides. None for a release counted
   * from the scan's first sight, which the state has; but the day of what it brings, where it brings one.
   */
  began: (number | undefined)[];
  /** Whether the fix's wait counts from the scan's first sight. */
  sighted: boolean[];
}

/**
 * Each result's fix and the day it is installable, from what its kind found for it (`found`), where moving it writes
 * (`places`), the alert key (sarif.ts) of each excepted result, and the table of waits.
 */
export function waited(
  found: readonly (Found | undefined)[],
  findings: readonly Finding[],
  places: readonly (Where | undefined)[],
  excepted: ReadonlySet<string>,
  waits: Waits,
  now: number,
): Waited {
  const releases: (Release | undefined)[] = found.map((each) => (each && 'release' in each ? each.release : undefined));
  const among = found.map((each) => (each && 'among' in each && each.among.length ? each.among : undefined));
  const fixes: (Target | undefined)[] = found.map((each, index) =>
    each && 'unbuilt' in each ? { kind: 'unbuilt', built: each.unbuilt } : releases[index]?.target,
  );
  const at: (number | undefined)[] = releases.map((each) => each?.day);
  const days: (number | undefined)[] = found.map(() => undefined);
  const began: (number | undefined)[] = found.map(() => undefined);
  const counts = (index: number) => {
    const finding = findings[index];
    return finding !== undefined && !excepted.has(alertKey(finding));
  };
  const rating = (index: number) => findings[index]?.severity ?? 'UNKNOWN';
  const byPin = new Map<string, number[]>();
  for (const [index, place] of places.entries()) {
    if (!place || !(fixes[index] || among[index])) continue;
    const key = pinKey(place);
    byPin.set(key, [...(byPin.get(key) ?? []), index]);
  }
  for (const pin of byPin.values()) {
    const crossing = (target: Target, index: number) => {
      const place = places[index];
      return place !== undefined && isMajor(target, place.from);
    };
    // Each result chosen among releases takes one, by the wait each would have with every finding it fixes. The
    // ordinary days only prefer one release to another that has waited its own: the one taken waits its own days.
    for (const index of pin) {
      const its = among[index];
      if (!its) continue;
      const due = (each: Dated, days: number) => each.day + days * DAY;
      const judged = its.map((each) => {
        const text = targetText(each.target);
        const fixed = pin.filter(
          (other) =>
            (other === index || counts(other)) &&
            (among[other]?.some((theirs) => targetText(theirs.target) === text) ||
              (fixes[other] !== undefined && targetText(fixes[other]) === text)),
        );
        const major = crossing(each.target, index);
        return {
          release: each,
          at: due(each, POLICY.waitDays(fixed.map(rating), major, waits)),
          aged: due(each, POLICY.waitDays([], major, waits)) <= now,
        };
      });
      const ready = judged.filter((each) => each.at <= now);
      const pick = ready.find((each) => each.aged) ?? ready.at(-1) ?? judged.reduce((a, b) => (b.at < a.at ? b : a));
      releases[index] = pick.release;
      fixes[index] = pick.release.target;
    }
    // A major as the move names it (moves.ts's `isMajor`, by what the pin holds), so the scan's wait and the
    // move's `major`, which the pin step and the review gate read, are one rule.
    const crosses = (index: number) => {
      const target = fixes[index];
      return target !== undefined && crossing(target, index);
    };
    const own = new Map<number, number>();
    for (const index of pin) {
      const release = releases[index];
      if (!release) continue;
      // The findings this release is the fix of. One a nearer release fixes is not among them: it would give a
      // release nobody needed for it the shortest wait.
      const text = targetText(release.target);
      const cleared = pin.filter((other) => {
        const theirs = fixes[other];
        return (other === index || counts(other)) && theirs !== undefined && targetText(theirs) === text;
      });
      const wait = POLICY.waitDays(cleared.map(rating), crosses(index), waits);
      days[index] = wait;
      if (release.sighted) {
        // Its own wait is the state's to count; what it brings waits from its own day.
        if (release.brings) {
          at[index] = release.brings + wait * DAY;
          began[index] = release.brings;
        }
        continue;
      }
      began[index] = release.day;
      if (release.unheld) continue;
      own.set(index, Math.max(release.day + wait * DAY, release.notBefore ?? Number.NEGATIVE_INFINITY));
    }
    // A finding whose release another's move reaches is installable with that move, where that is sooner: its wait
    // is then that release's, from that release's day.
    const alone = new Map([...own.keys()].map((index) => [index, { days: days[index], began: began[index] }]));
    for (const [index, day] of own) {
      const target = fixes[index];
      let soonest = { day, of: index };
      for (const [other, theirs] of own) {
        const reaches = fixes[other];
        if (other === index || !counts(other) || !target || !reaches || !covers(reaches, target)) continue;
        if (theirs < soonest.day) soonest = { day: theirs, of: other };
      }
      at[index] = soonest.day;
      days[index] = alone.get(soonest.of)?.days;
      began[index] = alone.get(soonest.of)?.began;
    }
  }
  return { fixes, at, days, began, sighted: releases.map((each) => each?.sighted === true) };
}

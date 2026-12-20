/**
 * A fix's wait: one rule for every kind of pin, from what each release says of itself (release.ts) and the one wait
 * (policy/vulnerabilities.ts's `waitDays`), whatever the release clears and whatever its major.
 *
 * - A result chosen among a pin's releases (`Found.among`: a tool's, k3s's) takes the newest that has waited; where
 *   none has, the oldest, the first to come due.
 * - A result with a release of its own (`Found.release`) is installable once that release has waited. A finding whose
 *   release another's move reaches is installable with that move, where that is sooner.
 * - A release counted from the scan's first sight (`sighted`: an image's, a chart's) takes no day here:
 *   only the state has the day it was first seen (state.ts's `contentWaits`), and the day its publisher writes counts
 *   for nothing. What it brings (`brings`) waits from its own day.
 * - A release is never installable before `notBefore`, and one nothing holds (`unheld`) is installable from its day.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import { waitDays } from '../../../../../policy/vulnerabilities.ts';
import { type Target, targetText } from '../fixes.ts';
import { furthest, pinKey } from '../moves.ts';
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
 * (`places`), and the alert key (sarif.ts) of each excepted result.
 */
export function waited(
  found: readonly (Found | undefined)[],
  findings: readonly Finding[],
  places: readonly (Where | undefined)[],
  excepted: ReadonlySet<string>,
  now: number,
): Waited {
  const releases: (Release | undefined)[] = found.map((each) => (each && 'release' in each ? each.release : undefined));
  const among = found.map((each) => (each && 'among' in each && each.among.length ? each.among : undefined));
  const fixes: (Target | undefined)[] = found.map((each, index) =>
    each && 'unbuilt' in each ? { kind: 'unbuilt', built: each.unbuilt } : releases[index]?.target,
  );
  const at: (number | undefined)[] = releases.map((each) => each?.day);
  const began: (number | undefined)[] = found.map(() => undefined);
  const counts = (index: number) => {
    const finding = findings[index];
    return finding !== undefined && !excepted.has(alertKey(finding));
  };
  const due = (each: Dated) => each.day + waitDays * DAY;
  const byPin = new Map<string, number[]>();
  for (const [index, place] of places.entries()) {
    if (!place || !(fixes[index] || among[index])) continue;
    const key = pinKey(place);
    byPin.set(key, [...(byPin.get(key) ?? []), index]);
  }
  for (const pin of byPin.values()) {
    // Each result chosen among releases takes the newest that has waited, else the oldest, the first to come due.
    for (const index of pin) {
      const its = among[index];
      if (!its) continue;
      const pick = its.find((each) => due(each) <= now) ?? its.reduce((a, b) => (due(b) < due(a) ? b : a));
      releases[index] = pick;
      fixes[index] = pick.target;
    }
    const own = new Map<number, number>();
    for (const index of pin) {
      const release = releases[index];
      if (!release) continue;
      if (release.sighted) {
        // Its own wait is the state's to count; what it brings waits from its own day.
        if (release.brings) {
          at[index] = release.brings + waitDays * DAY;
          began[index] = release.brings;
        }
        continue;
      }
      began[index] = release.day;
      if (release.unheld) continue;
      own.set(index, Math.max(due(release), release.notBefore ?? Number.NEGATIVE_INFINITY));
    }
    // A finding whose release another's move reaches is installable with that move, where that is sooner: from that
    // release's day.
    const alone = new Map([...own.keys()].map((index) => [index, began[index]]));
    for (const [index, day] of own) {
      const target = fixes[index];
      let soonest = { day, of: index };
      for (const [other, theirs] of own) {
        const reaches = fixes[other];
        if (other === index || !counts(other) || !target || !reaches || !covers(reaches, target)) continue;
        if (theirs < soonest.day) soonest = { day: theirs, of: other };
      }
      at[index] = soonest.day;
      began[index] = alone.get(soonest.of);
    }
  }
  return { fixes, at, began, sighted: releases.map((each) => each?.sighted === true) };
}

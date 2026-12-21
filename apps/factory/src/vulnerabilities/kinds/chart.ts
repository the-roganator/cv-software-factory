/**
 * A chart: the version an Application's `targetRevision` pins, or the Makefile's `ARGOCD_CHART`. Node runs this with no
 * dependencies, from a sparse checkout of this repository.
 *
 * - **Where its pin is**: that line, named by the chart where every Application that pins it pins one version, and by
 *   its Application where they differ. An image one of its values files pins is an image's pin (`image.ts`).
 * - **Its releases**: the versions in its index above the pin, each dated by the scan's first sight of it, as the
 *   index's date is its publisher's (one dated ahead or none is passed over); one on another major is a major.
 * - **What fixes a finding** of an image it runs: the one target (wait.ts's `fixOf`), on the pinned major first, whose
 *   rendering with our values runs a better copy of the image (`worth.ts`); else the pin waits where a copy that has
 *   not the finding is no better, or the target's still has it and is worse. A kept fix is still
 *   there while its version is among the chart's. Its move is an edit of its line (github/pin-edit.ts).
 */
import type { Chart } from '../inventory.ts';
import { repositoryOf, sameImage, sameRepository } from '../reference.ts';
import type { Finding } from '../sarif.ts';
import type { ReadTarget } from '../scan.ts';
import { compareVersions, majorOf } from '../versions.ts';
import { type Answers, findingKey, time } from './answers.ts';
import type { Found, Where } from './release.ts';
import { fixOf, hasWaited, type Newer, type Sightings, targetOf, type Updates } from './wait.ts';
import { type Comparison, judged } from './worth.ts';

/** What a chart is made over: the day's answers, the comparison with the pin, the sightings, and the targets read. */
export interface ChartReading {
  answers: Pick<Answers, 'chartVersions' | 'rendered' | 'scanned'>;
  compare: Pick<Comparison, 'better' | 'worse'>;
  sightings: Pick<Sightings, 'day'>;
  targets: readonly ReadTarget[];
  now: number;
}

/** Why a chart's version is given no day it could have been made, or nothing: its index's `created`, at `now`. */
function misdatedAt(created: string, now: number): string | undefined {
  const made = time(created);
  if (Number.isNaN(made)) return 'has no day its index says it was made';
  return made > now ? `is dated ${created} by its index` : undefined;
}

export function charts({ answers, compare, sightings, targets, now }: ChartReading) {
  /** The versions passed over as a fix for the day their index gives, each once with why: for the log. */
  const misdated = new Map<string, string>();
  /** The targets whose copy of an image is worse than the pin's (worth.ts), found by the fixes: never moved to. */
  const worse = new Set<string>();
  /** Where a chart is pinned, and the version it pins. `listed` is its item's name on the list, its Application's. */
  const where = (pinned: Chart, pin: Where['pin'], listed?: string): Where => {
    // The chart's own name, not its Application's, where every Application that pins the chart pins one version:
    // one chart two Applications run is one move of two pins, as one image in two Dockerfiles is. Pinned at two
    // versions they are two moves, each its Application's, as two moves of one name would be one branch.
    const { repo, chart, version } = pinned;
    const together = targets.every(
      (each) => !each.chart || each.chart.repo !== repo || each.chart.chart !== chart || each.chart.version === version,
    );
    return { kind: 'chart', name: together ? chart : (listed ?? pinned.release), pin, from: version };
  };
  const releases = new Map<string, Promise<Newer[]>>();
  /** A pinned chart's releases, newest first: a version on another major than the pin's is a major. */
  const releasesOf = (pinned: Chart) => {
    const key = JSON.stringify([pinned.repo, pinned.chart, pinned.version]);
    let once = releases.get(key);
    if (!once) {
      once = (async () => {
        const own = majorOf(pinned.version);
        if (own === undefined) return [];
        return (await answers.chartVersions(pinned))
          .filter((each) => {
            if (!/^\d+\.\d+\.\d+$/.test(each.version) || compareVersions(each.version, pinned.version) <= 0)
              return false;
            const why = misdatedAt(each.created, now);
            if (why) misdated.set(`${pinned.chart} ${each.version}`, why);
            return !why;
          })
          .sort((a, b) => compareVersions(b.version, a.version))
          .map(({ version }) => {
            const major = majorOf(version) !== own;
            return {
              target: { kind: 'chart', chart: pinned.chart, version, major },
              day: sightings.day(`chart ${pinned.chart} ${version}`),
              major,
            };
          });
      })();
      releases.set(key, once);
    }
    return once;
  };
  /** A chart's routine updates: each pin by the chart it holds. */
  const updates: Updates<Chart> = {
    pins: (all) => ({
      // The chart's own pin, whichever of its images the target is: an image a values file pins is a pin of its own.
      found: all.flatMap((target) =>
        target.kind === 'chart' && target.chart
          ? [
              {
                where: where(target.chart, { file: target.file, line: target.line ?? 1 }, target.name),
                part: target.chart,
              },
            ]
          : [],
      ),
      left: 0,
    }),
    source: (pin) => `the chart repository ${pin.parts[0]?.repo ?? ''}`,
    async releases(pin) {
      const [pinned] = pin.parts;
      const all = pinned ? await releasesOf(pinned) : [];
      // A target that does not render with our values, or that the fixes found worse, is no move: the pin waits for a
      // newer one, and a major that fixes it moves first.
      const to = targetOf(all, now);
      if (!pinned || to?.target.kind !== 'chart') return all;
      const bad = worse.has(`${pinned.chart} ${pinned.version} ${to.target.version}`);
      if (!bad && (await answers.rendered({ ...pinned, version: to.target.version }))) return all;
      return all.map((each) => (hasWaited(each.day, now) ? { ...each, day: Number.POSITIVE_INFINITY } : each));
    },
  };
  return {
    where,
    updates,

    /** The version that fixes a finding of an image the chart runs, or why none does. */
    async fix(finding: Finding, target: ReadTarget): Promise<Found | undefined> {
      const { chart, image: pin = '' } = target;
      if (!chart) return undefined;
      const key = findingKey(finding.package, finding.advisory);
      let refused = false;
      const fix = await fixOf(await releasesOf(chart), now, async ({ target: to }, opened) => {
        if (to.kind !== 'chart') return false;
        const rendered = await answers.rendered({ ...chart, version: to.version });
        const reference = rendered?.find((image) => sameRepository(image, pin));
        // A chart that no longer runs the image is not taken for a fix: the image may only have moved registry.
        if (!reference || sameImage(reference, pin)) return false;
        const image = await answers.scanned(reference);
        if (opened && compare.worse(pin, image)) worse.add(`${chart.chart} ${chart.version} ${to.version}`);
        const verdict = judged(compare, pin, image, key, opened);
        refused ||= verdict === 'refused';
        return verdict === 'fix';
      });
      if (fix) return { release: fix };
      return refused ? { refused: `the chart ${chart.chart} ${chart.version}, for ${repositoryOf(pin)}` } : undefined;
    },

    /** What the fixes found that the log says once they are all read. */
    warnings: () =>
      [...misdated]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(
          ([version, why]) =>
            `::warning::The chart ${version} ${why}, which Helm's own tooling never writes: passed over as a fix.`,
        ),

    /**
     * What of a fix the last run kept is gone, or nothing: its version, no longer among the chart's, or no longer
     * given a day it was made at or before the scan's time, which no fix found today could be (`fix`).
     */
    async gone(kept: { chart: string; version: string }, target: ReadTarget) {
      if (!target.chart) return undefined;
      const listed = (await answers.chartVersions(target.chart)).find((each) => each.version === kept.version);
      const name = `the chart ${kept.chart} ${kept.version}`;
      if (!listed) return { name, what: 'listed' };
      const why = misdatedAt(listed.created, now);
      if (!why) return undefined;
      misdated.set(`${kept.chart} ${kept.version}`, why);
      return { name, what: 'listed with a past day' };
    },
  };
}

export type Charts = ReturnType<typeof charts>;

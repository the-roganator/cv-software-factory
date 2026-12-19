/**
 * A chart: the version an Application's `targetRevision` pins, or the Makefile's `ARGOCD_CHART`.
 *
 * - **Where its pin is**: that line, named by the chart where every Application that pins it pins one version (one
 *   chart two Applications run is one move of two pins), and by its Application where they differ. A chart's image
 *   one of its values files pins is an image's pin (`image.ts`), not the chart's.
 * - **What fixes a finding** of an image the chart runs: the newest version on the pinned major whose rendering, with
 *   our values, runs a copy of the image without the finding that is better than the pin's (`worth.ts`); else the
 *   first later major's newest that does, marked a major, `CHART_MAJORS` majors and `CANDIDATES` versions of each
 *   tried at most, a version its index dates in the future or not at all never. Its wait counts from the scan's first sight
 *   of the version alone: the day its index says it was made is its publisher's to write.
 * - **Which release it is behind** (a routine update): the newest version on the pinned major that renders with our
 *   values; only when that major has nothing newer, the newest of the next major there is, a major. It has no day
 *   but the scan's first sight of the version.
 * - **Whether a kept fix is still there**: its version among the chart's.
 * - **How its move is written**: by an edit of its line (github/pin-edit.ts), which Argo CD then deploys.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import type { Chart } from '../inventory.ts';
import { repositoryOf, sameImage, sameRepository } from '../reference.ts';
import type { Finding } from '../sarif.ts';
import type { ReadTarget } from '../scan.ts';
import { compareVersions, majorOf } from '../versions.ts';
import { type Answers, findingKey, time } from './answers.ts';
import type { Updates } from './ledger.ts';
import { CANDIDATES, type Found, type Release, type Where } from './release.ts';
import type { Comparison } from './worth.ts';

/** How many majors past a chart's pinned one are rendered for a fix, at most. */
const CHART_MAJORS = 3;

/** What a chart is made over: the day's answers, the comparison with the pin, and the targets the scan read. */
export interface ChartReading {
  answers: Pick<Answers, 'chartVersions' | 'rendered' | 'scanned'>;
  compare: Pick<Comparison, 'better'>;
  targets: readonly ReadTarget[];
  now: number;
}

/** Why a chart's version is given no day it could have been made, or nothing: its index's `created`, at `now`. */
function misdatedAt(created: string, now: number): string | undefined {
  const made = time(created);
  if (Number.isNaN(made)) return 'has no day its index says it was made';
  return made > now ? `is dated ${created} by its index` : undefined;
}

export function charts({ answers, compare, targets, now }: ChartReading) {
  /** The versions passed over as a fix for the day their index gives, each once with why: for the log. */
  const misdated = new Map<string, string>();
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
    async behind(pin, page) {
      const [pinned] = pin.parts;
      // The pin read as a fix for it reads it (`fix`): by its major, a `v` before it or none.
      const pinnedMajor = pinned ? majorOf(pinned.version) : undefined;
      if (!pinned || pinnedMajor === undefined) return 'current';
      const newer = (await answers.chartVersions(pinned)).filter(
        (each) => /^\d+\.\d+\.\d+$/.test(each.version) && compareVersions(each.version, pinned.version) > 0,
      );
      if (!newer.length) return 'current';
      // The pinned major while it has anything newer; only then the next major there is.
      const same = newer.filter((each) => majorOf(each.version) === pinnedMajor);
      const [next] = newer.map((each) => majorOf(each.version) ?? '').sort(compareVersions);
      const major = !same.length;
      // From the first day the scan saw the version.
      const releases = (major ? newer.filter((each) => majorOf(each.version) === next) : same)
        .sort((a, b) => compareVersions(b.version, a.version))
        .map((each) => ({
          target: { kind: 'chart', chart: pinned.chart, version: each.version, major } as const,
          sighted: true,
        })) satisfies Release[];
      let tried = 0;
      for (const release of page.due(releases, major ? releases.at(-1) : undefined)) {
        // The newest that may be moved to and renders with our values, a few tried: one that does not is passed over.
        if (++tried > CANDIDATES) break;
        if (await answers.rendered({ ...pinned, version: release.target.version })) return page.list(release);
      }
      return 'waiting';
    },
  };
  return {
    where,
    updates,

    /**
     * The version that fixes a finding of an image the chart runs, counted from the scan's first sight. Where a copy
     * has not the finding and none is better, the releases are refused, and the log names the chart.
     */
    async fix(finding: Finding, target: ReadTarget): Promise<Found | undefined> {
      const chart = target.chart;
      if (!chart) return undefined;
      const versions = (await answers.chartVersions(chart)).filter(
        (each) => /^\d+\.\d+\.\d+$/.test(each.version) && compareVersions(each.version, chart.version) > 0,
      );
      // A major as a whole number of any size, since the next few are counted from it.
      const whole = (version: string) => BigInt(majorOf(version) ?? '0');
      const pinnedMajor = whole(chart.version);
      // Each major from the pinned one, in order; within it, its versions newest first, a few at most: the newest
      // clean one on the earliest major that has one.
      // A version its index gives no day it was made, or a day after the scan's own time, is no fix: Helm's own
      // tooling writes the time it packaged the chart, so neither was made the publisher's usual way. It is passed
      // over before the few of its major are taken, so none of them is spent on it.
      const byMajor = new Map<bigint, { version: string; created: string }[]>();
      for (const each of versions) {
        const its = whole(each.version);
        if (its < pinnedMajor || its > pinnedMajor + BigInt(CHART_MAJORS)) continue;
        const why = misdatedAt(each.created, now);
        if (why) {
          misdated.set(`${chart.chart} ${each.version}`, why);
          continue;
        }
        byMajor.set(its, [...(byMajor.get(its) ?? []), each]);
      }
      let noBetter = false;
      for (const major of [...byMajor.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
        const newestFirst = (byMajor.get(major) ?? [])
          .sort((a, b) => compareVersions(b.version, a.version))
          .slice(0, CANDIDATES);
        for (const candidate of newestFirst) {
          const rendered = await answers.rendered({ ...chart, version: candidate.version });
          const reference = rendered?.find((image) => sameRepository(image, target.image ?? ''));
          // A chart that no longer runs the image is not taken for a fix: the image may only have moved registry.
          if (!reference || sameImage(reference, target.image ?? '')) continue;
          const image = await answers.scanned(reference);
          if (image.has.has(findingKey(finding.package, finding.advisory))) continue;
          if (!compare.better(target.image ?? '', image)) noBetter = true;
          else
            return {
              release: {
                target: { kind: 'chart', chart: chart.chart, version: candidate.version, major: major > pinnedMajor },
                sighted: true,
              },
            };
        }
      }
      return noBetter
        ? { refused: `the chart ${chart.chart} ${chart.version}, for ${repositoryOf(target.image ?? '')}` }
        : undefined;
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

/**
 * A chart: the version an Application's `targetRevision` pins, or the Makefile's `ARGOCD_CHART`.
 *
 * - **Where its pin is**: that line, named by the chart where every Application that pins it pins one version (one
 *   chart two Applications run is one move of two pins), and by its Application where they differ. A chart's image
 *   one of its values files pins is an image's pin (`image.ts`), not the chart's.
 * - **What fixes a finding** of an image the chart runs: the newest version on the pinned major whose rendering, with
 *   our values, runs a copy of the image without the finding that is better than the pin's (`worth.ts`); else the
 *   first later major's newest that does, marked a major, `CHART_MAJORS` majors and `CANDIDATES` versions of each
 *   tried at most. Its day is the time its index says it was made, and its wait counts from the scan's first sight of
 *   the version, since the index is its publisher's to write.
 * - **Whether a kept fix is still there**: its version among the chart's.
 * - **How its move is written**: by an edit of its line (github/pin-edit.ts), which Argo CD then deploys.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import type { Chart } from '../inventory.ts';
import { repositoryOf } from '../reference.ts';
import type { Finding } from '../sarif.ts';
import type { ReadTarget } from '../scan.ts';
import { compareVersions, majorOf } from '../versions.ts';
import { type Answers, findingKey, time } from './answers.ts';
import { sameImage, sameRepository } from './image.ts';
import { CANDIDATES, type Found, type Where } from './release.ts';
import type { Comparison } from './worth.ts';

/** How many majors past a chart's pinned one are rendered for a fix, at most. */
const CHART_MAJORS = 3;

/** What a chart is made over: the day's answers, the comparison with the pin, and the targets the scan read. */
export interface ChartReading {
  answers: Pick<Answers, 'chartVersions' | 'rendered' | 'scanned'>;
  compare: Pick<Comparison, 'better'>;
  targets: readonly ReadTarget[];
}

export function charts({ answers, compare, targets }: ChartReading) {
  return {
    /** Where a chart is pinned, and the version it pins. `listed` is its item's name on the list, its Application's. */
    where(pinned: Chart, pin: Where['pin'], listed?: string): Where {
      // The chart's own name, not its Application's, where every Application that pins the chart pins one version:
      // one chart two Applications run is one move of two pins, as one image in two Dockerfiles is. Pinned at two
      // versions they are two moves, each its Application's, as two moves of one name would be one branch.
      const { repo, chart, version } = pinned;
      const together = targets.every(
        (each) =>
          !each.chart || each.chart.repo !== repo || each.chart.chart !== chart || each.chart.version === version,
      );
      return { kind: 'chart', name: together ? chart : (listed ?? pinned.release), pin, from: version };
    },

    /**
     * The version that fixes a finding of an image the chart runs, dated from the chart's publication. Where a copy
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
      const byMajor = new Map<bigint, { version: string; created: string }[]>();
      for (const each of versions) {
        const its = whole(each.version);
        if (its < pinnedMajor || its > pinnedMajor + BigInt(CHART_MAJORS)) continue;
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
          const image = await answers.scanned(reference, false);
          const created = time(candidate.created);
          if (image.has.has(findingKey(finding.package, finding.advisory)) || Number.isNaN(created)) continue;
          if (!compare.better(target.image ?? '', image)) noBetter = true;
          else
            return {
              release: {
                target: { kind: 'chart', chart: chart.chart, version: candidate.version, major: major > pinnedMajor },
                day: created,
                sighted: true,
              },
            };
        }
      }
      return noBetter
        ? { refused: `the chart ${chart.chart} ${chart.version}, for ${repositoryOf(target.image ?? '')}` }
        : undefined;
    },

    /** What of a fix the last run kept is gone, or nothing: its version, no longer among the chart's. */
    async gone(kept: { chart: string; version: string }, target: ReadTarget) {
      if (!target.chart) return undefined;
      if ((await answers.chartVersions(target.chart)).some((each) => each.version === kept.version)) return undefined;
      return { name: `the chart ${kept.chart} ${kept.version}`, what: 'listed' };
    },
  };
}

export type Charts = ReturnType<typeof charts>;

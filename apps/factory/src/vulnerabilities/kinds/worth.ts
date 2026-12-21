/**
 * What an image is worth as a fix: how many findings it has at each severity, and whether a candidate is better or
 * worse than the pin it would replace. An image's, a chart's and k3s's fix share it: each scans a candidate's image and
 * takes it only where it has fewer, and never moves the pin to a target that has more (`judged`).
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import { identity } from '../inventory.ts';
import { alertKey, type Finding, SEVERITIES, type Severity } from '../sarif.ts';
import type { ReadTarget } from '../scan.ts';
import { findingKey, type Scanned, severityOf, worst } from './answers.ts';

/** How many findings an image has at each severity, each package and advisory once. */
export type Worth = Record<Severity, number>;

/**
 * Whether a candidate is better than the pin, worst kind first: at the first severity where their counts differ,
 * Critical down to the last `SEVERITIES` lists, it has fewer. So a pin with no Critical and no High still moves for
 * a Medium or a Low it clears, and one that only trades a finding for another as bad, equal at every severity, does
 * not: nothing is gained.
 */
export const fewer = (candidate: Worth, pin: Worth) => {
  const differs = SEVERITIES.find((severity) => candidate[severity] !== pin[severity]);
  return differs !== undefined && candidate[differs] < pin[differs];
};

/** The scan's findings of each image it read, as a candidate is compared with them. */
export interface Comparison {
  /** Whether the scan found a finding in the image a reference names, whatever its tag. */
  found(image: string, finding: Pick<Finding, 'package' | 'advisory'>): boolean;
  /** Whether a candidate's image is better than the pin it would replace (`fewer`). */
  better(pin: string, candidate: Pick<Scanned, 'rated'>): boolean;
  /** Whether a candidate's image is worse than the pin it would replace: the pin has fewer (`fewer`). */
  worse(pin: string, candidate: Pick<Scanned, 'rated'>): boolean;
}

/**
 * What a release's image is to one finding of the pin, the finding's key given (answers.ts's `findingKey`): a fix,
 * without the finding and better than the pin; refused, without it and no better, or as the pin's target still with
 * it and worse than the pin, which then waits for a newer release (rule 5); else nothing, and a target no worse than
 * the pin is its routine update.
 */
export function judged(
  compare: Pick<Comparison, 'better' | 'worse'>,
  pin: string,
  image: Pick<Scanned, 'has' | 'rated'>,
  key: string,
  target: boolean,
): 'fix' | 'refused' | undefined {
  if (image.has.has(key)) return target && compare.worse(pin, image) ? 'refused' : undefined;
  return compare.better(pin, image) ? 'fix' : 'refused';
}

/**
 * The comparison over a run's findings. `excepted` is the alert key (sarif.ts) of each excepted result: left out of a
 * pin's count, and of its candidates'.
 */
export function comparison(
  findings: readonly Finding[],
  targets: readonly ReadTarget[],
  excepted: ReadonlySet<string>,
): Comparison {
  const byKey = new Map(targets.map((target) => [target.key, target]));
  // What each image the scan read has, by its reference without its tag, so an image of ours can tell what its
  // runtime stage brings from what its Dockerfile adds.
  const byImage = new Map<string, Set<string>>();
  // What Trivy rated in each, by the same key: each package and advisory with its severity, the higher of two; and
  // those an exception excepts there. Node's own advisories are not Trivy's, and no candidate's report has them, so
  // they are in neither count.
  const ratedByImage = new Map<string, Map<string, Severity>>();
  const exceptedByImage = new Map<string, Set<string>>();
  for (const finding of findings) {
    const image = byKey.get(finding.item)?.image;
    if (!image) continue;
    const key = findingKey(finding.package, finding.advisory);
    byImage.set(identity(image), (byImage.get(identity(image)) ?? new Set<string>()).add(key));
    if (finding.type === 'node') continue;
    const rated = ratedByImage.get(identity(image)) ?? new Map<string, Severity>();
    worst(rated, key, severityOf(finding));
    ratedByImage.set(identity(image), rated);
    if (!excepted.has(alertKey(finding))) continue;
    exceptedByImage.set(identity(image), (exceptedByImage.get(identity(image)) ?? new Set<string>()).add(key));
  }
  /** An image's findings at each severity, from what Trivy rated in it, without those excepted at the pin given. */
  const worth = (rated: Map<string, Severity> | undefined, pin: string): Worth => {
    const left = exceptedByImage.get(identity(pin));
    const count = (severity: Severity) =>
      [...(rated ?? [])].filter(([key, its]) => its === severity && !left?.has(key)).length;
    return Object.fromEntries(SEVERITIES.map((severity) => [severity, count(severity)])) as Worth;
  };
  return {
    found: (image, finding) =>
      byImage.get(identity(image))?.has(findingKey(finding.package, finding.advisory)) ?? false,
    better: (pin, candidate) => fewer(worth(candidate.rated, pin), worth(ratedByImage.get(identity(pin)), pin)),
    worse: (pin, candidate) => fewer(worth(ratedByImage.get(identity(pin)), pin), worth(candidate.rated, pin)),
  };
}

/**
 * What an image is worth as a fix: how many findings it has at each severity, and whether a candidate is better or
 * worse than the pin it would replace. An image's, a chart's and k3s's fix share it: each scans a candidate's image and
 * takes it only where it has fewer, and never moves the pin to a target that has more (`judge`).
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
  /** A candidate's image's worth and the pin's, against which it is judged (`judge`). */
  worths(pin: string, candidate: Pick<Scanned, 'rated'>): { candidate: Worth; pin: Worth };
}

/**
 * What a release's image is to a finding of the pin it `has` or not: a `fix`, without it and better (`fewer`);
 * `no-better`, without it and not; `worse`, the pin's `target` with more, so the pin waits (rule 5); else nothing, and
 * a target no worse is the pin's routine update.
 */
export function judge(worth: { candidate: Worth; pin: Worth }, has: boolean, target: boolean) {
  if (target && fewer(worth.pin, worth.candidate)) return 'worse';
  if (has) return undefined;
  return fewer(worth.candidate, worth.pin) ? 'fix' : 'no-better';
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
    worths: (pin, { rated }) => ({ candidate: worth(rated, pin), pin: worth(ratedByImage.get(identity(pin)), pin) }),
  };
}

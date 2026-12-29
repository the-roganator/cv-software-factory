/**
 * What a test needs of the world beyond its recording (TESTS.md 19, 28, 35, 37–40), staged on it:
 * a release of a given age, an advisory at a rating, a registry that will not serve an image, GitHub's API kept from
 * answering, and content the scan first saw days ago. Each is a few of the world's own edits (world.ts), named for what
 * a test needs, so a scenario reads as its test does.
 *
 * The scan's sightings are not the world's: they are in its sealed state, an artifact of its last run, which the
 * scan reads back the next day. `ageSightings` moves them back, on the state opened with the repository's key, as if
 * the scan had first seen each target days before; the orchestrator seals it again for the run it stands for.
 */
import { open, type State, seal } from '../../../../../apps/factory/src/vulnerabilities/state.ts';
import type { Severity } from './advisories.ts';
import { FAULTS } from './faults.ts';
import type { Contents } from './model.ts';
import { parseReference } from './oci.ts';
import { compareSemver } from './versions.ts';
import type { World } from './world.ts';

const DAY = 86_400_000;

/** A time some days before the world's now. */
export const daysAgo = (world: World, days: number) => world.clock.now() - days * DAY;

/** A package's release published some days ago (35, 37, 38): its age is what each test turns on. */
export function npmReleaseAged(
  world: World,
  name: string,
  version: string,
  days: number,
  options: { dependencies?: Record<string, string>; provenance?: 'trusted' | 'attested' | 'none' } = {},
) {
  world.publishNpm(name, version, { ...options, at: daysAgo(world, days) });
}

/**
 * A package's releases after one of its own, as a test sets them (35, 37, 38): every later version the world has taken
 * out, then one published at each age in days, in the order given, each the next patch, its build proven as the
 * package's own releases are (a trusted publisher's). What the package published lately then changes nothing.
 */
export function npmReleasesAfter(world: World, name: string, pin: string, ages: readonly number[]) {
  const pkg = world.npmPackage(name);
  if (!pkg?.versions[pin]) throw new Error(`the world’s npm has no ${name}@${pin}`);
  const kept = <T>(byVersion: Record<string, T>) =>
    Object.fromEntries(
      Object.entries(byVersion).filter(([version]) => !pkg.versions[version] || compareSemver(version, pin) <= 0),
    );
  world.setNpmPackage({
    ...pkg,
    versions: kept(pkg.versions),
    time: kept(pkg.time),
    'dist-tags': { latest: pin },
  });
  const [, line, patch] = /^(\d+\.\d+)\.(\d+)$/.exec(pin) ?? [];
  if (!line) throw new Error(`${name}@${pin} is no release a patch follows`);
  for (const [i, days] of ages.entries())
    npmReleaseAged(world, name, `${line}.${Number(patch) + 1 + i}`, days, { provenance: 'trusted' });
}

/**
 * An advisory staged on a package, every version below `fixed` having it, rated at `severity` by the publisher and by
 * Trivy (37, 38, and 13's drill).
 */
export function advisoryOn(
  world: World,
  id: string,
  pkg: string,
  fixed: string,
  severity: Severity,
  introduced?: string,
) {
  world.stageNpmAdvisory({ id, package: pkg, fixed: [fixed], severity, ...(introduced ? { introduced } : {}) });
}

/**
 * A tool's releases in its range, each some days old, its downloads holding what `contents` gives (39: two releases
 * fix the pinned one's Critical, one younger than its wait and one older).
 */
export function toolReleasesAged(
  world: World,
  repository: string,
  releases: { version: string; days: number; contents?: Contents }[],
) {
  for (const release of [...releases].sort((a, b) => b.days - a.days))
    world.publishTool(repository, release.version, {
      at: daysAgo(world, release.days),
      ...(release.contents ? { contents: release.contents } : {}),
    });
}

/**
 * An image the registry will not serve (19): its pulls refused, as a registry's limit on pulls refuses them, until
 * cleared. `how` chooses the refusal: a 429, a 5xx, or a tag at a digest the repository does not serve.
 */
export function imageNotServed(
  world: World,
  reference: string,
  how: 'too-many' | 'server-error' | 'unserved-digest' = 'too-many',
) {
  const ref = parseReference(reference);
  const path = `/v2/${ref.repository}/`;
  if (how === 'too-many') world.fault(FAULTS.tooMany(ref.host, path));
  else if (how === 'server-error') world.fault(FAULTS.serverError(ref.host, path));
  else {
    const digest = world.digestOf(ref);
    if (!digest) throw new Error(`the world has no digest for ${reference}`);
    world.unserve(`${ref.host}/${ref.repository}@${digest}`);
  }
}

/**
 * GitHub's API kept from answering a repository's releases (40): the scan's pin step cannot date a tool's release,
 * and its move is refused as `unanswered`. `answer` chooses how: a 403 that says to wait, a 5xx, or none at all.
 */
export function releasesUnanswered(
  world: World,
  repository: string,
  answer: 'rate-limited' | 'server-error' | 'none' = 'rate-limited',
) {
  const path = `/repos/${repository}/releases`;
  if (answer === 'rate-limited') world.fault(FAULTS.rateLimited('api.github.com', path));
  else if (answer === 'server-error') world.fault(FAULTS.serverError('api.github.com', path));
  else world.fault(FAULTS.none('api.github.com', path));
}

/** Answers GitHub's API's releases again (40's second half). */
export const releasesAnswered = (world: World) => world.clearFaults('api.github.com');

/** Moves an ISO time back some days, to the second, as the state writes one. */
const back = (iso: string, days: number) => `${new Date(Date.parse(iso) - days * DAY).toISOString().slice(0, 19)}Z`;

/**
 * The scan's sightings moved back some days (28): each image digest and chart version it saw (`sighted`), as if it had
 * first seen it so long before. `which` limits it to some (`sha256:…`, or `chart <name> <version>`); `findings` moves
 * each finding's own first sighting too, which starts its deadline's clock.
 */
export function ageSightings(
  state: State,
  days: number,
  options: { which?: (what: string) => boolean; findings?: boolean } = {},
): State {
  const which = options.which ?? (() => true);
  const aged = structuredClone(state);
  if (options.findings) for (const finding of aged.findings) finding.seen = back(finding.seen, days);
  for (const each of aged.sighted) if (which(each.what)) each.seen = back(each.seen, days);
  return aged;
}

/** `ageSightings` on a sealed state: opened with the key for its repository and run, aged, and sealed again. */
export function ageSealedState(
  sealed: Buffer,
  key: Buffer,
  repository: string,
  run: string,
  days: number,
  options: Parameters<typeof ageSightings>[2] = {},
): Buffer {
  return seal(ageSightings(open(sealed, key, repository, run), days, options), key);
}

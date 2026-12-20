/**
 * What the harness stages with patches and real young releases (TESTS.md 19, 28, 35–40), staged on a world instead:
 * a release of a given age, an advisory at a rating, a registry that will not serve an image, GitHub's API kept from
 * answering, and content the scan first saw days ago. Each is a few of the world's own edits (world.ts), named for
 * what a test needs, so a scenario reads as its test does.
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
import type { World } from './world.ts';

const DAY = 86_400_000;

/** A time some days before the world's now. */
export const daysAgo = (world: World, days: number) => world.clock.now() - days * DAY;

/** A package's release published some days ago (35, 36, 37, 38): its age is what each test turns on. */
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
 * A chart repository's index served as the recording has it, whatever the clock: each version the index dates after
 * the clock's now is dated now. For a repository that writes its index again whole and dates every version then
 * (kyverno's, recorded with every version made on 18 December 2026), which a clock started before that day would serve
 * as having no version at all, the baseline's pin among them (36, whose young entry is of an earlier day).
 */
export function chartsAsRecorded(world: World, repo: string) {
  const now = world.iso();
  for (const versions of Object.values(world.chartRepository(repo) ?? {}))
    for (const version of versions) if (Date.parse(version.created) > world.clock.now()) version.created = now;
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
 * The scan's sightings moved back some days (28): each target it saw for a finding (`waits`) and for a routine update
 * (`seen`, `content`), with the day each comes due, as if the scan had first seen it so long before. `which` limits it
 * to targets it holds (as fixes.ts's `targetText` writes one: `image 18.7-alpine3.24@sha256:…`); `findings` moves each finding's
 * own first sighting too, which starts its deadline's clock.
 */
export function ageSightings(
  state: State,
  days: number,
  options: { which?: (target: string) => boolean; findings?: boolean } = {},
): State {
  const which = options.which ?? (() => true);
  const aged = structuredClone(state);
  for (const finding of aged.findings) {
    if (options.findings) finding.seen = back(finding.seen, days);
    for (const wait of finding.waits ?? [])
      if (which(wait.target)) {
        wait.seen = back(wait.seen, days);
        wait.day = back(wait.day, days);
      }
  }
  for (const routine of aged.routine ?? []) {
    if (which(routine.to)) routine.seen = back(routine.seen, days);
    for (const content of routine.content ?? []) if (which(content.target)) content.seen = back(content.seen, days);
  }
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

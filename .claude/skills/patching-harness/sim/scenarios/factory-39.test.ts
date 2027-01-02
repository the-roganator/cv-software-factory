/**
 * Test 39, a tool's Critical that releases of two ages fix, in the simulation alone (no script of the harness's stages
 * a tool's releases of the day). The runner image carries the pnpm mise.lock pins, 12.26.0, under `/opt/pnpm`, and in
 * it confbox 0.3.2, on which the world stages a Critical. pnpm's releases after the pin are its recorded ones at their
 * recorded days, each with a download for the scan to read: those up to 12.30.0 still carry confbox 0.3.2, and two
 * carry 0.3.3: 12.30.1 and 12.31.0. Where 12.31.0 has waited its days in the recording, every release is that much
 * younger, so it has one day left and the gaps between them stay pnpm's.
 *
 * The scan must list pnpm's move to 12.30.1, the fix that has waited its seven days, and not to 12.31.0, the newer one
 * that has not; the gate must pass it as `move`, and it merges, nobody touching it. A tool's pin runs nowhere in the cluster, so merged is the end. Judged by the core, as the harness would.
 */

import { waitDays } from '../../../../../policy/vulnerabilities.ts';
import { advisoryOn, toolReleasesAged } from '../world/scenario.ts';
import { compareSemver } from '../world/versions.ts';
import type { World } from '../world/world.ts';
import { factoryScenario } from './scenario.ts';

const PNPM = 'pnpm/pnpm';
const DAY = 86_400_000;
/** The download whose contents the recording holds for the pin, which every staged release's starts from. */
const PINNED = 'https://github.com/pnpm/pnpm/releases/download/v12.26.0/pnpm-linux-x64.tar.gz';
/** The releases after the pin, in mise.toml's range, and the first that fixes the staged finding. */
const AFTER = ['12.27.0', '12.28.0', '12.29.0', '12.30.0', '12.30.1', '12.31.0'];
const FIXED_FROM = '12.30.1';

/** The staged Critical, and pnpm's releases after the pin with their downloads, each fixing it or not. */
function staged(world: World) {
  advisoryOn(world, 'GHSA-39pn-pmcf-bx39', 'confbox', '0.3.3', 'CRITICAL');
  const pinned = world.data.tools[PINNED];
  if (!pinned) throw new Error(`the world holds no contents for ${PINNED}`);
  const fixed = structuredClone(pinned);
  for (const result of fixed.results)
    for (const pkg of result.packages)
      if (pkg.name === 'confbox') Object.assign(pkg, { version: '0.3.3', id: 'confbox@0.3.3' });
  const published = (version: string) => {
    const release = world.releasesOf(PNPM).find((each) => each.tag_name === `v${version}`);
    if (!release?.published_at) throw new Error(`the recording has no release v${version} of ${PNPM}`);
    return Date.parse(release.published_at);
  };
  const age = (version: string) => (world.clock.now() - published(version)) / DAY;
  const younger = Math.max(0, age(AFTER.at(-1) as string) - (waitDays - 1));
  const releases = AFTER.map((version) => ({
    version,
    days: age(version) - younger,
    contents: compareSemver(version, FIXED_FROM) >= 0 ? fixed : pinned,
  }));
  const fixes = releases.filter((each) => each.contents === fixed);
  if (!fixes.every((each) => (each.version === FIXED_FROM) === each.days >= waitDays))
    throw new Error(
      `test 39 wants one fix that has waited ${waitDays} days and a newer one that has not, and in this recording they are ${fixes.map((each) => `${each.version}, ${each.days.toFixed(1)} days`).join('; ')}: name others of ${PNPM}'s here, and as 39's target in the catalogue`,
    );
  toolReleasesAged(world, PNPM, releases);
}

factoryScenario('passes test 39: a tool’s Critical moves to its fix that has waited seven days', ['39'], {
  edit: staged,
});

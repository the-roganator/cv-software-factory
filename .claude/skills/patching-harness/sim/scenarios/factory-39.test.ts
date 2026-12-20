/**
 * Test 39, a tool's Critical that releases of two ages fix, in the simulation alone (no script of the harness's stages
 * a tool's releases of the day). The runner image carries the pnpm mise.lock pins, 12.26.0, under `/opt/pnpm`, and in
 * it confbox 0.3.2, on which the world stages a Critical. pnpm's releases after the pin are its recorded ones at their
 * recorded days, each with a download for the scan to read: 12.27.0 and 12.28.0 still carry confbox 0.3.2, and every
 * release from 12.29.0, ten days old at the recording, carries 0.3.3, as do 12.30.0 and 12.30.1, under three days.
 *
 * The scan must list pnpm's move to 12.29.0, the newest fix that has also waited a routine update's seven days, and
 * not to 12.30.1, the newest that has waited a Critical's one; the gate must pass it as `move`, and it merges, nobody
 * touching it. A tool's pin runs nowhere in the cluster, so merged is the end. Judged by the core, as the harness would.
 */

import { advisoryOn, toolReleasesAged } from '../world/scenario.ts';
import type { World } from '../world/world.ts';
import { factoryScenario } from './scenario.ts';

const PNPM = 'pnpm/pnpm';
const DAY = 86_400_000;
/** The download whose contents the recording holds for the pin, which every staged release's starts from. */
const PINNED = 'https://github.com/pnpm/pnpm/releases/download/v12.26.0/pnpm-linux-x64.tar.gz';
/** The releases after the pin, in mise.toml's range, and the first that fixes the staged finding. */
const AFTER = ['12.27.0', '12.28.0', '12.29.0', '12.30.0', '12.30.1'];
const FIXED_FROM = '12.29.0';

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
  const order = (version: string) => Number(version.split('.')[1]);
  toolReleasesAged(
    world,
    PNPM,
    AFTER.map((version) => ({
      version,
      days: (world.clock.now() - published(version)) / DAY,
      contents: order(version) >= order(FIXED_FROM) ? fixed : pinned,
    })),
  );
}

factoryScenario('passes test 39: a tool’s Critical moves to its fix that has waited seven days', ['39'], {
  edit: staged,
});

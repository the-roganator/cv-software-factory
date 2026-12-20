/**
 * Test 33a, as confirm.sh runs it: on the baseline with `staged/app-33/`, the App's move of `@grpc/grpc-js`, at
 * Guarded. Its line must pass, as the harness's must.
 */
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { createDatabase, type Database } from '../../../../../packages/store/test/postgres.ts';
import type { World } from '../world/world.ts';
import { runApp } from './app-campaign.ts';
import type { CampaignResult } from './campaign.ts';
import { summary } from './campaign.ts';

/** The package 33a stands on, and the version `staged/app-33/` pins it at. */
const PACKAGE = '@grpc/grpc-js';
const STAGED = '1.13.5';

/**
 * The advisories of the package the world holds, each with the staged version among those it affects. The world is
 * recorded for the shared baseline, and keeps an advisory's affected versions as Trivy found them there (1.14.4
 * alone); the advisory itself, fixed in 1.13.6 and 1.14.5, has every 1.13 release before 1.13.6, as the harness's scan
 * of the copy found 1.13.5.
 */
function atTheStagedVersion(world: World): void {
  const named = world.data.advisories.filter((a) => a.affected.some((each) => each.package === PACKAGE));
  if (!named.length) throw new Error(`The world holds no advisory of ${PACKAGE} for 33a to stand on.`);
  for (const advisory of named)
    world.stageAdvisory({
      ...advisory,
      affected: advisory.affected.map((each) =>
        each.package === PACKAGE && each.fixed?.some((fix) => fix.startsWith('1.13.'))
          ? { ...each, versions: [...new Set([...(each.versions ?? []), STAGED])] }
          : each,
      ),
    });
}

let store: Database;
let result: CampaignResult | undefined;
beforeAll(async () => {
  store = await createDatabase(inject('databaseUrl'), 'sim_app_33', inject('databaseTemplate'));
});
afterAll(async () => {
  await result?.simulation.stop();
  await store?.end();
});

it(
  'passes 33a',
  async () => {
    const say = (line: string) => process.stderr.write(`[sim app 33a] ${line}\n`);
    result = await runApp({ test: '33a', store, say, stage: atTheStagedVersion });
    process.stderr.write(`${summary(result)}\n`);
    expect(result.lines.filter((line) => !/^\S+ +PASS /.test(line))).toEqual([]);
  },
  30 * 60_000,
);

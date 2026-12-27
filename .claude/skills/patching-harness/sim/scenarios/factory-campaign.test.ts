/**
 * The whole factory campaign, as `harness.ts factory` runs one: every factory test the simulation proves that needs no
 * run of its own (`run.ts`'s `CAMPAIGN`), on one baseline, one scan and one cluster, at once, nobody touching anything.
 * Judged by the core, test by test, as the harness judges a pass. Dependabot keeps 22's two pull requests from the
 * start, as the reset keeps them on the copy (`dependabot-kept.ts`), and 27 puts back 14a's merge once every other test
 * is read.
 */
import { simBaseline } from '../baseline.ts';
import { CAMPAIGN } from '../run.ts';
import { worldFor } from './campaign.ts';
import { keptFor22 } from './dependabot-kept.ts';
import { factoryScenario } from './scenario.ts';

const baseline = simBaseline();

factoryScenario('passes the factory campaign', [...CAMPAIGN], {
  baseline,
  dependabot: keptFor22(worldFor(baseline)),
});

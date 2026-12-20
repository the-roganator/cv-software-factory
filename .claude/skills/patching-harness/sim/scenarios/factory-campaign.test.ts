/**
 * The harness's factory campaign, as `harness.ts factory` runs it: every factory test a run has by default that the
 * simulation proves, on one baseline, one scan and one cluster, at once, nobody touching anything. Judged by the core,
 * test by test, as the harness judges a pass. Dependabot keeps 22's two pull requests from the start, as the reset
 * keeps them on the copy (`dependabot-kept.ts`), and 27 puts back 14a's merge once every other test is read.
 */
import { TESTS } from '../../core/catalogue.ts';
import { inRun } from '../../core/state.ts';
import { simBaseline } from '../baseline.ts';
import { worldFor } from './campaign.ts';
import { keptFor22 } from './dependabot-kept.ts';
import { factoryScenario } from './scenario.ts';

const campaign = TESTS.filter((t) => inRun({ campaign: 'factory' }, t) && t.proof === 'both');
const baseline = simBaseline();

factoryScenario(
  'passes the factory campaign',
  campaign.map((t) => t.id),
  { limitMin: 240, baseline, dependabot: keptFor22(worldFor(baseline)) },
);

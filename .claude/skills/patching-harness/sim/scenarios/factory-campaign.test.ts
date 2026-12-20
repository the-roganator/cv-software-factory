/**
 * The harness's factory campaign, as `harness.ts factory` runs it: every factory test a run has by default that the
 * simulation proves, on one baseline, one scan and one cluster, at once, nobody touching anything. Judged by the core,
 * test by test, as the harness judges a pass. Two are left to their own scenarios, as they need acts this campaign does
 * not take: 22 (Dependabot's pull request kept open beside the App's move) and 27 (a merge put back on main).
 */
import { TESTS } from '../../core/catalogue.ts';
import { inRun } from '../../core/state.ts';
import { factoryScenario } from './scenario.ts';

const NOT_HERE = new Set(['22', '27']);
const campaign = TESTS.filter((t) => inRun({ campaign: 'factory' }, t) && t.proof === 'both' && !NOT_HERE.has(t.id));

factoryScenario(
  'passes the factory campaign',
  campaign.map((t) => t.id),
  { limitMin: 240 },
);

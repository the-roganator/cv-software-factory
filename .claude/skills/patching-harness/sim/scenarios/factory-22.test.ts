/**
 * Test 22 beside test 1, as the harness runs them together: Dependabot's pull request for Postgres's image, open when
 * test 1's move of the same pin merges, must then be closed by the App with a comment that names the merge, and its
 * pull request for the Playwright group, on a base from before the baseline that `main` never has every line of, must
 * be left alone (`dependabot-kept.ts`). Judged by the core, as the harness judges them (TESTS.md, 1 and 22).
 */
import { simBaseline } from '../baseline.ts';
import { worldFor } from './campaign.ts';
import { keptFor22 } from './dependabot-kept.ts';
import { factoryScenario } from './scenario.ts';

const baseline = simBaseline();

factoryScenario("passes tests 1 and 22: Dependabot's duplicate closed, the one main lacks left alone", ['1', '22'], {
  baseline,
  dependabot: keptFor22(worldFor(baseline)),
});

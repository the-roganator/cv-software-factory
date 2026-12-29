/**
 * Test 35, a routine update whose release is younger than seven days: a package pinned at a release that has waited,
 * the one release after it three days old, staged as `99-young` beside test 15's campaign, whose pin watch takes a lockfile's
 * moves. The scan must list no move of it, its state record the release waiting, and no pull request of the App's carry
 * it: young.ts's `heldVerdict` says so.
 */
import { youngScenario } from './young.ts';

youngScenario('passes test 35: a release younger than the wait is no move, beside test 15', {
  form: { side: 'held' },
  only: ['15'],
});

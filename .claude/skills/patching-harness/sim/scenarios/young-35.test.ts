/**
 * Test 35, a routine update whose release is younger than seven days, as `young.ts stage` then `held` runs it: the
 * pick is young.ts's own over the recording's npm at its time (a package pinned at its newest release that has waited,
 * every release after it younger than a routine update's seven days), staged as its `99-young` in place of the built
 * one's, beside test 15's campaign, whose pin watch takes a lockfile's moves. The scan must list no move of it, its
 * state record the release waiting, and no pull request of the App's carry it: young.ts's `heldVerdict` says so.
 */
import { youngScenario } from './young.ts';

youngScenario('passes test 35: a release younger than the wait is no move, beside test 15', {
  form: { side: 'held' },
  only: ['15'],
});

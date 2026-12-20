/**
 * Test 38, two High's fixes on one baseline, as `young.ts stage --fix high`, the harness's test 38 and then `moved`
 * run it: the core judges the move of the fix that has waited a High's three days, and young.ts's `movedVerdict` both
 * halves, the younger fix's finding in the state with no move and no pull request of the App's carrying it. The
 * recording's releases give both halves at its own time: caniuse-lite's fix four days old, electron-to-chromium's two.
 */
import { youngScenario } from './young.ts';

youngScenario('passes test 38: a High’s fix three days old merges, and one two days old waits', {
  form: { side: 'fix', rating: 'high' },
  only: ['38'],
});

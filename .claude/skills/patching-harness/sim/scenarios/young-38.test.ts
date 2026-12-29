/**
 * Test 38, two High's fixes either side of the seven days every release waits: the core judges the move of the fix that
 * has waited, and young.ts's `movedVerdict` both halves, the younger fix's finding in the state with no move and no
 * pull request of the App's carrying it. It stands on the same packages and ages as 37 (`young-37.test.ts`).
 */
import { youngScenario } from './young.ts';

youngScenario('passes test 38: a High’s fix under seven days is no move, and one of seven merges', {
  form: { side: 'fix', rating: 'high' },
  only: ['38'],
});

/**
 * Test 37, a Critical's fix either side of the seven days every release waits: the core judges the move of the fix that
 * has waited (listed, passed as `move`, merged and deployed, nobody touching it), and young.ts's `movedVerdict` both
 * halves, the younger fix no move and told in an issue of the App's that names the day the App moves to it.
 */
import { youngScenario } from './young.ts';

youngScenario('passes test 37: a Critical’s fix under seven days is an issue, and one of seven merges', {
  form: { side: 'fix', rating: 'critical' },
  only: ['37'],
});

/**
 * Test 37, a Critical's fix either side of the seven days every release waits, as `young.ts stage --fix critical`,
 * the harness's test 37 and then `moved` run it: the core judges the move of the fix that has waited (listed, passed
 * as `move`, merged and deployed, nobody touching it), and young.ts's `movedVerdict` both halves, the younger fix no
 * move and told in an issue of the App's that names the day the App moves to it.
 *
 * The checkout installs offline from pnpm's store, which holds electron-to-chromium 1.5.501 and caniuse-lite
 * 1.0.30001832, so the clock starts on 15 December 2026, when 1.5.502 has waited seven days and 1.0.30001833 has not.
 * Kyverno's chart repository dates every version at the day it wrote its index again, after that, so it is served as
 * recorded.
 */
import { chartsAsRecorded } from '../world/scenario.ts';
import { youngScenario } from './young.ts';

youngScenario('passes test 37: a Critical’s fix under seven days is an issue, and one of seven merges', {
  form: { side: 'fix', rating: 'critical' },
  only: ['37'],
  start: Date.parse('2026-12-15T06:00:00Z'),
  edit: (world) => chartsAsRecorded(world, 'https://kyverno.github.io/kyverno'),
});

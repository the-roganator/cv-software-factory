/**
 * Test 36, a routine update made while the lockfile holds an entry younger than seven days, as `young.ts stage
 * --exact`, test 15's run and then `locked` run it: 15's own line is the verdict, and young.ts's `lockedVerdict` says
 * whether it stood on that ground.
 *
 * The pin is the package's newest release by its version alone, a day and two hours old at least and under seven
 * days. The checkout installs offline from pnpm's store, so it can be no release the world publishes, and the store's
 * releases of the candidates are all older than seven days at the recording's time. So this run's clock starts three
 * days after caniuse-lite 1.0.30001833's release, which the store holds, while it was the newest: the recording's npm
 * at that time, as the harness's own run of 36 found it on 15 December 2026. Kyverno's chart repository dates every
 * version at the day it wrote its index again, after that, so it is served as recorded.
 */
import { chartsAsRecorded } from '../world/scenario.ts';
import { youngScenario } from './young.ts';

/** caniuse-lite 1.0.30001833's publish time, as the recording has it, and three days on. */
const START = Date.parse('2026-12-12T08:27:59.204Z') + 3 * 86_400_000;

youngScenario('passes test 36: test 15 merges beside an entry younger than the wait', {
  form: { side: 'exact' },
  only: ['15'],
  start: START,
  edit: (world) => chartsAsRecorded(world, 'https://kyverno.github.io/kyverno'),
});

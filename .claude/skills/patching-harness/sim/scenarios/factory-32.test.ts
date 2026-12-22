/**
 * Test 32, proven by the simulation alone (`held-issue.ts`): Postgres's move merged and put back by Martin, so the App
 * leaves it unmade with an issue written for its target; then an advisory makes that target no better than the pin and
 * a newer image, first seen that day, fixes it, so the scan holds the pin for that later target's content, and the
 * App must close the issue, saying so. Judged by the core (`../../core/held.ts`; TESTS.md, 32).
 */
import { runHeld } from './held-issue.ts';
import { caseScenario } from './scenario.ts';

caseScenario('passes test 32: an issue a later held target ends', '32', runHeld);

/**
 * Test 31 in the simulation, as `../../bin/stale-issue.sh` runs it: 6, 7a and 9's pull request merged with the
 * lockfile's move and Playwright's, and the first scan after it, of the images built before the merge, must put no
 * package's version on an image's pin. Judged by the core, by the script's rules (TESTS.md, 31).
 */
import { caseScenario } from './scenario.ts';
import { runStale } from './stale.ts';

caseScenario('passes test 31: no package’s version on an image’s pin after the lockfile’s move', '31', runStale);

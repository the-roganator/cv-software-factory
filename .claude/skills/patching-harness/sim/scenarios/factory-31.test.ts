/**
 * Test 31 in the simulation, as `../../bin/stale-issue.sh` runs it on the shared baseline: 6, 7a and 9's pull request
 * merged with the lockfile's move and Playwright's, and the first scan after it, of the images built before the
 * merge, must put no package's version on an image's pin. 32 needs a baseline of its own, so it is not run here
 * (`factory-32.test.ts`). Judged by the core, by the script's rules (TESTS.md, 31).
 */
import { staleScenario } from './scenario.ts';

staleScenario('passes test 31: no package’s version on an image’s pin after the lockfile’s move', { own: false });

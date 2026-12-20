/**
 * Test 32 in the simulation, as `../../bin/stale-issue.sh` runs it on 32's own baseline (`staged/factory-32/`, whose
 * scan keeps a fix on any route): the scan after the lockfile's move lists Playwright to versions no pin's line can
 * write, the worker opens an issue for it, the merge is put back and the scan's state deleted, and once the scan holds
 * the pin for a later target's content the worker must close the issue, saying so. 31 is not run on this baseline,
 * whose scan fails it by design. Judged by the core, by the script's rules (TESTS.md, 32).
 *
 * One advisory of the recorded world is taken out first. CVE-2026-137201 (semver below 7.8.6) is in the world recorded
 * on 19 December and was in none of the harness's runs of the case on 12 December: it finds semver 7.8.5 in the npm
 * Playwright's image carries as well as in our browser image's copies, so the scan gives that finding Playwright's
 * newer image as its fix, and the one move of the pin, which the browser image's kept fixes are grouped in, is to
 * that image rather than "to versions …": the watch then has no issue to open, and the case no verdict. Without it the
 * scan after the merge lists what the harness's passing runs listed, "to versions 5.7.2 and 7.5.2 and 11.0.8".
 */
import { staleScenario } from './scenario.ts';

staleScenario('passes test 32: an issue a later held target ends', { own: true, withdraw: ['CVE-2026-137201'] });

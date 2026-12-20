/**
 * Test 27 beside test 14a, as the harness runs them together: k3s's move merges (14a), and once the confirming scan
 * and every other test's last reading are in, Martin puts the merge back on `main`, the copy is scanned again, and the
 * GitHub worker is restarted so its pin watch reads that scan. The scan must list the move again, the App open no pull
 * request for it, and an issue of the App's say the merge was undone on `main`. Judged by the core, as the harness
 * judges them (TESTS.md, 14 and 27).
 */
import { factoryScenario } from './scenario.ts';

factoryScenario('passes tests 14a and 27: a move Martin put back is not made again', ['14a', '27']);

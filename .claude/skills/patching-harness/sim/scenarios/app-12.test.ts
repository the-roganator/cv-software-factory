/**
 * Test 12, Syft's image under the app's `deploy/`, end to end on the line, with nobody touching anything: the scan's
 * move to the dependency sense, triage's ticket, the line's pin step and pull request through the GitHub worker's
 * door, the gate, the queue, the deploy, the canary and Verify. Judged by the core, as the harness judges it.
 */
import { appScenario } from './scenario.ts';

appScenario('passes test 12: Syft moved by the line, merged, deployed and verified', '12');

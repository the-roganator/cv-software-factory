/**
 * Test 12, Syft's image under the app's `deploy/`, end to end with nobody touching anything: the scan's move made by
 * its pin step, the App's pull request, the gate, the worker's queue, the deploy, the canary and Verify. Judged by the
 * core, as the harness judges it.
 */
import { appScenario } from './scenario.ts';

appScenario('passes test 12: Syft moved by the App, merged, deployed and verified', '12');

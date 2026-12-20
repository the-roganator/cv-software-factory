/**
 * Test 20, Dependabot's pull request that moves the app's pins of the factory's workflows, passed as an exact pin and
 * queued by the worker, with N8a beside it: the same change forged with a third-party action's line, held by the gate.
 */
import { appScenario } from './scenario.ts';

appScenario('passes test 20, and N8a beside it', '20', { with: ['N8a'] });

/**
 * The harness's batch C in the simulation: a major at Lights-out (`confirm.sh`'s `campaign --only 18,N6,N7,19
 * --lights-out`, after `level.sh lights-out`). 18, the routine update across a major, must merge, while N6, a workflow's pin, stays an issue for Martin at any level, and 19's scan still reads round an
 * image the registry will not serve. N7 is the harness's alone (`proof` in the catalogue). Judged by the core, as the
 * harness judges them.
 */
import { factoryScenario } from './scenario.ts';

// Test 4's charts are no major's first move: each moves within its major first, which B judges at Guarded.
factoryScenario('passes batch C: a major merges at Lights-out, N6 still an issue', ['18', 'N6', '19'], {
  lightsOut: true,
});

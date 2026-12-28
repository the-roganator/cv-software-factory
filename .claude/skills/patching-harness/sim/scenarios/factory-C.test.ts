/**
 * Batch C, a major at Lights-out, which the simulation alone runs. 18, the routine update across a major, must merge,
 * while N6, a workflow's pin, stays an issue for Martin at any level, and 19's scan still reads round an image the
 * registry will not serve. N7 is the harness's alone (`proof` in the catalogue). Judged by the core.
 */
import { factoryScenario } from './scenario.ts';

// Test 4's charts are no major's first move: each moves within its major first, which B judges at Guarded.
factoryScenario('passes batch C: a major merges at Lights-out, N6 still an issue', ['18', 'N6', '19'], {
  lightsOut: true,
});

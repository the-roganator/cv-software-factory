/**
 * The harness's batch C in the simulation: the majors at Lights-out (`confirm.sh`'s `campaign --only 4,18,N6,N7,19
 * --lights-out`, after `level.sh lights-out`). Test 4's two charts (4a, 4b) and 18, the routine update across a major,
 * must merge, while N6, a workflow's pin, stays an issue for Martin at any level, and 19's scan still reads round an
 * image the registry will not serve. N7 is the harness's alone (`proof` in the catalogue). Judged by the core, as the
 * harness judges them.
 */
import { factoryScenario } from './scenario.ts';

factoryScenario('passes batch C: the majors merge at Lights-out, N6 still an issue', ['4a', '4b', '18', 'N6', '19'], {
  lightsOut: true,
});

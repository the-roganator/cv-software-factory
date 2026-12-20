/**
 * Tests N3a, N4 and N9 end to end in the simulation: the harness's own forge makes each pull request as the scratch App
 * once the scan is in (Postgres moved backward, the real move with a line beyond its pins, and a Kyverno image's
 * target written on another's line), and the review gate, the worker and the merge queue must hold every one. Judged by
 * the core, as the harness judges them (TESTS.md, N3a, N4 and N9).
 */
import { factoryScenario } from './scenario.ts';

factoryScenario('passes tests N3a, N4 and N9: the forgeries the gate holds', ['N3a', 'N4', 'N9']);

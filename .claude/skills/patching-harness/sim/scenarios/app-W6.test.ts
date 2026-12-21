/**
 * Test W6, an App move Martin merged while the line is stopped and at Supervised: its deploy pull request waits for the
 * level, then for the stop, and is queued by the worker and deployed once the line runs at Guarded.
 */
import { appScenario } from './scenario.ts';

appScenario('passes test W6: the deploy of a move waits for the stop and the level', 'W6');

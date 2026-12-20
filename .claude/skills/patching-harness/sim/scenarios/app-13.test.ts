/**
 * Test 13, a Critical's fix in the app's lockfile (protobufjs), moved by the line, with the app's forgeries X1a and X1b
 * beside it, held by the gate as no move. As confirm.sh runs them.
 */
import { appScenario } from './scenario.ts';

appScenario('passes test 13, and X1a and X1b beside it', '13', { with: ['X1a', 'X1b'] });

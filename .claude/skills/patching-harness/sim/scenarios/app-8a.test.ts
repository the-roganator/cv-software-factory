/**
 * Test 8a, `@grpc/grpc-js` in the app's lockfile, moved by the line, with 24 beside it: the devcontainer's base, a move
 * nobody can make, an issue of the worker's in the app's repository from the same scan. As confirm.sh runs them.
 */
import { appScenario } from './scenario.ts';

appScenario('passes test 8a, and 24 beside it', '8a', { with: ['24'] });

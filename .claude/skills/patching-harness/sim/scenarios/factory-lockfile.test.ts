/**
 * Tests 6, 7a and 9 end to end in the simulation: Playwright's image and its library, a lockfile package in our image,
 * and one at two versions, whose moves the pin step makes with the real pnpm against the world's npm, on one pull
 * request of the App's. Judged by the core, as the harness judges them (TESTS.md, 6, 7a and 9).
 */
import { factoryScenario } from './scenario.ts';

factoryScenario('passes tests 6, 7a and 9: the lockfile’s pull request', ['6', '7a', '9']);

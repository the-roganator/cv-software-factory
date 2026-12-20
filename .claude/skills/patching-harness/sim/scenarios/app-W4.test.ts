/** Test W4, semver at two versions under one advisory in the app's lockfile, one pull request of the line's for both. */
import { appScenario } from './scenario.ts';

appScenario('passes test W4: one pull request moves both copies', 'W4');

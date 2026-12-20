/**
 * The factory tests `SIM_ONLY` names (comma-separated ids, each one the simulation proves, test 4 for its two pins), as
 * one campaign, judged by the core as the harness judges them: a run of a few tests that have no scenario file of their
 * own, as `mutants.ts` runs a mutant's. With no `SIM_ONLY`, as in `make sim`, it is skipped: every test it could name
 * runs elsewhere.
 */
import { it } from 'vitest';
import { testIds } from '../../core/catalogue.ts';
import { factoryScenario } from './scenario.ts';

const only = testIds(process.env.SIM_ONLY ?? '');

if (only.length) factoryScenario(`passes tests ${only.join(', ')}`, only);
else it.skip('passes the tests SIM_ONLY names', () => {});

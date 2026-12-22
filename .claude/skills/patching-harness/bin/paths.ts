/**
 * Where the harness's files are. The skill's own (TESTS.md, baseline.env, app.env, staged/) are tracked beside this
 * folder; everything a run makes or keeps is in the state folder, never in the tracked tree: the main checkout's
 * git-ignored `scratch/patching-harness/`, found from any worktree, or `PATCHING_HARNESS_STATE`. copies.sh finds it the
 * same way.
 */
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';

export const BIN = import.meta.dirname;
export const SKILL = dirname(BIN);

/** The main checkout, whichever worktree this runs from: its history is every worktree's. */
export const MAIN_CHECKOUT = dirname(
  execFileSync('git', ['-C', BIN, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8',
  }).trim(),
);

export const STATE = process.env.PATCHING_HARNESS_STATE || join(MAIN_CHECKOUT, 'scratch/patching-harness');
/** The runs: each one's log, state, scans and workers' logs. */
export const RUNS = join(STATE, 'runs');
/** The two baselines' clones, as copies.sh builds them. */
export const WORK = join(STATE, 'work');

/** What tells the forge which factory tree's pin step to load: the simulation's code under test (`sim/baseline.ts`). */
export const PIN_STEP_TREE = 'PATCHING_HARNESS_PIN_STEP_TREE';
/**
 * The factory tree whose pin step (`apps/runner/src/pins.ts`, `apps/factory/src/patching/move-of.ts`) X1's forge makes
 * the move with: the one `PIN_STEP_TREE` names, as the simulation names its product's checkout, or the baseline's clone
 * the copy runs, as on the harness's copies.
 */
export const pinStepTree = (env: NodeJS.ProcessEnv = process.env): string =>
  env[PIN_STEP_TREE] || join(WORK, 'factory');

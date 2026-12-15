/**
 * The scan's state key and the job's token for GitHub's API, each read once and taken out of the environment before
 * anything else runs: this module imports nothing, and a script that takes them (scripts/moves.ts, scripts/pins.ts)
 * imports it before anything else, so it is the first module Node evaluates, and nothing those scripts import or start
 * (git, mise, pnpm) ever finds either in the environment. The scripts hand each to the one reader that needs it: the
 * key to the state's, the token to their own requests of GitHub's API.
 */

/** The secret's name, state.ts's `STATE_KEY`, written out where nothing is imported: a test holds the two the same. */
export const SCAN_KEY_NAME = 'SCAN_STATE_KEY';

/** The key as the environment held it, or undefined where it held none. */
export const SCAN_KEY: string | undefined = process.env[SCAN_KEY_NAME];
delete process.env[SCAN_KEY_NAME];

/** The token's name, as the workflows and the `gh` command line give it. */
export const SCAN_TOKEN_NAME = 'GH_TOKEN';

/** The token as the environment held it, or undefined where it held none. */
export const SCAN_TOKEN: string | undefined = process.env[SCAN_TOKEN_NAME];
delete process.env[SCAN_TOKEN_NAME];

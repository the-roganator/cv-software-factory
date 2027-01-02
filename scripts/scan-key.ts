/**
 * The scan's state key and the job's token for GitHub's API, each read once and taken out of the environment before
 * anything else runs: this module imports nothing, and a script that takes them (scripts/moves.ts, scripts/pins.ts)
 * imports it before anything else, so it is the first module Node evaluates, and nothing those scripts start inherits
 * either. That alone hides neither from a process of the same user, which can read what this one was started with: what
 * keeps the key from git, pnpm and mise is that they run as another (scripts/sandbox.ts).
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

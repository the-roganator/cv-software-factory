/**
 * The simulation's GitHub, as the other parts use it: the fake itself, the Apps and accounts it knows, and the
 * records a scenario reads. `github.ts` says what it is; the rest are its parts.
 */

export type { Files as DependabotFiles } from './dependabot.ts';
export {
  ARTIFACT_HOST,
  FakeGitHub,
  type FakeGitHubOptions,
  MERGE_QUEUE_BOT,
  REVIEW_APP,
  SCRATCH_APP,
} from './github.ts';
export { EXCEPTIONS, inventory } from './inventory.ts';
export type * from './state.ts';
export {
  type Account,
  type AppRecord,
  DEPENDABOT_APP,
  DEPENDABOT_BOT,
  GITHUB_ACTIONS_APP,
  GITHUB_ACTIONS_BOT,
  MARTIN,
  WEB_FLOW,
} from './tokens.ts';

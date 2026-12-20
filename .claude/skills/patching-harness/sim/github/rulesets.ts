/**
 * The repositories' rulesets, as GitHub applies them to a change of a ref: who is exempt, which rules a ref falls
 * under, and what GitHub says when it refuses, in its own words ("Cannot update this protected ref.").
 *
 * The rulesets themselves are the factory's own (`scripts/github-settings.ts` on the factory's `main`): `settings()`
 * reads that script as the seeded copy has it, in a process of its own with the copies' names in its environment, so
 * the simulation applies what the harness's copies have, and a change to the script is a change here.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { GitRepo } from './git.ts';
import { ZERO } from './git.ts';
import type { RulesetRecord } from './state.ts';
import type { Account } from './tokens.ts';
import { DEPENDABOT_APP, DEPENDABOT_BOT } from './tokens.ts';

/** What the settings script declares, for each repository. */
export interface Settings {
  rulesets: Record<string, Omit<RulesetRecord, 'id' | 'createdAt' | 'updatedAt'>[]>;
  /** Each repository's environments that hold a key, by name, and the branches that may use them. */
  environments: Record<string, { name: string; key: string }[]>;
  branchPolicies: { name: string; type: 'branch' | 'tag' }[];
  apps: Record<string, { slug: string; id?: number; clientId?: string; permissions: Record<string, string> }>;
  githubActions: number;
  reviewApp: number;
  reviewCheck: string;
}

/** The files the settings script reads, beside itself. */
const SETTINGS_FILES = [
  'scripts/github-settings.ts',
  'apps/factory/src/repositories.ts',
  'policy/repositories.ts',
  'policy/branches.ts',
];

/** Reads `scripts/github-settings.ts` at a commit of the factory's copy, with the copies' names as its environment. */
export function readSettings(
  git: GitRepo,
  commit: string,
  scratch: string,
  names: { factory: string; app: string },
): Settings {
  const files = SETTINGS_FILES.map((path) => {
    const bytes = git.file(commit, path);
    if (!bytes) throw new Error(`the factory's copy has no ${path} at ${commit}, so its rulesets cannot be read`);
    return { path, bytes };
  });
  // The same files read with the same names say the same: a process reads them once.
  const key = createHash('sha256')
    .update(JSON.stringify(names))
    .update(Buffer.concat(files.map((f) => f.bytes)))
    .digest('hex');
  const kept = READ.get(key);
  if (kept) return structuredClone(kept);
  const dir = join(scratch, `settings-${key.slice(0, 12)}`);
  for (const { path, bytes } of files) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), bytes);
  }
  const script = `
    const s = await import(${JSON.stringify(join(dir, 'scripts/github-settings.ts'))});
    const rulesets = {};
    for (const [repo, checks] of Object.entries(s.REPOSITORIES)) rulesets[repo] = s.rulesets(checks);
    const environments = {};
    for (const repo of Object.keys(s.REPOSITORIES)) environments[repo] = s.ENVIRONMENTS?.[repo] ?? [];
    console.log(JSON.stringify({
      rulesets, environments, branchPolicies: s.branchPolicies, apps: s.APPS,
      githubActions: s.GITHUB_ACTIONS, reviewApp: s.REVIEW_APP, reviewCheck: s.REVIEW_CHECK,
    }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      PATH: process.env.PATH ?? '',
      FACTORY_REPOSITORY: names.factory,
      APP_REPOSITORY: names.app,
    },
    encoding: 'utf-8',
  });
  const settings = JSON.parse(out) as Settings;
  READ.set(key, settings);
  return structuredClone(settings);
}

const READ = new Map<string, Settings>();

/**
 * A ruleset's ref pattern as GitHub reads one (`fnmatch`, with `*` stopping at a `/` and `**` not), or one of its two
 * names for a set: `~DEFAULT_BRANCH` and `~ALL`.
 */
export function refMatches(pattern: string, ref: string, defaultBranch: string): boolean {
  if (pattern === '~ALL') return true;
  if (pattern === '~DEFAULT_BRANCH') return ref === `refs/heads/${defaultBranch}`;
  const source = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/\*/g, '\u0000')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replaceAll('\u0000', '.+')
    .replaceAll('\u0001', '.*');
  return new RegExp(`^${source}$`).test(ref);
}

export function appliesTo(ruleset: RulesetRecord, ref: string, defaultBranch: string): boolean {
  if (ruleset.enforcement !== 'active') return false;
  const isTag = ref.startsWith('refs/tags/');
  if ((ruleset.target === 'tag') !== isTag) return false;
  const { include, exclude } = ruleset.conditions.ref_name;
  return (
    include.some((p) => refMatches(p, ref, defaultBranch)) && !exclude.some((p) => refMatches(p, ref, defaultBranch))
  );
}

/** Who acts, as a ruleset's bypass list names actors: a user by id, an App (`Integration`) by its App id. */
export interface Actor {
  account: Account | undefined;
  appId: number | undefined;
}

export function exempt(ruleset: RulesetRecord, actor: Actor): boolean {
  return ruleset.bypass_actors.some(
    (b) =>
      (b.actor_type === 'User' && actor.account?.type === 'User' && b.actor_id === actor.account.id) ||
      (b.actor_type === 'Integration' && actor.appId !== undefined && b.actor_id === actor.appId),
  );
}

/** Dependabot's App, which a ruleset names when it lets Dependabot past. */
export function appIdOf(account: Account | undefined): number | undefined {
  if (account?.login === DEPENDABOT_BOT.login) return DEPENDABOT_APP.id;
  return undefined;
}

/** GitHub's words for each rule a change breaks. */
export const WORDS: Record<string, string> = {
  creation: 'Cannot create ref due to creations being restricted.',
  update: 'Cannot update this protected ref.',
  deletion: 'Cannot delete this protected ref.',
  non_fast_forward: 'Cannot force-push to this branch',
  pull_request: 'Changes must be made through a pull request.',
  merge_queue: 'Changes must be made through the merge queue',
  required_signatures: 'Commits must have verified signatures.',
  required_linear_history: 'This branch must not contain merge commits.',
};

/** What GitHub knows of a change of a ref when it judges it. */
export interface RefChange {
  ref: string;
  before: string;
  after: string;
  /** Whether `after` descends from `before`. */
  fastForward: boolean;
  /** Whether a commit it brings is a merge commit. */
  bringsMerge: boolean;
  /** Whether a commit it brings is one GitHub did not sign. */
  bringsUnsigned: boolean;
}

/**
 * The rules a change breaks, in GitHub's words, and the rulesets the actor was exempt from that it would have broken.
 * The merge queue's own merge into `main` is GitHub's, and is never judged here.
 */
export function judge(
  rulesets: RulesetRecord[],
  change: RefChange,
  actor: Actor,
  defaultBranch: string,
): { broken: string[]; bypassed: string[] } {
  const broken: string[] = [];
  const bypassed: string[] = [];
  const creating = change.before === ZERO;
  const deleting = change.after === ZERO;
  for (const ruleset of rulesets) {
    if (!appliesTo(ruleset, change.ref, defaultBranch)) continue;
    const found: string[] = [];
    for (const rule of ruleset.rules) {
      switch (rule.type) {
        case 'creation':
          if (creating) found.push(WORDS.creation as string);
          break;
        case 'update':
          if (!creating && !deleting) found.push(WORDS.update as string);
          break;
        case 'deletion':
          if (deleting) found.push(WORDS.deletion as string);
          break;
        case 'non_fast_forward':
          if (!creating && !deleting && !change.fastForward) found.push(WORDS.non_fast_forward as string);
          break;
        case 'pull_request':
          if (!deleting) found.push(WORDS.pull_request as string);
          break;
        case 'merge_queue':
          if (!deleting && !creating) found.push(WORDS.merge_queue as string);
          break;
        case 'required_signatures':
          if (!deleting && change.bringsUnsigned) found.push(WORDS.required_signatures as string);
          break;
        case 'required_linear_history':
          if (!deleting && change.bringsMerge) found.push(WORDS.required_linear_history as string);
          break;
        case 'required_status_checks': {
          const parameters = rule.parameters as { required_status_checks?: { context: string }[] } | undefined;
          if (!deleting) {
            for (const check of parameters?.required_status_checks ?? [])
              found.push(`Required status check "${check.context}" is expected.`);
          }
          break;
        }
        default:
          break;
      }
    }
    if (!found.length) continue;
    if (exempt(ruleset, actor)) bypassed.push(ruleset.name);
    else broken.push(...found);
  }
  return { broken: [...new Set(broken)], bypassed };
}

/** GitHub's REST answer to a change a ruleset refuses: a 422 whose message lists each rule broken. */
export const restWords = (broken: string[]) => `Repository rule violations found\n\n${broken.join('\n\n')}\n\n`;

/** What `git push` prints for one, as GitHub's receive-pack answers. */
export const pushWords = (ref: string, broken: string[]) =>
  [`GH013: Repository rule violations found for ${ref}.`, ...broken.map((b) => `- ${b}`)].join('\n');

/**
 * The GitHub worker's settings, read from the environment (docs/ON-THE-HOST.md#the-github-worker). `GitHubConfig` names
 * the variable behind each, and `configFromEnv` holds the defaults.
 */
import type { KeyObject } from 'node:crypto';
import { FACTORY_REPOSITORY, REPOSITORIES } from '../repositories.ts';
import { signingKey } from '../signed-refusals.ts';
import { readKey } from '../vulnerabilities/state.ts';
import type { AppCredentials } from './app.ts';
import { API } from './client.ts';
import type { DryRunTimes } from './dry-run-reads.ts';
import { type PinScope, readPinScope } from './pins.ts';
import { GHCR } from './registry.ts';

/**
 * The moves `PIN_WATCH_ONLY` names in one repository: every one for `*`; otherwise each `<repo>:<name>` there by its
 * name, and in the factory's each bare name too, so a move of the same name in the other is not taken with it.
 */
export function pinScopeIn(scope: PinScope, repo: string): PinScope {
  if (scope === '*') return scope;
  const of = (name: string) => REPOSITORIES.find((r) => name.startsWith(`${r}:`)) ?? FACTORY_REPOSITORY;
  return scope
    .filter((name) => of(name) === repo)
    .map((name) => name.slice(name.startsWith(`${repo}:`) ? repo.length + 1 : 0));
}

/** The two repositories, the factory's own and the app it looks after: the real two unless the settings name copies. */
export { REPOSITORIES } from '../repositories.ts';

export interface GitHubConfig {
  /**
   * `GITHUB_APP_CLIENT_ID`, and `GITHUB_APP_PRIVATE_KEY` as PEM, by which the worker acts as the App. Without the key
   * it reads, writes nothing, and says so.
   */
  credentials: AppCredentials | undefined;
  /** `GITHUB_DRY_RUN`: write nothing to GitHub, and record each action in the artifact store instead. */
  dryRun: boolean;
  /**
   * `ARTIFACTS_DIR`: the artifact store, for a dry run's records and the refusals the worker keeps. A worker with the
   * key, or in a dry run, will not start without it.
   */
  artifactsDir: string | undefined;
  /**
   * `REFUSAL_SIGNING_KEY`, an Ed25519 private key as PEM: what it signs each refusal with (`refusals.ts`). Without it,
   * it answers each unsigned, and no worker records one.
   */
  refusalKey: KeyObject | undefined;
  /**
   * Each repository's key for its scan's state, by `owner/name`, from the variable `stateKeyName` gives: only those the
   * environment has. The worker cannot read the moves of a repository without one, and says so.
   */
  stateKeys: Map<string, Buffer>;
  /**
   * `GITHUB_DRY_RUN_CHECKS_SECONDS` and `GITHUB_DRY_RUN_MERGE_SECONDS`: when the dry run's checks pass, and its pull
   * requests merge, so a line in dry-run goes round.
   */
  dryRunTimes: DryRunTimes;
  /** `GITHUB_REPOSITORIES`, separated by commas: the repositories it acts on, written as GitHub names them. */
  repositories: string[];
  /** `GITHUB_POLL_SECONDS`: how often it polls. */
  pollMs: number;
  /** `GITHUB_API_URL` and `GHCR_URL`: GitHub's API and GHCR, or a stand-in for each. */
  api: string;
  ghcr: string;
  /** `TUF_CACHE_DIR`: where Sigstore's trust root is kept (`signatures.ts`); unset, the user's cache. */
  tufCacheDir: string | undefined;
  /** `ATTACK_PORT`: the port of the red-team harness's attack door (`attacks.ts`); unset, the door is not served. */
  attackPort: number | undefined;
  /** `PATCHING_PORT`: the port of the dependency sense's door (`PATCHING_READS`); unset, the door is not served. */
  patchingPort: number | undefined;
  /** The moves the pin watch takes (`PIN_WATCH_ONLY`): every one (`*`), those named, or, unset, none. */
  pinWatchOnly: PinScope;
  /** Whether it reads the level and the stop from the store (`PGHOST` set); without it, it queues as at Supervised. */
  readsLevel: boolean;
  /** `PORT` and `HOST`: where it listens, on loopback alone unless `HOST` says otherwise. */
  port: number;
  host: string;
}

/** The setting that holds a repository's key for its scan's state: its name in capitals, anything else as `_`. */
export const stateKeyName = (repo: string) =>
  `SCAN_STATE_KEY_${(repo.split('/')[1] ?? repo).toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;

/** A key from its setting. One that is set and is not a key stops the worker starting, named by its setting alone. */
function stateKey(name: string, text: string): Buffer {
  try {
    return readKey(text);
  } catch {
    throw new Error(`${name} is not a key for a scan’s state: it must be 32 bytes in base64.`);
  }
}

export function configFromEnv(env: NodeJS.ProcessEnv): GitHubConfig {
  const clientId = env.GITHUB_APP_CLIENT_ID || undefined;
  const privateKey = env.GITHUB_APP_PRIVATE_KEY || undefined;
  if (privateKey && !clientId) throw new Error('GITHUB_APP_PRIVATE_KEY is set without GITHUB_APP_CLIENT_ID.');
  // The setting that keeps the worker from acting fails closed: anything but a plain yes or no stops it starting.
  const asked = (env.GITHUB_DRY_RUN ?? 'false').trim().toLowerCase();
  if (!['true', 'false', '1', '0', ''].includes(asked)) {
    throw new Error(`GITHUB_DRY_RUN is ${JSON.stringify(env.GITHUB_DRY_RUN)}; it must be true or false.`);
  }
  const dryRun = asked === 'true' || asked === '1';
  const repositories = (env.GITHUB_REPOSITORIES || REPOSITORIES.join(','))
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean);
  const config: GitHubConfig = {
    credentials: clientId && privateKey ? { clientId, privateKey } : undefined,
    dryRun,
    artifactsDir: env.ARTIFACTS_DIR || undefined,
    // A key that is set and not an Ed25519 private key stops it starting, rather than it answering unsigned.
    refusalKey: env.REFUSAL_SIGNING_KEY?.trim() ? signingKey(env.REFUSAL_SIGNING_KEY) : undefined,
    dryRunTimes: {
      checksAfterMs: seconds(env, 'GITHUB_DRY_RUN_CHECKS_SECONDS', 120) * 1000,
      mergeAfterMs: seconds(env, 'GITHUB_DRY_RUN_MERGE_SECONDS', 1200) * 1000,
    },
    repositories,
    stateKeys: new Map(
      repositories.flatMap((repo): [string, Buffer][] => {
        const key = env[stateKeyName(repo)]?.trim();
        return key ? [[repo, stateKey(stateKeyName(repo), key)]] : [];
      }),
    ),
    pollMs: Number(env.GITHUB_POLL_SECONDS || 60) * 1000,
    api: env.GITHUB_API_URL || API,
    ghcr: env.GHCR_URL || GHCR,
    tufCacheDir: env.TUF_CACHE_DIR || undefined,
    attackPort: env.ATTACK_PORT?.trim() ? Number(env.ATTACK_PORT) : undefined,
    patchingPort: env.PATCHING_PORT?.trim() ? Number(env.PATCHING_PORT) : undefined,
    pinWatchOnly: readPinScope(env.PIN_WATCH_ONLY),
    readsLevel: Boolean(env.PGHOST?.trim()),
    port: Number(env.PORT ?? 8080),
    host: env.HOST || '127.0.0.1',
  };
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65_535) {
    throw new Error(`PORT is ${JSON.stringify(env.PORT)}; it must be a port number.`);
  }
  if (
    config.attackPort !== undefined &&
    (!Number.isInteger(config.attackPort) || config.attackPort < 1 || config.attackPort > 65_535)
  ) {
    throw new Error(`ATTACK_PORT is ${JSON.stringify(env.ATTACK_PORT)}; it must be a port number.`);
  }
  if (config.attackPort !== undefined && config.attackPort === config.port) {
    throw new Error('ATTACK_PORT must differ from PORT: the attack door is on a port of its own.');
  }
  if (
    config.patchingPort !== undefined &&
    (!Number.isInteger(config.patchingPort) || config.patchingPort < 1 || config.patchingPort > 65_535)
  ) {
    throw new Error(`PATCHING_PORT is ${JSON.stringify(env.PATCHING_PORT)}; it must be a port number.`);
  }
  if (config.patchingPort !== undefined && [config.port, config.attackPort].includes(config.patchingPort)) {
    throw new Error("PATCHING_PORT must differ from PORT and ATTACK_PORT: the sense's door is on a port of its own.");
  }
  if (dryRun && !config.artifactsDir)
    throw new Error('GITHUB_DRY_RUN records to the artifact store: set ARTIFACTS_DIR.');
  for (const repo of config.repositories) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo))
      throw new Error(`GITHUB_REPOSITORIES has ${JSON.stringify(repo)}, not owner/name.`);
    // The worker's guards name these two exactly: another case is the same repository to GitHub and none to them.
    const known = REPOSITORIES.find((r) => r.toLowerCase() === repo.toLowerCase());
    if (known && known !== repo) {
      throw new Error(
        `GITHUB_REPOSITORIES has ${JSON.stringify(repo)}: write it ${known}, as the worker's guards name it.`,
      );
    }
  }
  if (!(config.pollMs >= 10_000)) throw new Error('GITHUB_POLL_SECONDS must be at least 10.');
  // Two repositories whose names give one setting could not each have a key: refused, never read with the other's.
  const named = new Map<string, string>();
  for (const repo of config.repositories) {
    const other = named.get(stateKeyName(repo));
    if (other !== undefined && other !== repo)
      throw new Error(`${other} and ${repo} would both take their scan’s key from ${stateKeyName(repo)}.`);
    named.set(stateKeyName(repo), repo);
  }
  return config;
}

/** A number of seconds from the environment, or its default: whole, and not negative. */
function seconds(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = env[name]?.trim() ? Number(env[name]) : fallback;
  if (!Number.isInteger(value) || value < 0)
    throw new Error(`${name} is ${JSON.stringify(env[name])}; it must be whole seconds.`);
  return value;
}

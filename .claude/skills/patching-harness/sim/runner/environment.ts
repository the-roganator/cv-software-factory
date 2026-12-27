/**
 * The environment of every process the runner starts (README.md, "The rule it keeps"). It is built from nothing, never
 * from the Mac's own: a handful of harmless names (the locale, the terminal, the user) are taken across, and everything
 * else is the run's. So no token of Martin's or the App's reaches a step unless the workflow passes it, as GitHub's own
 * runner holds none.
 *
 * - `PATH`: the fakes' tools first (the world's shims, then the runner's own), then what a step added (`GITHUB_PATH`),
 *   then the Mac's mise tools, then the run's own `bin` with the Mac's `mise` alone linked into it, then the system's.
 *   Nothing a step adds goes before a fake.
 * - The network: every Node process loads the preload, which sends `fetch` to the gateway; any other client is pointed
 *   at a proxy that refuses whatever is not 127.0.0.1, and git may use `file` alone, with `https://github.com/` read
 *   from the simulation's bare repositories.
 * - mise reads the Mac's installed tools, trusts the run's checkouts, and downloads nothing.
 * - `HOME` and `TMPDIR` are the run's, and git reads no configuration of the Mac's.
 *
 * Whatever a workflow sets goes on top, but for the fences above, which it cannot move: the preload stays in
 * `NODE_OPTIONS`, and the proxies, git's protocols and the simulation's own names are this module's.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPILE_CACHE, ENV } from '../ports.ts';

export interface ProcessEnvironmentOptions {
  /** The run's folder. */
  root: string;
  /** The process's `HOME`, a folder of the run's. */
  home: string;
  /** First on `PATH`: the world's shims, then the runner's own. */
  shimDirs: string[];
  /** The Mac's mise tools' bin folders. */
  toolPaths: string[];
  /** `GITHUB_PATH`'s additions: after the shims, before the tools. */
  extraPath?: string[];
  /** The gateway's base URL. */
  gateway: string;
  /** The run's token, which the gateway asks of every request. */
  token: string;
  /** The refusing proxy's URL. */
  proxy: string;
  /** The virtual time less the real time as the process starts. */
  clockOffsetMs: number;
  /** The preload's absolute path. */
  preload: string;
  /** The folder holding `owner/name.git`. */
  gitRoot: string;
  /** The process's `TMPDIR`. */
  tmp: string;
  /** The Mac's `mise` binary; `findMise()`'s when not given. */
  miseBin?: string;
}

/**
 * A name that holds a secret: a token, a key, a secret or a password. One of these reaches a process only when the
 * workflow passes it.
 */
export const SECRET_NAME = /(_TOKEN|_KEY|_SECRET|PASSWORD)$|^(GH|GITHUB|NPM)_TOKEN$/i;

/** The only names taken across from the Mac's environment: none holds anything of Martin's but his locale. */
const INHERITED = ['LANG', 'LC_ALL', 'TERM', 'USER', 'LOGNAME', 'SHELL'];

/** The system's own folders, last on `PATH`. */
const SYSTEM_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];

/** Where the Mac's mise is looked for, in order, before `PATH`'s folders: never a shims folder. */
export function findMise(): string {
  const candidates = [
    process.env.MISE_INSTALL_PATH,
    join(homedir(), '.local', 'bin', 'mise'),
    '/opt/homebrew/bin/mise',
    '/usr/local/bin/mise',
    ...(process.env.PATH ?? '')
      .split(delimiter)
      .filter((folder) => folder && !folder.split('/').includes('shims'))
      .map((folder) => join(folder, 'mise')),
  ].filter((candidate): candidate is string => Boolean(candidate));
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error(`No mise binary found; looked in ${candidates.join(', ')}.`);
  return found;
}

/** The Mac's mise data folder, where its tools are installed. */
export function miseDataDir(): string {
  if (process.env.MISE_DATA_DIR) return process.env.MISE_DATA_DIR;
  const data = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(data, 'mise');
}

/**
 * The folders of the Mac's mise tools at the versions a checkout pins. One the Mac lacks is left out, or throws when it
 * is `needed`; so does a checkout that pins none, such as a clone made with no files.
 */
export function macTools(checkout: string, needed: string[] = []): string[] {
  if (!existsSync(join(checkout, 'mise.toml')))
    throw new Error(`${checkout} has no mise.toml, so it pins no tools: take them from a checkout that has its files.`);
  const out = execFileSync(findMise(), ['bin-paths'], {
    cwd: checkout,
    encoding: 'utf8',
    env: {
      HOME: process.env.HOME ?? '',
      PATH: '/usr/bin:/bin',
      MISE_DATA_DIR: miseDataDir(),
      MISE_TRUSTED_CONFIG_PATHS: checkout,
      // A checkout in the state folder is inside the real one, whose own mise.toml is not to be read with it.
      MISE_CEILING_PATHS: dirname(checkout),
      MISE_OFFLINE: '1',
      MISE_YES: '1',
    },
  });
  const folders = out.split('\n').filter(Boolean);
  const missing = needed.filter((tool) => !folders.some((folder) => existsSync(join(folder, tool))));
  if (missing.length > 0)
    throw new Error(`This Mac has no ${missing.join(', ')} at the version ${checkout} pins: run mise install there.`);
  return folders;
}

/** A path quoted for `NODE_OPTIONS`, which splits on spaces and reads double quotes. */
function quoted(path: string): string {
  return /[\s"\\]/.test(path) ? `"${path.replace(/(["\\])/g, '\\$1')}"` : path;
}

/** The run's `bin`, holding the Mac's `mise` alone: the folder it lives in may hold much else, the real `gh` among it. */
function runBin(root: string, miseBin: string): string {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  const link = join(bin, 'mise');
  if (existsSync(link)) unlinkSync(link);
  symlinkSync(miseBin, link);
  return bin;
}

/**
 * The whole environment of a process the runner starts: built from scratch, the job's (or step's) own on top, the
 * fences last, and every secret the job did not pass taken out.
 */
export function processEnvironment(
  options: ProcessEnvironmentOptions,
  job: Record<string, string> = {},
): Record<string, string> {
  mkdirSync(options.home, { recursive: true });
  mkdirSync(options.tmp, { recursive: true });
  const gitConfig = join(options.home, '.gitconfig');
  if (!existsSync(gitConfig)) writeFileSync(gitConfig, '');
  const bin = runBin(options.root, options.miseBin ?? findMise());

  const environment: Record<string, string> = {};
  for (const name of INHERITED) {
    const value = process.env[name];
    if (value !== undefined) environment[name] = value;
  }
  Object.assign(environment, {
    HOME: options.home,
    TMPDIR: options.tmp,
    CI: 'true',
    GITHUB_ACTIONS: 'true',
    // GitHub's for ubuntu-24.04, which every workflow here names. The steps run on macOS, but nothing in the
    // repository reads this name, so it says what the workflow asked for.
    RUNNER_OS: 'Linux',
    MISE_DATA_DIR: miseDataDir(),
    MISE_CACHE_DIR: join(options.root, 'mise', 'cache'),
    MISE_STATE_DIR: join(options.root, 'mise', 'state'),
    MISE_TRUSTED_CONFIG_PATHS: options.root,
    MISE_OFFLINE: '1',
    MISE_YES: '1',
  });
  Object.assign(environment, job);

  const fences: Record<string, string> = {
    PATH: [
      ...options.shimDirs,
      ...(options.extraPath ?? []),
      ...options.toolPaths,
      bin,
      ...SYSTEM_PATH.filter((folder) => !options.toolPaths.includes(folder)),
    ].join(delimiter),
    NODE_OPTIONS: [`--import ${quoted(options.preload)}`, job.NODE_OPTIONS].filter(Boolean).join(' '),
    NODE_USE_ENV_PROXY: '1',
    [ENV.gateway]: options.gateway,
    [ENV.token]: options.token,
    [ENV.clockOffset]: String(Math.round(options.clockOffsetMs)),
    [ENV.compileCache]: COMPILE_CACHE,
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.file://${options.gitRoot.replace(/\/+$/, '')}/.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/',
  };
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    fences[name] = options.proxy;
  }
  fences.NO_PROXY = '127.0.0.1,localhost';
  fences.no_proxy = fences.NO_PROXY;
  Object.assign(environment, fences);

  for (const name of Object.keys(environment)) {
    if (SECRET_NAME.test(name) && !(name in job) && name !== ENV.token) delete environment[name];
  }
  return environment;
}

/** The runner's own shims (`date`, `sudo`), after the world's on `PATH`. */
export const SHIMS = fileURLToPath(new URL('./shims', import.meta.url));

/** The preload every Node process the runner starts loads first. */
export const PRELOAD = fileURLToPath(new URL('./preload.ts', import.meta.url));

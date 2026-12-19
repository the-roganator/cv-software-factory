/**
 * The fake GitHub's tests' world: a clock a test moves, two small repositories made on the spot and seeded as the
 * scratch copies, with the factory's real settings script (this checkout's), and a `fetch` that reaches the fake as a
 * process would reach GitHub. Nothing here reads the harness's baselines, so the tests run anywhere `make check` does.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { SimClock } from '../ports.ts';
import { FakeGitHub, type FakeGitHubOptions } from './github.ts';

/** This checkout's root, where the settings script and the policy it reads are. */
export const CHECKOUT = resolve(import.meta.dirname, '../../../../..');

export const FACTORY = 'the-roganator/cv-software-factory-scratch';
export const APP = 'the-roganator/cv-worlds-worst-website-scratch';

export class ManualClock implements SimClock {
  #now: number;
  constructor(start = Date.parse('2026-12-01T09:00:00Z')) {
    this.#now = start;
  }
  now(): number {
    return this.#now;
  }
  advance(ms: number): void {
    this.#now += ms;
  }
}

const SETTINGS = [
  'scripts/github-settings.ts',
  'apps/factory/src/repositories.ts',
  'policy/repositories.ts',
  'policy/branches.ts',
];

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Martin Rogan',
  GIT_AUTHOR_EMAIL: 'martin@example.com',
  GIT_COMMITTER_NAME: 'Martin Rogan',
  GIT_COMMITTER_EMAIL: 'martin@example.com',
  GIT_AUTHOR_DATE: '@1764579600 +0000',
  GIT_COMMITTER_DATE: '@1764579600 +0000',
};

/**
 * A clone with one commit of the files given, from which a repository is seeded: made once in a process for the same
 * files, as a seed only reads it.
 */
export function source(files: Record<string, string>): string {
  const key = createHash('sha256')
    .update(JSON.stringify(Object.entries(files).sort()))
    .digest('hex')
    .slice(0, 16);
  const dir = join(SOURCES, key);
  if (existsSync(join(dir, '.git', 'sim-ready'))) return dir;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const run = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, env: { PATH: process.env.PATH ?? '', HOME: dir, ...GIT_ENV } });
  run('init', '--quiet', '--initial-branch=main');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  run('add', '-A');
  run('commit', '--quiet', '-m', 'chore(scratch): the baseline');
  writeFileSync(join(dir, '.git', 'sim-ready'), '');
  return dir;
}

/** Where the sources are kept for the process's tests. */
const SOURCES = mkdtempSync(join(tmpdir(), 'sim-github-sources-'));
process.on('exit', () => rmSync(SOURCES, { recursive: true, force: true }));

/** The workflows the tests' repositories carry: a check, the pull request's title, a scan a person may dispatch. */
export const WORKFLOWS: Record<string, string> = {
  '.github/workflows/check.yml':
    'name: check\non:\n  pull_request:\n  merge_group:\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: []\n',
  '.github/workflows/vulnerabilities.yml':
    'name: vulnerabilities\non:\n  push:\n    branches: [main]\n  workflow_dispatch:\njobs:\n  scan:\n    runs-on: ubuntu-latest\n    steps: []\n',
};

export interface World {
  gh: FakeGitHub;
  clock: ManualClock;
  root: string;
  /** A request to the fake as a process makes one: the URL as it would be sent to GitHub. */
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** The same, with a token, as `gh api` sends one. */
  as: (
    token: string,
  ) => (path: string, init?: { method?: string; body?: unknown; accept?: string }) => Promise<Response>;
  close: () => void;
}

/** A fake GitHub with the two copies seeded and the factory's settings applied. */
export function world(
  extra: {
    factory?: Record<string, string>;
    app?: Record<string, string>;
    factoryApp?: FakeGitHubOptions['factoryApp'];
  } = {},
): World {
  const root = mkdtempSync(join(tmpdir(), 'sim-github-'));
  const settings = Object.fromEntries(SETTINGS.map((path) => [path, readFileSync(join(CHECKOUT, path), 'utf-8')]));
  const factory = source({
    ...settings,
    ...WORKFLOWS,
    'README.md': 'the factory\n',
    ...extra.factory,
  });
  const app = source({ ...WORKFLOWS, 'README.md': 'the app\n', ...extra.app });
  const clock = new ManualClock();
  const gh = new FakeGitHub({
    clock,
    root,
    martinEmails: ['martin@example.com'],
    ...(extra.factoryApp && { factoryApp: extra.factoryApp }),
  });
  gh.seed(FACTORY, factory);
  gh.seed(APP, app);
  gh.applySettings(FACTORY, APP);
  const handler = gh.handler();
  const fetch = (url: string, init?: RequestInit) => handler(new Request(url, init));
  const as =
    (token: string) =>
    (path: string, init: { method?: string; body?: unknown; accept?: string } = {}) =>
      fetch(path.startsWith('https://') ? path : `https://api.github.com${path}`, {
        method: init.method ?? 'GET',
        headers: {
          authorization: `token ${token}`,
          accept: init.accept ?? 'application/vnd.github+json',
          ...(init.body !== undefined && { 'content-type': 'application/json' }),
        },
        ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
      });
  return { gh, clock, root, fetch, as, close: () => rmSync(root, { recursive: true, force: true }) };
}

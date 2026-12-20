/**
 * What the runner reads of a repository straight from its bare repository on disk (`RunnerGitHub.gitDir`), as GitHub's
 * own side of Actions reads it: the workflow files at a commit, a ref's commit, the files a push or a pull request
 * changes. Git runs here with no configuration of the Mac's and with `file` its only protocol.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Git's environment here: none of the Mac's configuration, and no protocol but `file`. */
export function gitEnvironment(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: '/usr/bin:/bin',
    HOME: '/var/empty',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_TERMINAL_PROMPT: '0',
    LANG: 'C',
    ...extra,
  };
}

/** Runs git and gives its output, failing with git's own message. */
export async function git(args: string[], options: { cwd?: string; env?: Record<string, string> } = {}) {
  try {
    const { stdout } = await run('git', args, {
      cwd: options.cwd,
      env: options.env ?? gitEnvironment(),
      maxBuffer: 256 * 1024 * 1024,
      encoding: 'utf8',
    });
    return stdout;
  } catch (error) {
    const failed = error as { stderr?: string; message: string };
    throw new Error(`git ${args.join(' ')}: ${(failed.stderr || failed.message).trim()}`);
  }
}

/** A bare repository, read. */
export class Bare {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  private git(args: string[]) {
    return git(['--git-dir', this.dir, ...args]);
  }

  /** The commit a ref or a commit names, or undefined when there is none. */
  async resolve(ref: string): Promise<string | undefined> {
    try {
      return (await this.git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /** The default branch, as the bare repository's HEAD names it. */
  async defaultBranch(): Promise<string> {
    try {
      return (await this.git(['symbolic-ref', '--short', 'HEAD'])).trim() || 'main';
    } catch {
      return 'main';
    }
  }

  /** A file at a commit, or undefined when the commit has no such file. */
  async read(commit: string, path: string): Promise<string | undefined> {
    try {
      return await this.git(['show', `${commit}:${path}`]);
    } catch {
      return undefined;
    }
  }

  /** A commit's whole message, or undefined when there is no such commit. */
  async message(commit: string): Promise<string | undefined> {
    try {
      return await this.git(['log', '-1', '--format=%B', commit]);
    } catch {
      return undefined;
    }
  }

  /** The workflow files at a commit, `.github/workflows/*.yml` and `*.yaml`, in GitHub's order. */
  async workflows(commit: string): Promise<string[]> {
    let listing: string;
    try {
      listing = await this.git(['ls-tree', '--name-only', `${commit}:.github/workflows`]);
    } catch {
      return [];
    }
    return listing
      .split('\n')
      .filter((name) => /\.ya?ml$/.test(name))
      .sort()
      .map((name) => `.github/workflows/${name}`);
  }

  /** The files that differ between two commits; undefined when either is missing. */
  async changed(from: string, to: string): Promise<string[] | undefined> {
    if (!(await this.resolve(from)) || !(await this.resolve(to))) return undefined;
    const out = await this.git(['diff', '--name-only', '--no-renames', from, to]);
    return out.split('\n').filter(Boolean);
  }

  /** What a pull request changes, as GitHub lists it: from where its head left its base, to its head. */
  async changedSince(base: string, head: string): Promise<string[] | undefined> {
    try {
      const fork = (await this.git(['merge-base', base, head])).trim();
      return await this.changed(fork, head);
    } catch {
      return undefined;
    }
  }

  /** Each file of a commit that matches, with its contents: what a native action reads of a repository. */
  async files(commit: string): Promise<string[]> {
    const out = await this.git(['ls-tree', '-r', '--name-only', commit]);
    return out.split('\n').filter(Boolean);
  }
}

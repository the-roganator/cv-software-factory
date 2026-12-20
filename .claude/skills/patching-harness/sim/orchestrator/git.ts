/**
 * Reads of the fake GitHub's bare repositories, as the stand-ins need them: a file at a commit, the files under a
 * folder, what changed between two commits, `main`'s log, and a checkout of a commit for a tool that reads a tree on
 * disk (the inventory). Each runs git with none of the Mac's configuration, and no protocol but `file`, so nothing here
 * can reach past the run's own repositories.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { timedSync } from '../profile.ts';

/** Git's environment with nothing of the Mac's: no configuration, no signing, `file` alone. */
export function gitEnv(who = { name: 'Simulation', email: 'simulation@sim.invalid' }): NodeJS.ProcessEnv {
  const now = new Date().toISOString();
  return {
    PATH: process.env.PATH,
    HOME: tmpdir(),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: who.name,
    GIT_AUTHOR_EMAIL: who.email,
    GIT_COMMITTER_NAME: who.name,
    GIT_COMMITTER_EMAIL: who.email,
    // Dated by the simulation's clock, which `fakeDate` puts behind `Date`.
    GIT_AUTHOR_DATE: now,
    GIT_COMMITTER_DATE: now,
  };
}

/** Runs git in a repository (`--git-dir` for a bare one, `-C` for a clone), and gives its output. */
export function git(where: { gitDir: string } | { dir: string }, args: string[], env?: NodeJS.ProcessEnv): string {
  const at = 'gitDir' in where ? ['--git-dir', where.gitDir] : ['-C', where.dir];
  return timedSync('git (in this process)', `${args.find((a) => !a.startsWith('-')) ?? ''} (orchestrator)`, () =>
    execFileSync('git', [...at, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 256 * 1024 * 1024,
      env: env ?? gitEnv(),
    }),
  );
}

/** A file's text at a commit, or undefined where the commit has no such file. */
export function show(gitDir: string, commit: string, path: string): string | undefined {
  try {
    return git({ gitDir }, ['show', `${commit}:${path}`]);
  } catch {
    return undefined;
  }
}

/** Every file at a commit, under a folder (`''` for all). */
export function files(gitDir: string, commit: string, folder = ''): string[] {
  const out = git({ gitDir }, ['ls-tree', '-r', '--name-only', '-z', commit, ...(folder ? ['--', folder] : [])]);
  return out.split('\0').filter(Boolean);
}

/** The files that differ between two commits. */
export function changed(gitDir: string, from: string, to: string): string[] {
  return git({ gitDir }, ['diff', '--name-only', '-z', from, to]).split('\0').filter(Boolean);
}

/** Whether a name is a commit the repository has. */
export function isCommit(gitDir: string, name: string): boolean {
  try {
    git({ gitDir }, ['cat-file', '-e', `${name}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/** Where a ref points, or undefined. */
export function refOf(gitDir: string, ref: string): string | undefined {
  try {
    return git({ gitDir }, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The subjects of a commit's history, newest first. */
export function subjects(gitDir: string, commit: string): string[] {
  return git({ gitDir }, ['log', '--format=%s', commit]).split('\n').filter(Boolean);
}

/** The commit's first parent, or undefined for a root commit. */
export function parentOf(gitDir: string, commit: string): string | undefined {
  return refOf(gitDir, `${commit}^`);
}

/**
 * A checkout of a commit in a folder of its own, with a `.git` that borrows the bare repository's objects (`--shared`),
 * handed to `use` and removed after.
 */
export async function withCheckout<T>(
  gitDir: string,
  commit: string,
  use: (dir: string) => T | Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'sim-checkout-'));
  try {
    execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', gitDir, dir], {
      stdio: 'pipe',
      env: gitEnv(),
    });
    git({ dir }, ['checkout', '--quiet', '--detach', commit]);
    return await use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

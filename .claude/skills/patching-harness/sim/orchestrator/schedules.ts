/**
 * The workflows' schedules (`on.schedule`), which GitHub keeps by the clock and the simulation by its loop: each cron
 * line of a workflow on a repository's default branch, read from `main` as it stands, and the `schedule` event said at
 * each time it names, with the line itself as the payload's `schedule`, as GitHub sends it. A push to `main` that
 * changes a workflow's schedule changes what comes next, as GitHub's does.
 */
import { execFileSync } from 'node:child_process';
import { parse } from 'yaml';
import type { GitHubEvent } from '../ports.ts';
import type { EventLoop, Scheduled } from './loop.ts';

/** One cron line, and the workflows that name it. */
export interface Schedule {
  cron: string;
  workflows: string[];
}

/** The cron lines of every workflow on `ref` in a bare repository: `.github/workflows/*.yml`, `on.schedule[].cron`. */
export function schedulesAt(gitDir: string, ref = 'main'): Schedule[] {
  const git = (...args: string[]) =>
    execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  let names: string[];
  try {
    names = git('ls-tree', '--name-only', `${ref}:.github/workflows`)
      .split('\n')
      .filter((n) => /\.ya?ml$/.test(n));
  } catch {
    return [];
  }
  const byCron = new Map<string, string[]>();
  for (const name of names) {
    const path = `.github/workflows/${name}`;
    let workflow: unknown;
    try {
      workflow = parse(git('show', `${ref}:${path}`));
    } catch {
      // A workflow GitHub cannot read runs on no schedule.
      continue;
    }
    const on = (workflow as { on?: unknown } | null)?.on;
    const schedule = on && typeof on === 'object' ? (on as { schedule?: unknown }).schedule : undefined;
    if (!Array.isArray(schedule)) continue;
    for (const entry of schedule) {
      const cron = (entry as { cron?: unknown })?.cron;
      if (typeof cron !== 'string') continue;
      byCron.set(cron, [...(byCron.get(cron) ?? []), path]);
    }
  }
  return [...byCron.entries()].map(([cron, workflows]) => ({ cron, workflows }));
}

/**
 * Keeps a repository's schedules in the loop: `sync` reads `main` again and puts in each cron line it has newly, and
 * takes out each it no longer has. `emit` says the event, as the fake GitHub does.
 */
export class Schedules {
  readonly #loop: EventLoop;
  readonly #emit: (event: GitHubEvent) => void;
  readonly #kept = new Map<string, Scheduled>();

  constructor(loop: EventLoop, emit: (event: GitHubEvent) => void) {
    this.#loop = loop;
    this.#emit = emit;
  }

  /** The cron lines in the loop, by repository. */
  get kept(): string[] {
    return [...this.#kept.keys()];
  }

  sync(repo: string, gitDir: string): void {
    const now = new Set(schedulesAt(gitDir).map((s) => `${repo} ${s.cron}`));
    for (const [key, scheduled] of this.#kept)
      if (key.startsWith(`${repo} `) && !now.has(key)) {
        scheduled.cancel();
        this.#kept.delete(key);
      }
    for (const key of now) {
      if (this.#kept.has(key)) continue;
      const cron = key.slice(repo.length + 1);
      this.#kept.set(
        key,
        this.#loop.cron(cron, `the schedule ${cron} in ${repo}`, () =>
          this.#emit({ name: 'schedule', repo, payload: { schedule: cron } }),
        ),
      );
    }
  }
}

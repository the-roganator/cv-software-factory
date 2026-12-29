#!/usr/bin/env node
/**
 * The simulation's processes that are running, and what each of them reads of the state folder: the harness's clones
 * (`work/`), a kept checkout (`baseline.ts`) or a kept opening (`scenarios/opening.ts`). Runs go side by side on
 * purpose, so nothing here makes one wait for another: it is what keeps the things they share from being taken away
 * under them, by a prune or by `../bin/copies.sh`, which asks before it writes `work/`:
 *
 *     node .claude/skills/patching-harness/sim/live.ts      # names each that is running
 *
 * Each process has one file, by its pid, in the state folder's `sim/live/`, gone when it exits. One that was killed
 * leaves its file, which counts for nothing: a file holds only while the process of that pid, started at the time the
 * file says, is running, and the next to look takes the others away.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { STATE } from '../bin/paths.ts';

const LIVE = join(STATE, 'sim', 'live');

/** A process of the simulation's, as its file has it. */
export interface Live {
  pid: number;
  /** When it started, as `ps` says it: a pid is given again once its process has gone. */
  started: string;
  /** Its command, and the checkout it runs in. */
  what: string;
  /** What it reads, by path. */
  uses: string[];
}

/** Whether a process is running, whoever's it is. */
export function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** When a process started, or '' where `ps` does not say. */
function startedAt(pid: number): string {
  try {
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    }).trim();
  } catch {
    return '';
  }
}

/** This process's own files, one a folder. */
const mine = new Map<string, Live>();

/** Says this process reads `path`, until it exits. */
export function use(path: string, folder = LIVE): void {
  let self = mine.get(folder);
  const file = join(folder, String(process.pid));
  if (!self) {
    const [script = '', ...args] = process.argv.slice(1);
    const what = `${[basename(script), ...args].join(' ')}, in ${process.cwd()}`;
    self = { pid: process.pid, started: startedAt(process.pid), what, uses: [] };
    mine.set(folder, self);
    process.on('exit', () => rmSync(file, { force: true }));
  }
  if (self.uses.includes(path)) return;
  self.uses.push(path);
  mkdirSync(folder, { recursive: true });
  // Put in place whole, so a reader never finds half of one.
  writeFileSync(`${file}.writing`, JSON.stringify(self));
  renameSync(`${file}.writing`, file);
}

/** The processes running now, this one among them. The files of those that have gone are taken away. */
export function live(folder = LIVE): Live[] {
  let files: string[];
  try {
    files = readdirSync(folder).filter((file) => /^\d+$/.test(file));
  } catch {
    return [];
  }
  return files.flatMap((file) => {
    let read: Live;
    try {
      read = JSON.parse(readFileSync(join(folder, file), 'utf8')) as Live;
    } catch {
      // Gone since it was listed.
      return [];
    }
    const now = running(read.pid) ? startedAt(read.pid) : undefined;
    // Where `ps` does not say when it started, the process of its pid is taken for it.
    if (now === undefined || (now && read.started && now !== read.started)) {
      rmSync(join(folder, file), { force: true });
      return [];
    }
    return [read];
  });
}

/** Whether a running process reads `path`. */
export const inUse = (path: string, folder = LIVE): boolean => live(folder).some((each) => each.uses.includes(path));

/**
 * Takes a folder away unless a running process reads it. It goes by a rename first, which one process alone can make,
 * and is looked for among the running again once it has: one that said it reads it just before the rename has it put
 * back, and one that says so after finds no folder, and makes its own.
 */
export function takeAway(dir: string, going: string, folder = LIVE): void {
  if (inUse(dir, folder)) return;
  try {
    renameSync(dir, going);
  } catch (error) {
    // Another process is taking it away.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (inUse(dir, folder) && !existsSync(dir)) renameSync(going, dir);
  else rmSync(going, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

if (import.meta.main) {
  for (const { pid, what } of live()) console.log(`${pid}  ${what}`);
}

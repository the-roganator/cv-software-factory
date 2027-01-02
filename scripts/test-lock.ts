#!/usr/bin/env node
// One set of tests at a time on a Mac: sessions in worktrees of their own share its processors and Docker, and two sets
// side by side time each other out. A run takes its turn before it starts, in the order the runs asked, and keeps it
// until it ends. CONTRIBUTING.md, "One set of tests at a time", says what waits and what does not.
//
// The lock is the kernel's, on ~/.config/software-factory/tests.lock (TEST_LOCK for the tests), so no run that was
// killed leaves it held. The file also names its holder, for those who wait to read.
//
//   node scripts/test-lock.ts <name> <command> [argument…]    runs the command in its turn, and exits as it did
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { constants, homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Writable } from 'node:stream';
import type { TestProject } from 'vitest/node';

interface Holder {
  name: string;
  pid: number;
  folder: string;
  since: string;
}

/** The holder's process id, which everything it starts inherits: a run inside a run has its turn already. */
const HELD_BY = 'TEST_LOCK_HELD_BY';
/** A file run by name uses at most this many workers, as it runs beside whatever has the turn. */
export const QUICK_WORKERS = 2;
/** More files than this is a set of tests, though each is named, as a shell's glob names them. */
const QUICK_FILES = 10;
const NOTICE_MS = 1000;

const lockPath = () => process.env.TEST_LOCK || join(homedir(), '.config', 'software-factory', 'tests.lock');

/** Whether runs take turns here: not in CI, whose runners each have one job, nor in a container, which is Linux. */
const takesTurns = () => process.platform === 'darwin' && !process.env.CI;

/** The run that had the turn last, which has it still if the lock is held. */
function holder(path: string): Holder | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Holder;
  } catch {
    // None yet, or half written.
    return undefined;
  }
}

function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Waits for this process's turn, saying on stderr whom it waits for, and keeps it until the process ends, and every
 * process given the pipe it returns, if any.
 */
export async function takeTurn(name: string): Promise<Writable | undefined> {
  const path = lockPath();
  if (!takesTurns()) return undefined;
  const outer = process.env[HELD_BY];
  if (outer && holder(path)?.pid === Number(outer)) return undefined;

  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const asked = Date.now();
  // `cat` ends once no process holds its pipe, however each ended, and lockf lets go with it. Detached, as a Ctrl-C
  // reaches the whole process group, and the lock is kept while the run tidies up. `-k` is what makes lockf keep the
  // order.
  const lock = spawn('/usr/bin/lockf', ['-k', path, '/bin/sh', '-c', 'echo held; exec cat >/dev/null'], {
    detached: true,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let said = '';
  let ended = 0;
  const notice = setInterval(() => {
    const by = holder(path);
    if (!by) return;
    // Seen ended once, it may be that the next run has not put its own name here yet.
    ended = runs(by.pid) ? 0 : ended + 1;
    if (ended === 1) return;
    const left = ended ? ', which was killed, though what it started still runs' : '';
    const line = `${by.name} in ${by.folder} (pid ${by.pid}, since ${by.since})${left}`;
    if (line === said) return;
    said = line;
    console.error(`${name} waits its turn: one set of tests runs at a time on this Mac. Running now: ${line}`);
  }, NOTICE_MS);
  try {
    await new Promise<void>((resolve, reject) => {
      lock.stdout.once('data', () => resolve());
      lock.once('error', reject);
      lock.once('exit', (code) => reject(new Error(`Could not lock ${path}: lockf ended with ${code}`)));
    });
  } finally {
    clearInterval(notice);
  }
  if (said) console.error(`${name} has its turn, after ${Math.round((Date.now() - asked) / 1000)} s`);

  const mine: Holder = { name, pid: process.pid, folder: process.cwd(), since: new Date().toLocaleTimeString('en-GB') };
  writeFileSync(path, `${JSON.stringify(mine)}\n`);
  process.env[HELD_BY] = String(process.pid);
  // The lock does not keep a finished run's process alive.
  lock.unref();
  for (const pipe of [lock.stdin, lock.stdout]) (pipe as unknown as { unref(): void }).unref();
  return lock.stdin;
}

/** vitest's options that take the next word as their value, of those used here: any other word is a filter. */
const VALUED = new Set(['-t', '--testNamePattern', '--project', '--reporter', '--testTimeout', '--hookTimeout']);
/** Tests that are never quick: the simulation's, and those that start Chromium. */
const HEAVY = /\/sim\/scenarios\/|\.db\.test\.ts|\/test\/browser\//;

/** Whether vitest's arguments name a few unit or database test files and nothing more, which then wait for no one. */
export function isQuick(args: readonly string[], env: NodeJS.ProcessEnv = process.env): boolean {
  // The patching rules tried over more histories than `make check` tries: minutes, in one file.
  if (env.HISTORIES) return false;
  const filters = args.filter((arg, at) => !arg.startsWith('-') && !VALUED.has(args[at - 1] ?? '') && arg !== 'run');
  return (
    filters.length > 0 &&
    filters.length <= QUICK_FILES &&
    filters.every((filter) => /\.test\.tsx?(:\d+)?$/.test(filter) && !HEAVY.test(`/${filter}`))
  );
}

/** Whether this process is a vitest run that waits for no one, and so keeps to `QUICK_WORKERS`. */
export const quickHere = (): boolean => takesTurns() && !process.env[HELD_BY] && isQuick(process.argv.slice(2));

/** vitest's global set-up, which ends before any test's time limit starts. */
export default async function setup(project: TestProject): Promise<void> {
  // A watch lasts as long as its terminal does, and would keep every other run waiting.
  if (project.config.watch || quickHere()) return;
  await takeTurn(['vitest', ...process.argv.slice(2)].join(' '));
}

if (import.meta.main) {
  const [name, command, ...args] = process.argv.slice(2);
  if (!name || !command) {
    console.error('usage: test-lock.ts <name> <command> [argument…]');
    process.exit(2);
  }
  const turn = await takeTurn(name);
  // The command holds the turn too, so this process killed alone does not give it up while the command runs on.
  const child = spawn(command, args, { stdio: ['inherit', 'inherit', 'inherit', turn ?? 'ignore'] });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => child.kill(signal));
  child.once('error', (error) => {
    console.error(error.message);
    process.exit(127);
  });
  child.once('exit', (code, signal) => process.exit(signal ? 128 + constants.signals[signal] : (code ?? 1)));
}

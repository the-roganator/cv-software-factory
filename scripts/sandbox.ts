/**
 * Starts a tool for a script that holds a secret. In a job (`GITHUB_ACTIONS`) it always runs in scripts/sandbox.sh's
 * sandbox, as a user who can read neither the script's environment nor its memory, and nothing here turns that off. By
 * hand, where there is no systemd, it is a plain child, given where its tools are and its home alone.
 *
 * What comes back is untrusted: its output is held to a size, and a `Program`'s to a shape by whoever asked. An error
 * never quotes either, as they may name a package the public is not told of.
 */
import { execFile } from 'node:child_process';
import { accessSync, constants, mkdtempDisposableSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const ROOT = join(import.meta.dirname, '..');

/** The most a tool may write: a lockfile whole, several times over. */
const MOST_BYTES = 64 * 1024 * 1024;

/** How long past a tool's own limit systemd may take to end it, before the caller waits no longer. */
export const GRACE_MS = 10_000;

/** The programs a script runs so, in this folder: each takes JSON on standard input and gives JSON on its output. */
export type Program = 'sides.ts' | 'derive-in-sandbox.ts';

export interface Limits {
  /** How long it may run, in seconds. */
  timeout: number;
  /** What it may read of the runner's home, besides nothing. */
  reads?: readonly string[];
  /** Its standard input. */
  input?: string;
}

/** A tool that did not end well, or did not start. `said` is its standard error, for the caller that knows the tool. */
export class SandboxFailed extends Error {
  override name = 'SandboxFailed';
  /** Whether it ran out of its time: no answer, whatever it had said. */
  readonly timedOut: boolean;
  readonly said: string;
  constructor(message: string, timedOut: boolean, said = '') {
    super(message);
    this.timedOut = timedOut;
    this.said = said;
  }
}

/** Where a tool is, by its name on `PATH`, or undefined where it is not installed. */
export function installed(name: string, path = process.env.PATH ?? ''): string | undefined {
  for (const dir of path.split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      // Not in this folder.
    }
  }
  return undefined;
}

/**
 * What is started for a command, its tool named by its whole path, so the one that was found is the one that runs.
 * sandbox.sh is given this process's environment, of which it passes the command nothing.
 */
export function startOf(command: readonly string[], { timeout, reads = [] }: Limits) {
  const [tool = '', ...args] = command;
  if (!isAbsolute(tool)) throw new Error(`a tool is started by its whole path, not ${tool}`);
  if (process.env.GITHUB_ACTIONS === 'true') {
    const read = reads.flatMap((path) => ['--read', path]);
    const script = join(ROOT, 'scripts/sandbox.sh');
    return {
      file: 'bash',
      args: [script, ...read, '--timeout', String(timeout), '--', ...command],
      env: process.env,
      waits: timeout * 1000 + GRACE_MS,
    };
  }
  const given = ['PATH', 'HOME'].flatMap((name) => {
    const value = process.env[name];
    return value === undefined ? [] : [[name, value] as const];
  });
  return { file: tool, args, env: Object.fromEntries(given) as NodeJS.ProcessEnv, waits: timeout * 1000 };
}

/**
 * Runs a command and gives its standard output, or throws a `SandboxFailed`.
 *
 * `systemd-run --wait` exits as its command did, 255 where a signal ended the command, and 1 where its time ran out
 * (`RuntimeMaxSec`) or it could not start: the same as a tool's own failure. So a run is timed here, by a clock that
 * starts first: a failure at or past the limit is one that ran out of time.
 */
export async function runSandboxed(command: readonly string[], limits: Limits): Promise<string> {
  const { file, args, env, waits } = startOf(command, limits);
  const started = performance.now();
  const running = exec(file, args, {
    env,
    encoding: 'utf-8',
    maxBuffer: MOST_BYTES,
    timeout: waits,
    killSignal: 'SIGKILL',
  });
  // A tool that ends without reading its input is judged by how it ended.
  running.child.stdin?.on('error', () => {});
  running.child.stdin?.end(limits.input ?? '');
  try {
    return (await running).stdout;
  } catch (error) {
    const failed = error as { code?: unknown; killed?: unknown; stderr?: unknown };
    const said = typeof failed.stderr === 'string' ? failed.stderr : '';
    if (failed.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      throw new SandboxFailed(`it wrote more than ${MOST_BYTES / 1024 / 1024} MiB`, false);
    if (failed.killed === true || performance.now() - started >= limits.timeout * 1000)
      throw new SandboxFailed(`no answer in ${limits.timeout}s`, true, said);
    const how = typeof failed.code === 'number' ? `exit ${failed.code}` : 'it did not start, or a signal ended it';
    throw new SandboxFailed(how, false, said);
  }
}

/** A value's fields, to check one by one: none of anything but an object. */
export const fieldsOf = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** Runs one of the programs on this repository's checkout, read-only, with `reads` beside it, and gives the object it answers with. */
export async function sandboxed(
  program: Program,
  input: unknown,
  timeout: number,
  reads: readonly string[] = [],
): Promise<Record<string, unknown>> {
  const command = [process.execPath, join(ROOT, 'scripts', program)];
  let out: string;
  try {
    out = await runSandboxed(command, { timeout, reads: [ROOT, ...reads], input: JSON.stringify(input) });
  } catch (error) {
    if (!(error instanceof SandboxFailed)) throw error;
    throw new SandboxFailed(`scripts/${program} gave no answer in its sandbox: ${error.message}`, error.timedOut);
  }
  try {
    return fieldsOf(JSON.parse(out));
  } catch {
    // JSON's own error quotes what it read.
    throw misshapen(program);
  }
}

/** The error for an answer that is not of its program's shape, which a later try may give. */
export const misshapen = (program: Program) =>
  new SandboxFailed(`scripts/${program} answered what is not its answer`, false);

/**
 * A program's own side: what it was given, answered with a folder of its own to work in, and the process ended
 * whatever a tool left running.
 */
export async function answering(answer: (input: unknown, work: string) => Promise<object>): Promise<never> {
  {
    using made = mkdtempDisposableSync(join(tmpdir(), 'sandbox-'));
    // By its real path, which mise and pnpm read a checkout's by.
    const said = JSON.stringify(await answer(JSON.parse(await text(process.stdin)), realpathSync(made.path)));
    await new Promise<void>((done) => process.stdout.write(said, () => done()));
  }
  process.exit();
}

/** A path within a checkout, as a program may name one: relative, going nowhere above it, on one line. */
export const isPath = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 4096 && /^(?!\/)(?!.*(^|\/)\.\.?(\/|$))[^\p{Cc}]+$/u.test(value);

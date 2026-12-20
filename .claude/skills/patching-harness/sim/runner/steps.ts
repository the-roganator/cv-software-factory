/**
 * A `run:` step's process, as GitHub's runner starts one: the script written to a file in `RUNNER_TEMP` and handed to
 * the step's shell (`bash -e {0}` when the step names none, `bash --noprofile --norc -eo pipefail {0}` for `bash`,
 * `sh -e {0}` for `sh`, or a template of the step's own with `{0}`), in its working directory, with the environment
 * the runner made for it. Its output is read line by line, stdout and stderr together, as they come. A cancelled or
 * timed-out step is stopped as a group, so nothing it started outlives it. bash is the Mac's own `/bin/bash`, 3.2,
 * where GitHub's runners have 5: `bash.ts` says why, and the drift test holds every step that runs for real to what
 * both run alike.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Where, WorkflowError } from './errors.ts';

export interface ScriptRun {
  script: string;
  /** The step's `shell:` (or its defaults'), or undefined for GitHub's default. */
  shell: string | undefined;
  where: Where;
  cwd: string;
  env: Record<string, string>;
  temp: string;
  timeoutMs: number | undefined;
  signal: AbortSignal;
  onLine(line: string): void;
}

export interface ScriptResult {
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
}

/** The process groups of the steps that run now, which go with the runner however it ends. */
const live = new Set<number>();

/** Kills every step's process group still running. */
export function killAll() {
  for (const group of live) {
    try {
      process.kill(-group, 'SIGKILL');
    } catch {}
  }
  live.clear();
}
process.once('exit', killAll);

/** How long a stopped step is given between SIGTERM and SIGKILL. */
const GRACE_MS = 5_000;

/** The command a shell names, `{0}` standing for the script's file. */
export function shellCommand(shell: string | undefined, where: Where): string[] {
  switch (shell) {
    case undefined:
      return ['/bin/bash', '-e', '{0}'];
    case 'bash':
      return ['/bin/bash', '--noprofile', '--norc', '-eo', 'pipefail', '{0}'];
    case 'sh':
      return ['/bin/sh', '-e', '{0}'];
    default:
      if (shell.includes('{0}')) {
        const [program = '', ...args] = shell.trim().split(/\s+/);
        if (program !== 'bash' && program !== 'sh' && program !== '/bin/bash' && program !== '/bin/sh') {
          throw new WorkflowError(where, `the shell \`${shell}\` is not one the runner does: bash or sh`);
        }
        return [program.startsWith('/') ? program : `/bin/${program}`, ...args];
      }
      throw new WorkflowError(where, `the shell \`${shell}\` is not one the runner does: bash or sh`);
  }
}

/** Runs a script to its end, or until it is cancelled or runs out of time. */
export function runScript(run: ScriptRun): Promise<ScriptResult> {
  const [program = '/bin/bash', ...template] = shellCommand(run.shell, run.where);
  const file = join(run.temp, `${randomUUID()}.sh`);
  writeFileSync(file, run.script);
  const args = template.map((arg) => arg.replace('{0}', file));
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd: run.cwd,
      env: run.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    if (child.pid !== undefined) live.add(child.pid);
    let timedOut = false;
    let cancelled = false;
    let killer: NodeJS.Timeout | undefined;
    const stop = () => {
      if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {}
      killer = setTimeout(() => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
        } catch {}
      }, GRACE_MS);
    };
    const onAbort = () => {
      cancelled = true;
      stop();
    };
    if (run.signal.aborted) onAbort();
    else run.signal.addEventListener('abort', onAbort, { once: true });
    const timer =
      run.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            stop();
          }, run.timeoutMs);
    const lines = (stream: NodeJS.ReadableStream) => {
      let rest = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        rest += chunk;
        const parts = rest.split(/\r?\n/);
        rest = parts.pop() ?? '';
        for (const line of parts) run.onLine(line);
      });
      return () => {
        if (rest !== '') run.onLine(rest);
        rest = '';
      };
    };
    const flushOut = lines(child.stdout);
    const flushErr = lines(child.stderr);
    child.on('error', (error) => {
      clearTimeout(timer);
      clearTimeout(killer);
      run.signal.removeEventListener('abort', onAbort);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(killer);
      run.signal.removeEventListener('abort', onAbort);
      flushOut();
      flushErr();
      // What the step started may still hold the group: it goes with the step.
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {}
      if (child.pid !== undefined) live.delete(child.pid);
      resolve({ exitCode: code, timedOut, cancelled });
    });
  });
}

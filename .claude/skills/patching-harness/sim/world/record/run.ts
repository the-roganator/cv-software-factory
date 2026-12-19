/**
 * A process the recording starts, with a time limit it keeps: killed when it runs out, and a container it named
 * killed with it, so no wait of the recording's is without an end.
 */
import { execFile, spawnSync } from 'node:child_process';

export interface Ran {
  stdout: Buffer;
  stderr: string;
}

export function run(
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; env?: NodeJS.ProcessEnv; cwd?: string; container?: string },
): Promise<Ran> {
  return new Promise((done, fail) => {
    const child = execFile(
      file,
      args,
      {
        encoding: 'buffer',
        maxBuffer: 1024 * 1024 * 1024,
        timeout: options.timeoutMs,
        killSignal: 'SIGKILL',
        ...(options.env ? { env: options.env } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
      },
      (error, stdout, stderr) => {
        const text = stderr.toString('utf-8');
        if (error) {
          // A container outlives the docker client killed for it: it is killed by its name.
          if (options.container) spawnSync('docker', ['kill', options.container], { timeout: 30_000 });
          const killed = (error as { killed?: boolean }).killed;
          const why = killed
            ? `timed out after ${options.timeoutMs / 1000}s`
            : `exit ${(error as { code?: unknown }).code}`;
          // What the tool said last, which says why it failed.
          const last = text.trim().split('\n').slice(-3).join(' | ').slice(-600);
          fail(new Error(`${file} ${why}: ${last}`));
          return;
        }
        done({ stdout, stderr: text });
      },
    );
    child.stdin?.end();
  });
}

/**
 * What a shim sends the world and what it is answered: the call of a tool (`ToolCall`), as `shims/call.ts` makes it
 * from the command line a workflow's step ran, and the answer (`ToolAnswer`), either what the fake tool wrote and how
 * it ended, or a real binary for the shim to run in its place (pnpm and Helm, their registries pointed at the
 * gateway). Bytes travel as base64, so a tool's output reaches its caller exactly as written.
 *
 * `shims/call.ts` imports nothing of the world's, so it writes these shapes again itself: the two are kept in step by
 * the shim's end-to-end test.
 */

/** A tool's call, as the shim saw it. */
export interface ToolCall {
  /** The shim's own name: `docker`, `cosign`, `crane`, `helm`, `mise`, `pnpm`. */
  tool: string;
  args: string[];
  /** The caller's working directory: the fake tools read and write the job's files by path, on the same machine. */
  cwd: string;
  /** The part of the caller's environment the fake tools read, with the gateway's address and the run's token. */
  env: Record<string, string>;
  /** What the caller gave on stdin, base64, for a call that reads it (`--password-stdin`). */
  stdin?: string | undefined;
  /** The real binary of each tool the shim stands in front of, found on `PATH` past the shims' folder. */
  real?: Record<string, string> | undefined;
  /** The folder the shim was run from, as `PATH` named it: where `mise which` finds a shimmed tool. */
  shims?: string | undefined;
}

/** The answer: what the tool wrote and how it ended, or a real binary to run instead, with the caller's stdio. */
export type ToolAnswer =
  | { code: number; stdout: string; stderr: string }
  | { exec: { file: string; args: string[]; env?: Record<string, string> | undefined } };

/** What a fake tool gives, before it is encoded for the shim. */
export interface ToolResult {
  code: number;
  stdout: Buffer | string;
  stderr: Buffer | string;
}

/** A fake tool's result as the shim is answered. */
export function encode(result: ToolResult): ToolAnswer {
  const base64 = (bytes: Buffer | string) =>
    (typeof bytes === 'string' ? Buffer.from(bytes, 'utf-8') : bytes).toString('base64');
  return { code: result.code, stdout: base64(result.stdout), stderr: base64(result.stderr) };
}

/** A fake tool's failure: nothing on stdout, its words on stderr. */
export const failed = (code: number, stderr: string): ToolResult => ({
  code,
  stdout: '',
  stderr: stderr.endsWith('\n') ? stderr : `${stderr}\n`,
});

/** A fake tool's success, its output on stdout. */
export const succeeded = (stdout: Buffer | string = '', stderr = ''): ToolResult => ({ code: 0, stdout, stderr });

/** The tools the shims stand in front of, each a file of `shims/`. */
export const SHIMMED = ['docker', 'cosign', 'crane', 'helm', 'mise', 'pnpm'] as const;

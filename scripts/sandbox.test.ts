import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installed, isPath, runSandboxed, SandboxFailed, sandboxed, startOf } from './sandbox.ts';

const ROOT = join(import.meta.dirname, '..');

let bin: string;
/** A command of the test's own, first on PATH. */
const command = (name: string, script: string) => {
  const file = join(bin, name);
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
  return file;
};
beforeEach(() => {
  bin = mkdtempSync(join(tmpdir(), 'sandbox-'));
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
  vi.stubEnv('GITHUB_ACTIONS', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(bin, { recursive: true, force: true });
});
const failure = (running: Promise<unknown>) =>
  running.then(
    () => undefined,
    (error: unknown) => error as SandboxFailed,
  );

describe('a tool a script starts where it holds a secret', () => {
  it('runs in sandbox.sh’s sandbox in a job, whatever else the environment says', () => {
    vi.stubEnv('GITHUB_ACTIONS', 'true');
    for (const name of ['SANDBOX', 'NO_SANDBOX', 'CI']) vi.stubEnv(name, 'false');
    const { file, args } = startOf(['/opt/tool', 'a', 'b c'], { timeout: 30, reads: ['/checkout'] });
    expect([file, ...args]).toEqual([
      'bash',
      join(ROOT, 'scripts/sandbox.sh'),
      '--read',
      '/checkout',
      '--timeout',
      '30',
      '--',
      '/opt/tool',
      'a',
      'b c',
    ]);
  });

  it('is a plain child by hand, given where its tools are and its home alone', async () => {
    vi.stubEnv('GH_TOKEN', 'the-job-token');
    vi.stubEnv('SCAN_STATE_KEY', 'the-key');
    const { env } = startOf(['/opt/tool'], { timeout: 30 });
    expect(Object.keys(env).sort()).toEqual(['HOME', 'PATH']);
    expect(await runSandboxed([command('tool', 'env; cat')], { timeout: 30, input: 'given' })).not.toMatch(/the-/);
  });

  it('is named by its whole path, found on PATH', () => {
    expect(() => startOf(['tool'], { timeout: 30 })).toThrow('by its whole path');
    expect(installed('tool')).toBeUndefined();
    const tool = command('tool', 'exit 0');
    expect(installed('tool')).toBe(tool);
    // Not from a folder named from wherever the script is, nor a file nobody may run.
    expect(installed('tool', '.')).toBeUndefined();
    chmodSync(tool, 0o644);
    expect(installed('tool')).toBeUndefined();
  });

  it('gives its output, and a failure that keeps what it said out of the error’s words', async () => {
    expect(await runSandboxed([command('tool', 'cat; echo " back"')], { timeout: 30, input: 'sent' })).toBe(
      'sent back\n',
    );
    const failed = await failure(runSandboxed([command('tool', 'echo secret-name >&2; exit 3')], { timeout: 30 }));
    expect(failed).toBeInstanceOf(SandboxFailed);
    expect(failed).toMatchObject({ message: 'exit 3', timedOut: false, said: 'secret-name\n' });
  });

  it('has no answer where systemd ended it at its limit, which exits as a tool’s own failure does', async () => {
    vi.stubEnv('GITHUB_ACTIONS', 'true');
    // sandbox.sh's stand-in, as `systemd-run --wait` ends at RuntimeMaxSec: 1, whatever the tool had said.
    command('bash', 'echo "Error: no matching signatures" >&2; sleep 1.1; exit 1');
    expect(await failure(runSandboxed(['/opt/tool'], { timeout: 1 }))).toMatchObject({
      message: 'no answer in 1s',
      timedOut: true,
    });
    // And by hand, where the limit is this process's own.
    vi.stubEnv('GITHUB_ACTIONS', '');
    expect(await failure(runSandboxed([command('tool', 'exec sleep 30')], { timeout: 1 }))).toMatchObject({
      timedOut: true,
    });
  });

  it('fails where the sandbox does not start, and never runs the tool without it', async () => {
    vi.stubEnv('GITHUB_ACTIONS', 'true');
    command('bash', 'echo "sudo: a password is required" >&2; exit 1');
    const ran = join(bin, 'ran');
    const tool = command('tool', `touch '${ran}'`);
    expect(await failure(runSandboxed([tool], { timeout: 30 }))).toMatchObject({ message: 'exit 1', timedOut: false });
    expect(existsSync(ran)).toBe(false);
    expect((await failure(sandboxed('sides.ts', {}, 30)))?.message).toBe(
      'scripts/sides.ts gave no answer in its sandbox: exit 1',
    );
  });

  it('quotes nothing of an answer that is not JSON, nor throws what the gate takes for an answer', async () => {
    vi.stubEnv('GITHUB_ACTIONS', 'true');
    command('bash', 'echo "{ secret-name"');
    const failed = await failure(sandboxed('derive-in-sandbox.ts', {}, 30));
    expect(failed).toBeInstanceOf(SandboxFailed);
    expect(failed).not.toBeInstanceOf(SyntaxError);
    expect(failed?.message).toBe('scripts/derive-in-sandbox.ts answered what is not its answer');
  });
});

describe('a path a program names', () => {
  it('is within the checkout, on one line', () => {
    for (const path of ['pnpm-lock.yaml', 'apps/a/package.json', '.github/x.yml', 'a..b/c'])
      expect(isPath(path), path).toBe(true);
    for (const path of ['', '/etc/passwd', '../x', 'a/../../x', 'a/..', './x', 'a\nb', 'a\u001bb', 7, null])
      expect(isPath(path), String(path)).toBe(false);
  });
});

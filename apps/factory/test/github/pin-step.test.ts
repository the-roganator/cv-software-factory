/**
 * The GitHub worker's guard on the lockfile the pin step writes after a coder changed a manifest: pnpm's lockfile, and
 * nothing else; an agent's patch may change no lockfile and none of pnpm's settings.
 */
import { describe, expect, it } from 'vitest';
import { LOCKFILES as RUNNER_LOCKFILES, PNPM_SETTINGS as RUNNER_SETTINGS } from '../../../runner/src/pins.ts';
import { DryRunActions } from '../../src/github/actions.ts';
import { LOCKFILE_NAMES, PNPM_SETTINGS } from '../../src/github/paths.ts';
import { quiet, REPO, SHA } from './fake.ts';

const FILES: Record<string, string> = {
  '.github/CODEOWNERS': '/Dockerfile @mrogan\n/mise.toml @mrogan\n/mise.lock @mrogan\n/pnpm-workspace.yaml @mrogan\n',
  'package.json': '{\n  "devDependencies": {\n    "vitest": "^5.0.5"\n  }\n}\n',
  'pnpm-lock.yaml': "lockfileVersion: '9.0'\n\n  vitest@5.0.5:\n    resolution: {integrity: sha512-old}\n",
  'pnpm-workspace.yaml': 'trustPolicy: no-downgrade\n',
  'src/money.ts': 'export const pence = 1;\n',
};

/** A unified diff of one line of a file, as `git diff` writes one. */
function lineChange(path: string, before: string, after: string): string {
  const lines = (FILES[path] ?? '').split('\n');
  const at = lines.indexOf(before) + 1;
  if (at === 0) throw new Error(`${path} has no line ${before}`);
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -${at} +${at} @@\n-${before}\n+${after}\n`;
}

const RANGE = lineChange('package.json', '    "vitest": "^5.0.5"', '    "vitest": "^5.1.0"');
const LOCKFILE = lineChange('pnpm-lock.yaml', '  vitest@5.0.5:', '  vitest@5.1.0:');
const FIX = lineChange('src/money.ts', 'export const pence = 1;', 'export const pence = 100;');

function worker(files: Record<string, string> = FILES) {
  const records: { args: { changes: { additions: { path: string; text?: string }[] } } }[] = [];
  const actions = new DryRunActions(
    {
      put: async (bytes: Uint8Array) => {
        records.push(JSON.parse(new TextDecoder().decode(bytes)));
        return String(records.length).padStart(64, 'e');
      },
    } as never,
    quiet,
    () => new Date(),
    async (_repo, path) => files[path] ?? null,
  );
  const apply = (commit: { patch: string; lockfile?: string }) =>
    actions.applyPatch(REPO, { branch: 'factory/1-node', expectedHead: SHA, message: 'chore(deps): node', ...commit });
  return { apply, records };
}

describe('the lockfile step’s patch, as the GitHub worker guards it', () => {
  it('applies the agent’s patch, and the lockfile on it, as one commit', async () => {
    const { apply, records } = worker();
    // The lockfile reads the manifest as the agent's patch left it.
    const coder = lineChange('package.json', '    "vitest": "^5.0.5"', '    "vitest": "^5.1.0"').replace(
      '+    "vitest": "^5.1.0"',
      '+    "vitest": "^5.1.0",\n+    "pino": "^10.4.0"',
    );
    await apply({ patch: coder.replace('@@ -3 +3 @@', '@@ -3 +3,2 @@'), lockfile: LOCKFILE });
    const committed = Object.fromEntries(
      (records.at(-1)?.args.changes.additions ?? []).map((a) => [a.path, a.text ?? '']),
    );
    expect(committed['package.json']).toContain('"pino": "^10.4.0"');
    expect(committed['pnpm-lock.yaml']).toContain('vitest@5.1.0:');
  });

  it('refuses a lockfile written after the agent that is anything but pnpm’s lockfile', async () => {
    await expect(worker().apply({ patch: FIX, lockfile: RANGE })).rejects.toThrow(/writes pnpm's lockfile alone/);
  });

  it('refuses an agent’s patch that writes a lockfile or pnpm’s settings', async () => {
    for (const patch of [LOCKFILE, `${FIX}${LOCKFILE}`]) {
      await expect(worker().apply({ patch })).rejects.toThrow(/pnpm-lock\.yaml, which no patch may/);
    }
    const npmrc =
      'diff --git a/.npmrc b/.npmrc\nnew file mode 100644\n--- /dev/null\n+++ b/.npmrc\n@@ -0,0 +1 @@\n+x=1\n';
    await expect(worker().apply({ patch: npmrc })).rejects.toThrow(/\.npmrc, which no patch may/);
  });

  it('names the lockfiles and pnpm’s settings the runner’s pin step names', () => {
    expect(LOCKFILE_NAMES).toEqual(RUNNER_LOCKFILES);
    expect(PNPM_SETTINGS).toEqual(RUNNER_SETTINGS.flatMap((entry) => [entry, `**/${entry}`]));
  });

  it('refuses a lockfile that resolves anything but a registry package', async () => {
    const tarball = lineChange(
      'pnpm-lock.yaml',
      '    resolution: {integrity: sha512-old}',
      '    resolution: {tarball: https://example.com/vitest.tgz}',
    );
    await expect(worker().apply({ patch: FIX, lockfile: tarball })).rejects.toThrow(/not a registry package/);
  });

  it('refuses a lockfile that still resolves a tarball after the patches, whatever lines they changed', async () => {
    const files = {
      ...FILES,
      'pnpm-lock.yaml': `${FILES['pnpm-lock.yaml']}\n  evil@1.0.0:\n    resolution: {tarball: https://example.com/evil.tgz}\n`,
    };
    await expect(worker(files).apply({ patch: FIX, lockfile: LOCKFILE })).rejects.toThrow(
      /resolves resolution: \{tarball: https:\/\/example\.com\/evil\.tgz\}, not a registry package/,
    );
  });

  it('refuses an agent’s patch to a branch’s pnpm lockfile', async () => {
    const branch =
      'diff --git a/pnpm-lock.feature.yaml b/pnpm-lock.feature.yaml\nnew file mode 100644\n--- /dev/null\n+++ b/pnpm-lock.feature.yaml\n@@ -0,0 +1 @@\n+x\n';
    await expect(worker().apply({ patch: branch })).rejects.toThrow(/pnpm-lock\.feature\.yaml, which no patch may/);
  });
});

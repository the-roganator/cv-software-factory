import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

/**
 * `make real-store` empties `flags` with the store, as the line pages Martin of a flag no move in its store names. It
 * asks the cluster first, so it drops no store whose flags the cluster would not let it empty.
 */

// Not the outer make's flags (`make check` runs the tests), which would have this one talk about directories and jobs.
const { MAKEFLAGS, MFLAGS, MAKELEVEL, ...env } = process.env;

const PATCH =
  '-n flagd patch featureflags.core.openfeature.dev flags --type json ' +
  '-p [{"op":"replace","path":"/spec/flagSpec/flags","value":{}}]';
const READ = [
  'get crd featureflags.core.openfeature.dev -o name --ignore-not-found',
  '-n flagd get featureflags.core.openfeature.dev flags -o name --ignore-not-found',
];

/** The Makefile's `empty-flags`, run by make itself against a kubectl that logs each call. */
async function emptyFlags(cluster: { kind?: boolean; flags?: boolean; fails?: 'kind' | 'flags' | 'patch' }, dry = '') {
  const dir = await mkdtemp(join(tmpdir(), 'real-store-'));
  try {
    const log = join(dir, 'calls');
    const kubectl = join(dir, 'kubectl');
    const fail = 'echo "Unable to connect to the server" >&2; exit 1';
    const answer = (what: 'kind' | 'flags' | 'patch', name: string, there = true) =>
      cluster.fails === what ? fail : there ? `echo ${name}` : 'exit 0';
    await writeFile(
      kubectl,
      `#!/usr/bin/env bash
echo "$*" >> ${JSON.stringify(log)}
case "$*" in
  "get crd "*) ${answer('kind', 'customresourcedefinition.apiextensions.k8s.io/featureflags', cluster.kind)} ;;
  *" get "*) ${answer('flags', 'featureflag.core.openfeature.dev/flags', cluster.flags)} ;;
  *" patch "*) ${answer('patch', 'featureflag.core.openfeature.dev/flags patched')} ;;
esac
`,
    );
    await chmod(kubectl, 0o755);
    const makefile = join(dir, 'Makefile');
    const call = dry ? `$(call empty-flags,${dry})` : '$(call empty-flags)';
    await writeFile(makefile, `include ${join(process.cwd(), 'Makefile')}\nempty:\n\t@${call}\n`);
    const result = await promisify(execFile)('make', ['-s', '-f', makefile, `KUBECTL=${kubectl}`, 'empty'], {
      // Whatever it finds in the shell is not what the cluster answered.
      env: { ...env, held: 'featureflag.core.openfeature.dev/flags' },
    }).then(
      ({ stdout, stderr }) => ({ code: 0, out: stdout + stderr }),
      (e: { code: number | string; stdout?: string; stderr?: string }) => {
        if (typeof e.code === 'string') throw e; // make itself did not run
        return { code: e.code, out: `${e.stdout}${e.stderr}` };
      },
    );
    return { ...result, calls: (await readFile(log, 'utf-8')).trim().split('\n') };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('emptying the flags from the Makefile', () => {
  it('changes `flags` to hold none, and says nothing', async () => {
    expect(await emptyFlags({})).toEqual({ code: 0, out: '', calls: [...READ, PATCH] });
  });

  it('asks the cluster whether it may, changing nothing', async () => {
    expect((await emptyFlags({}, '--dry-run=server')).calls).toEqual([...READ, `${PATCH} --dry-run=server`]);
  });

  it('has nothing to empty on a cluster with no `flags`, or not its kind yet', async () => {
    expect(await emptyFlags({ flags: false })).toEqual({ code: 0, out: '', calls: READ });
    expect(await emptyFlags({ kind: false })).toEqual({ code: 0, out: '', calls: READ.slice(0, 1) });
  });

  it.each(['kind', 'flags', 'patch'] as const)('fails, and says why, when the cluster fails it: %s', async (fails) => {
    const { code, out } = await emptyFlags({ fails });
    expect(code).not.toBe(0);
    expect(out).toContain('Unable to connect to the server');
  });
});

it('asks before the store goes, and empties them before anything else that could fail after it', async () => {
  const { stdout } = await promisify(execFile)('make', ['-n', 'real-store'], { env });
  const at = [
    '--dry-run=server',
    'packages/store/src/real-store.ts',
    '"value":{}}]\'  >/dev/null',
    'the flags are not: run this again',
    '-n runners delete',
  ].map((step) => stdout.indexOf(step));
  expect(at).not.toContain(-1);
  expect(at).toEqual([...at].sort((a, b) => a - b));
});

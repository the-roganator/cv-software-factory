/**
 * The shared set-ups the simulation puts back on top of the code under test (`restagedSetUps`), on a small repository
 * that stands for the built baseline once the code is on it: its tests as the baseline has them, as the code under test
 * leaves its tests out, and its config file as the code leaves it.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { lackedBy, localSetUps, restagedSetUps } from './baseline.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

// Written as 95-dependabot-keeps-postgres is: on the config as the change trims it, and on the change's own test.
const ON_THE_CHANGE = `# keeps an entry, written on the change
diff --git a/config.yml b/config.yml
--- a/config.yml
+++ b/config.yml
@@ -1,2 +1,3 @@
 updates:
   - kept
+  - postgres
diff --git a/scripts/config.test.ts b/scripts/config.test.ts
--- a/scripts/config.test.ts
+++ b/scripts/config.test.ts
@@ -1 +1,2 @@
 expect(updates).toEqual(['kept']);
+// and postgres
`;
// One that writes only files the code under test does not change.
const ELSEWHERE = `# another\ndiff --git a/other b/other\n--- a/other\n+++ b/other\n@@ -1 +1 @@\n-a\n+b\n`;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'restaged-'));
  dirs.push(root);
  const shared = join(root, 'staged');
  mkdirSync(shared);
  writeFileSync(join(shared, '95-on-the-change.patch'), ON_THE_CHANGE);
  writeFileSync(join(shared, '10-elsewhere.patch'), ELSEWHERE);
  writeFileSync(join(shared, '20-not-built.patch'), ON_THE_CHANGE.replace('# keeps', '# not in the baseline'));
  const tree = join(root, 'tree');
  mkdirSync(join(tree, 'scripts'), { recursive: true });
  // The code's config, trimmed; the test as main had it, before the change rewrote it.
  writeFileSync(join(tree, 'config.yml'), 'updates:\n  - kept\n');
  writeFileSync(join(tree, 'scripts/config.test.ts'), "expect(updates).toEqual(['kept', 'dropped']);\n");
  writeFileSync(join(tree, 'other'), 'a\n');
  const git = (...args: string[]) => spawnSync('git', args, { cwd: tree, encoding: 'utf8', env });
  git('init', '-q');
  return { shared, tree, git };
}

describe('the shared set-ups put back on top of the code under test', () => {
  it('are the built ones that write a file the code changes, without their tests, and apply on its tree', () => {
    const { shared, tree, git } = fixture();
    const sets = restagedSetUps(shared, new Set(['config.yml']), (name) => name !== '20-not-built');
    expect(sets.map((set) => [set.name, set.why])).toEqual([
      ['95-on-the-change', 'keeps an entry, written on the change'],
    ]);
    const [set] = sets;
    expect(set?.diff).toContain('diff --git a/config.yml ');
    expect(set?.diff).not.toContain('config.test.ts');
    const patch = join(tree, '..', 'restaged.patch');
    writeFileSync(patch, set?.diff ?? '');
    const applied = git('apply', '--check', patch);
    expect(applied.status, applied.stderr).toBe(0);
  });
});

describe('the local patches a built baseline has', () => {
  it('are taken out where they write a file the code changes, their tests left, and the tracked set-ups are not', () => {
    const { tree, git } = fixture();
    const commit = (subject: string) => {
      git('add', '--all');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', subject);
    };
    commit('feat: main');
    writeFileSync(join(tree, 'config.yml'), 'updates:\n  - tried\n');
    writeFileSync(join(tree, 'scripts/config.test.ts'), "expect(updates).toEqual(['tried']);\n");
    commit('chore(scratch): staged, 90-being-tried');
    writeFileSync(join(tree, 'config.yml'), 'updates:\n  - tried\n  - postgres\n');
    commit('chore(scratch): staged, 95-dependabot-keeps-postgres');
    const taken = (file: string) => localSetUps(tree, 'HEAD', new Set([file]));
    expect(taken('config.yml').map((set) => set.name)).toEqual(['90-being-tried']);
    expect(taken('config.yml')[0]?.diff).not.toContain('config.test.ts');
    expect(taken('other')).toEqual([]);
  });
});

describe('what main has that the built baseline lacks', () => {
  it('is each commit since that a simulation would run, and none of tests or of the harness alone', () => {
    const { tree, git } = fixture();
    const commit = (file: string, subject: string) => {
      mkdirSync(dirname(join(tree, file)), { recursive: true });
      writeFileSync(join(tree, file), `${subject}\n`);
      git('add', '--all');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', subject);
      return git('rev-parse', 'HEAD').stdout.trim();
    };
    const built = commit('scripts/scan.ts', 'feat: the scan');
    commit('scripts/scan.ts', 'fix: the scan');
    commit('scripts/scan.test.ts', 'test: the scan');
    const main = commit('.claude/skills/patching-harness/sim/run.ts', 'fix: the harness');
    expect(lackedBy(tree, built, main).map((line) => line.replace(/^\S+ /, ''))).toEqual(['fix: the scan']);
    expect(lackedBy(tree, main, main)).toEqual([]);
  });
});

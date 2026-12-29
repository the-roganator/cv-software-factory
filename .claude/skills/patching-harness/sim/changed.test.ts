/** The tests picked for what changed (`changed.ts`): its map against the files and tests there are, and its reading of git. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, matchesGlob } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BUDGETS } from '../../../../policy/budgets.ts';
import { CHECKOUT } from './baseline.ts';
import { changedFiles, pickFor, ROWS } from './changed.ts';
import { pickOf } from './run.ts';

const dir = mkdtempSync(join(tmpdir(), 'changed-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the map', () => {
  const files = execFileSync('git', ['ls-files'], { cwd: CHECKOUT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\n')
    .filter(Boolean);

  it('names files that exist, each name of a pattern’s list among them', () => {
    const each = (glob: string) => {
      const [, before, names, after] = /^(.*)\{(.*)\}(.*)$/.exec(glob) ?? [];
      return names === undefined ? [glob] : names.split(',').map((name) => `${before}${name}${after}`);
    };
    const globs = ROWS.flatMap((row) => row.files.flatMap(each));
    expect(globs.filter((glob) => !files.some((file) => matchesGlob(file, glob)))).toEqual([]);
  });

  it('names tests the simulation runs, or what proves a row with none', () => {
    for (const row of ROWS) {
      for (const id of row.tests) expect(() => pickOf([id]), `${row.what}: ${id}`).not.toThrow();
      expect(Boolean(row.tests.length) !== Boolean(row.by), row.what).toBe(true);
    }
  });

  it('has a row for every file with a budget of patching’s', () => {
    expect(pickFor(Object.keys(BUDGETS)).unmatched).toEqual([]);
  });
});

describe('a pick', () => {
  it('is every matching row’s tests, once each, and says why', () => {
    const pick = pickFor(['apps/factory/src/github/made.ts', 'README.md']);
    expect(pick.tests).toEqual(expect.arrayContaining(['40', 'C', 'W6', '14b']));
    expect(new Set(pick.tests).size).toBe(pick.tests.length);
    expect(pick.why.map((line) => line.split(':')[0])).toEqual([
      'what the pin step says of a refusal (apps/factory/src/github/made.ts)',
      "the pin watch and the worker's queue (apps/factory/src/github/made.ts)",
    ]);
    expect(pick.unmatched).toEqual([]);
  });

  it('names every file with no row, but unit tests and prose', () => {
    const pick = pickFor([
      'apps/factory/src/github/poller.ts',
      'apps/factory/test/github/pins.test.ts',
      '.claude/skills/patching-harness/core/verdict.ts',
      '.claude/skills/patching-harness/core/verdict.test.ts',
      '.claude/skills/patching-harness/sim/scenarios/factory-1.test.ts',
      '.claude/skills/patching-harness/TESTS.md',
      'apps/factory/src/logs/watcher.ts',
      'packages/events/src/index.ts',
    ]);
    expect(pick.tests).toEqual([]);
    expect(pick.why).toEqual(['the log watcher (apps/factory/src/logs/watcher.ts): no test: make check']);
    expect(pick.unmatched).toEqual([
      'apps/factory/src/github/poller.ts',
      '.claude/skills/patching-harness/core/verdict.ts',
      '.claude/skills/patching-harness/sim/scenarios/factory-1.test.ts',
      'packages/events/src/index.ts',
    ]);
  });
});

it('reads what a branch changed from where it left main: committed, uncommitted, untracked and deleted', () => {
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: dir,
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
      stdio: 'pipe',
    });
  const commit = (file: string) => {
    writeFileSync(join(dir, file), `${file}\n`);
    git('add', '--all');
    git('commit', '-q', '-m', file);
  };
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, '.gitignore'), 'ignored\n');
  for (const file of ['still', 'edited', 'deleted']) commit(file);
  git('checkout', '-q', '-b', 'branch');
  commit('committed');
  git('checkout', '-q', 'main');
  commit('on main since');
  git('checkout', '-q', 'branch');
  writeFileSync(join(dir, 'edited'), 'now\n');
  writeFileSync(join(dir, 'new'), 'now\n');
  writeFileSync(join(dir, 'ignored'), 'now\n');
  rmSync(join(dir, 'deleted'));
  expect(changedFiles(dir, 'main')).toEqual(['committed', 'deleted', 'edited', 'new']);
});

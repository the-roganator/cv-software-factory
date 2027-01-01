/** The tests picked for what changed (`changed.ts`): its map against the files and tests there are, and its reading of git. */
import { execFileSync } from 'node:child_process';
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, matchesGlob } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BUDGETS } from '../../../../policy/budgets.ts';
import { CHECKOUT } from './baseline.ts';
import { changedFiles, pickFor, ROWS } from './changed.ts';
import { CAMPAIGN, OWN, pickOf } from './run.ts';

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
    const globs = ROWS.flatMap((row) => [...row.files, ...(row.except ?? [])].flatMap(each));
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

  it('has a row for every file of the simulation’s a scenario loads, but the picker', () => {
    const SIM = '.claude/skills/patching-harness/sim/';
    const loaded = new Set<string>();
    const load = (file: string) => {
      if (!file.startsWith(SIM) || loaded.has(file)) return;
      loaded.add(file);
      const text = readFileSync(join(CHECKOUT, file), 'utf8');
      for (const [, path = ''] of text.matchAll(/(?:from|import) '(\.[^']+)'/g)) load(join(dirname(file), path));
    };
    for (const file of files) if (file.startsWith(`${SIM}scenarios/`)) load(file);
    expect(loaded).toContain(`${SIM}orchestrator/loop.ts`);
    const { unmatched } = pickFor([...loaded].filter((file) => !file.startsWith(`${SIM}scenarios/`)));
    // run.ts, whose list of tests the whole campaign reads, imports it.
    expect(unmatched).toEqual([`${SIM}changed.ts`]);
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

  it('is every test the simulation runs, for what every scenario runs on', () => {
    const sim = (file: string) => `.claude/skills/patching-harness/sim/${file}`;
    for (const file of ['orchestrator/loop.ts', 'github/queue.ts', 'world/world.ts', 'runner/shims/gh', 'join.ts']) {
      const { groups, files } = pickOf(pickFor([sim(file)]).tests);
      expect(new Set(files), file).toEqual(new Set(Object.values(OWN)));
      // And 25, which the campaign leaves to a file of its own.
      expect(groups.flat().sort(), file).toEqual([...CAMPAIGN.filter((id) => !OWN[id]), '25'].sort());
    }
    // The files `make sim` alone runs besides: campaigns of tests the groups run, and the one that runs what it is told.
    const folder = join(CHECKOUT, sim(''));
    const own = new Set(Object.values(OWN).map((file) => join(folder, 'scenarios', file)));
    const run = globSync(['scenarios/*.test.ts', '**/*.db.test.ts'], { cwd: folder }).sort();
    expect(run.filter((file) => !own.has(join(folder, file)))).toEqual(
      ['1', '2', '25', '27', '5', 'N6', 'campaign', 'forged', 'lockfile']
        .map((name) => `scenarios/factory-${name}.test.ts`)
        .concat('scenarios/only.test.ts'),
    );
    const unused = ['changed.ts', 'mutants/wait-none.patch', 'world/record/npm.ts', 'github/fixture.ts'].map(sim);
    expect(pickFor(unused)).toEqual({ tests: [], why: [], unmatched: unused });
  });

  it('names every file with no row, but unit tests and prose', () => {
    const pick = pickFor([
      'apps/factory/src/github/poller.ts',
      'apps/factory/test/github/pins.test.ts',
      '.claude/skills/patching-harness/core/verdict.ts',
      '.claude/skills/patching-harness/core/verdict.test.ts',
      '.claude/skills/patching-harness/sim/scenarios/factory-1.test.ts',
      '.claude/skills/patching-harness/sim/orchestrator/store-clock.db.test.ts',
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
      '.claude/skills/patching-harness/sim/orchestrator/store-clock.db.test.ts',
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

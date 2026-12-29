/**
 * What voids a run (`inputs.ts`): any file it reads that is not as it was when it began, on a small checkout, harness
 * and pair of clones that stand for the real ones.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { begin, type InputOptions, isVoid } from './inputs.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PAST = new Date('2026-01-01T00:00:00Z');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'inputs-'));
  dirs.push(root);
  const options = {
    harness: join(root, 'harness'),
    checkout: join(root, 'checkout'),
    work: join(root, 'work'),
    base: 'HEAD',
    mutant: undefined as string | undefined,
    app: undefined,
  } satisfies InputOptions;
  // Written in the past, so an edit in the same instant as the fixture is still later.
  const write = (path: string, text: string, at?: Date) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    if (at) utimesSync(join(root, path), at, at);
  };
  const git = (dir: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: join(root, dir),
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
      stdio: 'pipe',
    });
  for (const file of [
    'harness/core/verdict.ts',
    'harness/core/verdict.test.ts',
    'harness/TESTS.md',
    'harness/sim/scenarios/factory-1.test.ts',
    'harness/sim/mutants/ours.patch',
    'harness/sim/mutants/another.patch',
    'checkout/apps/scan.ts',
    'checkout/apps/scan.test.ts',
    'checkout/packages/store/test/postgres.ts',
    'work/factory/a',
    'work/app/a',
  ])
    write(file, 'as it was\n', PAST);
  for (const dir of ['checkout', 'work/factory', 'work/app']) {
    git(dir, 'init', '-q');
    git(dir, 'add', '--all');
    git(dir, 'commit', '-q', '-m', 'the start');
  }
  return { root, options, write, git, begin: () => begin(options, join(root, 'live')) };
}

const why = (end: () => void): string => {
  try {
    end();
  } catch (error) {
    return (error as Error).message;
  }
  return '';
};

it('lets a run stand whose files stood still, whatever else changed', () => {
  const { write, git, begin } = fixture();
  const end = begin();
  // A unit test, prose, another's mutant, the product's tests, a file git does not track, and a commit of what stands.
  write('harness/core/verdict.test.ts', 'edited\n');
  write('harness/TESTS.md', 'edited\n');
  write('harness/sim/mutants/another.patch', 'edited\n');
  write('checkout/apps/scan.test.ts', 'edited\n');
  write('checkout/apps/new.ts', 'new\n');
  git('checkout', 'commit', '-q', '--allow-empty', '-m', 'the same files');
  expect(why(end)).toBe('');
});

it('voids a run whose harness, scenario, code or baseline changed, naming each', () => {
  const { root, write, git, begin } = fixture();
  const end = begin();
  write('harness/core/verdict.ts', 'edited\n');
  write('harness/sim/scenarios/factory-1.test.ts', 'edited\n');
  write('harness/core/new.ts', 'new\n');
  write('checkout/apps/scan.ts', 'edited\n');
  git('work/app', 'commit', '-q', '--allow-empty', '-m', 'built again');
  const said = why(end);
  expect(isVoid(said)).toBe(true);
  expect(said.split('\n  ').slice(1)).toEqual([
    join(root, 'checkout/apps/scan.ts'),
    `${join(root, 'harness/core/new.ts')} (new)`,
    join(root, 'harness/core/verdict.ts'),
    join(root, 'harness/sim/scenarios/factory-1.test.ts'),
    `${join(root, 'work/app')}'s commit`,
  ]);
});

it('voids a run on an edit undone before its end, and on one to the mutant it is of', () => {
  const { root, options, write, begin } = fixture();
  options.mutant = join(root, 'harness/sim/mutants/ours.patch');
  const end = begin();
  write('checkout/apps/scan.ts', 'edited\n');
  write('checkout/apps/scan.ts', 'as it was\n');
  write('harness/sim/mutants/ours.patch', 'edited\n');
  expect(why(end)).toContain('scan.ts (written again, and now as it was at the start)');
  expect(why(end)).toContain('ours.patch');
});

it('voids a run whose code under test is another diff though no file was written, as when main moves', () => {
  const { options, write, git, begin } = fixture();
  write('checkout/apps/scan.ts', 'the change\n', PAST);
  git('checkout', 'commit', '-q', '-am', 'the change');
  options.base = 'under-test';
  git('checkout', 'branch', 'under-test', 'HEAD~1');
  const end = begin();
  git('checkout', 'branch', '-f', 'under-test', 'HEAD');
  expect(why(end)).toContain('apps/scan.ts');
});

it('cannot see a file moved away and put back with its time', () => {
  const { root, write, begin } = fixture();
  const file = join(root, 'harness/core/verdict.ts');
  const end = begin();
  renameSync(file, `${file}.md`);
  copyFileSync(`${file}.md`, file);
  write('harness/core/verdict.ts', 'edited\n');
  rmSync(file);
  renameSync(`${file}.md`, file);
  expect(why(end)).toBe('');
});

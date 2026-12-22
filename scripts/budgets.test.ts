import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUDGETS } from '../policy/budgets.ts';
import { longestComment, measure } from './budgets.ts';
import { SCRATCH_COPY } from './scratch-copy.ts';

const ROOT = resolve(import.meta.dirname, '..');

describe('patching’s budgets (policy/budgets.ts)', () => {
  // A scratch copy's set-ups add lines to the scan (the staged advisory of patching's tests 37 and 38), which are
  // no part of this repository's code: the numbers are held here, not there.
  it.skipIf(SCRATCH_COPY)(
    'holds every file to its budget, and no budget is looser than its file',
    () => {
      const measured = measure(Object.keys(BUDGETS));
      const off = Object.entries(BUDGETS).flatMap(([file, budget]) =>
        (Object.keys(budget) as (keyof typeof budget)[])
          .filter((key) => measured[file]?.[key] !== budget[key])
          .map((key) => `${file} ${key}: ${measured[file]?.[key]}, its budget ${budget[key]}`),
      );
      expect(off, 'a rise is mended in the code; a fall is written into policy/budgets.ts').toEqual([]);
    },
    60_000,
  );

  it('budgets every source file of the scan and of patching', () => {
    const files = execFileSync(
      'git',
      ['ls-files', 'apps/factory/src/vulnerabilities/*.ts', 'apps/factory/src/patching/*.ts'],
      { cwd: ROOT, encoding: 'utf8' },
    )
      .split('\n')
      .filter((file) => file && !file.endsWith('.test.ts'));
    expect(files.filter((file) => !(file in BUDGETS))).toEqual([]);
  });

  it('counts a block of comment by its lines, of either kind', () => {
    expect(longestComment('const a = 1;\n// one\n// two\nconst b = 2;\n')).toBe(2);
    expect(longestComment('/**\n * one\n * two\n */\nexport const c = 3; // not a block\n')).toBe(4);
    expect(longestComment('/* one line */\n// and one\nx();\n')).toBe(2);
  });
});

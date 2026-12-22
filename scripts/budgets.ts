/**
 * What each file `policy/budgets.ts` names measures: its lines, its longest function, its most complex function, by
 * Biome's own rules, and its longest block of comment. `scripts/budgets.test.ts` holds each to its budget.
 *
 *     node scripts/budgets.ts        # every budgeted file's numbers, as policy/budgets.ts writes them
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BUDGETS, type Budget } from '../policy/budgets.ts';

const ROOT = resolve(import.meta.dirname, '..');

// Every function reported, with its number in the message: Biome's rules at their lowest limits.
const MEASURE = {
  formatter: { enabled: false },
  assist: { enabled: false },
  linter: {
    rules: {
      recommended: false,
      complexity: {
        noExcessiveCognitiveComplexity: { level: 'error', options: { maxAllowedComplexity: 1 } },
        noExcessiveLinesPerFunction: { level: 'error', options: { maxLines: 1 } },
      },
    },
  },
};

interface Diagnostic {
  category: string;
  message: string;
  location: { path: string };
}

/** The longest run of lines that hold only comment. */
export function longestComment(text: string): number {
  let longest = 0;
  let run = 0;
  let inBlock = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const comment = inBlock || line.startsWith('//') || line.startsWith('/*');
    if (line.startsWith('/*') && !line.includes('*/')) inBlock = true;
    else if (inBlock && line.includes('*/')) inBlock = false;
    run = comment ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return longest;
}

/** Biome's report of every function in the files: its complexity, and its length. */
export function functions(files: string[]): { file: string; rule: 'complexity' | 'function'; n: number }[] {
  const dir = mkdtempSync(join(tmpdir(), 'budgets-'));
  try {
    writeFileSync(join(dir, 'biome.json'), JSON.stringify(MEASURE));
    // Biome exits 1 as every function is over the limits: its report is the answer.
    const lint = spawnSync(
      join(ROOT, 'node_modules/.bin/biome'),
      ['lint', `--config-path=${dir}`, '--max-diagnostics=none', '--reporter=json', ...files],
      { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
    );
    const { diagnostics } = JSON.parse(lint.stdout) as { diagnostics: Diagnostic[] };
    return diagnostics.flatMap(({ category, message, location }) => {
      const n = Number(/\((\d+)\)|of (\d+)/.exec(message)?.slice(1).find(Boolean));
      const rule = category.endsWith('noExcessiveCognitiveComplexity')
        ? 'complexity'
        : category.endsWith('noExcessiveLinesPerFunction')
          ? 'function'
          : undefined;
      return rule && n ? [{ file: location.path, rule, n } as const] : [];
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function measure(files: string[]): Record<string, Budget> {
  const numbers: Record<string, Budget> = {};
  for (const file of files) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    numbers[file] = { lines: text.split('\n').length - 1, function: 0, complexity: 0, comment: longestComment(text) };
  }
  for (const { file, rule, n } of functions(files)) {
    const found = numbers[file];
    if (found) found[rule] = Math.max(found[rule], n);
  }
  return numbers;
}

if (import.meta.main) {
  const files = Object.keys(BUDGETS);
  for (const [file, n] of Object.entries(measure(files))) {
    console.log(
      `  '${file}': { lines: ${n.lines}, function: ${n.function}, complexity: ${n.complexity}, comment: ${n.comment} },`,
    );
  }
  const complex = functions(files).filter(({ rule }) => rule === 'complexity');
  const lines = files.reduce((sum, file) => sum + readFileSync(join(ROOT, file), 'utf8').split('\n').length - 1, 0);
  console.log(
    `// ${files.length} files, ${lines} lines, ${complex.filter(({ n }) => n > 15).length} functions over a complexity of 15, the worst ${Math.max(...complex.map(({ n }) => n))}`,
  );
}

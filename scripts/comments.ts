/**
 * Every tracked file's longest block of comment, which `policy/comments.ts` holds to a limit and
 * `scripts/comments.test.ts` checks ([comments](../CONTRIBUTING.md#comments)).
 *
 *     node scripts/comments.ts        # the files over the limit, as policy/comments.ts writes them
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { COMMENT_LINES } from '../policy/comments.ts';

const ROOT = resolve(import.meta.dirname, '..');

/** The files whose comments start `//` or sit between `/*` and its end, and those whose comments start `#`. */
const SLASHED = /\.(ts|tsx|css)$/;
const HASHED = /\.(ya?ml|sh|toml|env)$|(^|\/)(Makefile|Dockerfile[^/]*)$/;

/** The longest run of lines that hold only comment: a `#` file's shebang is not one. */
export function longestComment(text: string, hashed = false): number {
  let longest = 0;
  let run = 0;
  let inBlock = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const comment = hashed
      ? line.startsWith('#') && !line.startsWith('#!')
      : inBlock || line.startsWith('//') || line.startsWith('/*');
    if (!hashed && line.startsWith('/*') && !line.includes('*/')) inBlock = true;
    else if (inBlock && line.includes('*/')) inBlock = false;
    run = comment ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return longest;
}

/** Each tracked file whose longest block of comment is over the limit, and that block's lines. */
export function over(): Record<string, number> {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const found: Record<string, number> = {};
  for (const file of tracked.split('\0').sort()) {
    const hashed = HASHED.test(file);
    if (!hashed && !SLASHED.test(file)) continue;
    const longest = longestComment(readFileSync(join(ROOT, file), 'utf8'), hashed);
    if (longest > COMMENT_LINES) found[file] = longest;
  }
  return found;
}

if (import.meta.main) {
  for (const [file, lines] of Object.entries(over())) console.log(`  '${file}': ${lines},`);
}

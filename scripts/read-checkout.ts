/**
 * A checkout read as the files it is, for a script that holds a secret (scripts/pins.ts): what no tool has written to,
 * which a tool's answer is then compared with.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The commit a checkout is at, read from its `.git` as the files they are: git itself would run as this job's user,
 * who holds the key.
 */
export function headOf(checkout: string): string {
  const read = (file: string) => {
    try {
      return readFileSync(join(checkout, '.git', file), 'utf-8').trim();
    } catch {
      return '';
    }
  };
  const head = read('HEAD');
  const ref = /^ref: (refs\/[\w./-]+)$/.exec(head)?.[1];
  const packed = () =>
    read('packed-refs')
      .split('\n')
      .find((line) => line.endsWith(` ${ref}`))
      ?.split(' ')[0];
  const commit = ref ? read(ref) || packed() : head;
  if (!commit || !/^[0-9a-f]{40}$/.test(commit)) throw new Error('the checkout to make the moves on is at no commit');
  return commit;
}

/** A file's text in a checkout, or undefined where it holds none there: a link, or a path through one, is none. */
export function textAt(checkout: string, path: string): string | undefined {
  try {
    const file = join(realpathSync(checkout), path);
    return realpathSync(file) === file ? readFileSync(file, 'utf-8') : undefined;
  } catch {
    return undefined;
  }
}

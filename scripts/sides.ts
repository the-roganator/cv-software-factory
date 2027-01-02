/**
 * The two sides of what a merge makes, read by git as data: the commit it merges onto and the tree it makes there. The
 * review gate's move job (scripts/moves.ts) asks for them (`sidesOf`), and git, which reads the pull request's commits,
 * runs in the sandbox (scripts/sandbox.ts), as this file's own program. Nothing it fetched is kept: the answer is text.
 *
 * The pin step is another program, run after this one has ended (derive-in-sandbox.ts), so no tool it runs can touch what
 * its files are compared with.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { gitBytesIn, gitIn } from './derive.ts';
import { type Changed, exactText, hunkLines, rawEntries } from './move.ts';
import { answering, fieldsOf, isPath, misshapen, sandboxed } from './sandbox.ts';

/**
 * What a merge is judged on: a pull request's head merged onto main's tip, from their merge base; or the merge queue's
 * commit for it, onto the commit it was made on, main's tip with every entry ahead of it in the queue.
 */
export type Merge = { base: string; mergeBase: string; head: string } | { queue: string };

/** What the program is asked: where to fetch the merge from, and the files to read at the commit it merges onto. */
export interface SidesAsked {
  source: string;
  merge: Merge;
  paths: readonly string[];
}

/** The two sides: the commit merged onto, every file that differs there, and the text of each file asked for. */
export interface Sides {
  base: string;
  changed: Changed[];
  texts: Map<string, string>;
}

/** What git was doing when it failed, as the program answers it: never git's words. */
const STAGES = {
  fetch: 'git could not fetch the commits',
  merge: 'git could not make the merge',
  read: 'git could not read what the merge changes',
} as const;
type Stage = keyof typeof STAGES;

const SHA = /^[0-9a-f]{40}$/;

/** What the program answers, as JSON: the sides, a head that conflicts with what it merges onto, or what failed. */
type Answer =
  | { base: string; changed: Changed[]; texts: { path: string; text: string }[] }
  | { conflict: true }
  | { failed: Stage };

/** The program: the sides, read in a folder of its own. */
export async function readSides({ source, merge, paths }: SidesAsked, work: string): Promise<Answer> {
  const repo = join(work, 'repo');
  mkdirSync(repo);
  const git = gitIn(repo);
  const bytes = gitBytesIn(repo);
  const sha = async (rev: string) => {
    const said = (await git('rev-parse', '--verify', '--quiet', rev)).trim();
    if (!SHA.test(said)) throw new Error(`git names no commit ${rev}`);
    return said;
  };
  let stage: Stage = 'fetch';
  try {
    await git('init', '--quiet');
    const shas = 'queue' in merge ? [merge.queue] : [...new Set([merge.base, merge.mergeBase, merge.head])];
    // The queue's commit with the one it was made on.
    const depth = 'queue' in merge ? '--depth=2' : '--depth=1';
    await git('fetch', '--quiet', depth, '--no-tags', source, ...shas);
    stage = 'merge';
    let [base, tree] = ['', ''];
    if ('queue' in merge) {
      // What the queue merges is its commit's own tree, on its first parent: the entries ahead of it are in that
      // parent, so the moves are made on what they leave, and a combination nothing derived is no move.
      base = await sha(`${merge.queue}^1`);
      tree = await sha(`${merge.queue}^{tree}`);
    } else {
      base = merge.base;
      // What the merge makes: the head's change onto the base's tip, from their merge base. git exits 1 for a conflict
      // alone, which is an answer, as it is no move; anything else is git's failure.
      const made = await git('merge-tree', '--write-tree', `--merge-base=${merge.mergeBase}`, base, merge.head).catch(
        (error: { code?: unknown }) => (error.code === 1 ? undefined : Promise.reject(error)),
      );
      if (made === undefined) return { conflict: true };
      tree = made.trim().split('\n')[0] ?? '';
      if (!SHA.test(tree)) throw new Error('git wrote no tree of the merge');
    }
    stage = 'read';
    // Each blob as git stores it, its bytes: no filter or driver runs, and nothing is decoded but strictly
    // (`exactText`), null where it is not UTF-8. A path not there is undefined.
    const blob = (rev: string, path: string) =>
      bytes('cat-file', 'blob', `${rev}:${path}`).then(
        (stdout) => exactText(stdout),
        () => undefined,
      );
    const raw = await git('diff', '--raw', '--no-renames', '--no-abbrev', base, tree);
    const changed: Changed[] = await Promise.all(
      rawEntries(raw).map(async (entry) => ({
        ...entry,
        base: await blob(base, entry.path),
        head: await blob(tree, entry.path),
        rewrites: hunkLines(await git('diff', '-U0', '--no-renames', '--no-ext-diff', base, tree, '--', entry.path)),
      })),
    );
    const texts = await Promise.all(paths.map(async (path) => ({ path, text: await blob(base, path) })));
    const held = texts.flatMap(({ path, text }) => (typeof text === 'string' ? [{ path, text }] : []));
    return { base, changed, texts: held };
  } catch {
    return { failed: stage };
  }
}

const isText = (value: unknown) => value === undefined || value === null || typeof value === 'string';
const isLine = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 1;

/** Whether a value is a file the merge changes, as the program answers one. */
function isChanged(value: unknown): value is Changed {
  const file = fieldsOf(value);
  return (
    isPath(file.path) &&
    typeof file.status === 'string' &&
    /^[A-Z]$/.test(file.status) &&
    Array.isArray(file.modes) &&
    file.modes.length === 2 &&
    file.modes.every((mode) => typeof mode === 'string' && /^[0-7]{6}$/.test(mode)) &&
    isText(file.base) &&
    isText(file.head) &&
    Array.isArray(file.rewrites) &&
    file.rewrites.every(isLine)
  );
}

/** The program's answer held to its shape: the sides, `conflict`, or a throw that says what failed and quotes nothing. */
export function sidesIn(answer: Record<string, unknown>, asked: SidesAsked): Sides | 'conflict' {
  if (answer.conflict === true) return 'conflict';
  if (typeof answer.failed === 'string' && Object.hasOwn(STAGES, answer.failed))
    throw new Error(STAGES[answer.failed as Stage]);
  const { base, changed, texts } = answer;
  const onto = 'queue' in asked.merge ? undefined : asked.merge.base;
  if (typeof base !== 'string' || !SHA.test(base) || base !== (onto ?? base)) throw misshapen('sides.ts');
  if (!Array.isArray(changed) || !changed.every(isChanged)) throw misshapen('sides.ts');
  // Each file once: of two, the gate would judge one and compare the other.
  if (new Set(changed.map((file) => file.path)).size !== changed.length) throw misshapen('sides.ts');
  if (!Array.isArray(texts)) throw misshapen('sides.ts');
  const read = new Map<string, string>();
  for (const each of texts) {
    const { path, text } = fieldsOf(each);
    if (typeof path !== 'string' || typeof text !== 'string' || !asked.paths.includes(path) || read.has(path))
      throw misshapen('sides.ts');
    read.set(path, text);
  }
  return { base, changed, texts: read };
}

/** The sides of a merge, read in the sandbox within `timeout` seconds, or `conflict`; it throws where git failed. */
export const sidesOf = async (asked: SidesAsked, timeout: number): Promise<Sides | 'conflict'> =>
  sidesIn(await sandboxed('sides.ts', asked, timeout), asked);

if (import.meta.main) await answering((asked, work) => readSides(asked as SidesAsked, work));

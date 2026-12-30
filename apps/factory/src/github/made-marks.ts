/**
 * The marks a pin pull request names its moves by (`MADE_MARK`), and Martin's stops read from them: a move he closed
 * (`isClosed`), and one put back on `main` since it merged (`backOf`).
 *
 * A lockfile's move is marked twice over. `whole` is every version of the package before and after, which is another
 * once `main` changes any copy of it. `copies` are the copies the scan's move is of, each with its target, by the
 * state's key (`copiesOf`, vulnerabilities/marks.ts), as the diff does not show which they are.
 */
import { createHash } from 'node:crypto';
import type { Carried, Written } from './pin-words.ts';

/** The mark in a description that names each move the pull request makes. */
export const MADE_MARK = /<!-- factory: pin-made ([0-9a-f]{64}(?:,[0-9a-f]{64})*) -->/;

/** A move as its marks name it, with its place in the day. */
export interface MadeMove {
  move: number;
  /** Its name, what it moves from and what it moves to. */
  whole: string;
  copies: readonly string[];
  /** Whether it brings a version `main` does not have. */
  brings: boolean;
}

const wholeOf = (name: string, from: string | readonly string[], to: string | readonly string[]) =>
  createHash('sha256')
    .update(JSON.stringify([name, from, to]))
    .digest('hex');

/** Each move a pull request makes, as its marks name it. */
export function madeOf(carried: readonly Carried[], written?: Written): MadeMove[] {
  if (!written)
    return carried.map(({ move }) => ({
      move: move.index,
      whole: wholeOf(move.name, move.from, move.to),
      copies: [],
      brings: true,
    }));
  return written.made.steps.map(({ move, name, before, after }) => ({
    move,
    whole: wholeOf(name, before, after),
    copies: carried.find((each) => each.move.index === move)?.move.copies ?? [],
    brings: after.some((version) => !before.includes(version)),
  }));
}

/** The line of a description that holds its moves' marks, where it has any. */
export function madeLine(made: readonly MadeMove[]): string[] {
  const marks = new Set(made.flatMap((each) => [each.whole, ...each.copies]));
  return marks.size ? [`<!-- factory: pin-made ${[...marks].sort().join(',')} -->`] : [];
}

/** The marks a description holds. */
export const marksIn = (body: string | null | undefined): string[] => MADE_MARK.exec(body ?? '')?.[1]?.split(',') ?? [];

/**
 * Whether a move is one Martin closed, by the marks of what he closed: every copy it is of, each to the same target. One
 * more copy is a move he has not seen.
 */
export const isClosed = ({ whole, copies }: MadeMove, closed: ReadonlySet<string>): boolean =>
  closed.has(whole) || (copies.length > 0 && copies.every((copy) => closed.has(copy)));

/**
 * The marks that say, on a merged pull request, that a move was put back. A copy's says so only where the move brings a
 * version `main` lacks: where `main` still has the target, the merge stands, and the copy is one it left behind, or one
 * that came later, whose fix must go on.
 */
export const backOf = ({ whole, copies, brings }: MadeMove): string[] => [whole, ...(brings ? copies : [])];

/** The moves put back, by their place, each with the merged pull request `undone` gives for one of its marks. */
export const undoneBy = (made: readonly MadeMove[], undone: ReadonlyMap<string, number>) =>
  new Map(
    made.flatMap((each): [number, number][] => {
      const by = backOf(each).flatMap((mark) => undone.get(mark) ?? []);
      return by[0] === undefined ? [] : [[each.move, by[0]]];
    }),
  );

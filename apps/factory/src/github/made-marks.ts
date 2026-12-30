/**
 * The marks a pin pull request names its moves by (`MADE_MARK`), and Martin's stops read from them: a move he closed
 * (`isClosed`), and one put back on `main` since it merged (`undoneBy`).
 *
 * A lockfile's move is marked twice over. `whole` is every version of the package before and after, which is another
 * once `main` changes any copy of it. `copies` are the copies the scan's move moves, each with its target, by the
 * state's key (`copiesOf`, vulnerabilities/marks.ts), as the diff does not show which they are.
 */
import { createHash } from 'node:crypto';
import type { MarkedCopy } from '../vulnerabilities/marks.ts';
import type { Carried, Written } from './pin-words.ts';

/** The mark in a description that names each move the pull request makes. */
export const MADE_MARK = /<!-- factory: pin-made ([0-9a-f]{64}(?:,[0-9a-f]{64})*) -->/;

/** A move as its marks name it, with its place in the day. */
export interface MadeMove {
  move: number;
  /** Its name, what it moves from and what it moves to. */
  whole: string;
  copies: readonly string[];
  /** The marks that say, on a merged pull request, that `main` is back where that one found it (`backAs`). */
  back: readonly string[];
}

const digest = (...said: unknown[]) => createHash('sha256').update(JSON.stringify(said)).digest('hex');

/**
 * A copy's mark with whether `main` has its target already. After a revert that is as the merged pull request found it.
 * A copy the merge left behind, or one that came after it, is beside the target the merge brought: its fix goes on.
 */
const backAs = ({ mark, to }: MarkedCopy, before: readonly string[]) =>
  digest(
    mark,
    to.some((version) => before.includes(version)),
  );

/** Each move a pull request makes, as its marks name it. */
export function madeOf(carried: readonly Carried[], written?: Written): MadeMove[] {
  if (!written)
    return carried.map(({ move }) => {
      const whole = digest(move.name, move.from, move.to);
      return { move: move.index, whole, copies: [], back: [whole] };
    });
  return written.made.steps.map(({ move, name, before, after }) => {
    const whole = digest(name, before, after);
    const copies = carried.find((each) => each.move.index === move)?.move.copies ?? [];
    return {
      move,
      whole,
      copies: copies.map((copy) => copy.mark),
      back: [whole, ...copies.map((copy) => backAs(copy, before))],
    };
  });
}

/** The line of a description that holds its moves' marks, where it has any. */
export function madeLine(made: readonly MadeMove[]): string[] {
  const marks = new Set(made.flatMap((each) => [...each.copies, ...each.back]));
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
 * The moves put back, by their place, each with the merged pull request `undone` gives for one of its marks: one copy
 * put back holds its move, which would move it again.
 */
export const undoneBy = (made: readonly MadeMove[], undone: ReadonlyMap<string, number>) =>
  new Map(
    made.flatMap((each): [number, number][] => {
      const by = each.back.flatMap((mark) => undone.get(mark) ?? []);
      return by[0] === undefined ? [] : [[each.move, by[0]]];
    }),
  );

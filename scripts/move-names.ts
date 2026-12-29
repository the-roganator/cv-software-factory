/**
 * How the review gate's title names the moves it passed (move.ts), never a lockfile's package. Imports only the scan's
 * own grammar, so the gate loads it with nothing installed (imports.test.ts).
 */
import { readTarget } from '../apps/factory/src/vulnerabilities/fixes.ts';
import type { ReadMove } from '../apps/factory/src/vulnerabilities/read-moves.ts';

/**
 * Moves as a title names them, each once: those of a lockfile share one name, which withholds the package, so they are
 * said as a count ("14 packages in `pnpm-lock.yaml`"): of packages, by their marks, as two copies of one are two moves.
 */
export function namesOf(moves: readonly ReadMove[], nameOf: (move: ReadMove) => string): string {
  const marks = new Map<string, Set<string | undefined>>();
  for (const move of moves) {
    const name = move.lockfile ? move.name : nameOf(move);
    marks.set(name, (marks.get(name) ?? new Set()).add(move.mark));
  }
  return [...marks]
    .map(([name, { size }]) => (size > 1 ? name.replace(/^a package /, `${size} packages `) : name))
    .join(', ');
}

/** A target as a title names it: a tag without its digest, a chart's or a package's version. */
export function shortTarget(to: string): string {
  const target = readTarget(to);
  switch (target?.kind) {
    case 'image':
      return target.tag;
    case 'chart':
      return target.version;
    case 'k3s':
      return target.release;
    case 'version':
      return target.versions.join(' and ');
    default:
      return to;
  }
}

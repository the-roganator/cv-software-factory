/**
 * The marks of a lockfile's move, by which a public issue or description names it: digested with the state's key, so
 * each says nothing of the package, or of which copies of it the scan found, to anyone without the key. The scan's
 * scripts load this with nothing installed.
 */
import { createHmac } from 'node:crypto';
import { readTarget } from './fixes.ts';
import type { Withheld } from './read-moves.ts';
import { lineOf } from './versions.ts';

const digest = (key: Buffer, ...said: unknown[]) =>
  createHmac('sha256', key).update(JSON.stringify(said)).digest('hex');

/** A lockfile's move's or wait's mark (`ReadMove.mark`): its repository, package and files. */
export function markOf(key: Buffer, repo: string, withheld: Withheld): string {
  const files = [...new Set(withheld.pins.map((pin) => pin.file))].sort();
  return digest(key, 'lockfile move', repo, withheld.package, files).slice(0, 12);
}

/** A copy of a package that a lockfile's move moves: its mark, its version, and what it moves to. */
export interface MarkedCopy {
  mark: string;
  from: string;
  to: string[];
}

/**
 * The copies a lockfile's move moves (`ReadMove.copies`), as the pin step does (`movePackage`, apps/runner/src/pins.ts):
 * each that has a target on its own line, to that, or, where none has, each to the whole target, as a major's. A copy's
 * mark is of its version and target alone, whatever the lockfile's other copies of the package become.
 */
export function copiesOf(key: Buffer, repo: string, { package: name, from, to }: Withheld): MarkedCopy[] {
  const target = readTarget(to);
  const versions = target?.kind === 'version' ? target.versions : [];
  const all = from.split(', ').map((copy) => ({ copy, to: versions.filter((each) => lineOf(each) === lineOf(copy)) }));
  const own = all.filter((each) => each.to.length);
  const moved = own.length ? own : all.map(({ copy }) => ({ copy, to: versions }));
  return moved.map(({ copy, to }) => ({ mark: digest(key, 'lockfile copy', repo, name, copy, to), from: copy, to }));
}

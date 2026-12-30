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

/**
 * A mark for each copy a lockfile's move is of (`ReadMove.copies`): its version and what it moves to, the target on its
 * own line, or the whole of it where none is, as a major's. It stays while that target does, whatever the lockfile's
 * other copies of the package become.
 */
export function copiesOf(key: Buffer, repo: string, { package: name, from, to }: Withheld): string[] {
  const target = readTarget(to);
  const versions = target?.kind === 'version' ? target.versions : [];
  return from.split(', ').map((copy) => {
    const own = versions.filter((version) => lineOf(version) === lineOf(copy));
    return digest(key, 'lockfile copy', repo, name, copy, own.length ? own : versions);
  });
}

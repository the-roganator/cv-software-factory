/**
 * A move of the scan's as the pin step is given it (`moveOf`): its name and ecosystem, and what it moves from and to,
 * each as one word. What the scan's pin step and the review gate make a move by (github/made.ts, scripts/move.ts).
 *
 * A function of the read alone, which imports only the scan's own grammar, so the gate's scripts load it with nothing
 * installed (scripts/imports.test.ts).
 */
import type { Move } from '../../../runner/src/pins.ts';
import { readTarget, type Target } from '../vulnerabilities/fixes.ts';
import type { ReadMove } from '../vulnerabilities/read-moves.ts';

/** A target as one word: a version, or several joined; an image's tag and digest; a tool's version. */
function targetWord(target: Target | undefined): string | undefined {
  switch (target?.kind) {
    case 'version':
      return target.versions.join(',');
    case 'image':
      return `${target.tag}@${target.digest}`;
    case 'tool':
      return target.version;
    default:
      // A chart, k3s, or a line no longer built: no move the pin step makes.
      return undefined;
  }
}

/** The release a tag or a version starts with: `24.22.2-alpine3.24` is Node 24.22.2. */
const releaseOf = (text: string) => /^v?(\d+\.\d+\.\d+)(?![\d.])/.exec(text)?.[1];

/**
 * A move of the build stage's image (`node`, pinned by a tag that names its release) that needs another Node, as a
 * move of Node from one release to another, which the pin step writes whole (mise.toml, mise.lock and each `FROM` of a
 * Node image, apps/runner/src/pins.ts): Node's own fix, and the image moving to a tag of another release, which would
 * leave mise's pin behind were its `FROM` written alone. Nothing for any other move: Node's own fix found in the
 * runtime's image, whose tag names no release and whose Node is its publisher's to move, is no move of Node's.
 */
function nodeMove(read: ReadMove, target: Target | undefined): { from: string; to: string } | undefined {
  if (read.name !== 'node') return undefined;
  const from = releaseOf(read.from);
  const to =
    target?.kind === 'version'
      ? target.versions.length === 1
        ? target.versions[0]
        : undefined
      : target?.kind === 'image'
        ? releaseOf(target.tag)
        : undefined;
  return from && to && from !== to ? { from, to } : undefined;
}

/** A read move as the pin step is given it, or why it cannot be: it has no target to move to, or no ecosystem. */
export function moveOf(read: ReadMove): Move | string {
  if (read.lockfile) {
    const withheld = read.withheld;
    if (!withheld) return 'a lockfile’s move whose package the scan’s state does not give';
    // The state gives the package's target in the scan's grammar (`version 1.0.1`).
    const to = targetWord(readTarget(withheld.to));
    // A package locked at two versions under one advisory is one finding from both (`6.11.0, 7.6.4`, sarif.ts): one
    // word, as its target is, which the pin step reads as each copy on its own line.
    const from = withheld.from.split(', ').filter(Boolean).join(',');
    if (!to || !from) return 'a lockfile’s move with no version to move from or to';
    return { name: withheld.package, ecosystem: 'npm', from, to };
  }
  const target = readTarget(read.to);
  const to = targetWord(target);
  if (!to || !read.from) return `${read.name}: no target to move to`;
  const node = nodeMove(read, target);
  if (node) return { name: 'node', ecosystem: 'node', ...node };
  if (target?.kind !== 'image') return `${read.name}: a target of no ecosystem the pin step moves`;
  return { name: read.name, ecosystem: 'docker', from: read.from, to };
}

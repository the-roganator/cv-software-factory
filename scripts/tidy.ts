/**
 * Frees the Mac's Docker disk of what the tests, scans and builds leave behind, which the local clusters share: their
 * nodes see the same disk, and evict pods when it runs low. It removes
 *
 * - each image no container uses, running or stopped, that this checkout names by neither its tag nor its digest: an
 *   image of a pin that has moved, or one built or pulled once. The images the repository pins now stay, so a run after
 *   pulls nothing;
 * - build cache unused for a week, and then the oldest until 10 GB of it is no image's;
 * - each anonymous volume no container holds: a throwaway Postgres's data, from a run killed before it could remove it.
 *
 * Named volumes stay, the clusters' state and the scan's cache among them, and so does every container.
 *
 *     node scripts/tidy.ts [--dry-run]
 */
import { execFileSync } from 'node:child_process';

export interface Image {
  id: string;
  tags: string[];
  digests: string[];
  size: number;
}

const WEEK = '168h';
const CACHE = '10GB';

/** `docker.io/library/postgres:18` and `postgres:18` are one name; the repository may write either. */
const short = (reference: string) => reference.replace(/^docker\.io\/(library\/)?/, '');

/** The images to remove: each no container uses whose tags and digests the checkout names none of. */
export function unwanted(images: Image[], inUse: ReadonlySet<string>, named: (text: string) => boolean): Image[] {
  return images.filter(
    (image) =>
      !inUse.has(image.id) &&
      !image.tags.some((tag) => named(short(tag))) &&
      !image.digests.some((digest) => named(digest.slice(digest.indexOf('@') + 1))),
  );
}

const run = (command: string, args: string[]) =>
  execFileSync(command, args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 }).trim();
const lines = (text: string) => text.split('\n').filter(Boolean);

function images(): Image[] {
  const ids = [...new Set(lines(run('docker', ['image', 'ls', '--quiet', '--no-trunc'])))];
  if (!ids.length) return [];
  const inspected = JSON.parse(run('docker', ['image', 'inspect', ...ids])) as {
    Id: string;
    RepoTags: string[] | null;
    RepoDigests: string[] | null;
    Size: number;
  }[];
  return inspected.map((each) => ({
    id: each.Id,
    tags: each.RepoTags ?? [],
    digests: each.RepoDigests ?? [],
    size: each.Size,
  }));
}

function inUse(): Set<string> {
  const containers = lines(run('docker', ['container', 'ls', '--all', '--quiet']));
  return new Set(
    containers.length ? lines(run('docker', ['container', 'inspect', '--format', '{{.Image}}', ...containers])) : [],
  );
}

/**
 * A whole reference as an extended regular expression: `node:24.24` is not named by `node:24.24.0-alpine3.24`, nor
 * `node:24` by `mynode:24`. A registry or a digest may stand beside it (`docker.io/library/node:24@sha256:…`).
 */
export function whole(text: string): string {
  return `(^|[^A-Za-z0-9._-])${text.replace(/[.[\]()*+?{}|^$\\]/g, '\\$&')}($|[^A-Za-z0-9._-])`;
}

/** Whether a tracked file of this checkout names the reference. Git's failing is not an answer: it stops the run. */
function named(text: string): boolean {
  try {
    run('git', ['grep', '--quiet', '--extended-regexp', '-e', whole(text)]);
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

const label = (image: Image) =>
  image.tags[0] ??
  (image.digests[0]
    ? `${image.digests[0].split('@')[0]}@${image.digests[0].split('@')[1]?.slice(7, 19)}`
    : image.id.slice(7, 19));
const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
const usage = () => run('docker', ['system', 'df', '--format', '{{.Type}}\t{{.Size}}\t{{.Reclaimable}}']);

function main(args: string[]): number {
  const dry = args.includes('--dry-run');
  try {
    run('docker', ['info', '--format', '{{.ServerVersion}}']);
  } catch {
    console.error("Docker isn't running. Start OrbStack (or another runtime) and try again.");
    return 1;
  }
  const before = usage();
  const gone = unwanted(images(), inUse(), named).sort((a, b) => b.size - a.size);
  for (const image of gone)
    console.log(`  ${dry ? 'Would remove' : 'Removing'} ${label(image)}  ${gigabytes(image.size)}`);
  // Twice: an image another unwanted one builds on goes once that one has gone.
  let left = dry ? [] : gone;
  for (const pass of [1, 2]) {
    const kept: Image[] = [];
    for (const image of left) {
      try {
        // --force for an image under several names; no container uses it, which was checked above.
        run('docker', ['image', 'rm', '--force', image.id]);
      } catch (error) {
        kept.push(image);
        if (pass === 2)
          console.error(
            `    Kept ${label(image)}: ${
              String((error as { stderr?: string }).stderr ?? error)
                .trim()
                .split('\n')[0]
            }`,
          );
      }
    }
    left = kept;
  }
  const failed = left.length;
  console.log(
    `  ${gone.length - failed} image${gone.length - failed === 1 ? '' : 's'}, ${gigabytes(gone.reduce((sum, each) => sum + each.size, 0))} before shared layers`,
  );
  if (dry) {
    console.log(
      `  Would prune build cache unused for a week, then down to ${CACHE}, and every anonymous volume no container holds.`,
    );
    console.log(before);
    return 0;
  }
  // --all: without it Docker prunes only dangling cache, which leaves every layer a moved pin pulled. The cap counts the
  // cache no image shares, the part a prune can free.
  run('docker', ['builder', 'prune', '--force', '--all', '--filter', `until=${WEEK}`]);
  run('docker', ['builder', 'prune', '--force', '--all', '--max-used-space', CACHE]);
  // Anonymous volumes only: since Docker 23, `volume prune` leaves named ones without --all.
  run('docker', ['volume', 'prune', '--force']);
  console.log(`\nBefore\n${before}\n\nAfter\n${usage()}`);
  return failed ? 1 : 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));

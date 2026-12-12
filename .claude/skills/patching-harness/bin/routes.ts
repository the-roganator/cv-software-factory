/**
 * Test 31: the scan after a lockfile's move has merged, and before any image of ours is built again, puts no
 * package's version on an image's pin. A copy of the package is then only in the images built before the merge, the
 * lockfile no longer resolves it, and a fix the last scan kept for it through npm is no target for the stage's pin.
 *
 * `node routes.ts <run>` reads the scan a finished run stood on (`runs/<run>/scan1`) and fetches the first scan after its lockfile move merged, and
 * `node routes.ts <before moves.json> <after moves.json>` any two; it prints the test's one line and exits 1 on FAIL.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { RUNS } from './paths.ts';

export interface Move {
  name: string;
  from: string;
  to: string;
  pins: { file: string; line: number }[];
}
export interface Scan {
  run?: string;
  moves: Move[];
  scanned?: { kind: string; item: string }[];
}

const DOCKERFILE = /(^|\/)Dockerfile(\.[\w-]+)?$/;
/**
 * Whether a move is Node's own release, which a scan lists on the line of an image that runs Node while no image
 * carries it (`node` from `24.22.0-alpine3.24`, or distroless's `nodejs24`, to `version 24.22.1`): one version, on
 * the major the pin's image runs. It may be first listed between any two scans, and is no package's.
 */
const nodes = (move: Move) => {
  const runs = move.name === 'node' ? /^(\d+)\./.exec(move.from)?.[1] : /nodejs(\d+)/.exec(move.name)?.[1];
  const to = /^version (\d+)\.\d+\.\d+$/.exec(move.to)?.[1];
  return runs !== undefined && to === runs;
};
/** A move to a version, or to several, written on a Dockerfile's line, that is not Node's own. */
const versioned = (move: Move) =>
  /^versions? /.test(move.to) && move.pins.some((pin) => DOCKERFILE.test(pin.file)) && !nodes(move);
const place = (move: Move) => `${move.name} ${move.pins.map((pin) => `${pin.file}:${pin.line}`).join(',')} ${move.to}`;

/**
 * The moves of the later scan that put a package's version on a Dockerfile's pin and were not in the earlier one: one
 * the earlier scan listed too is no work of the lockfile's move between them.
 */
export function strays(before: Scan, after: Scan): Move[] {
  const had = new Set(before.moves.filter(versioned).map(place));
  return after.moves.filter((move) => versioned(move) && !had.has(place(move)));
}

/** The images of ours a scan read, by reference. */
const ours = (scan: Scan) =>
  (scan.scanned ?? [])
    .filter((each) => each.kind === 'ours')
    .map((each) => each.item)
    .sort();

/** Whether both scans read the same images of ours: the later one then read none built after the merge. */
export function sameImages(before: Scan, after: Scan): boolean {
  const first = ours(before);
  const second = ours(after);
  return first.length > 0 && first.length === second.length && first.every((item, index) => item === second[index]);
}

/** Test 31's line, from the scan a run stood on and the first scan after its lockfile's move merged. */
export function verdict(before: Scan, after: Scan): { pass: boolean | undefined; why: string } {
  const scans = `scan ${after.run ?? '?'} after scan ${before.run ?? '?'}`;
  if (!sameImages(before, after))
    return { pass: undefined, why: `${scans} read other images of ours: built after the merge, they show nothing` };
  const stray = strays(before, after);
  if (stray.length)
    return {
      pass: false,
      why: `${scans} lists ${stray.map((move) => `${move.name} from ${move.from} to ${move.to} at ${move.pins.map((pin) => `${pin.file}:${pin.line}`).join(', ')}`).join('; ')}`,
    };
  return { pass: true, why: `${scans}, of the same images of ours, puts no version on an image's pin` };
}

const read = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Scan;
const WORD = (pass: boolean | undefined) => (pass === undefined ? 'NO VERDICT' : pass ? 'PASS' : 'FAIL');
const NAME = "no package's version on an image's pin";

/**
 * The first finished scan of the copy's main started after the lockfile's move merged, its `moves.json` kept in the
 * run's folder: the run's own next scan is the one that confirms every merge, which may read images built since.
 */
function afterMerge(run: string, repo: string, mergedAt: string): string | undefined {
  const scans = JSON.parse(
    execFileSync(
      'gh',
      [
        'run',
        'list',
        '-R',
        repo,
        '-w',
        'vulnerabilities.yml',
        '--limit',
        '100',
        '--json',
        'databaseId,status,conclusion,createdAt',
      ],
      { encoding: 'utf8' },
    ),
  ) as { databaseId: number; status: string; conclusion: string; createdAt: string }[];
  const first = scans
    .filter((scan) => scan.createdAt > mergedAt && scan.status === 'completed' && scan.conclusion !== 'cancelled')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  if (!first) return undefined;
  const folder = join(RUNS, run, 'scan-after-merge');
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  execFileSync('gh', ['run', 'download', String(first.databaseId), '-R', repo, '-n', 'moves', '-D', folder]);
  return join(folder, 'moves.json');
}

if (import.meta.main) {
  const [first, second] = process.argv.slice(2);
  if (!first) {
    console.error('routes.ts <run> | <before moves.json> <after moves.json>');
    process.exit(2);
  }
  let paths = [first, second ?? ''];
  if (!second) {
    // Of a run: only where the lockfile's move of tests 7a and 9 merged, from the scan it stood on to the first after.
    const state = JSON.parse(readFileSync(join(RUNS, first, 'state.json'), 'utf8')) as {
      seen?: Record<string, { pulls?: { state: string; mergedAt?: string }[] }>;
      scan1?: { moves?: { repository?: string }[] };
    };
    const merged = ['7a', '9']
      .flatMap((id) => state.seen?.[id]?.pulls ?? [])
      .find((pull) => pull.state === 'merged' && pull.mergedAt);
    const repo = state.scan1?.moves?.[0]?.repository;
    const after = merged?.mergedAt && repo ? afterMerge(first, repo, merged.mergedAt) : undefined;
    if (!after) {
      const why = merged ? 'has no finished scan after its lockfile move merged' : 'merged no lockfile move of 7a or 9';
      console.log(`31  NO VERDICT  ${NAME}  run ${first} ${why}`);
      process.exit(0);
    }
    paths = [join(RUNS, first, 'scan1', 'moves.json'), after];
  }
  for (const path of paths) {
    if (!existsSync(path)) {
      console.error(`routes.ts: no ${path}`);
      process.exit(2);
    }
  }
  const { pass, why } = verdict(read(paths[0] as string), read(paths[1] as string));
  console.log(`31  ${WORD(pass)}  ${NAME}  ${why}`);
  process.exit(pass === false ? 1 : 0);
}

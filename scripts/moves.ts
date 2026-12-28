/**
 * The review gate's moves (scripts/move.ts), worked out where the gate's key is not: review.yml's `move` job runs this
 * with read-only permissions and the scan's state key alone, judges the pull requests the gate would, by the gate's own
 * code, the factory's App's alone, and hands the gate one answer for each. It posts nothing, runs nothing of the pull
 * request's, and imports no package. The key and the token leave the environment before anything else is evaluated.
 *
 *     node scripts/moves.ts --moves                                  # in review.yml: the answers, as output
 *     node scripts/moves.ts --print [--as-app] <owner/name> <number> # by hand, with SCAN_STATE_KEY
 *
 * The moves are the newest scan's of `main` that kept a state; one older than `SCAN_MAX_AGE_HOURS` waits for the next.
 */
// First, before any other import, so it is evaluated first: it takes the key and the token out of the environment.
import './scan-key.ts';

import { mkdirSync, mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askedIn, MADE_ARTIFACT, MADE_FILE, type Made, namedBy, openMade } from '../apps/factory/src/github/made.ts';
import { SCAN_SETTLES } from '../apps/factory/src/github/pin-branch.ts';
import { APP_REPOSITORY } from '../apps/factory/src/repositories.ts';
import type { MovesFile } from '../apps/factory/src/vulnerabilities/moves.ts';
import { movesOf } from '../apps/factory/src/vulnerabilities/read-moves.ts';
import {
  keptBy,
  latest,
  MAX_SEALED_BYTES,
  openKept,
  Refused,
  readKey,
  realStateApi,
  STATE_KEY,
  type StateApi,
  StateError,
} from '../apps/factory/src/vulnerabilities/state.ts';
import { zipEntry } from '../apps/factory/src/vulnerabilities/zip.ts';
import type { Move as PinStepMove } from '../apps/runner/src/pins.ts';
import { SCAN_CLOCK_SKEW_MS, SCAN_MAX_AGE_HOURS } from '../policy/vulnerabilities.ts';
import { askedKey, deriveOn, gitBytesIn, gitIn } from './derive.ts';
import {
  type Changed,
  carriedOn,
  exactText,
  hunkLines,
  namedMoves,
  proveMove,
  rawEntries,
  type ScanMove,
} from './move.ts';
import {
  Answered,
  cause,
  definite,
  type GitHub,
  type MoveAnswer,
  main,
  PIN_BACKOFF_MS,
  type PullRequest,
  type Run,
  retrying,
} from './review-gate.ts';
import { SCAN_KEY, SCAN_TOKEN } from './scan-key.ts';

/** When every move's reads have ended, from the job's start: inside the job's time, with room for its answers. */
export const MOVES_MS = 12 * 60_000;
const STARTED = Date.now();

/** The scan's moves of a repository, and what the gate makes them as of: see the module's comment. */
export interface ScanDay {
  moves: ScanMove[];
  /** When the scan judged them (the state's `judged`), in milliseconds. */
  judged: number;
  /** The digest each tag of an image was found at by the scan's step, by `askedKey`: none where it made no move. */
  asked: Map<string, string>;
  /** What the scan's step made of each group (github/made.ts): none where it kept nothing. */
  made?: Made['groups'] | undefined;
  /** The images the scan read, each at its pin (the state's `scanned`): what an image's move is from. */
  scanned?: MovesFile['scanned'] | undefined;
}

/**
 * Why a scan is no judgement by its time, as a wait says it, or nothing while it is one: judged longer ago than
 * `SCAN_MAX_AGE_HOURS`, at no time the gate can read, or at a time still to come: one that names a day to come would
 * never grow old.
 */
export function tooOld(judged: number, now = Date.now()): string | undefined {
  if (judged - now > SCAN_CLOCK_SKEW_MS)
    return `the scan of main it would pass by says it was judged at a time still to come, which is no judgement: ${SCAN_SETTLES}`;
  const hours = (now - judged) / 3_600_000;
  if (hours <= SCAN_MAX_AGE_HOURS) return undefined;
  const ago = Number.isFinite(hours) ? `${Math.floor(hours)} hours ago` : 'at no time the gate can read';
  return `the scan of main it would pass by was judged ${ago}, and one judged more than ${SCAN_MAX_AGE_HOURS} hours ago is no judgement: ${SCAN_SETTLES}`;
}

/**
 * A move's answer by a scan judged then: only what would pass waits for a newer scan, and a refusal by an old one is a
 * refusal still.
 */
export function byAge(said: MoveAnswer, judged: number, now = Date.now()): MoveAnswer {
  const pending = 'rule' in said && tooOld(judged, now);
  return pending ? { pending } : said;
}

/** What a run's step made (github/made.ts), or undefined where the run kept nothing, as its step failed. */
export async function madeIn(api: StateApi, repo: string, run: string, key: Buffer): Promise<Made | undefined> {
  const made = await keptBy(api, repo, run, MADE_ARTIFACT);
  if (!made) return undefined;
  const bytes = zipEntry(made.archive, MADE_FILE, MAX_SEALED_BYTES);
  if (!bytes) throw new Error(`run ${run}'s ${MADE_ARTIFACT} holds no ${MADE_FILE}`);
  return openMade(bytes, key, repo, run);
}

/**
 * The digest each tag of an image was found at by a run's step, from what it made (github/made.ts's `askedIn`), by
 * `askedKey`. None where the run kept nothing, as its step failed: each tag is asked again.
 */
export const askedOf = (made: Made | undefined): Map<string, string> =>
  new Map((made ? askedIn(made) : []).map((each) => [askedKey(each.image, each.tag), each.digest]));

/**
 * What the gate's derivation of these moves is made with, in either repository: as of the scan's time, with the digests
 * its step was given, and each image's target the digest the scan named for its tag, whatever the registry answers now.
 */
export function derivationOf(repo: string, day: ScanDay, moves: readonly PinStepMove[]) {
  const asked = new Map(day.asked);
  for (const move of moves) {
    const [tag, digest] = move.ecosystem === 'docker' ? move.to.split('@') : [];
    if (tag && digest) asked.set(askedKey(move.name, tag), digest);
  }
  // The factory's main is a workspace whose projects name each other; the app's checkout is held to the registry.
  return { workspace: repo !== APP_REPOSITORY, asked, asOf: day.judged };
}

/** The moves of the newest scan of `main` in a repository: see the module's comment. */
export async function scanMoves(repo: string, token: string, keyText = SCAN_KEY, api: StateApi = realStateApi(token)) {
  if (!keyText) throw new StateError(`the move job holds no ${STATE_KEY} to read the scan's state with`);
  const key = readKey(keyText);
  const kept = await latest(api, repo, 'main');
  if (!kept) throw new StateError(`no finished scan of main in ${repo} kept a state`);
  const state = openKept(kept, key, repo);
  const at = { id: Number(kept.run), event: '', conclusion: null, headSha: '', updatedAt: '', url: '' };
  const made = await madeIn(api, repo, kept.run, key);
  const { moves } = movesOf(at, state, key);
  const { judged, scanned } = state.day;
  return { moves, judged: Date.parse(judged), asked: askedOf(made), made: made?.groups, scanned };
}

/** A failed read of the scan, as an answer where no later try would change it: a 403 or 404, or a state not opened. */
const lasting = (error: unknown) =>
  Promise.reject(error instanceof Refused || error instanceof StateError ? new Answered(cause(error)) : error);

/** Each repository's moves, once a try of this job has read them. */
const read = new Map<string, ScanDay>();
/** Each move a try of this job proved, by the moves and the merge it was proved on: a later try keeps that alone. */
const proofs = new Map<string, MoveAnswer>();

/**
 * What a merge is judged on: a pull request's head merged onto main's tip, from their merge base; or the merge queue's
 * commit for it, onto the commit it was made on, main's tip with every entry ahead of it in the queue.
 */
export type Merge = { base: string; mergeBase: string; head: string } | { queue: string };

/** Why git made no tree of a merge: it exits 1 for a conflict alone, which is an answer; anything else is its failure. */
const unmerged = (error: { code?: unknown }, base: string) =>
  error.code === 1 ? new Answered(`the head does not merge onto ${base.slice(0, 7)} without a conflict`) : error;

/**
 * The two sides of what the merge makes, fetched as data from `source`, GitHub's copy of the repository: the commit it
 * merges onto, and the tree it makes there; and the pin step's derivation there, made as of the scan's `day`.
 */
export async function sides(
  repo: string,
  merge: Merge,
  work: string,
  day: ScanDay,
  source = `https://github.com/${repo}.git`,
) {
  const git = gitIn(join(work, 'repo'));
  const bytes = gitBytesIn(join(work, 'repo'));
  mkdirSync(join(work, 'repo'));
  await git('init', '--quiet');
  const shas = 'queue' in merge ? [merge.queue] : [...new Set([merge.base, merge.mergeBase, merge.head])];
  // The queue's commit with the one it was made on.
  const depth = 'queue' in merge ? '--depth=2' : '--depth=1';
  await git('fetch', '--quiet', depth, '--no-tags', source, ...shas);
  const sha = async (rev: string) => {
    const said = (await git('rev-parse', '--verify', '--quiet', rev).catch(() => '')).trim();
    if (!/^[0-9a-f]{40}$/.test(said)) throw new Error(`git names no commit ${rev}`);
    return said;
  };
  let [base, tree] = ['', ''];
  if ('queue' in merge) {
    // What the queue merges is its commit's own tree, on its first parent: the entries ahead of it are in that parent,
    // so the moves are made on what they leave, and a combination nothing derived is no move.
    base = await sha(`${merge.queue}^1`);
    tree = await sha(`${merge.queue}^{tree}`);
  } else {
    base = merge.base;
    // What the merge makes: the head's change onto the base's tip, from their merge base. A conflict is no move.
    tree = await git('merge-tree', '--write-tree', `--merge-base=${merge.mergeBase}`, merge.base, merge.head)
      .then((stdout) => stdout.trim().split('\n')[0] ?? '')
      .catch((error) => Promise.reject(unmerged(error, merge.base)));
    if (!/^[0-9a-f]{40}$/.test(tree)) throw new Error('git wrote no tree of the merge');
  }
  // Each blob as git stores it, its bytes: no filter or driver runs, and nothing is decoded but strictly
  // (`exactText`), null where it is not UTF-8. A path not there is undefined.
  const blob = (rev: string) => (path: string) =>
    bytes('cat-file', 'blob', `${rev}:${path}`).then(
      (stdout) => exactText(stdout),
      () => undefined,
    );
  const show = (rev: string) => async (path: string) => (await blob(rev)(path)) ?? undefined;
  const raw = await git('diff', '--raw', '--no-renames', '--no-abbrev', base, tree);
  const changed: Changed[] = await Promise.all(
    rawEntries(raw).map(async (entry) => ({
      ...entry,
      base: await blob(base)(entry.path),
      head: await blob(tree)(entry.path),
      rewrites: hunkLines(await git('diff', '-U0', '--no-renames', '--no-ext-diff', base, tree, '--', entry.path)),
    })),
  );
  /** The pin step's files for these moves, written on a checkout of main's tip (scripts/derive.ts). */
  const derive = async (moves: readonly PinStepMove[]) => {
    const dir = join(work, 'main');
    await git('worktree', 'add', '--quiet', '--detach', dir, base);
    const own = join(work, 'derive');
    mkdirSync(own);
    return deriveOn(dir, moves, { work: own, ...derivationOf(repo, day, moves), token: SCAN_TOKEN });
  };
  return { changed, base: show(base), derive };
}

/**
 * What a pull request's merge is judged on: for the merge queue's commit made for it, that commit (`Run`'s `queue`);
 * otherwise its head onto main's tip, as GitHub names them.
 */
export async function mergeOf(each: Run, pr: PullRequest, github: GitHub): Promise<Merge> {
  if (each.queue?.number === pr.number) return { queue: each.queue.commit };
  // Open, against main as it is now; closed (a replay by hand), against the tip it was judged on then.
  const onto = pr.state === 'open' || !pr.base.sha ? pr.base.ref : pr.base.sha;
  const path = `/repos/${each.repo}/compare/${onto}...${pr.head.sha}`;
  type Compared = { merge_base_commit?: { sha?: string }; base_commit?: { sha?: string } };
  const compared = await github.api<Compared>('GET', path, each.read);
  const [mergeBase, base] = [compared.merge_base_commit?.sha, compared.base_commit?.sha];
  if (!mergeBase || !base || ![mergeBase, base].every((sha) => /^[0-9a-f]{40}$/.test(sha)))
    throw new Error('GitHub named no tip and merge base to judge the move from');
  return { base, mergeBase, head: pr.head.sha };
}

/** The move a pull request's merge is by the newest scan, in a folder of its own; it throws where it cannot read what it needs. */
async function proveOn(each: Run, pr: PullRequest, github: GitHub): Promise<MoveAnswer> {
  const mark = namedBy(pr.body);
  if (!mark) return { none: 'its description names no run of the scan and no moves of it' };
  const day = read.get(each.repo) ?? (await scanMoves(each.repo, each.read).catch(lasting));
  read.set(each.repo, day);
  const named = namedMoves(day.moves, mark.names, carriedOn(pr.head.ref, day.made));
  if (!Array.isArray(named)) return named;
  const merge = await mergeOf(each, pr, github);
  const key = JSON.stringify([each.repo, merge, named]);
  const kept = proofs.get(key);
  if (kept) return byAge(kept, day.judged);
  using work = mkdtempDisposableSync(join(process.env.RUNNER_TEMP ?? tmpdir(), 'move-'));
  const two = await sides(each.repo, merge, work.path, day);
  // Every file an edit pins, at main's tip: a pin the change leaves unmoved is read from there.
  const files = [...new Set(named.flatMap((move) => move.pins.map((pin) => pin.file)))];
  const texts = new Map(await Promise.all(files.map(async (path) => [path, await two.base(path)] as const)));
  const base = (path: string) => texts.get(path);
  const said = await proveMove(two.changed, named, { base, derive: two.derive, scanned: day.scanned });
  if ('rule' in said) proofs.set(key, said);
  return byAge(said, day.judged);
}

/**
 * The move a pull request is, proved (`move.ts`), or why it is not. Into main alone, as the merge makes it. A read that
 * failed is tried again while the job has time, and is then a wait, never a pass; an answer no later try changes, as a
 * conflict or a 404, is a refusal at once.
 */
export async function readMove(each: Run, pr: PullRequest, github: GitHub, backoff = PIN_BACKOFF_MS) {
  if (pr.base.ref !== 'main') return { none: `it is into ${pr.base.ref}, and a move is judged into main alone` };
  const limits = { backoff, tryMs: 30_000, until: STARTED + MOVES_MS };
  return retrying(() => proveOn(each, pr, github), limits).catch((error): MoveAnswer => {
    // One line, cut, and never a workflow command. What failed is git, GitHub or the scan's artifacts: the pin step's
    // own failure, whose words may name a package, is said by the rule without them.
    console.log(`::warning::${cause(error).replace(/::/g, ': :')}`);
    const why = `the gate could not read what it proves a move by (${cause(error)})`;
    return definite(error) ? { reason: why } : { pending: why };
  });
}

if (import.meta.main) {
  await main(process.argv.slice(2), readMove, SCAN_TOKEN ?? '');
  process.exit();
}

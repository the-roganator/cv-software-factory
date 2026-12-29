/**
 * Whether a branch's head is already the commit one of the worker's watches would write now, though this worker did not
 * write it (it has started since): what lets a restarted worker keep a pull request's head, its checks and its place in
 * the merge queue, rather than write the same change again on `main`'s head. The pin watch (`pins.ts`) and the deploy
 * watch (`deploys.ts`) each work out the files they would write; this says whether the head is exactly them.
 *
 * A head is the watch's commit only when all of these hold, read from one comparison of `main`'s head with it and from
 * git's trees:
 *
 * - it is one commit on a commit of `main`: GitHub counts one commit ahead, whose one parent is the merge base;
 * - it is the App's, made and signed by GitHub as every commit of the App's is (`createCommitOnBranch`): its author is
 *   the App, its committer `web-flow`, its signature verified;
 * - it changes the files the watch would write and nothing else, each modified, none added, removed or renamed;
 * - each of those files is, at the head, exactly the text the watch would write, in the mode it has at `main`'s head;
 * - each is the same, text and mode, at the commit's parent as where the watch worked it out: `main`'s head, or for the
 *   pin watch the parent itself.
 *
 * The last three make the head the commit the watch would write there; the review gate judges it on `main`. Anything
 * else, or a head that cannot be read so, is not the watch's, and the queue leaves it.
 */
import { z } from 'zod';
import { readTarget } from '../vulnerabilities/fixes.ts';
import { APP_LOGIN } from './actions.ts';
import { BranchRefused } from './branches.ts';
import { type GitHub, GitHubError } from './client.ts';
import { PatchRefused } from './patches.ts';
import { chartPinAt, type PinEdit } from './pin-edit.ts';
import { type PinCommit, type PinSource, pinChanges } from './pin-guard.ts';
import { editsHash, editsOf, writtenHash } from './pin-words.ts';
import type { ReadMove } from './scanning.ts';

/** main's head compared with a branch's: the commits the branch has that main has not, and the files they change. */
const COMPARE = z.object({
  ahead_by: z.number().int(),
  merge_base_commit: z.object({ sha: z.string() }),
  commits: z.array(
    z.object({
      sha: z.string(),
      parents: z.array(z.object({ sha: z.string() })),
      author: z.object({ login: z.string() }).nullable(),
      committer: z.object({ login: z.string() }).nullable(),
      commit: z.object({ verification: z.object({ verified: z.boolean() }).optional() }),
    }),
  ),
  files: z.array(z.object({ filename: z.string(), status: z.string() })).optional(),
});
type Compared = z.infer<typeof COMPARE>;

/** Who GitHub names as the committer of a commit it made and signed itself, as `createCommitOnBranch` makes the App's. */
const GITHUB_COMMITTER = 'web-flow';

/** One file a watch would write: its path, and its whole text. */
export interface WholeFile {
  path: string;
  text: string;
}

/**
 * Whether `at` is exactly the commit that writes `writes`, as above: `base` is `main`'s head, and `on` the commit they
 * were worked out on. A head GitHub does not know, or a tree it cuts short, is not.
 */
export async function isOwnCommit(
  github: Pick<GitHub, 'poll'>,
  source: PinSource,
  repo: string,
  base: string,
  at: string,
  writes: readonly WholeFile[],
  on = base,
): Promise<boolean> {
  if (!writes.length) return false;
  let compared: Compared;
  try {
    ({ body: compared } = await github.poll(repo, `/repos/${repo}/compare/${base}...${at}`, COMPARE));
  } catch (error) {
    if (error instanceof GitHubError && error.kind === 'not-found') return false;
    throw error;
  }
  const [only, ...more] = compared.commits;
  const parent = compared.merge_base_commit.sha;
  if (
    !only ||
    more.length ||
    compared.ahead_by !== 1 ||
    only.sha !== at ||
    only.parents.length !== 1 ||
    only.parents[0]?.sha !== parent ||
    only.author?.login !== APP_LOGIN ||
    only.committer?.login !== GITHUB_COMMITTER ||
    only.commit.verification?.verified !== true
  )
    return false;
  const files = compared.files ?? [];
  const changed = files
    .filter((file) => file.status === 'modified')
    .map((file) => file.filename)
    .sort();
  const paths = writes.map((write) => write.path).sort();
  if (changed.length !== files.length || JSON.stringify(changed) !== JSON.stringify(paths)) return false;
  try {
    for (const write of writes) {
      const [there, before, main] = await Promise.all([
        source.file(repo, at, write.path),
        source.file(repo, parent, write.path),
        source.file(repo, on, write.path),
      ]);
      if (!there || !before || !main) return false;
      if (before.text !== main.text || before.mode !== main.mode || there.mode !== main.mode) return false;
      if (there.text !== write.text) return false;
    }
  } catch (error) {
    if (error instanceof PatchRefused) return false;
    if (error instanceof GitHubError && error.kind === 'not-found') return false;
    throw error;
  }
  return true;
}

/** A file's bytes as text, every byte kept, as the guard reads a file from git (`treeSource`). */
const TEXT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * A file's lines at a commit, from git's tree as the guard reads it, or undefined for one that is not an ordinary
 * file there: the watch's edit and the guard's reading of it are of the same file.
 */
export async function linesAt(source: PinSource, repo: string, path: string, ref: string) {
  try {
    const file = await source.file(repo, ref, path);
    if (!file || (file.mode !== '100644' && file.mode !== '100755')) return undefined;
    return file.text.split('\n');
  } catch (error) {
    if (error instanceof PatchRefused) return undefined;
    throw error;
  }
}

/** The files a branch's head changes from where it left `main`, each whole as the head has it; none for one not there. */
async function filesAt(github: Pick<GitHub, 'poll'>, source: PinSource, repo: string, base: string, at: string) {
  const { body } = await github.poll(repo, `/repos/${repo}/compare/${base}...${at}`, COMPARE.pick({ files: true }));
  const files = (body.files ?? []).map(async ({ filename: path }): Promise<WholeFile[]> => {
    const file = await source.file(repo, at, path);
    return file ? [{ path, text: file.text }] : [];
  });
  return (await Promise.all(files)).flat();
}

/**
 * A pin on its line at another commit than the scan's: the same line's, as many times down the file. A chart's line
 * names no chart, so another's may be the same text: only those nearest its own chart count.
 */
function pinAt(move: ReadMove, pin: PinEdit, then: string[], now: string[]): PinEdit {
  const target = readTarget(move.to);
  const its = (lines: string[], line: number) =>
    target?.kind !== 'chart' || chartPinAt(lines, line, target.chart, move.from);
  const same = (lines: string[]) =>
    lines.flatMap((line, i) => (line === then[pin.line - 1] && its(lines, i + 1) ? [i + 1] : []));
  return { ...pin, line: same(now)[same(then).indexOf(pin.line)] ?? 0 };
}

/**
 * Whether a pin branch's head, `at`, made on `on`, is the pin watch's own: exactly what the guard gives there for the
 * day's moves (`carried`) or, where the day has none to write, for the head's own files. Those pass the guard as any
 * write does, and must be what the description was written with (`mark`): not proof of who wrote the head, which the
 * commit's signature is, but that no later target is described over it.
 */
export async function isOwnPin(
  github: Pick<GitHub, 'poll'>,
  source: PinSource,
  repo: string,
  asked: PinCommit,
  carried: readonly { move: ReadMove; edits: readonly PinEdit[] }[],
  { at, on, mark }: { at: string; on: string; mark: string | undefined },
): Promise<boolean> {
  try {
    const lines = async (ref: string, path: string) => (await linesAt(source, repo, path, ref)) ?? [];
    const edits = await Promise.all(
      carried.flatMap(({ move, edits }) =>
        edits.map(async (pin) => ({
          of: { move, edits: [pin] },
          there: pinAt(move, pin, await lines(asked.scanned, pin.file), await lines(on, pin.file)),
        })),
      ),
    );
    // A move whose line was not there to write, as one main had by then: the head is of the others, if its words are.
    const placed = edits.filter(({ there }) => there.line > 0);
    if (placed.length < edits.length && mark !== editsHash(editsOf(placed.map(({ of }) => of)))) return false;
    const pins = placed.map(({ there }) => there);
    let { files } = asked;
    if (!pins.length && !files) {
      files = await filesAt(github, source, repo, asked.base, at);
      if (mark !== writtenHash(files)) return false;
    }
    const there = { ...asked, base: on, scanned: on, pins, ...(files ? { files } : {}) };
    const made = await pinChanges(repo, there, { ...source, head: async () => on });
    const whole = made.map((write) => ({ path: write.path, text: TEXT.decode(write.contents) }));
    return await isOwnCommit(github, source, repo, asked.base, at, whole, on);
  } catch (error) {
    if (error instanceof BranchRefused || error instanceof PatchRefused) return false;
    throw error;
  }
}

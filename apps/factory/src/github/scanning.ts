/**
 * The vulnerability scan's day, as the GitHub worker reads it for the factory: the one door through which the factory
 * learns of a vulnerability.
 *
 * `moves` takes the state the scan kept from the last finished run of `vulnerabilities.yml` on the default branch, by
 * schedule, push or hand (a pull request's run of the same workflow is never read, and a run still going, or cancelled,
 * is passed over), with that run's conclusion: sealed with the repository's key (vulnerabilities/state.ts, ADR 0026),
 * it holds the day's moves whole, and each pin with somewhere to go and no move that day (`waiting`). `moves.json`,
 * their public view, is not read. Nor is any alert: code scanning is where findings are shown, not where the worker
 * learns them.
 *
 * A second, `pins`, sealed the same way, holds the moves the run made with the pin step (github/made.ts), where it
 * made any, for the pin watch to commit. Absent, there are none; there and not opening for that run and its commit, the read fails.
 *
 * Both are the scan's by where they are, one run's: a state that does not open with the repository's key for that
 * run, or is not the shape this reads, fails the whole read, and nothing of it is returned. A successful run that kept
 * no state fails it too. The day's shape is vulnerabilities/read-moves.ts's, which the scan's `pins` job and the
 * review gate's `move` job read by too: one rule for the day, whoever acts on it.
 *
 * What the App lacks is named: a read refused for want of `actions: read` says so, and a worker with no key for a
 * repository's state says which.
 *
 * A whole read is kept, one for each repository, and served again while the last finished run is the same one, not run
 * again since, and its artifacts are there to read: each call asks only which run is the last finished.
 * Callers at once share one read in flight. A read that fails is never kept.
 */
import { z } from 'zod';
import { type Day, movesOf, type ScanRun } from '../vulnerabilities/read-moves.ts';
import {
  MAX_SEALED_BYTES,
  open,
  SCAN_EVENTS,
  SCAN_WORKFLOW,
  STATE_ARTIFACT,
  STATE_FILE,
  type State,
  StateError,
} from '../vulnerabilities/state.ts';
import { type ZipError, zipEntry } from '../vulnerabilities/zip.ts';
import { type GitHub, GitHubError } from './client.ts';
import { MADE_ARTIFACT, MADE_FILE, type Made, openMade } from './made.ts';

export type { MoveFinding, ReadMove, ReadWaiting, ScanRun } from '../vulnerabilities/read-moves.ts';

/** The day's moves, and those the run made with the pin step (github/made.ts): absent where it made none. */
export interface Moves extends Day {
  made?: Made | undefined;
}
export { SCAN_EVENTS, SCAN_WORKFLOW };

/** The most runs looked through for the last finished one, a page at a time. */
const RUN_PAGES = 5;
const RUNS_PER_PAGE = 20;
/** What an archive of one file may hold beyond the file: its name and its directory. A sealed state does not shrink. */
const ARCHIVE_BYTES = 64 * 1024;

const SHA = z.string().regex(/^[0-9a-f]{40}$/);

const REPOSITORY = z.object({ default_branch: z.string().min(1) });

/** A repository's default branch: one conditional read, shared by every read of it. */
export async function defaultBranch(github: GitHub, repo: string): Promise<string> {
  const { body } = await github.poll(repo, `/repos/${repo}`, REPOSITORY);
  return body.default_branch;
}

const RUNS = z.object({
  workflow_runs: z.array(
    z.object({
      id: z.number().int().positive(),
      event: z.string(),
      status: z.string().nullable(),
      conclusion: z.string().nullable(),
      head_branch: z.string().nullable(),
      head_sha: SHA,
      updated_at: z.string(),
      html_url: z.string(),
      head_repository: z.object({ full_name: z.string() }).nullable().optional(),
    }),
  ),
});

const ARTIFACTS = z.object({
  artifacts: z.array(
    z.object({
      id: z.number().int().positive(),
      name: z.string(),
      expired: z.boolean(),
      expires_at: z.string().nullable().optional(),
      size_in_bytes: z.number().int().nonnegative(),
    }),
  ),
});

/** A day that cannot be read: nothing of it is returned. */
const disagrees = (repo: string, why: string) =>
  new GitHubError('malformed', `The scan's moves in ${repo} cannot be read: ${why}.`);

/** The permissions the read needs, as GitHub names them. */
const NEEDED = ['actions'];

const lacksError = (repo: string, lacks: string[]) =>
  new GitHubError(
    'refused',
    `The factory's App cannot read the scan's moves in ${repo}: it lacks ${lacks.join(' and ')}.`,
    403,
  );

/** What the App lacks when GitHub refuses a read for it with a 403: a 404 is something missing, never a permission. */
const lacking = (error: unknown, permission: string) =>
  error instanceof GitHubError && error.kind === 'refused' && error.status === 403 ? permission : undefined;

/** Each repository's key for its scan's state, or none where the worker holds none. */
export type StateKeys = (repo: string) => Buffer | undefined;

/** The scan's moves: see the module's comment. */
export class ScanReads {
  readonly #github: GitHub;
  readonly #keys: StateKeys;
  /** Each repository's last whole read, the run it is of, and until when its artifacts are there to read again. */
  readonly #kept = new Map<string, { run: string; until: number; moves: Moves }>();
  /** Each repository's read in flight, which a caller asking of the same run waits for. */
  readonly #reading = new Map<string, { run: string; read: Promise<{ until: number; moves: Moves }> }>();
  /** The newest run read of each repository. */
  readonly #newest = new Map<string, ScanRun>();
  readonly #now: () => number;

  /** `keys` gives each repository's key; `now` is for a test of the clock. */
  constructor(
    github: GitHub,
    { keys = () => undefined, now = Date.now }: { keys?: StateKeys; now?: () => number } = {},
  ) {
    this.#github = github;
    this.#keys = keys;
    this.#now = now;
  }

  async moves(repo: string): Promise<Moves> {
    // A run's artifacts are read with the App's token alone, even on a public repository.
    if (!this.#github.writable)
      throw new GitHubError('read-only', `The worker has no App key, so it cannot read the scan's moves in ${repo}.`);
    // What the token may do, as GitHub granted it: a public repository's runs read without `actions: read`, and only
    // the artifact's download would be refused, so the permission is named before anything is asked.
    const granted = await this.#github.permissions(repo);
    if (granted) {
      const lacks = NEEDED.filter((permission) => !['read', 'write'].includes(granted[permission] ?? ''));
      if (lacks.length)
        throw lacksError(
          repo,
          lacks.map((permission) => `\`${permission}: read\``),
        );
    }
    const branch = await defaultBranch(this.#github, repo);
    let run: ScanRun;
    try {
      run = await this.#run(repo, branch);
    } catch (error) {
      const lacks = lacking(error, '`actions: read`');
      throw lacks ? lacksError(repo, [lacks]) : error;
    }
    // A run that is run again keeps its id, and ends at another time.
    const ended = `${run.id} ${run.updatedAt}`;
    const kept = this.#kept.get(repo);
    if (kept && kept.run === ended && this.#now() < kept.until) return structuredClone(kept.moves);
    let reading = this.#reading.get(repo);
    if (!reading || reading.run !== ended) {
      const own = { run: ended, read: this.#read(repo, run) };
      reading = own;
      this.#reading.set(repo, own);
      // Kept once whole, unless a later run's read was asked for meanwhile; a read that fails is never kept.
      own.read.then(
        ({ until, moves }) => {
          if (this.#reading.get(repo) !== own) return;
          this.#reading.delete(repo);
          this.#kept.set(repo, { run: ended, until, moves });
        },
        () => {
          if (this.#reading.get(repo) === own) this.#reading.delete(repo);
        },
      );
    }
    return structuredClone((await reading.read).moves);
  }

  /** One whole read: the run's state and what it made, and when the first of them expires. */
  async #read(repo: string, run: ScanRun): Promise<{ until: number; moves: Moves }> {
    const [sealed, made] = await Promise.all([
      this.#artifact(repo, run, STATE_ARTIFACT, STATE_FILE, MAX_SEALED_BYTES),
      this.#artifact(repo, run, MADE_ARTIFACT, MADE_FILE, MAX_SEALED_BYTES),
    ]);
    if (!sealed) {
      if (run.conclusion === 'success') throw disagrees(repo, `run ${run.id} succeeded and kept no state`);
      return { until: Number.POSITIVE_INFINITY, moves: { repository: repo, run, file: null, moves: [], waiting: [] } };
    }
    const key = this.#keys(repo);
    if (!key)
      throw new GitHubError(
        'read-only',
        `The worker has no key for the state ${repo}'s scan keeps, so it cannot read its moves: \`make scan-state-key\` gives it one.`,
      );
    let state: State;
    try {
      state = open(sealed.bytes, key, repo, String(run.id));
    } catch (error) {
      if (error instanceof StateError) throw disagrees(repo, `run ${run.id}'s state cannot be read: ${error.message}`);
      throw error;
    }
    const read = movesOf(run, state, key);
    // What the run made, held to the run as its state is: a file that does not open fails the read.
    let opened: Made | undefined;
    if (made) {
      try {
        opened = openMade(made.bytes, key, repo, String(run.id));
      } catch (error) {
        if (error instanceof StateError)
          throw disagrees(repo, `run ${run.id}'s made moves cannot be read: ${error.message}`);
        throw error;
      }
      if (opened.commit !== run.headSha) throw disagrees(repo, `run ${run.id} made its moves on another commit`);
      const known = (index: number) => index >= 1 && index <= read.moves.length;
      if (!opened.groups.every((g) => [...g.moves, ...g.refused.map((r) => r.move)].every(known)))
        throw disagrees(repo, `run ${run.id} made a move past its list`);
    }
    const until = Math.min(sealed.until, made?.until ?? Number.POSITIVE_INFINITY);
    return { until, moves: { ...read, ...(opened ? { made: opened } : {}) } };
  }

  /**
   * The last finished run of the scan on the default branch, by schedule, push or hand, but one cancelled: it was
   * replaced as it waited its turn, and holds no day. Every run is asked for, and the finished ones picked here:
   * GitHub's own `status=completed` filter has left a run out for the better part of an hour after it finished, while
   * the unfiltered list had it, and the worker then read the scan before it.
   *
   * The unfiltered list has itself been days old. So a run older than the last one read is taken only where GitHub has
   * that one no more.
   */
  async #run(repo: string, branch: string): Promise<ScanRun> {
    let listed: ScanRun | undefined;
    for (let page = 1; page <= RUN_PAGES && !listed; page++) {
      const path = `/repos/${repo}/actions/workflows/${SCAN_WORKFLOW}/runs?branch=${encodeURIComponent(branch)}&exclude_pull_requests=true&per_page=${RUNS_PER_PAGE}&page=${page}`;
      const { body } = await this.#github.poll(repo, path, RUNS);
      const found = body.workflow_runs.find(
        (run) =>
          run.status === 'completed' &&
          run.conclusion !== 'cancelled' &&
          SCAN_EVENTS.includes(run.event) &&
          run.head_branch === branch &&
          run.head_repository?.full_name === repo,
      );
      if (found)
        listed = {
          id: found.id,
          event: found.event,
          conclusion: found.conclusion,
          headSha: found.head_sha,
          updatedAt: found.updated_at,
          url: found.html_url,
        };
      if (body.workflow_runs.length < RUNS_PER_PAGE) break;
    }
    const last = this.#newest.get(repo);
    if (last && last.id > (listed?.id ?? 0) && (await this.#has(repo, last))) return last;
    if (!listed)
      throw new GitHubError('not-found', `${repo} has no finished run of ${SCAN_WORKFLOW} on ${branch} to read.`, 404);
    this.#newest.set(repo, listed);
    return listed;
  }

  /** Whether GitHub still has a run: one deleted is a 404. */
  async #has(repo: string, run: ScanRun): Promise<boolean> {
    try {
      await this.#github.poll(repo, `/repos/${repo}/actions/runs/${run.id}`, z.unknown());
      return true;
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return false;
      throw error;
    }
  }

  /** One file of one of the run's artifacts, and when the artifact expires, or undefined when the run uploaded none. */
  async #artifact(
    repo: string,
    run: ScanRun,
    name: string,
    fileName: string,
    maxBytes: number,
  ): Promise<{ bytes: Buffer; until: number } | undefined> {
    const path = `/repos/${repo}/actions/runs/${run.id}/artifacts?name=${name}&per_page=10`;
    const { body } = await this.#github.poll(repo, path, ARTIFACTS);
    const artifact = body.artifacts.find((each) => each.name === name);
    if (!artifact) return undefined;
    if (artifact.expired)
      throw new GitHubError('not-found', `Run ${run.id}'s ${name} artifact in ${repo} has expired.`, 404);
    const maxArchive = maxBytes + ARCHIVE_BYTES;
    if (artifact.size_in_bytes > maxArchive) throw disagrees(repo, `run ${run.id}'s ${name} artifact is too large`);
    const zip = await this.#github.download(repo, `/repos/${repo}/actions/artifacts/${artifact.id}/zip`, maxArchive);
    let bytes: Buffer | undefined;
    try {
      bytes = zipEntry(zip, fileName, maxBytes);
    } catch (error) {
      throw disagrees(
        repo,
        `run ${run.id}'s ${name} artifact is not a readable archive (${(error as ZipError).message})`,
      );
    }
    if (!bytes) throw disagrees(repo, `run ${run.id}'s ${name} artifact holds no ${fileName}`);
    // An artifact whose expiry GitHub does not give, or gives as no date, is read again on each call.
    const until = Date.parse(artifact.expires_at ?? '');
    return { bytes, until: Number.isNaN(until) ? 0 : until };
  }
}

/**
 * What the scan keeps between runs: each finding's first-seen day, its fix and the day that became installable, and the
 * day's moves whole (read-moves.ts's `SealedDay`), in one sealed file on the run, the artifact `state` (ADR 0026). The
 * next scan reads it for its clocks, and everyone who acts on a move reads the moves from it alone: `moves.json` is
 * their public view. It also keeps the day the scan first saw each image's digest and chart's version (`StateSeen`),
 * which only it can: their wait counts from it, and a run with no state to read starts it.
 *
 * The repository is public and so are its runs' artifacts, so the file is sealed with the repository's key (AES-256-GCM
 * over the gzipped JSON), which the scan's job takes from an environment only `main` may use, and the worker from its
 * own secret. The seal is for secrecy: what makes a state the scan's is where it is, on a run of the scan's workflow on
 * the default branch, which is how its readers find it. The seal also binds the repository and the run, so a file
 * moved from another run or repository does not open.
 *
 * Losing it resets no deadline: a scan that finds no state it can open reads the alerts, as a proving run always does
 * (deadlines.ts's `seen` and `stated`), and writes the next. The alerts hold every day; what they do not hold is a
 * finding whole, so only a state carries an image's findings into a run that could not read it (deadlines.ts's
 * `carried`).
 *
 *     node apps/factory/src/vulnerabilities/state.ts new        a key, base64, for SCAN_STATE_KEY
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { type Retry, retried } from '../gates/retry.ts';
import { dayText, type Fix, readTarget, targetText } from './fixes.ts';
import {
  check,
  count,
  DAY,
  held,
  list,
  maybe,
  oneOf,
  only,
  PLAIN,
  SEALED_DAY,
  type SealedDay,
  strict,
  TARGET,
  text,
} from './read-moves.ts';
import { SEVERITIES, type Severity } from './sarif.ts';
import { PULL_WAITS } from './scan.ts';
import { ZipError, zipEntry } from './zip.ts';

/** The state's shape: a reader refuses a version it does not know. */
export const STATE_VERSION = 3;
/** The artifact, and the file in it. */
export const STATE_ARTIFACT = 'state';
export const STATE_FILE = 'state.sealed';
/** The secret that holds the key, and the environment a workflow reads it from (scripts/github-settings.ts). */
export const STATE_KEY = 'SCAN_STATE_KEY';
/** The scan's workflow, in both repositories, and the events a run that keeps a state is started by. */
export const SCAN_WORKFLOW = 'vulnerabilities.yml';
export const SCAN_EVENTS: readonly string[] = ['schedule', 'push', 'workflow_dispatch'];
/** The most a state may hold, sealed and opened: 100,000 findings come to far less. */
export const MAX_SEALED_BYTES = 16 * 1024 * 1024;
export const MAX_STATE_BYTES = 128 * 1024 * 1024;

/** One finding as the scan judged it. */
export interface StateFinding {
  advisory: string;
  package: string;
  installed: string;
  /** Where it is pinned, as its alert is located. */
  file: string;
  line: number;
  /** Its item's repository: a lockfile's path, or an image's name without its tag or digest (deadlines.ts's place). */
  repository: string;
  /** Trivy's type of the result it was in (`pnpm`, `debian`…), which tells two findings of one place apart. */
  type: string;
  /** As the scan rated the result, which its message says. */
  severity: Severity;
  /** The versions the advisory says fix it, as the message gives them; absent for `no fix yet`. */
  fixed?: string | undefined;
  /** When it was first seen, itself, UTC to the second: its place's day is the earliest of its findings'. */
  seen: string;
  /** What fixes it, as fixes.ts writes a target, and the day that was first installable, UTC to the second. */
  fix?: { target: string; day: string } | undefined;
  /**
   * The rest of the finding as the scan read it (sarif.ts's `Finding`), which makes the same result again on a run
   * that cannot pull its image (deadlines.ts's `carried`): its item's key and the item as the list names it, the label
   * its message names, with the digest read, the publisher's rating, the CVSS score, where in the image it is, and the
   * advisory's title and link. Its description is left out: with it the state would be several times the size, and
   * only the rule's long text, never a result or its alert, is made from it.
   */
  item: string;
  listed?: string | undefined;
  label: string;
  publisher?: Severity | undefined;
  score?: number | undefined;
  path?: string | undefined;
  title?: string | undefined;
  url?: string | undefined;
}

export interface State {
  version: typeof STATE_VERSION;
  repository: string;
  /** The run that wrote it (GITHUB_RUN_ID), which its seal binds. */
  run: string;
  findings: StateFinding[];
  /** The scan's first sight of each image digest and chart version it read (kinds/wait.ts's `sightings`). */
  sighted: StateSeen[];
  /** The day's moves, whole: what every reader that acts on a move reads. */
  day: SealedDay;
}

/** A release the scan saw: an image's digest, or a chart's version (`chart <name> <version>`), and when it first did. */
export interface StateSeen {
  what: string;
  seen: string;
}

/** A state that cannot be read: sealed with another key, for another run or repository, or not a state at all. */
export class StateError extends Error {
  override name = 'StateError';
}

const MAGIC = Buffer.from('SFSTATE1');
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** A new key, as the secret holds it. */
export const newKey = () => randomBytes(32).toString('base64');

/** The key from its secret's text, or an error that never repeats it. */
export function readKey(text: string) {
  const written = text.trim();
  const key = Buffer.from(written, 'base64');
  // As `newKey` writes one, and no other spelling: Node reads base64 it would not write (unpadded, or with other
  // characters dropped), and a key that is not what was made opens nothing.
  if (key.length !== 32 || key.toString('base64') !== written)
    throw new StateError(`${STATE_KEY} is not 32 bytes in base64`);
  return key;
}

/** What a seal binds besides its bytes: the repository and the run it is on. */
export const bound = (repo: string, run: string) => Buffer.from(`scan state ${STATE_VERSION}\n${repo}\n${run}`);

/**
 * JSON sealed with the key, bound to what `aad` names: a state, or another of the scan's sealed files (the moves it
 * made, github/made.ts), each bound to its own kind, repository and run, so none opens as another.
 */
export function sealJson(json: unknown, key: Buffer, aad: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const sealed = Buffer.concat([cipher.update(gzipSync(JSON.stringify(json))), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), sealed]);
}

/** Sealed JSON opened with the key, for what it is bound to, or a `StateError` naming `what` and `where`. */
export function openJson(bytes: Buffer, key: Buffer, aad: Buffer, what: string, where: string): unknown {
  if (bytes.length > MAX_SEALED_BYTES) throw new StateError(`the ${what} is too large`);
  const head = MAGIC.length + IV_BYTES + TAG_BYTES;
  if (bytes.length < head || !bytes.subarray(0, MAGIC.length).equals(MAGIC))
    throw new StateError(`the file is not a sealed ${what}`);
  let json: string;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(MAGIC.length, MAGIC.length + IV_BYTES));
    decipher.setAAD(aad);
    decipher.setAuthTag(bytes.subarray(MAGIC.length + IV_BYTES, head));
    const zipped = Buffer.concat([decipher.update(bytes.subarray(head)), decipher.final()]);
    json = gunzipSync(zipped, { maxOutputLength: MAX_STATE_BYTES }).toString('utf-8');
  } catch {
    throw new StateError(`the ${what} does not open with this key for ${where}`);
  }
  try {
    return JSON.parse(json);
  } catch {
    throw new StateError(`the ${what} is not JSON`);
  }
}

/** A state sealed for its repository and run: never one `open` would refuse, which would restart every clock it keeps. */
export function seal(state: State, key: Buffer): Buffer {
  shaped(JSON.parse(JSON.stringify(state)), state.repository, state.run, 'the state to keep');
  return sealJson(state, key, bound(state.repository, state.run));
}

/**
 * A sealed state opened, for the repository and run it was taken from, and held to its shape: anything else is a
 * `StateError`, and nothing of it is returned.
 */
export function open(bytes: Buffer, key: Buffer, repository: string, run: string): State {
  const state = openJson(bytes, key, bound(repository, run), 'state', `run ${run} of ${repository}`);
  return shaped(state, repository, run, 'the state');
}

/** Text with no control character: every string is one the scan wrote of a package, a path or a version. */
const LINE = text(PLAIN, 4096);
const SEVERITY = oneOf(SEVERITIES);
const ANY = text();

const STATE = (repository: string, run: string) =>
  strict<State>({
    version: only(STATE_VERSION),
    repository: only(repository),
    run: only(run),
    findings: list(
      strict<StateFinding>({
        advisory: LINE,
        package: LINE,
        file: LINE,
        repository: LINE,
        type: LINE,
        item: LINE,
        label: LINE,
        // Trivy gives some packages no installed version, and the scan writes that as it reads it.
        installed: held(ANY, (installed) => installed === '' || PLAIN.test(installed)),
        line: count,
        severity: SEVERITY,
        fixed: maybe(LINE),
        seen: DAY,
        fix: maybe(strict({ target: TARGET, day: DAY })),
        listed: maybe(LINE),
        // A path in an image and an advisory's own words, as Trivy gave them: any text the state's own size allows.
        path: maybe(ANY),
        title: maybe(ANY),
        url: maybe(ANY),
        publisher: maybe(SEVERITY),
        score: maybe(check<number>((score) => typeof score === 'number' && Number.isFinite(score) && score >= 0)),
      }),
    ),
    sighted: list(strict<StateSeen>({ what: LINE, seen: DAY })),
    day: SEALED_DAY,
  });

/** A state held to its shape, or a `StateError` that says what is wrong: its version, or up to three places. */
function shaped(state: unknown, repository: string, run: string, what: string): State {
  const was = (state as { version?: unknown } | null)?.version;
  if (was !== STATE_VERSION) throw new StateError(`${what} is version ${JSON.stringify(was)}, not ${STATE_VERSION}`);
  const wrong: string[] = [];
  STATE(repository, run)(state, [], (at) => wrong.push(at.join('.') || '(the state)'));
  if (wrong.length) throw new StateError(`${what} is not the shape this reads (${wrong.slice(0, 3).join(', ')})`);
  return state as State;
}

/** A finding's fix as the state writes it. */
export const fixOf = (fix: Fix) => ({ target: targetText(fix.target), day: dayText(fix.day) });

/** A state's fix read back, which `open` has held to the grammar. */
export function readStateFix(fix: { target: string; day: string }): Fix {
  const target = readTarget(fix.target);
  if (!target) throw new StateError('a fix the grammar does not read');
  return { target, day: Date.parse(fix.day) };
}

/** GitHub's REST API as the state is found through it, so the tests give it recorded answers. */
export interface StateApi {
  json(path: string): Promise<unknown>;
  /** A download's bytes, or undefined when it is gone. */
  bytes(path: string): Promise<Buffer | undefined>;
}

/** The most runs of each event looked through for the last that kept a state: the most GitHub gives in a page. */
const RUNS_PER_EVENT = 100;

interface Runs {
  workflow_runs?: {
    id?: number;
    status?: string | null;
    event?: string;
    head_branch?: string | null;
    head_repository?: { full_name?: string } | null;
  }[];
}
interface Artifacts {
  artifacts?: { id?: number; name?: string; expired?: boolean; size_in_bytes?: number }[];
}

/** Where a run's state is: the run and the artifact's archive. */
export interface Kept {
  run: string;
  archive: Buffer;
}

/**
 * The newest state a run of the scan kept, sealed still: from the scan's own workflow's runs on the default branch,
 * by schedule, push or hand and from the repository itself, finished, before the run given (its own), newest first. Each event's
 * runs are asked for by that event, so no pull request's run, a fork's from a branch of the same name among them,
 * takes a place among those looked through. Every run of an event is asked for and the finished ones picked here:
 * GitHub's own `status=completed` filter has left a finished run out for the better part of an hour. Undefined when
 * none of them kept one that is still there. The review gate reads the day's moves so (scripts/moves.ts).
 */
export async function latest(
  api: StateApi,
  repository: string,
  branch: string,
  before?: string,
): Promise<Kept | undefined> {
  const lists = await Promise.all(
    SCAN_EVENTS.map(async (event) => {
      const path = `/repos/${repository}/actions/workflows/${SCAN_WORKFLOW}/runs?branch=${encodeURIComponent(branch)}&event=${event}&per_page=${RUNS_PER_EVENT}`;
      return listOf(((await api.json(path)) as Runs | null)?.workflow_runs, 'runs');
    }),
  );
  const runs = lists
    .flat()
    .filter(
      (run): run is typeof run & { id: number } =>
        typeof run === 'object' &&
        run !== null &&
        typeof run.id === 'number' &&
        Number.isSafeInteger(run.id) &&
        run.status === 'completed' &&
        SCAN_EVENTS.includes(run.event ?? '') &&
        run.head_branch === branch &&
        run.head_repository?.full_name === repository &&
        (before === undefined || BigInt(run.id) < BigInt(before)),
    )
    .sort((a, b) => b.id - a.id);
  for (const run of runs) {
    const kept = await keptBy(api, repository, String(run.id), STATE_ARTIFACT);
    if (kept) return kept;
  }
  return undefined;
}

/**
 * One run's artifact of that name, sealed still, or undefined where the run kept none that is still there: the review
 * gate reads the `pins` of the run whose state it read so (scripts/moves.ts).
 */
export async function keptBy(
  api: StateApi,
  repository: string,
  run: string,
  artifactName: string,
): Promise<Kept | undefined> {
  const listed = (await api.json(
    `/repos/${repository}/actions/runs/${run}/artifacts?name=${artifactName}&per_page=10`,
  )) as Artifacts | null;
  const artifact = listOf(listed?.artifacts, 'artifacts').find(
    (each) => typeof each === 'object' && each !== null && each.name === artifactName && !each.expired,
  );
  if (typeof artifact?.id !== 'number') return undefined;
  if ((artifact.size_in_bytes ?? 0) > MAX_SEALED_BYTES)
    throw new StateError(`run ${run}'s ${artifactName} is too large`);
  const archive = await api.bytes(`/repos/${repository}/actions/artifacts/${artifact.id}/zip`);
  return archive ? { run, archive } : undefined;
}

/** A list GitHub answered with, or an error that says it gave none: its answers are held to their shape here. */
function listOf<T>(list: T[] | undefined, what: string): T[] {
  if (!Array.isArray(list)) throw new Error(`GitHub answered the scan's ${what} with something other than a list`);
  return list;
}

/** A kept state opened: the one file of its archive, for the repository and the run it was on. */
export function openKept(kept: Kept, key: Buffer, repository: string): State {
  let sealed: Buffer | undefined;
  try {
    sealed = zipEntry(kept.archive, STATE_FILE, MAX_SEALED_BYTES);
  } catch (error) {
    if (error instanceof ZipError) throw new StateError(`run ${kept.run}'s state is not a readable archive`);
    throw error;
  }
  if (!sealed) throw new StateError(`run ${kept.run}'s state holds no ${STATE_FILE}`);
  return open(sealed, key, repository, kept.run);
}

/** An answer of GitHub's that asking again cannot change: any status but a 429 or a 5xx. */
class Refused extends Error {}

/**
 * The API through fetch, with the token: a download follows GitHub's redirect to where the archive is. A dropped
 * connection, a timeout, a 429 or a 5xx is asked again, as a pull is (`PULL_WAITS`), for every reader: the scan loses
 * no day's clocks, and the review gate holds no move, because the artifacts' storage was busy once (a 503,
 * `ServerBusy`, on an archive's download). Any other answer is thrown at once.
 */
export function realStateApi(
  token: string,
  base = process.env.GITHUB_API_URL ?? 'https://api.github.com',
  wait?: Retry['wait'],
): StateApi {
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'x-github-api-version': '2022-11-28',
  };
  const once = async (path: string) => {
    const response = await fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(60_000) });
    if (!response.ok && response.status !== 404 && response.status !== 410) {
      const said = `GET ${path}: ${response.status} ${(await response.text()).slice(0, 300)}`;
      throw response.status === 429 || response.status >= 500 ? new Error(said) : new Refused(said);
    }
    return response;
  };
  // The body is read inside the try: a connection dropped, or the time run out, part way through an archive is the
  // same fault as one before its first byte.
  const ask = <T>(path: string, read: (response: Response) => Promise<T>) =>
    retried(async () => read(await once(path)), {
      waits: PULL_WAITS,
      permanent: (error) => error instanceof Refused,
      wait,
    });
  return {
    json: (path) =>
      ask(path, async (response) => {
        if (!response.ok) throw new Refused(`GET ${path}: ${response.status}`);
        return response.json();
      }),
    bytes: (path) =>
      ask(path, async (response) => (response.ok ? Buffer.from(await response.arrayBuffer()) : undefined)),
  };
}

if (import.meta.main) {
  if (process.argv[2] === 'new') console.log(newKey());
  else {
    console.error('Usage: state.ts new');
    process.exitCode = 2;
  }
}

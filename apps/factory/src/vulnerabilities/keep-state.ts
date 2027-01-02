/**
 * The two steps of the scan's job that hold the state's key, each Node alone, before and after the tools, which are
 * given none (docs/COMPONENTS/SECURITY-SCANNING.md#the-state): one opens the last state kept, one seals the next.
 *
 *     node apps/factory/src/vulnerabilities/keep-state.ts last <default branch> <file>   for deadlines.ts --last
 *     node apps/factory/src/vulnerabilities/keep-state.ts seal <next state> <sealed>     what its --next wrote
 *
 * Both need SCAN_STATE_KEY, GITHUB_RUN_ID and GITHUB_REPOSITORY, and the first GH_TOKEN. Between them the states are
 * plain files, which deadlines.ts reads and writes by the functions here.
 */
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Retry } from '../gates/retry.ts';
import {
  latest,
  MAX_STATE_BYTES,
  openKept,
  readKey,
  realStateApi,
  STATE_KEY,
  type State,
  type StateApi,
  StateError,
  seal,
  shaped,
} from './state.ts';

/** JSON read, or a `StateError` that quotes none of it, as the parser's own does. */
function parsed(json: string, what: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    throw new StateError(`${what} is not JSON`);
  }
}

/** A state as JSON, to be sealed: never one `open` would refuse, which would restart every clock it keeps. */
export function stateText(state: State): string {
  const json = JSON.stringify(state);
  shaped(JSON.parse(json), state.repository, state.run, 'the state to keep');
  return json;
}

/**
 * The state a run is to keep, from the file deadlines.ts wrote it in, held to its shape, its repository and its run.
 * Tools that are not trusted ran where the file was written: it is opened as no link, read only as a regular file of
 * the size a state may be, and no error quotes it.
 */
export function readNext(file: string, repository: string, run: string): State {
  const what = 'the state to keep';
  let opened: number;
  try {
    // Without waiting, which opening a pipe would do for good.
    opened = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throw new StateError(`${what} cannot be opened (${(error as NodeJS.ErrnoException).code ?? 'no cause given'})`);
  }
  try {
    const about = fstatSync(opened);
    if (!about.isFile()) throw new StateError(`${what} is not a regular file`);
    if (about.size > MAX_STATE_BYTES) throw new StateError(`${what} is too large`);
    const state = parsed(readFileSync(opened, 'utf-8'), what);
    // `shaped` repeats the version it refuses: a number, and nothing else of the file's.
    const version = (state as { version?: unknown } | null)?.version;
    if (typeof version !== 'number') throw new StateError(`${what} has no version`);
    return shaped(state, repository, run, what);
  } finally {
    closeSync(opened);
  }
}

/** The last state kept, opened, or why there is none to read, when the scan reads the alerts instead. */
export type Last = { state: State } | { none: string };

/** The last state kept before a run, opened: a fault of GitHub's is thrown, and never read as no state. */
async function lastState(api: StateApi, repository: string, branch: string, run: string, key: Buffer): Promise<Last> {
  try {
    const kept = await latest(api, repository, branch, run);
    if (!kept) return { none: 'no earlier run kept one that is still there' };
    return { state: openKept(kept, key, repository) };
  } catch (error) {
    // A state that does not open is a state lost, never a reason to lose a day: the alerts hold them all.
    if (error instanceof StateError) return { none: error.message };
    throw error;
  }
}

/**
 * What `keep-state.ts last` wrote, for deadlines.ts, which holds no key. A file that is not what it writes is thrown,
 * and never read as no state.
 */
export function readLast(file: string, repository: string): Last {
  const what = 'the last state';
  const last = parsed(readFileSync(file, 'utf-8'), what) as { state?: unknown; none?: unknown } | null;
  if (last?.state) {
    const { run } = last.state as { run?: unknown };
    return { state: shaped(last.state, repository, String(run), what) };
  }
  if (last?.state === null && typeof last.none === 'string') return { none: last.none };
  throw new StateError(`${what} is neither a state nor why there is none`);
}

/** Why a fetch failed: its message, and the cause undici keeps beneath "fetch failed" (ECONNRESET, a TLS error). */
export const reason = (error: unknown) => {
  const message = (error instanceof Error ? error.message : String(error)).split('\n')[0]?.slice(0, 300);
  const cause = (error as { cause?: { code?: string; message?: string } } | undefined)?.cause;
  return cause ? `${message} (${cause.code ?? cause.message ?? 'no cause given'})` : message;
};

/** The API, its failures said by their status or cause alone: GitHub's own words are not for a public log. */
function named(api: StateApi): StateApi {
  const failed = (error: unknown) => {
    const status = /: (\d{3})\b/.exec(error instanceof Error ? error.message : '')?.[1];
    throw new Error(status ? `the scan's runs answered ${status}` : `the scan's runs: ${reason(error)}`);
  };
  return { json: (path) => api.json(path).catch(failed), bytes: (path) => api.bytes(path).catch(failed) };
}

/** What both steps that hold the key need, or a `StateError`: it stops them before anything is read. */
function keyed(env: NodeJS.ProcessEnv) {
  const { GITHUB_RUN_ID: run = '', GITHUB_REPOSITORY: repository } = env;
  if (!/^\d+$/.test(run)) throw new StateError('GITHUB_RUN_ID names no run to keep the state on');
  if (!repository) throw new StateError('GITHUB_REPOSITORY names no repository to keep the state of');
  return { run, repository, key: readKey(env[STATE_KEY] ?? '') };
}

async function writeLast(branch: string, file: string, env: NodeJS.ProcessEnv, wait?: Retry['wait']) {
  const { run, repository, key } = keyed(env);
  if (!env.GH_TOKEN) throw new StateError('no token to read the last state with');
  const last = await lastState(
    named(realStateApi(env.GH_TOKEN, env.GITHUB_API_URL, wait)),
    repository,
    branch,
    run,
    key,
  );
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify('state' in last ? last : { state: null, ...last }));
}

function writeSealed(next: string, file: string, env: NodeJS.ProcessEnv) {
  const { run, repository, key } = keyed(env);
  const state = readNext(next, repository, run);
  writeFileSync(file, seal(state, key));
  console.log(
    `State kept for the next run: ${state.findings.length} findings, ${state.sighted.length} releases first seen and the day's ${state.day.moves.length} moves, sealed.`,
  );
}

export async function main(args: string[], env = process.env, wait?: Retry['wait']): Promise<number> {
  const [command, from, to] = args;
  if ((command !== 'last' && command !== 'seal') || !from || from.startsWith('--') || !to) {
    console.error('Usage: keep-state.ts last <default branch> <file> | seal <next state> <sealed>');
    return 2;
  }
  try {
    if (command === 'last') await writeLast(from, to, env, wait);
    else writeSealed(from, to, env);
    return 0;
  } catch (error) {
    const what = command === 'last' ? 'The last state could not be read' : 'The state cannot be kept';
    console.error(`::error::${what}: ${reason(error)}. The run fails, and nothing is uploaded.`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));

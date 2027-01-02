/**
 * The derivation of moves (scripts/derive.ts's `deriveOn`) as a program in the sandbox (scripts/sandbox.ts), where git,
 * pnpm and mise reach none of the job's secrets and nothing they write is kept, and the asking of it (`derived`) by the
 * scan (scripts/pins.ts) and the review gate (scripts/moves.ts). What the program answers is untrusted, and held to its
 * shape before it is used.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { REFUSAL_KINDS, type RefusalKind } from '../apps/factory/src/vulnerabilities/registry.ts';
import { type Move, refusalOf } from '../apps/runner/src/pins.ts';
import { type Derivation, deriveOn, gitIn, pinnedPnpm } from './derive.ts';
import { answering, fieldsOf, isPath, misshapen, type Program, sandboxed } from './sandbox.ts';

const PROGRAM: Program = 'derive-in-sandbox.ts';

/** What a derivation is asked for, in the sandbox. */
export interface DeriveAsked extends Pick<Derivation, 'workspace' | 'asOf' | 'token'> {
  /** Where to fetch the commit from: GitHub's copy of the repository, or a checkout's `file:` address. */
  source: string;
  /** The commit the moves are made on. */
  commit: string;
  moves: readonly Move[];
  /** The digest each tag of an image is answered with, by `askedKey` (`Derivation.asked`). */
  asked: ReadonlyMap<string, string>;
  /** Whether a move the step refuses is undone and named, and the rest made; if not, the first refusal ends it. */
  undo: boolean;
}

/** A move the step refused and undid: its place among the moves asked for, and what the step said of it. */
export interface Undone {
  index: number;
  words: string;
  kind: RefusalKind;
  past?: readonly string[];
}

/** What a derivation wrote: each file that differs from the commit, whole; what it undid; and every tag's answer. */
export interface Derived {
  files: Map<string, string>;
  refused: Undone[];
  asked: Map<string, string>;
}

/** What the program was doing when it failed, as it answers it: never a tool's words, which may name a package. */
const STAGES = {
  fetch: 'git could not fetch the commit to make the moves on',
  tools: 'the pnpm to make the moves with is not the one mise.lock holds',
  step: 'the pin step could not make the moves',
} as const;
type Stage = keyof typeof STAGES;

/** A derivation that failed at a stage. `refused` is an answer: the step ran, and would not make the moves. */
export class Underived extends Error {
  override name = 'Underived';
  readonly refused: boolean;
  constructor(stage: Stage) {
    super(STAGES[stage]);
    this.refused = stage !== 'fetch';
  }
}

/** The derivation on a checkout, its refusals kept as data where they are undone: see `DeriveAsked`. */
export async function deriveAll(
  dir: string,
  { moves, undo }: Pick<DeriveAsked, 'moves' | 'undo'>,
  derivation: Omit<Derivation, 'refused' | 'asked'> & { asked: Map<string, string> },
): Promise<Derived> {
  const refused: Undone[] = [];
  const keep = (move: Move, error: unknown) => {
    const words = error instanceof Error ? error.message : String(error);
    refused.push({ index: moves.indexOf(move), words, ...refusalOf(error) });
  };
  const files = await deriveOn(dir, moves, { ...derivation, ...(undo ? { refused: keep } : {}) });
  return { files, refused, asked: derivation.asked };
}

/** What the program is given: what was asked, its map as a list. */
type Given = Omit<DeriveAsked, 'asked'> & { asked: [string, string][] };

/** The waits before the commit is asked for again, where GitHub's copy did not give it. */
const FETCH_AGAIN_MS = [2_000, 10_000];

/** The commit, checked out alone in a folder of its own. */
async function checkedOut(dir: string, source: string, commit: string, waits = FETCH_AGAIN_MS) {
  mkdirSync(dir);
  const git = gitIn(dir);
  await git('init', '--quiet');
  // A checkout lent to the sandbox is the runner's, and git hands the program that reads it no setting of its own.
  const reader = source.startsWith('file:') ? ['--upload-pack=git -c safe.directory=* upload-pack'] : [];
  for (let tried = 0; ; tried++) {
    try {
      await git('fetch', '--quiet', '--depth=1', '--no-tags', ...reader, source, commit);
      break;
    } catch (error) {
      const wait = waits[tried];
      if (wait === undefined) throw error;
      await sleep(wait);
    }
  }
  await git('checkout', '--quiet', '--detach', commit);
}

/** The program: the moves made on the commit, fetched into a folder of its own. */
async function answerFor(given: Given, work: string): Promise<object> {
  const [dir, own] = [join(work, 'checkout'), join(work, 'derive')];
  let stage: Stage = 'fetch';
  try {
    await checkedOut(dir, given.source, given.commit);
    stage = 'tools';
    const pnpm = await pinnedPnpm();
    stage = 'step';
    mkdirSync(own);
    const { workspace, asOf, token } = given;
    const made = await deriveAll(dir, given, { work: own, workspace, asOf, token, pnpm, asked: new Map(given.asked) });
    const files = [...made.files].map(([path, text]) => ({ path, text }));
    return { files, refused: made.refused, asked: [...made.asked] };
  } catch {
    return { failed: stage };
  }
}

const ASKED = /^[^\s\p{Cc}]{1,512}:[\w][\w.-]{0,127}$/u;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** Whether a value is a refusal as the program answers one, of a move among `count`. */
function isUndone(value: unknown, count: number): value is Undone {
  const { index, words, kind, past } = fieldsOf(value);
  return (
    Number.isInteger(index) &&
    (index as number) >= 0 &&
    (index as number) < count &&
    typeof words === 'string' &&
    (REFUSAL_KINDS as readonly unknown[]).includes(kind) &&
    (past === undefined || (Array.isArray(past) && past.every((each) => typeof each === 'string')))
  );
}

/** The files a program's answer holds, each once. */
function filesIn(files: readonly unknown[]): Derived['files'] {
  const out: Derived['files'] = new Map();
  for (const each of files) {
    const { path, text } = fieldsOf(each);
    if (!isPath(path) || typeof text !== 'string' || out.has(path)) throw misshapen(PROGRAM);
    out.set(path, text);
  }
  return out;
}

/** The refusals it holds, each of another of the `count` moves it could undo. */
function refusedIn(refused: readonly unknown[], count: number): Undone[] {
  const out = refused.filter((each) => isUndone(each, count));
  if (out.length !== refused.length || new Set(out.map(({ index }) => index)).size !== out.length)
    throw misshapen(PROGRAM);
  return out;
}

/** The tags' answers it holds. */
function askedIn(asked: readonly unknown[]): Derived['asked'] {
  const out: Derived['asked'] = new Map();
  for (const each of asked) {
    const [key, digest]: unknown[] = Array.isArray(each) ? each : [];
    if (typeof key !== 'string' || !ASKED.test(key) || typeof digest !== 'string' || !DIGEST.test(digest))
      throw misshapen(PROGRAM);
    out.set(key, digest);
  }
  return out;
}

/** The program's answer held to its shape, or a throw that says what failed and quotes nothing. */
export function derivedIn(answer: Record<string, unknown>, { moves, undo }: DeriveAsked): Derived {
  if (typeof answer.failed === 'string' && Object.hasOwn(STAGES, answer.failed))
    throw new Underived(answer.failed as Stage);
  const { files, refused, asked } = answer;
  if (!Array.isArray(files) || !Array.isArray(refused) || !Array.isArray(asked)) throw misshapen(PROGRAM);
  return { files: filesIn(files), refused: refusedIn(refused, undo ? moves.length : 0), asked: askedIn(asked) };
}

/**
 * The moves made on a commit, in the sandbox, within `timeout` seconds. It throws an `Underived` where the program
 * says what failed, and a `SandboxFailed` where it gave no answer. A `source` that is a folder is lent to the sandbox,
 * read-only. From there or from GitHub the commit is asked for by its id, which git holds its content to.
 */
export async function derived(asked: DeriveAsked, timeout: number): Promise<Derived> {
  // JSON writes no time as null, which the step would take for now.
  if (!Number.isFinite(asked.asOf ?? 0)) throw new Error('the scan gives no time to make the moves as of');
  const given: Given = { ...asked, asked: [...asked.asked] };
  const lent = asked.source.startsWith('file:') ? [fileURLToPath(asked.source)] : [];
  return derivedIn(await sandboxed(PROGRAM, given, timeout, lent), asked);
}

if (import.meta.main) await answering((given, work) => answerFor(given as Given, work));

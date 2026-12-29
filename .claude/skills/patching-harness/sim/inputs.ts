/**
 * Whether what a run reads stood still while it ran. A run reads the harness's files, the checkout's diff and the built
 * baseline all through (each scenario takes its own baseline, `baseline.ts`, and each process loads its own code), so
 * one whose files were edited under it judged no one thing. It is void, whatever its tests said: `begin` as it starts,
 * and what that gives, called at its end, throws and names each file that changed.
 *
 * Every way of running the simulation has it: `run.ts` round its whole pick, and vitest's `simulation` project as its
 * global set-up, so `make sim`, a scenario file by itself, and the run of each mutant. It costs a fraction of a second.
 *
 * What it reads: the harness's code, settings and scenarios; the mutant being run; every file the code under test is
 * taken from, with its diff; the app's, where `SIM_APP_CHECKOUT` names a checkout; and the commits `work/` is at. A
 * file is held to its bytes and to when it was last written, so an edit undone before the end is seen too, and so is
 * one written again with the same bytes, which cannot be told from it.
 *
 * What it cannot see: a file put back with its old time as well as its bytes (`cp -p`, or moved away and back), one
 * made and taken away again inside the run, and what is outside these files: the recorded world, `node_modules/`, the
 * Mac's tools, and the product's files git does not track, which no run reads.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { SKILL, WORK } from '../bin/paths.ts';
import { appFrom, CHECKOUT, codeBase, PRODUCT, TESTS_LEFT_OUT } from './baseline.ts';
import { use } from './live.ts';

/** Each input by name, and what it was: a file's bytes and when it was written, or a clone's commit. */
export type Inputs = Map<string, { is: string; written?: number }>;

export interface InputOptions {
  /** The harness's folder, the checkout whose diff is the code under test, and the baseline's clones. */
  harness?: string;
  checkout?: string;
  work?: string;
  /** The ref the checkout's diff is taken from: its merge base with `origin/main` by default. */
  base?: string;
  /** The mutant put on the code, by its patch's path (`SIM_MUTANT`). */
  mutant?: string | undefined;
  /** The app's checkout, whose diff goes on the app's baseline (`SIM_APP_CHECKOUT`). */
  app?: string | undefined;
}

/** The store's set-up, which a run loads from the checkout though the code under test leaves it out as a test's. */
const STORE_SETUP = 'packages/store/test/postgres.ts';

/** The harness's code and settings, in a stable order: every file but its tests, their fixtures and its prose. */
export function filesUnder(dir: string, leftOut = /\.test\.ts$|\.md$/): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!['node_modules', 'fixtures'].includes(entry.name) && !entry.name.startsWith('.'))
        out.push(...filesUnder(path, leftOut));
    } else if (entry.isFile() && !leftOut.test(entry.name)) out.push(path);
  }
  return out;
}

/** The harness's files a run may read: its code, its settings and the scenarios, and neither unit tests nor mutants. */
const harnessFiles = (harness: string): string[] =>
  filesUnder(harness, /\.md$/).filter((file) => {
    const name = relative(harness, file);
    if (name.startsWith('sim/mutants/')) return false;
    return !name.endsWith('.test.ts') || name.startsWith('sim/scenarios/') || name.endsWith('.db.test.ts');
  });

const git = (cwd: string, args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

/** The files a checkout's code under test is taken from: when each was written, and its part of the diff from `base`. */
function codeIn(checkout: string, base: string, paths: readonly string[], add: (name: string, is: string) => void) {
  const parts = new Map(
    git(checkout, ['diff', '--binary', base, '--', ...paths])
      .split(/(?=^diff --git )/m)
      .map((part) => [/^diff --git a\/(\S+) b\//.exec(part)?.[1] ?? '', hash(part)]),
  );
  const tracked = git(checkout, ['ls-files', '-z', '--', ...paths]).split('\0');
  for (const file of new Set([...tracked, ...parts.keys()].filter(Boolean))) add(file, parts.get(file) ?? "main's");
}

/** What a run reads, as it stands. */
export function inputs(options: InputOptions = {}): Inputs {
  const { harness = SKILL, checkout = CHECKOUT, work = WORK } = options;
  const mutant = 'mutant' in options ? options.mutant : process.env.SIM_MUTANT;
  const app = 'app' in options ? options.app : process.env.SIM_APP_CHECKOUT;
  const found: Inputs = new Map();
  const file = (root: string) => (name: string, is?: string) => {
    const path = join(root, name);
    const written = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    const bytes = () => (written === undefined ? 'no file' : hash(readFileSync(path)));
    found.set(path, { is: is ?? bytes(), ...(written === undefined ? {} : { written }) });
  };
  for (const path of harnessFiles(harness)) file(harness)(relative(harness, path));
  if (mutant) file('/')(resolve(mutant));
  codeIn(checkout, options.base ?? codeBase(checkout), PRODUCT, file(checkout));
  file(checkout)(STORE_SETUP);
  if (app) codeIn(app, appFrom(), ['.', ...TESTS_LEFT_OUT], file(app));
  for (const side of ['factory', 'app']) {
    const clone = join(work, side);
    found.set(`${clone}'s commit`, { is: existsSync(clone) ? git(clone, ['rev-parse', 'HEAD']).trim() : 'no clone' });
  }
  return found;
}

/** Each input that is not as it was, with how it differs. */
export function changedBetween(before: Inputs, after: Inputs): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].sort().flatMap((name) => {
    const [was, is] = [before.get(name), after.get(name)];
    if (!was) return [`${name} (new)`];
    if (!is) return [`${name} (gone)`];
    if (was.is !== is.is) return [name];
    return was.written === is.written ? [] : [`${name} (written again, and now as it was at the start)`];
  });
}

/** What a void run says first, by which one that started it knows (`isVoid`). */
const VOID = 'VOID: what this run read changed while it ran, so none of its verdicts stands.';

/** Whether a run's output says it was void. */
export const isVoid = (output: string): boolean => output.includes(VOID);

/**
 * Takes what the run reads as it starts, and says it reads `work/` (`live.ts`), which copies.sh then leaves alone.
 * What it gives is called at the run's end, and throws where an input changed, naming each.
 */
export function begin(options: InputOptions = {}, folder?: string): () => void {
  use(options.work ?? WORK, folder);
  const before = inputs(options);
  return () => {
    const changed = changedBetween(before, inputs(options));
    if (changed.length)
      throw new Error(`${VOID} Run it again, and edit nothing it reads until it ends:\n  ${changed.join('\n  ')}`);
  };
}

/** vitest's global set-up of the `simulation` project: its teardown fails the run where an input changed. */
export default function setup(): () => void {
  return begin();
}

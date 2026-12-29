/**
 * The code a scenario runs: the harness's built baseline (the state folder's `work/factory` and `work/app`, each copy's
 * tree at its pinned commit), with the code under test on top of the factory's, as the harness puts a change to
 * patching on a baseline as a local patch.
 *
 * The code under test is this checkout's diff against the `main` it starts from, its tracked files as they stand
 * (uncommitted changes too), renamed as `copies.sh` renames a baseline (`bin/rename.pl`, then `bin/cluster.pl`), and
 * committed on the factory's baseline. The harness's own folder is left out: the copies never run it, and the
 * baseline holds it as the real `main` the baseline starts from had it. The commit is dated as the baseline is, so the
 * same diff on the same baseline is the same commit, and its checkout is made once and kept, in the state folder's
 * `sim/product/`, with its dependencies installed from pnpm's store and nothing else (`--offline`), until `prune`.
 * A baseline built with the change as its local patch, as a pass's is, has that patch taken out first (`localSetUps`).
 *
 * That one checkout is both what the fake GitHub's factory repository is made from and the code the simulation runs in
 * its own process (the GitHub worker, the line), so the workflows, the worker and the catalogue all name the copies
 * and the scratch App, as on the harness's copies. Nothing here writes to `work/`: it is cloned, and read.
 *
 * A mutant (`SIM_MUTANT`, a patch of `mutants/`, which `mutants.ts` names) is one more commit on top: a fault put in
 * the code as it runs, written against that checkout, so the copies' names, to see a scenario fail on it.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { BIN, SKILL, STATE, WORK } from '../bin/paths.ts';
import { inUse, running, use } from './live.ts';

/** The checkout this module is in, whose diff is the code under test by default. */
export const CHECKOUT = resolve(import.meta.dirname, '../../../..');

/** The two clones a simulation's repositories are made from, and the checkout whose code runs in its process. */
export interface SimBaseline {
  factory: string;
  app: string;
  productRoot: string;
  /** The factory's commit the code under test was put on, and the commit it made (the same with no change). */
  baselineCommit: string;
  commit: string;
  /** The files the code under test changes, as renamed for the copies. */
  changed: string[];
  /** The mutant put on top, by its patch's path, where there is one. */
  mutant?: string;
}

export interface BaselineOptions {
  /**
   * `branch` (the default): the diff of `checkout` against the `main` it starts from, on the baseline. `baseline`: the
   * baseline as it was built, with nothing on top.
   */
  code?: 'branch' | 'baseline';
  /** The checkout whose diff is the code under test: this one by default. */
  checkout?: string;
  /** The ref its diff is taken from: the merge base of its `HEAD` and `origin/main` by default. */
  base?: string;
  /** The harness's clones (`work/` in the state folder by default). */
  work?: string;
  /** Where the checkouts are kept (`sim/product/` in the state folder by default). */
  products?: string;
  /**
   * Set-ups a test stands on that the built baseline lacks, as `staged/` holds them (a `# <why>` line, then a diff
   * against the real repository's names): a test's own folder (`staged/factory-x2/`), or
   * one a scenario writes. Each is renamed for the copies and committed on the baseline, in order, before the code
   * under test, as `applies.sh` commits each.
   */
  staged?: string[];
  /**
   * A patch applied on top of the code under test, as it stands for the copies (`SIM_MUTANT` by default): a fault put
   * in on purpose, which a scenario must fail on (`mutants.ts`).
   */
  mutant?: string;
}

/** The real `main` the factory's baseline starts from (baseline.env's `FACTORY_FROM`). */
export const factoryFrom = (): string | undefined => settings().FACTORY_FROM || undefined;

/** The app's (`APP_FROM`), which the app's code under test is a checkout's diff against. */
export function appFrom(): string {
  const from = settings().APP_FROM;
  if (!from) throw new Error("baseline.env names no APP_FROM to take the app checkout's diff from.");
  return from;
}

/** What the harness leaves out of the code under test: its own folder, which only the Mac runs. */
const LEFT_OUT = '.claude/skills/patching-harness';
/**
 * And the product's own tests and their fixtures, which no step of a simulation runs (the checks that would are stubbed,
 * `runner/stubs.ts`) and which the built baseline has written again for the copies' names (a lockfile move's mark,
 * a sealed state's bytes), so a change to one would not apply there.
 */
export const TESTS_LEFT_OUT = [
  ':(exclude,glob)**/test/**',
  ':(exclude,glob)**/*.test.ts',
  // The console's sample logs, which no simulated step reads, and which the copies' renames write again.
  ':(exclude,glob)packages/samples/log/**',
  // The console's visual snapshots, which no simulated step reads either.
  ':(exclude,glob)apps/console/e2e/snapshots/**',
];
/** The factory's files that are the code under test, as git's paths name them. */
export const PRODUCT = ['.', `:!${LEFT_OUT}`, ...TESTS_LEFT_OUT];

/**
 * The commit a checkout's code under test is its diff against: where it left GitHub's `main`, as last fetched. A local
 * `main` can be behind it, and would count what has merged since as the checkout's own.
 */
export const codeBase = (checkout: string): string => git(checkout, ['merge-base', 'HEAD', 'origin/main']).trim();

/**
 * The commits between the `main` the baseline was built from and the one the code under test starts from, but for those
 * that change only what a simulation leaves out: the code under test's diff holds none of them, so a run is of the
 * product without them. Newest first, each as `git log --oneline` gives it.
 */
export const lackedBy = (checkout: string, from: string, base: string): string[] =>
  git(checkout, ['log', '--oneline', `${from}..${base}`, '--', ...PRODUCT])
    .split('\n')
    .filter(Boolean);

/** Says what the baseline lacks, on standard error, once a process: a run's verdicts are of the product without it. */
let said = false;
function sayLacked(commits: string[]) {
  if (said || !commits.length) return;
  said = true;
  process.stderr.write(
    `The baseline lacks ${commits.length} of main's commits, and so does what this run judges: ${commits.slice(0, 5).join('; ')}${commits.length > 5 ? '; …' : ''}. Build one from the main this checkout starts from (FACTORY_FROM in baseline.env).\n`,
  );
}

const git = (cwd: string, args: string[], env: Record<string, string> = {}) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

/** The baseline env files' names, as `copies.sh` reads them. */
function settings(): Record<string, string> {
  const read = (file: string) =>
    Object.fromEntries(
      readFileSync(file, 'utf8')
        .split('\n')
        .map((line) => /^([A-Z_]+)=(\S*)$/.exec(line.trim()))
        .filter((m): m is RegExpExecArray => Boolean(m))
        .map((m) => [m[1] as string, m[2] as string]),
    );
  return { ...read(join(SKILL, 'baseline.env')), ...read(join(SKILL, 'app.env')) };
}

/**
 * A diff renamed for the copies, file by file: each file's part through `rename.pl` and `cluster.pl`, as copies.sh puts
 * every tracked file but the lockfile through them, and the lockfile's part as it is.
 */
export function renamedDiff(diff: string): string {
  const s = settings();
  const bare = (name: string) => name.split('/')[1] ?? name;
  const renameEnv = {
    FACTORY: bare(s.FACTORY_REAL ?? ''),
    APP: bare(s.APP_REAL ?? ''),
    FACTORY_COPY: bare(s.FACTORY_COPY ?? ''),
    APP_COPY: bare(s.APP_COPY ?? ''),
  };
  const clusterEnv = {
    SLUG: s.SCRATCH_APP_SLUG ?? '',
    APP_ID: s.SCRATCH_APP_ID ?? '',
    CLIENT_ID: s.SCRATCH_APP_CLIENT_ID ?? '',
    BOT_ID: s.SCRATCH_APP_BOT_ID ?? '',
  };
  const perl = (script: string, input: string, env: Record<string, string>) =>
    execFileSync('perl', ['-p', join(BIN, script)], {
      input,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      env: { PATH: '/usr/bin:/bin', ...env },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  const parts = diff.split(/(?=^diff --git )/m);
  return parts
    .map((part) => {
      if (!part.startsWith('diff --git ') || /^diff --git a\/pnpm-lock\.yaml /.test(part)) return part;
      return perl('cluster.pl', perl('rename.pl', part, renameEnv), clusterEnv);
    })
    .join('');
}

/** A diff without its tests' files, which no simulated step runs (`TESTS_LEFT_OUT`). */
const withoutTests = (diff: string) =>
  diff
    .split(/(?=^diff --git )/m)
    .filter((section) => !/^diff --git a\/(\S*\/test\/\S*|\S*\.test\.ts) /.test(section))
    .join('');

/** The files a diff changes. */
const filesOf = (diff: string) => [...diff.matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1] as string);

/**
 * The baseline a scenario stands on, with the code under test on top of the factory's (`BaselineOptions.code`), its
 * checkout made once and kept.
 */
export function simBaseline(options: BaselineOptions = {}): SimBaseline {
  const work = options.work ?? WORK;
  const products = options.products ?? join(STATE, 'sim', 'product');
  const from = join(work, 'factory');
  const app = join(work, 'app');
  for (const clone of [from, app])
    if (!existsSync(join(clone, '.git')))
      throw new Error(
        `No baseline clone at ${clone}: the harness builds one (copies.sh build) before a scenario runs.`,
      );
  const baselineCommit = git(from, ['rev-parse', 'HEAD']).trim();

  let diff = '';
  if ((options.code ?? 'branch') === 'branch') {
    const checkout = options.checkout ?? CHECKOUT;
    const base = options.base ?? codeBase(checkout);
    const built = factoryFrom();
    if (built) sayLacked(lackedBy(checkout, built, base));
    diff = renamedDiff(git(checkout, ['diff', '--binary', base, '--', ...PRODUCT]));
  }
  const touched = new Set(filesOf(diff));
  // A test's own set-up that writes a file the code under test changes is written on the change, as a 95- patch after a
  // local 90-being-tried one is in the harness: it goes on top of the code, its tests' files left out as the code's are.
  const own = (options.staged ?? []).map(setUp);
  const onCode = own.filter((set) => filesOf(set.diff).some((file) => touched.has(file)));
  const staged = own.filter((set) => !onCode.includes(set));
  const restaged = restagedSetUps(join(SKILL, 'staged', 'factory'), touched, (name) =>
    Boolean(stagedCommit(from, baselineCommit, name)),
  );
  const unstaged: TakenOut[] = [
    ...restaged.map(({ name }) => ({ name, commit: stagedCommit(from, baselineCommit, name) })),
    ...localSetUps(from, baselineCommit, touched),
  ].sort((a, b) => (a.name < b.name ? 1 : -1));
  restaged.push(...onCode.map((set) => ({ ...set, diff: withoutTests(set.diff) })));
  const mutantPath = options.mutant ?? (process.env.SIM_MUTANT || undefined);
  const mutant = mutantPath ? { path: resolve(mutantPath), text: readFileSync(mutantPath, 'utf8') } : undefined;
  const key = createHash('sha256')
    .update(
      `${baselineCommit}\n${unstaged.map((u) => `-${u.commit}`).join('\n')}\n${staged.map((s) => s.diff).join('\n')}\n${diff}\n${restaged.map((s) => s.diff).join('\n')}${mutant ? `\n${mutant.text}` : ''}`,
    )
    .digest('hex')
    .slice(0, 12);
  const dir = join(products, `${baselineCommit.slice(0, 8)}-${key}`);
  const ready = join(dir, '.git', 'sim-ready');
  use(dir, liveBeside(products));
  if (!existsSync(ready)) {
    process.stderr.write(`Making the checkout the simulation runs, its dependencies installed: ${dir}\n`);
    make(from, baselineCommit, unstaged, staged, diff, dir, ready, mutant, restaged);
    prune(products, baselineCommit.slice(0, 8));
  }
  usedNow(ready);
  return {
    factory: dir,
    app,
    productRoot: dir,
    baselineCommit,
    commit: git(dir, ['rev-parse', 'HEAD']).trim(),
    changed: filesOf(diff),
    ...(mutant ? { mutant: mutant.path } : {}),
  };
}

/** A set-up patch as `staged/` holds it: a `# <why>` line, then a diff against the real repository's names. */
interface SetUp {
  name: string;
  why: string;
  diff: string;
}

/** A set-up patch, its diff renamed for the copies. */
const setUp = (file: string): SetUp => {
  const text = readFileSync(file, 'utf8');
  return {
    name: basename(file, '.patch'),
    why: /^# (.*)$/m.exec(text.split('\n')[0] ?? '')?.[1] ?? '',
    diff: renamedDiff(text.slice(text.indexOf('diff --git '))),
  };
};

/**
 * The shared set-ups (`shared`, `staged/factory/`) the built baseline has (`built`) that write a file the code under
 * test changes, in name order. Each is taken out before the code and put back on top of it from its patch as it
 * stands, as a baseline built from a main with the change would have it: the code goes on main's lines, and the
 * set-up's own lines stay the harness's. It is put back without its tests' files, as the code under test is
 * (`TESTS_LEFT_OUT`): the tests stay as the built baseline has them, and a set-up written on the change's own tests,
 * as one named after a local 90-being-tried is in the harness, does not apply to those.
 */
export const restagedSetUps = (shared: string, touched: Set<string>, built: (name: string) => boolean): SetUp[] =>
  readdirSync(shared)
    .filter((file) => file.endsWith('.patch'))
    .sort()
    .map((file) => setUp(join(shared, file)))
    .filter((set) => filesOf(set.diff).some((file) => touched.has(file)))
    .filter((set) => built(set.name))
    .map((set) => ({ ...set, diff: withoutTests(set.diff) }));

/** A set-up taken out of the built baseline: its commit, and for a local one the diff that is reversed. */
interface TakenOut {
  name: string;
  commit: string;
  diff?: string;
}

/**
 * The local patches the built baseline has (the state folder's `staged/factory/`, in no folder of the tracked `staged/`)
 * that write a file the code under test changes: the change itself, as it stood when the baseline was built. Each is
 * taken out before the code goes on, or its lines would be put on twice; its diff is renamed as the baseline is, and
 * leaves out what the code under test's does.
 */
export function localSetUps(from: string, baselineCommit: string, touched: Set<string>): Required<TakenOut>[] {
  const tracked = readdirSync(join(SKILL, 'staged'), { recursive: true, encoding: 'utf8' }).map((file) =>
    basename(file, '.patch'),
  );
  return git(from, ['log', '--format=%H %s', '--grep=^chore(scratch): staged, ', baselineCommit])
    .split('\n')
    .flatMap((line) => {
      const [, commit, name] = /^(\S+) chore\(scratch\): staged, (.+)$/.exec(line) ?? [];
      if (!commit || !name || tracked.includes(name)) return [];
      const changes = ['diff', '--binary', `${commit}^`, commit, '--', ...PRODUCT];
      const diff = renamedDiff(git(from, changes));
      return filesOf(diff).some((file) => touched.has(file)) ? [{ name, commit, diff }] : [];
    });
}

/** The commit of the built baseline that staged a set-up, by its name, or '' where it has none. */
const stagedCommit = (from: string, baselineCommit: string, name: string): string =>
  git(from, ['log', '--format=%H', '--fixed-strings', `--grep=chore(scratch): staged, ${name}`, baselineCommit])
    .trim()
    .split('\n')[0] ?? '';

/** Makes the checkout in a folder of its own, then moves it into place, so two scenarios starting at once share one. */
function make(
  from: string,
  baselineCommit: string,
  unstaged: TakenOut[],
  staged: { name: string; why: string; diff: string }[],
  diff: string,
  dir: string,
  ready: string,
  mutant?: { path: string; text: string },
  restaged: { name: string; why: string; diff: string }[] = [],
) {
  mkdirSync(join(dir, '..'), { recursive: true });
  const building = `${dir}.${process.pid}.building`;
  rmSync(building, { recursive: true, force: true });
  try {
    git(join(dir, '..'), ['clone', '--quiet', '--no-checkout', from, building]);
    git(building, ['-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', baselineCommit]);
    const date = git(building, ['log', '-1', '--format=%cI', baselineCommit]).trim();
    const who = { name: 'Patching simulation', email: 'simulation@example.invalid' };
    const dated = {
      GIT_AUTHOR_NAME: who.name,
      GIT_AUTHOR_EMAIL: who.email,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: who.name,
      GIT_COMMITTER_EMAIL: who.email,
      GIT_COMMITTER_DATE: date,
    };
    for (const set of unstaged) {
      try {
        if (set.diff) {
          const patch = join(building, '.git', `${set.name}.patch`);
          writeFileSync(patch, set.diff);
          git(building, ['apply', '--reverse', '--index', '--whitespace=nowarn', patch]);
        } else git(building, ['revert', '--no-edit', '--no-commit', set.commit]);
      } catch (error) {
        throw new Error(
          `The staged set-up ${set.name} does not come out of the baseline ${baselineCommit.slice(0, 7)} cleanly.\n${String((error as { stderr?: unknown }).stderr ?? error)}`,
        );
      }
      git(building, ['commit', '--quiet', '--no-verify', '-m', `chore(scratch): left out, ${set.name}`], dated);
    }
    for (const set of staged) {
      const patch = join(building, '.git', `${set.name}.patch`);
      writeFileSync(patch, set.diff);
      try {
        git(building, ['apply', '--3way', '--index', '--whitespace=nowarn', patch]);
      } catch (error) {
        throw new Error(
          `The staged set-up ${set.name} does not apply to the baseline ${baselineCommit.slice(0, 7)}.\n${String((error as { stderr?: unknown }).stderr ?? error)}`,
        );
      }
      git(
        building,
        [
          'commit',
          '--quiet',
          '--no-verify',
          '-m',
          `chore(scratch): staged, ${set.name}`,
          ...(set.why ? ['-m', set.why] : []),
        ],
        dated,
      );
    }
    if (diff) {
      const patch = join(building, '.git', 'code-under-test.diff');
      writeFileSync(patch, diff);
      try {
        git(building, ['apply', '--3way', '--whitespace=nowarn', patch]);
      } catch (error) {
        throw new Error(
          `The code under test does not apply to the baseline ${baselineCommit.slice(0, 7)}: build a baseline from the main this branch starts from (SKILL.md, "A baseline").\n${String((error as { stderr?: unknown }).stderr ?? error)}`,
        );
      }
      git(building, ['add', '--all']);
      git(
        building,
        ['commit', '--quiet', '--no-verify', '-m', 'test(scratch): the code under test, on the baseline'],
        dated,
      );
    }
    for (const set of restaged) {
      const patch = join(building, '.git', `${set.name}.patch`);
      writeFileSync(patch, set.diff);
      try {
        // By its context first: its index lines name main's file before the code, which a three-way merge would hold
        // against the code's lines beside it.
        try {
          git(building, ['apply', '--index', '--whitespace=nowarn', patch]);
        } catch {
          git(building, ['apply', '--3way', '--index', '--whitespace=nowarn', patch]);
        }
      } catch (error) {
        throw new Error(
          `The staged set-up ${set.name} does not apply on top of the code under test: write it on lines the code leaves.\n${String((error as { stderr?: unknown }).stderr ?? error)}`,
        );
      }
      git(
        building,
        [
          'commit',
          '--quiet',
          '--no-verify',
          '-m',
          `chore(scratch): staged, ${set.name}`,
          ...(set.why ? ['-m', set.why] : []),
        ],
        dated,
      );
    }
    if (mutant) {
      try {
        git(building, ['apply', '--whitespace=nowarn', mutant.path]);
      } catch (error) {
        throw new Error(
          `The mutant ${mutant.path} does not apply to the code under test: write it again against the checkout it runs (mutants.ts).\n${String((error as { stderr?: unknown }).stderr ?? error)}`,
        );
      }
      git(building, ['add', '--all']);
      git(
        building,
        ['commit', '--quiet', '--no-verify', '-m', `test(scratch): the mutant ${basename(mutant.path)}`],
        dated,
      );
    }
    // Its dependencies, from pnpm's store alone, as the lockfile says, with no install script run.
    execFileSync('mise', ['exec', '--', 'pnpm', 'install', '--offline', '--frozen-lockfile', '--ignore-scripts'], {
      cwd: building,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, MISE_OFFLINE: '1', CI: '1' },
    });
    writeFileSync(join(building, '.git', 'sim-ready'), `${new Date().toISOString()}\n`);
    try {
      renameSync(building, dir);
    } catch (error) {
      // Another scenario made the same one first: it is the same commit, and kept.
      if (!existsSync(ready)) throw error;
      rmSync(building, { recursive: true, force: true });
    }
  } catch (error) {
    // A git still writing in it can leave a folder for a moment: tried again, so the cause is what is thrown.
    rmSync(building, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    throw error;
  }
}

/** How many of the built baseline's checkouts are kept, the newest by when each was last used, and as many app clones. */
const KEEP = 5;
/** How long a checkout is kept after its last use, whatever else there is. */
const KEEP_MS = 24 * 60 * 60_000;

/** Where the processes that read a folder of checkouts say so (`live.ts`): the state folder's, for its own. */
const liveBeside = (products: string) => join(products, '..', 'live');

/** Marks a checkout used now, by its `sim-ready`'s time alone: what the file says is when it was made (`mutants.ts`). */
function usedNow(ready: string) {
  const now = new Date();
  utimesSync(ready, now, now);
}

/**
 * Takes away the checkouts and app clones nothing will take up again: those of another built baseline, and all but the
 * newest few of `current`'s, by its short commit; never one used in the last day, or one a running process reads. With
 * them go the folders of a process that ended before it had made its checkout, or taken one away. Each goes by a rename first,
 * which one process alone can make, so runs pruning at once never take the same one, and none is found half gone. What
 * will not go is said, and stays: a run never fails for it.
 */
export function prune(products: string, current: string): void {
  const attempt = (what: string, act: () => void) => {
    try {
      act();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        process.stderr.write(`Not pruned, and left: ${what}: ${String(error)}\n`);
    }
  };
  attempt(products, () => {
    const names = readdirSync(products);
    for (const name of names) {
      const maker = /\.(\d+)\.(?:building|pruning)$/.exec(name)?.[1];
      if (maker && !running(Number(maker)))
        attempt(name, () => rmSync(join(products, name), { recursive: true, force: true }));
    }
    const kept = names
      .flatMap((name) => {
        const [, of, app] = /^([0-9a-f]{8})-(app-)?[0-9a-f]{12}$/.exec(name) ?? [];
        if (!of) return [];
        const ready = join(products, name, ...(app ? [] : ['.git']), 'sim-ready');
        const used = statSync(ready, { throwIfNoEntry: false })?.mtimeMs;
        return used === undefined ? [] : [{ name, of, app: Boolean(app), used }];
      })
      .sort((a, b) => b.used - a.used);
    const newest = [false, true].flatMap((app) =>
      kept.filter((each) => each.of === current && each.app === app).slice(0, KEEP),
    );
    for (const each of kept) {
      const dir = join(products, each.name);
      if (newest.includes(each) || Date.now() - each.used < KEEP_MS || inUse(dir, liveBeside(products))) continue;
      attempt(each.name, () => {
        const going = `${dir}.${process.pid}.pruning`;
        renameSync(dir, going);
        rmSync(going, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      });
    }
  });
}

/** The two clones an app's run makes its repositories from (`appSides`). */
export interface AppSides {
  factory: string;
  app: string;
  /** The factory's commit the app's workflows call, which is the code under test. */
  called: string;
}

/**
 * The two clones an app's run makes its repositories from, as the harness's copies stand under an app's test:
 *
 * - the app's calls of the factory's workflows moved to the commit the code under test is, as copies.sh pins the
 *   factory's baseline commit, which holds a change being tried, so the app's scan and gates run the code under test;
 * - the test's own set-up beyond the shared baseline committed on the app's (`staged/app-<name>/`), as copies.sh
 *   applies a set-up;
 * - the factory's `main` one commit past the commit the app calls, as the copy's is past its baseline by the pins of
 *   its images, so Dependabot has the factory's workflows to move to a later commit (test 20). The commit changes no
 *   file.
 *
 * Each commit is dated as the commit it goes on, so the same code and set-up make the same clones, kept beside the
 * product's checkout and made once.
 */
export function appSides(
  baseline: SimBaseline,
  options: { staged?: string; products?: string; appCheckout?: string } = {},
): AppSides {
  const products = options.products ?? join(STATE, 'sim', 'product');
  const patches = options.staged ? stagedPatches(options.staged) : [];
  const code = appCode(options.appCheckout ?? (process.env.SIM_APP_CHECKOUT || undefined));
  const key = createHash('sha256')
    .update(`${SIDES_FORM}\n${baseline.commit}\n${git(baseline.app, ['rev-parse', 'HEAD']).trim()}\n`)
    .update(code)
    .update(patches.map((p) => readFileSync(p, 'utf8')).join('\n'))
    .digest('hex')
    .slice(0, 12);
  const dir = join(products, `${baseline.baselineCommit.slice(0, 8)}-app-${key}`);
  const ready = join(dir, 'sim-ready');
  use(dir, liveBeside(products));
  if (!existsSync(ready)) {
    process.stderr.write(`Making the app's run's two clones: ${dir}\n`);
    makeSides(baseline, code, patches, dir, ready);
    prune(products, baseline.baselineCommit.slice(0, 8));
  }
  usedNow(ready);
  return { factory: join(dir, 'factory'), app: join(dir, 'app'), called: baseline.commit };
}

/** The form the clones are made in: a change to how `makeSides` makes them makes them again. */
const SIDES_FORM = 3;

/** The patches of a test's own set-up on the app (`staged/app-<name>/`), in the order copies.sh applies them. */
function stagedPatches(name: string): string[] {
  const folder = join(SKILL, 'staged', `app-${name}`);
  if (!existsSync(folder)) throw new Error(`No staged set-up ${name} for the app: ${folder} does not exist.`);
  return readdirSync(folder)
    .filter((f) => f.endsWith('.patch'))
    .sort()
    .map((f) => join(folder, f));
}

/**
 * The app's code under test: a checkout's diff against the real `main` the app's baseline starts from (baseline.env's
 * `APP_FROM`), its tests left out as the factory's are, renamed for the copies; '' with no checkout, as the app's
 * baseline then runs its own code.
 */
export function appCode(checkout: string | undefined): string {
  if (!checkout) return '';
  return renamedDiff(git(checkout, ['diff', '--binary', appFrom(), '--', '.', ...TESTS_LEFT_OUT]));
}

function makeSides(baseline: SimBaseline, code: string, patches: string[], dir: string, ready: string): void {
  mkdirSync(join(dir, '..'), { recursive: true });
  const building = `${dir}.${process.pid}.building`;
  rmSync(building, { recursive: true, force: true });
  const as = (date: string) => ({
    GIT_AUTHOR_NAME: 'Patching simulation',
    GIT_AUTHOR_EMAIL: 'simulation@example.invalid',
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: 'Patching simulation',
    GIT_COMMITTER_EMAIL: 'simulation@example.invalid',
    GIT_COMMITTER_DATE: date,
  });
  try {
    mkdirSync(building, { recursive: true });
    // The factory: the product's commit, and one that changes nothing on it.
    const factory = join(building, 'factory');
    git(building, ['clone', '--quiet', '--no-checkout', baseline.productRoot, factory]);
    const dated = git(factory, ['log', '-1', '--format=%cI', baseline.commit]).trim();
    const past = git(
      factory,
      [
        'commit-tree',
        `${baseline.commit}^{tree}`,
        '-p',
        baseline.commit,
        '-m',
        "chore(scratch): the factory's main past the commit the app calls",
      ],
      as(dated),
    ).trim();
    git(factory, ['update-ref', '--no-deref', 'HEAD', past]);

    // The app: the test's own set-up, and its calls moved to the code under test, last, so the push of its main that
    // a run starts with changes the workflows alone, as a reset's push of the copy's baseline builds no image.
    const app = join(building, 'app');
    git(building, ['clone', '--quiet', baseline.app, app]);
    const appDate = git(app, ['log', '-1', '--format=%cI']).trim();
    // The app's code under test first, as the factory's goes on its baseline before a test's own set-up on top.
    if (code) {
      const patch = join(building, 'app-code.patch');
      writeFileSync(patch, code);
      try {
        git(app, ['apply', '--3way', '--index', '--whitespace=nowarn', patch]);
      } catch (error) {
        throw new Error(
          `The app's code under test does not apply to the app's baseline (${filesOf(code).join(', ')}): ${String((error as { stderr?: unknown }).stderr ?? error)}`,
        );
      }
      git(app, ['commit', '--quiet', '--no-verify', '-m', "chore(scratch): the app's code under test"], as(appDate));
    }
    for (const patch of patches) {
      try {
        git(app, ['apply', '--whitespace=nowarn', patch]);
      } catch (error) {
        throw new Error(
          `${patch} does not apply to the app's baseline: ${String((error as { stderr?: unknown }).stderr ?? error)}`,
        );
      }
      const name =
        patch
          .split('/')
          .at(-1)
          ?.replace(/\.patch$/, '') ?? patch;
      git(app, ['add', '--all']);
      git(app, ['commit', '--quiet', '--no-verify', '-m', `chore(scratch): staged, ${name}`], as(appDate));
    }
    const copy = settings().FACTORY_COPY ?? '';
    const calls = new RegExp(
      `(uses: ${copy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.github/workflows/[^@\\s]+)@[0-9a-f]{40}`,
      'g',
    );
    const workflows = join(app, '.github', 'workflows');
    for (const file of readdirSync(workflows).filter((f) => /\.ya?ml$/.test(f))) {
      const path = join(workflows, file);
      const was = readFileSync(path, 'utf8');
      const now = was.replace(calls, `$1@${baseline.commit}`);
      if (now !== was) writeFileSync(path, now);
    }
    if (git(app, ['status', '--porcelain']).trim()) {
      git(
        app,
        ['commit', '--quiet', '--no-verify', '-am', "chore(scratch): the app calls the factory's code under test"],
        as(appDate),
      );
    }
    writeFileSync(join(building, 'sim-ready'), `${new Date().toISOString()}\n`);
    try {
      renameSync(building, dir);
    } catch (error) {
      if (!existsSync(ready)) throw error;
      rmSync(building, { recursive: true, force: true });
    }
  } catch (error) {
    // A git still writing in it can leave a folder for a moment: tried again, so the cause is what is thrown.
    rmSync(building, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    throw error;
  }
}

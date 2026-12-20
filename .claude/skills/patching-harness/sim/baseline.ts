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
 * `sim/product/`, with its dependencies installed from pnpm's store and nothing else (`--offline`).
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
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { BIN, SKILL, STATE, WORK } from '../bin/paths.ts';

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
  /** The ref its diff is taken from: the merge base of its `HEAD` and `main` by default. */
  base?: string;
  /** The harness's clones (`work/` in the state folder by default). */
  work?: string;
  /** Where the checkouts are kept (`sim/product/` in the state folder by default). */
  products?: string;
  /**
   * Set-ups a test stands on that the built baseline lacks, as `staged/` holds them (a `# <why>` line, then a diff
   * against the real repository's names): a test's own folder (`staged/factory-x2/`, copies.sh's `STAGED_EXTRA`), or
   * one a scenario writes. Each is renamed for the copies and committed on the baseline, in order, before the code
   * under test, as `applies.sh` commits each.
   */
  staged?: string[];
  /**
   * Set-ups the built baseline has that this one leaves out, by name (`99-young`, the state folder's local patch of
   * `young.ts`): each staged commit of that name is reverted, before `staged`, as a baseline built without it has none.
   */
  unstaged?: string[];
  /**
   * A patch applied on top of the code under test, as it stands for the copies (`SIM_MUTANT` by default): a fault put
   * in on purpose, which a scenario must fail on (`mutants.ts`).
   */
  mutant?: string;
}

/** What the harness leaves out of the code under test: its own folder, which only the Mac runs. */
const LEFT_OUT = '.claude/skills/patching-harness';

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
    const base = options.base ?? git(checkout, ['merge-base', 'HEAD', 'main']).trim();
    diff = renamedDiff(git(checkout, ['diff', '--binary', base, '--', '.', `:!${LEFT_OUT}`]));
  }
  const staged = (options.staged ?? []).map((file) => {
    const text = readFileSync(file, 'utf8');
    return {
      name: basename(file, '.patch'),
      why: /^# (.*)$/m.exec(text.split('\n')[0] ?? '')?.[1] ?? '',
      diff: renamedDiff(text.slice(text.indexOf('diff --git '))),
    };
  });
  const unstaged = (options.unstaged ?? []).map((name) => {
    const commit = git(from, [
      'log',
      '--format=%H',
      '--fixed-strings',
      `--grep=chore(scratch): staged, ${name}`,
      baselineCommit,
    ])
      .trim()
      .split('\n')[0];
    if (!commit)
      throw new Error(`The baseline ${baselineCommit.slice(0, 7)} has no staged set-up ${name} to leave out.`);
    return { name, commit };
  });
  const mutantPath = options.mutant ?? (process.env.SIM_MUTANT || undefined);
  const mutant = mutantPath ? { path: resolve(mutantPath), text: readFileSync(mutantPath, 'utf8') } : undefined;
  const key = createHash('sha256')
    .update(
      `${baselineCommit}\n${unstaged.map((u) => `-${u.commit}`).join('\n')}\n${staged.map((s) => s.diff).join('\n')}\n${diff}${mutant ? `\n${mutant.text}` : ''}`,
    )
    .digest('hex')
    .slice(0, 12);
  const dir = join(products, `${baselineCommit.slice(0, 8)}-${key}`);
  const ready = join(dir, '.git', 'sim-ready');
  if (!existsSync(ready)) make(from, baselineCommit, unstaged, staged, diff, dir, ready, mutant);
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

/** Makes the checkout in a folder of its own, then moves it into place, so two scenarios starting at once share one. */
function make(
  from: string,
  baselineCommit: string,
  unstaged: { name: string; commit: string }[],
  staged: { name: string; why: string; diff: string }[],
  diff: string,
  dir: string,
  ready: string,
  mutant?: { path: string; text: string },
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
        git(building, ['revert', '--no-edit', '--no-commit', set.commit]);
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
    rmSync(building, { recursive: true, force: true });
    throw error;
  }
}

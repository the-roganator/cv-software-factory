/**
 * Test 22's pull requests of Dependabot's, as the harness's reset keeps them on the factory copy (baseline.env's
 * `DEPENDABOT_KEEP_FACTORY`), for the simulation's Dependabot to keep (`../orchestrator/dependabot.ts`):
 *
 * - **Postgres's image**, made again (`DEPENDABOT_REMAKE_FACTORY`): one line of `deploy/base/postgres/statefulset.yaml`,
 *   as the copy's `dependabot.yml` asks Dependabot for it (`staged/factory/95-dependabot-keeps-postgres.patch`, a group
 *   by the image's name, no major), to the newest release on the pin's own line that the world's registry holds, by
 *   its tag and its digest: the same release the scan's move of test 1 makes, so the worker is to close it once that
 *   move has merged.
 * - **Playwright's group**, kept as it is (`DEPENDABOT_AS_IS_FACTORY`): on a base from before the baseline, so some two
 *   hundred files `main` never has every line of, which the worker must leave alone. Its base is an older baseline of
 *   the copy's: the real repository's commit under Dependabot's own merged change of that group, with every real name
 *   as the copy's (`copies.sh`'s `rename`, by `../../bin/rename.pl`); its change is that merged change itself, which
 *   the copy's baseline reverted.
 *
 * Both are kept from before the run, so Dependabot opens each as the simulation starts.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BIN, SKILL } from '../../bin/paths.ts';
import { renamedDiff } from '../baseline.ts';
import { type DependabotPull, imageEdit, patchEdit } from '../orchestrator/dependabot.ts';
import { git, gitEnv } from '../orchestrator/git.ts';
import { SCRATCH } from '../orchestrator/product.ts';
import { World } from '../world/world.ts';

/** The StatefulSet whose one image line Dependabot's Postgres pull request moves. */
const STATEFULSET = 'deploy/base/postgres/statefulset.yaml';
/** Where Docker Hub's official images are, as the world records them. */
const DOCKER_HUB = 'registry-1.docker.io';
/** Dependabot's own merged change of the Playwright group, as the real repository's history has it (not its revert). */
const PLAYWRIGHT_GROUP = String.raw`^chore\(deps\): Bump the "playwright" group with 1 update across multiple ecosystems`;
const MARTIN = { name: 'Martin Rogan', email: 'martin@sim.invalid' };

/** Test 22's two pull requests of Dependabot's, on the factory copy, the target read from the world in `worldDir`. */
export function keptFor22(worldDir: string): DependabotPull[] {
  return [postgres(worldDir), playwright()];
}

function postgres(worldDir: string): DependabotPull {
  const tags = World.load(worldDir, { now: () => 0 }).repository(DOCKER_HUB, 'library/postgres')?.tags ?? {};
  let moved: { from: string; to: string } | undefined;
  return {
    repo: SCRATCH.factory,
    branch: 'dependabot/docker/deploy/base/postgres/images-postgres',
    title: 'chore(deps): bump postgres in /deploy/base/postgres',
    name: 'postgres',
    get body() {
      return moved ? `Bumps postgres from ${moved.from} to ${moved.to}.` : 'Bumps postgres.';
    },
    edit: (tree) => {
      const text = tree.read(STATEFULSET) ?? '';
      const pinned = /\bimage: postgres:(\d+)\.(\d+)-(alpine[\d.]+)@sha256:[0-9a-f]{64}/.exec(text);
      if (!pinned) throw new Error(`${STATEFULSET} pins no Postgres image Dependabot reads`);
      const [, major, , suffix] = pinned;
      // The newest release of the pin's major on its own Alpine line: Dependabot's ignore of majors, as the copy asks.
      const line = new RegExp(`^${major}\\.(\\d+)-${suffix?.replace(/\./g, '\\.')}$`);
      const [tag] = Object.keys(tags)
        .filter((t) => line.test(t))
        .sort((a, b) => Number(line.exec(b)?.[1]) - Number(line.exec(a)?.[1]));
      const digest = tag ? tags[tag] : undefined;
      if (!tag || !digest) throw new Error(`the world's registry has no Postgres ${major}.x-${suffix}`);
      moved = { from: /postgres:(\S+)@/.exec(pinned[0])?.[1] ?? '', to: tag };
      return imageEdit([STATEFULSET], 'postgres', `postgres:${tag}@${digest}`)(tree);
    },
  };
}

function playwright(): DependabotPull {
  let change: DependabotPull['edit'] | undefined;
  return {
    repo: SCRATCH.factory,
    branch: 'dependabot/multi-ecosystem/playwright',
    title: 'chore(deps): Bump the "playwright" group with 1 update across multiple ecosystems',
    name: 'the playwright group',
    base: (gitDir) => {
      const merged = git({ gitDir }, ['log', 'main', '--format=%H', '-1', '-E', `--grep=${PLAYWRIGHT_GROUP}`]).trim();
      if (!merged) throw new Error(`main's history has no commit of Dependabot's that matches ${PLAYWRIGHT_GROUP}`);
      change = patchEdit(renamedDiff(git({ gitDir }, ['show', '--format=', '--no-renames', merged])));
      return olderBaseline(gitDir, `${merged}^`);
    },
    edit: (tree) => {
      if (!change) throw new Error("Dependabot's Playwright change is read with its base");
      return change(tree);
    },
  };
}

/**
 * An older baseline of the copy's, as `copies.sh` made one: `from` with every real name as the copy's, one commit of
 * Martin's on it, dated a minute after it. Its objects are fetched into the bare repository, no ref naming it and no
 * hook asked, as a commit the copy's history once had. Its commit.
 */
function olderBaseline(gitDir: string, from: string): string {
  const settings = Object.fromEntries(
    readFileSync(join(SKILL, 'baseline.env'), 'utf8')
      .split('\n')
      .map((line) => /^([A-Z_]+)=(\S*)$/.exec(line.trim()))
      .filter((m): m is RegExpExecArray => Boolean(m))
      .map((m) => [m[1] as string, (m[2] as string).split('/')[1] ?? '']),
  );
  const [factory, app] = [settings.FACTORY_REAL ?? '', settings.APP_REAL ?? ''];
  const upper = (name: string) => name.toUpperCase().replace(/-/g, '_');
  const dir = mkdtempSync(join(tmpdir(), 'sim-older-baseline-'));
  try {
    const at = git({ gitDir }, ['log', '-1', '--format=%cI', from]).trim();
    const env = {
      ...gitEnv(MARTIN),
      GIT_AUTHOR_DATE: new Date(Date.parse(at) + 60_000).toISOString(),
      GIT_COMMITTER_DATE: new Date(Date.parse(at) + 60_000).toISOString(),
    };
    execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', gitDir, dir], { stdio: 'pipe', env });
    git({ dir }, ['checkout', '--quiet', '--detach', from], env);
    const named = git(
      { dir },
      ['grep', '-lzI', '-e', factory, '-e', app, '-e', upper(factory), '-e', upper(app), '--', '.', ':!pnpm-lock.yaml'],
      env,
    )
      .split('\0')
      .filter(Boolean);
    if (!named.length) throw new Error(`${from} names neither real repository`);
    execFileSync('perl', ['-pi', join(BIN, 'rename.pl'), ...named], {
      cwd: dir,
      stdio: 'pipe',
      env: {
        PATH: '/usr/bin:/bin',
        FACTORY: factory,
        APP: app,
        FACTORY_COPY: SCRATCH.factory.split('/')[1] ?? '',
        APP_COPY: SCRATCH.app.split('/')[1] ?? '',
      },
    });
    git({ dir }, ['commit', '--quiet', '-am', `chore(scratch): ${SCRATCH.factory}, the baseline`], env);
    const commit = git({ dir }, ['rev-parse', 'HEAD'], env).trim();
    git({ gitDir }, ['fetch', '--quiet', '--no-tags', dir, 'HEAD'], env);
    return commit;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

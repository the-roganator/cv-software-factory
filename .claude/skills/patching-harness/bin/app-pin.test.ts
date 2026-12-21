import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * app-pin.sh, sourced as copies.sh sources it, on a small clone that stands for the app copy's: one file is its
 * overlay, a bare repository beside it is GitHub, and each thing copies.sh gives it (the push of main, a build, an
 * image's digest, deploy-pin.ts) writes a line of a log, so the order and the commit each was asked of are read back.
 */
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const COPY = 'the-roganator/cv-worlds-worst-website-scratch';
const OLD = `sha256:${'0'.repeat(64)}`;
const FIRST = `sha256:${'a'.repeat(64)}`;
const SECOND = `sha256:${'b'.repeat(64)}`;

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'app-pin-')));
  dirs.push(root);
  const app = join(root, 'work/app');
  const github = join(root, 'github.git');
  mkdirSync(app, { recursive: true });
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'A test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'A test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    // The one address app-pin.sh fetches the merge from is the bare repository.
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${github}.insteadOf`,
    GIT_CONFIG_VALUE_0: `https://github.com/${COPY}`,
  };
  const git = (cwd: string, ...args: string[]) => {
    const ran = spawnSync('git', args, { cwd, encoding: 'utf8', env });
    if (ran.status !== 0) throw new Error(`git ${args.join(' ')}: ${ran.stderr}`);
    return ran.stdout.trim();
  };
  git(root, 'init', '-q', '--bare', github);
  git(app, 'init', '-q', '-b', 'main');
  writeFileSync(join(app, 'overlay'), `digest: ${OLD}\n`);
  git(app, 'add', '-A');
  git(app, 'commit', '-q', '-m', 'the baseline as built');
  const built = git(app, 'rev-parse', 'HEAD');
  writeFileSync(join(root, 'images.env'), `DIGEST_factory=${OLD}\nDIGEST_website=${FIRST}\n`);
  const log = join(root, 'log');
  writeFileSync(log, '');
  const run = (script: string) => {
    const ran = spawnSync(
      'bash',
      [
        '-c',
        `set -euo pipefail
WORK="${root}/work" STATE="${root}" APP_COPY=${COPY}
die() { echo "died: $*" >&2; exit 1; }
commit() { git -C "$1" add -A; git -C "$1" commit -q -m "$2"; }
pin_overlays() { source "$STATE/images.env"; echo "digest: $DIGEST_website" >"$WORK/$1/overlay"; }
push_baseline() { echo "push $(git -C "$2" rev-parse HEAD)" >>"${log}"; }
build_on() { echo "build $2" >>"${log}"; echo 7; }
run_ok() { echo "ran $1" >>"${log}"; }
digest() { echo "digest $1" >>"${log}"; echo ${SECOND}; }
# The queue's merge of the pull request: a commit of its own on main, with the pull request's tree.
deploy_pin() {
  echo "deploy $3 head=$(git -C "$2" rev-parse HEAD) on=$(git -C "$2" rev-parse HEAD^)" >>"${log}"
  local merged; merged=$(git -C "$2" commit-tree -p "$3" -m 'the merge' "HEAD^{tree}")
  git -C "$2" push -q "${github}" "$merged:refs/heads/main"
  echo "$merged"
}
source "${join(import.meta.dirname, 'app-pin.sh')}"
${script}`,
      ],
      { encoding: 'utf8', env },
    );
    return { status: ran.status, err: ran.stderr, log: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) };
  };
  return { root, app, github, built, git, run };
}

describe('the app copy’s pin, as the App’s deploy pull request', () => {
  it('pins the baseline’s build on main, builds that commit, and moves the pin to its build in the pull request', () => {
    const { root, app, github, built, git, run } = fixture();
    const ran = run(`pin_app ${built}`);
    expect(ran).toMatchObject({ status: 0, err: '' });
    const merged = git(github, 'rev-parse', 'main');
    const first = git(github, 'rev-parse', 'main^');
    // The first pin is on the baseline as built, and is what main is pushed to before anything is built from it.
    expect(git(app, 'rev-parse', `${first}^`)).toBe(built);
    expect(git(app, 'show', `${first}:overlay`)).toBe(`digest: ${FIRST}`);
    const second = ran.log[4]?.match(/head=(\w+)/)?.[1];
    expect(ran.log).toEqual([
      `push ${first}`,
      `build ${first}`,
      'ran 7',
      `digest ghcr.io/${COPY}:${first}`,
      // The pull request's head is on the commit its image was built from, which descends from the first build's.
      `deploy ${first} head=${second} on=${first}`,
    ]);
    expect(git(app, 'show', `${second}:overlay`)).toBe(`digest: ${SECOND}`);
    expect(readFileSync(join(root, 'images.env'), 'utf8')).toBe(`DIGEST_factory=${OLD}\nDIGEST_website=${SECOND}\n`);
    // The clone is left at the merge, which is the baseline from then on.
    expect(git(app, 'rev-parse', 'HEAD')).toBe(merged);
    expect(git(app, 'status', '--short')).toBe('');
  });

  it('opens no pull request when the build of the first pin fails, or leaves no image', () => {
    for (const fails of ['run_ok() { return 1; }', 'digest() { echo null; }']) {
      const { built, run } = fixture();
      const ran = run(`${fails}\npin_app ${built}`);
      expect(ran.status).toBe(1);
      expect(ran.err).toContain('died: ');
      expect(ran.log.filter((line) => line.startsWith('deploy '))).toEqual([]);
    }
  });

  it('dies when the pull request does not merge', () => {
    const { app, built, git, run } = fixture();
    const ran = run(`deploy_pin() { return 1; }\npin_app ${built}`);
    expect(ran.status).toBe(1);
    expect(ran.err).toContain("died: the app's deploy pin did not merge");
    expect(git(app, 'rev-parse', 'HEAD^^')).toBe(built);
  });
});

describe('the record of both pins', () => {
  // The factory's clone and its pin, which copies.sh gives: a commit on the baseline as built.
  const factory = (root: string, git: (cwd: string, ...args: string[]) => string) => {
    const dir = join(root, 'work/factory');
    mkdirSync(dir);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'the baseline as built');
    writeFileSync(join(root, 'work/factory.sha'), 'as built\n');
    writeFileSync(join(root, 'work/app.sha'), 'as built\n');
    return {
      built: git(dir, 'rev-parse', 'HEAD'),
      pin: `pin_factory() { git -C "$WORK/factory" commit -q --allow-empty -m 'the pin'; }`,
      sha: (side: string) => readFileSync(join(root, `work/${side}.sha`), 'utf8').trim(),
    };
  };

  it('is written once both are pinned, at the factory’s pin and the app’s merge', () => {
    const { root, app, built, git, run } = fixture();
    const f = factory(root, git);
    expect(run(`${f.pin}\npin_sides ${f.built} ${built}`)).toMatchObject({ status: 0, err: '' });
    expect(git(join(root, 'work/factory'), 'rev-parse', 'HEAD^')).toBe(f.built);
    expect(f.sha('factory')).toBe(git(join(root, 'work/factory'), 'rev-parse', 'HEAD'));
    expect(f.sha('app')).toBe(git(app, 'rev-parse', 'HEAD'));
  });

  it('stays at the baseline as built when the app’s pin does not merge, for a reset to push', () => {
    const { root, built, git, run } = fixture();
    const f = factory(root, git);
    expect(run(`${f.pin}\ndeploy_pin() { return 1; }\npin_sides ${f.built} ${built}`).status).toBe(1);
    expect([f.sha('factory'), f.sha('app')]).toEqual(['as built', 'as built']);
  });
});

describe('the last pin-images’ digests', () => {
  it('are kept from another baseline’s run, and not from a run again on the same one', () => {
    const { root, run } = fixture();
    const prev = join(root, 'images.prev.env');
    const first = readFileSync(join(root, 'images.env'), 'utf8');
    expect(run('keep_last_images f1 a1').status).toBe(0);
    expect(readFileSync(prev, 'utf8')).toBe(first);
    // The run wrote its own digests and then failed: run again on the same commits, the last baseline's stay.
    writeFileSync(join(root, 'images.env'), 'DIGEST_factory=of-this-baseline\n');
    expect(run('keep_last_images f1 a1').status).toBe(0);
    expect(readFileSync(prev, 'utf8')).toBe(first);
    expect(run('keep_last_images f2 a2').status).toBe(0);
    expect(readFileSync(prev, 'utf8')).toBe('DIGEST_factory=of-this-baseline\n');
  });

  it('keeps nothing where no pin-images has run', () => {
    const { root, run } = fixture();
    rmSync(join(root, 'images.env'));
    expect(run('keep_last_images f1 a1').status).toBe(0);
    expect(existsSync(join(root, 'images.prev.env'))).toBe(false);
  });
});

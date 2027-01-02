import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * applies.sh, sourced as copies.sh sources it, on a small repository that stands for a real one: `pins` holds two
 * pins, `a` moved twice and `b` once, so the revert of a's first move conflicts unless its second went back first. A
 * skill's folder and a state folder beside it hold the set-up patches: two of every baseline, one of them wrong, a
 * local one, named to sort after them as a change being tried is, and two tests' own folders, each adding the same file.
 */
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'A test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'A test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};
const adds = (file: string, line: string) =>
  `# ${file}, for a test\ndiff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+${line}\n`;
// A patch written for a pin the tree never had.
const WRONG = '# a pin that is not there\ndiff --git a/pins b/pins\n--- a/pins\n+++ b/pins\n@@ -1 +1 @@\n-a=9\n+a=10\n';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'applies-'));
  dirs.push(root);
  const side = join(root, 'side');
  const git = (...args: string[]) => {
    const ran = spawnSync('git', args, { cwd: side, encoding: 'utf8', env });
    if (ran.status !== 0) throw new Error(`git ${args.join(' ')}: ${ran.stderr}`);
    return ran.stdout.trim();
  };
  const pins = (a: number, b: number, subject: string) => {
    writeFileSync(join(side, 'pins'), `a=${a}\n${'.\n'.repeat(12)}b=${b}\n`);
    git('add', '-A');
    git('commit', '-q', '-m', subject);
    return git('rev-parse', 'HEAD');
  };
  mkdirSync(side);
  git('init', '-q', '-b', 'main');
  pins(1, 1, 'the pins');
  const a2 = pins(2, 1, 'a to 2');
  const a3 = pins(3, 1, 'a to 3');
  const b2 = pins(3, 2, 'b to 2');
  const files: [string, string][] = [
    ['skill/staged/side/01-first.patch', adds('first', 'one')],
    ['skill/staged/side/02-wrong.patch', WRONG],
    ['state/staged/side/90-local.patch', adds('local', 'three')],
    ['skill/staged/side-a/10-own.patch', adds('own', 'a')],
    ['skill/staged/side-a/11-wrong.patch', WRONG],
    ['skill/staged/side-b/10-own.patch', adds('own', 'b')],
  ];
  for (const [file, text] of files) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  const run = (script: string) => {
    const ran = spawnSync(
      'bash',
      [
        '-c',
        `set -euo pipefail\ndie() { printf 'copies.sh: %s\\n' "$*" >&2; exit 1; }\nSKILL="${root}/skill" HERE="${import.meta.dirname}" STATE="${root}/state"\nsource "${join(import.meta.dirname, 'applies.sh')}"\n${script}`,
      ],
      { encoding: 'utf8', env },
    );
    return { status: ran.status, out: ran.stdout, err: ran.stderr };
  };
  const said = (out: string, mark: string) =>
    out
      .split('\n')
      .filter((line) => line.startsWith(mark))
      .map((line) => line.slice(mark.length));
  return { root, side, git, run, said, a2, a3, b2 };
}

describe('a baseline’s reverts and set-up patches, on a clone', { timeout: 30_000 }, () => {
  it('names every revert and every patch that does not apply, and goes on', () => {
    const { side, git, run, said, a2, a3, b2 } = fixture();
    // a's first move before its second: it conflicts, and is given up; the others go back.
    const ran = run(`EVERY=1; applies_side side "${side}" ${b2} ${a2} ${a3}; printf 'FAILED %s\\n' "\${FAILED[@]}"`);
    expect(ran.status).toBe(0);
    expect(said(ran.out, 'FAILED ')).toEqual([
      `revert of ${a2} in the side baseline`,
      'staged/side/02-wrong.patch',
      'staged/side-a/11-wrong.patch on the committed set-ups',
    ]);
    // Every baseline's in name order, then each test's own folder in turn: on the committed set-ups, and again with
    // the state folder's among them.
    const own = ['side-a/10-own.patch', 'side-a/11-wrong.patch', 'side-b/10-own.patch'];
    expect(said(ran.out, '  staged: ').map((line) => line.split('  ')[0])).toEqual([
      'side/01-first.patch',
      'side/02-wrong.patch',
      ...own,
      'side/01-first.patch',
      'side/02-wrong.patch',
      'side/90-local.patch',
      ...own,
    ]);
    expect(ran.out).toMatch(/ {2}on the committed set-ups:\n[\s\S]* {2}beside the local patches 90-local\.patch:\n/);
    // The tree is left as every baseline's set-ups made it: b and a's second move back, no test's own file.
    expect(readFileSync(join(side, 'pins'), 'utf8')).toMatch(/^a=2\n[\s\S]*b=1\n$/);
    expect(['first', 'local', 'own'].map((file) => existsSync(join(side, file)))).toEqual([true, true, false]);
    expect(git('status', '--short')).toBe('');
  });

  it('passes a tree where each applies, a test’s own folder on the tree without another’s', () => {
    const { root, side, run, a2, a3, b2 } = fixture();
    rmSync(join(root, 'skill/staged/side/02-wrong.patch'));
    rmSync(join(root, 'skill/staged/side-a/11-wrong.patch'));
    // Both folders add `own`: the second applies only where the first's commit is gone.
    const ran = run(`EVERY=1; applies_side side "${side}" ${b2} ${a3} ${a2}; echo "FAILED \${#FAILED[@]}"`);
    expect(ran).toMatchObject({ status: 0, err: '' });
    expect(ran.out).toContain('FAILED 0');
    expect(readFileSync(join(side, 'pins'), 'utf8')).toMatch(/^a=1\n[\s\S]*b=1\n$/);
  });

  it('says which tree a test’s own folder does not apply on, where only a local patch is in its way', () => {
    const { root, side, run, said } = fixture();
    rmSync(join(root, 'skill/staged/side/02-wrong.patch'));
    rmSync(join(root, 'skill/staged/side-a/11-wrong.patch'));
    // A local patch that adds the file both folders add: each applies on the committed set-ups, and neither beside it.
    writeFileSync(join(root, 'state/staged/side/91-own.patch'), adds('own', 'local'));
    const ran = run(`EVERY=1; applies_side side "${side}"; printf 'FAILED %s\\n' "\${FAILED[@]}"; echo "STATE $STATE"`);
    expect(ran.status).toBe(0);
    expect(said(ran.out, 'FAILED ')).toEqual([
      'staged/side-a/10-own.patch beside the local patches 90-local.patch 91-own.patch',
      'staged/side-b/10-own.patch beside the local patches 90-local.patch 91-own.patch',
    ]);
    expect(said(ran.out, 'STATE ')).toEqual([join(root, 'state')]);
  });

  describe('a committed set-up that sorts after a local patch', () => {
    // Written on the local patch's file: it changes the line that one adds.
    const onLocal =
      '# stands on the local patch\ndiff --git a/local b/local\n--- a/local\n+++ b/local\n@@ -1 +1 @@\n-three\n+four\n';
    /** The fixture without the patches written wrong, and with one that stands on the local patch in a folder. */
    function following(folder: 'side' | 'side-a') {
      const made = fixture();
      rmSync(join(made.root, 'skill/staged/side/02-wrong.patch'));
      rmSync(join(made.root, 'skill/staged/side-a/11-wrong.patch'));
      writeFileSync(join(made.root, `skill/staged/${folder}/95-on-local.patch`), onLocal);
      return made;
    }
    const beside = ['  (follows the local 90-local.patch: tried beside it)', ''];

    it('is tried only beside it', () => {
      const { side, run, said } = following('side');
      const ran = run(`EVERY=1; applies_side side "${side}"; echo "FAILED \${#FAILED[@]}"; echo "FOLLOWS [$FOLLOWS]"`);
      expect(ran).toMatchObject({ status: 0, err: '' });
      expect(ran.out).toContain('FAILED 0');
      expect(ran.out).toContain('FOLLOWS []');
      expect(said(ran.out, '  staged: side/95-on-local.patch')).toEqual(beside);
      expect(readFileSync(join(side, 'local'), 'utf8')).toBe('four\n');
    });

    it('is tried on a test’s own folder’s tree only beside it, where that folder holds it', () => {
      const { side, run, said } = following('side-a');
      const ran = run(`EVERY=1; applies_side side "${side}"; echo "FAILED \${#FAILED[@]}"`);
      expect(ran).toMatchObject({ status: 0, err: '' });
      expect(ran.out).toContain('FAILED 0');
      expect(said(ran.out, '  staged: side-a/95-on-local.patch')).toEqual(beside);
    });

    it('is tried as any other where there is no local patch, and named as the change it stands on is missing', () => {
      const { root, side, run, said } = following('side');
      rmSync(join(root, 'state/staged/side/90-local.patch'));
      const ran = run(`EVERY=1; applies_side side "${side}"; printf 'FAILED %s\\n' "\${FAILED[@]}"`);
      expect(said(ran.out, 'FAILED ')).toEqual(['staged/side/95-on-local.patch']);
    });

    it('goes on after it in a build, which takes the one list in name order', () => {
      const { side, run } = following('side');
      expect(run(`apply_staged side "${side}"`).status).toBe(0);
      expect(readFileSync(join(side, 'local'), 'utf8')).toBe('four\n');
    });
  });

  it('ends a build at the first revert, and at the first patch, that does not apply', () => {
    const first = fixture();
    const reverted = first.run(`revert_all "${first.side}" ${first.b2} ${first.a2} ${first.a3}; echo went on`);
    expect(reverted.status).toBe(1);
    expect(reverted.err).toContain(`copies.sh: revert of ${first.a2} in the side baseline does not apply`);
    expect(reverted.out).not.toContain('went on');

    const second = fixture();
    const staged = second.run(`apply_staged side "${second.side}"; echo went on`);
    expect(staged.status).toBe(1);
    expect(staged.err).toContain('copies.sh: staged/side/02-wrong.patch does not apply');
    expect(staged.out).not.toContain('90-local');
  });

  describe('a revert of a pin main has since written a comment beside', () => {
    /** A Dockerfile whose image moved from 1 to 2, then as `after` has it, and the revert of that move. */
    function commented(after: string) {
      const made = fixture();
      const docker = (text: string) => {
        writeFileSync(join(made.side, 'Dockerfile'), text);
        made.git('add', '-A');
        made.git('commit', '-q', '-m', 'the image');
        return made.git('rev-parse', 'HEAD');
      };
      docker('FROM image:1\nRUN one\n');
      const move = docker('FROM image:2\nRUN one\n');
      docker(after);
      const ran = made.run(`EVERY=1; revert_all "${made.side}" ${move}; echo "FAILED \${#FAILED[@]}"`);
      return { ...made, ran, text: readFileSync(join(made.side, 'Dockerfile'), 'utf8') };
    }

    it('keeps the comment, puts the pin back and says so', () => {
      const { ran, text, git } = commented('# Why this image.\nFROM image:2\nRUN one\n');
      expect(ran.out).toContain('FAILED 0');
      expect(ran.out).toMatch(/settled beside main's comments: the revert of \w+ in Dockerfile\n/);
      expect(text).toBe('# Why this image.\nFROM image:1\nRUN one\n');
      expect(git('status', '--short')).toBe('');
    });

    it('fails where main changed the code too, and leaves the tree as it was', () => {
      const after = '# Why this image.\nFROM image:3\nRUN one\n';
      const { ran, text, git } = commented(after);
      expect(ran.out).toContain('FAILED 1');
      expect(text).toBe(after);
      expect(git('status', '--short')).toBe('');
    });
  });

  it('builds with no test’s own folder, and says which are local', () => {
    const { root, side, run } = fixture();
    rmSync(join(root, 'skill/staged/side/02-wrong.patch'));
    const ran = run(`apply_staged side "${side}"; echo "LOCAL$LOCAL_STAGED"`);
    expect(ran.status).toBe(0);
    expect(ran.out).toContain('LOCAL side/90-local.patch');
    expect(ran.out).not.toContain('side-');
  });

  it('refuses a patch of one name in both folders', () => {
    const { root, side, run } = fixture();
    writeFileSync(join(root, 'state/staged/side/01-first.patch'), adds('again', 'one'));
    const ran = run(`EVERY=1; applies_side side "${side}"`);
    expect(ran.status).toBe(1);
    expect(ran.err).toContain('01-first.patch');
  });
});

/**
 * The set-ups written on the factory's own code, not on a pin a revert puts back: each applies to this checkout as it
 * stands, so a change to a file one is written on fails here, and not at a pass's build. On a copy, whose `build` put
 * each on its tree already, each comes off it. A set-up that stands on a revert is `copies.sh applies`'s alone.
 */
describe('the set-ups written on this checkout’s own code', { timeout: 30_000 }, () => {
  const ROOT = join(import.meta.dirname, '../../../..');
  const OWN = [
    '15-checks-red-on-purpose',
    '16-a-workflow-pin',
    '19-an-image-not-served',
    '28-content-seen-days-ago',
    '37-a-staged-advisory',
    '95-dependabot-keeps-postgres',
    '95-the-scan-step-that-holds-the-key',
  ];
  it.each(OWN)('%s applies', (name) => {
    const patch = join(import.meta.dirname, `../staged/factory/${name}.patch`);
    const check = (...args: string[]) =>
      spawnSync('git', ['apply', '--check', ...args, patch], { cwd: ROOT, encoding: 'utf8' });
    const forward = check();
    expect(forward.status === 0 || check('--reverse').status === 0, forward.stderr).toBe(true);
  });
});

/**
 * Test 22's entry for Postgres's image, as the copy's `.github/dependabot.yml` has it once the set-up is on: with no
 * cooldown, so that Dependabot proposes the tag's newest release, the App's target. Docker Hub dates a tag by its last
 * push, and one of seven days held 18.7 back on 12, 18 and 22 December 2026, when 22 had no verdict.
 */
describe("test 22's Dependabot entry for Postgres", { timeout: 30_000 }, () => {
  const ROOT = join(import.meta.dirname, '../../../..');
  const PATCH = join(import.meta.dirname, '../staged/factory/95-dependabot-keeps-postgres.patch');
  /** The checkout's file with the set-up on: applied in a scratch tree, or as it is where a copy's build put it. */
  function configWithSetUp(): { updates: Record<string, unknown>[] } {
    const config = readFileSync(join(ROOT, '.github/dependabot.yml'), 'utf8');
    const tree = mkdtempSync(join(tmpdir(), 'dependabot-'));
    dirs.push(tree);
    mkdirSync(join(tree, '.github'));
    writeFileSync(join(tree, '.github/dependabot.yml'), config);
    const ran = spawnSync('git', ['apply', '--include=.github/dependabot.yml', PATCH], {
      cwd: tree,
      encoding: 'utf8',
      env,
    });
    return parse(ran.status === 0 ? readFileSync(join(tree, '.github/dependabot.yml'), 'utf8') : config);
  }

  it('waits for nothing, keeps to the major and groups by the image', () => {
    const entry = configWithSetUp().updates.find((u) =>
      (u.directories as string[] | undefined)?.includes('/deploy/base/postgres'),
    );
    expect(entry).toMatchObject({
      'package-ecosystem': 'docker',
      ignore: [{ 'dependency-name': 'postgres', 'update-types': ['version-update:semver-major'] }],
      groups: { images: { 'group-by': 'dependency-name' } },
    });
    expect(entry?.cooldown).toBeUndefined();
  });
});

/**
 * Test 15's routine update rides with the day's others, and stands on their checks passing. On 22 December 2026
 * release-please 17.12.1 took css-select to 7.0.0, which reaches css-what 8.1.0 by itself: main's override of it went
 * stale, and scripts/overrides.test.ts held every routine update of the file. `staged/factory/22-…` puts release-please
 * at 17.12.1 and takes the override out, as main did in #1494, which the baseline reverts; its manifest and lockfile
 * hunks are written on that reverted release-please, so they are read here, and its pnpm-workspace.yaml hunk applied
 * where the checkout has release-please, as a copy does: main has none, and a baseline from it puts it back first.
 */
describe('release-please at 17.12.1 and no css-what override, for test 15', { timeout: 30_000 }, () => {
  const ROOT = join(import.meta.dirname, '../../../..');
  const PATCH = join(import.meta.dirname, '../staged/factory/22-release-please-17.12.1.patch');
  /** The lines the patch adds (`+`) and takes away (`-`) in each file, without the mark. */
  function changes(): Map<string, { added: string[]; removed: string[] }> {
    const files = new Map<string, { added: string[]; removed: string[] }>();
    let file: { added: string[]; removed: string[] } | undefined;
    for (const line of readFileSync(PATCH, 'utf8').split('\n')) {
      const header = /^diff --git a\/(\S+) b\//.exec(line);
      if (header?.[1]) {
        file = { added: [], removed: [] };
        files.set(header[1], file);
      } else if (line.startsWith('+') && !line.startsWith('+++ ')) file?.added.push(line.slice(1));
      else if (line.startsWith('-') && !line.startsWith('--- ')) file?.removed.push(line.slice(1));
    }
    return files;
  }

  it('moves release-please to 17.12.1 in every manifest of the checkout that names it, and in the lockfile', () => {
    const files = changes();
    const named = spawnSync('git', ['ls-files', '*package.json'], { cwd: ROOT, encoding: 'utf8' })
      .stdout.split('\n')
      .filter((file) => file && /"release-please":/.test(readFileSync(join(ROOT, file), 'utf8')));
    expect(files.has('apps/factory/package.json')).toBe(true);
    for (const manifest of named)
      expect(
        files.get(manifest)?.added.map((line) => line.trim()),
        manifest,
      ).toContain('"release-please": "^17.12.1",');
    const lock = files.get('pnpm-lock.yaml');
    expect(lock?.added).toEqual(
      expect.arrayContaining(['  release-please@17.12.1:', '  release-please@17.12.1(supports-color@7.2.0):']),
    );
    expect(lock?.added).toContain('  css-select@7.0.0:');
    expect(lock?.removed).toContain('  css-select>css-what@<8.1.0: ^8.1.0');
    expect(lock?.added.filter((line) => line.includes('css-what@<'))).toEqual([]);
  });

  const has = /"release-please":/.test(readFileSync(join(ROOT, 'apps/factory/package.json'), 'utf8'));
  it.runIf(has)('leaves no override of css-what in the checkout’s pnpm-workspace.yaml', () => {
    const tree = mkdtempSync(join(tmpdir(), 'release-please-'));
    dirs.push(tree);
    writeFileSync(join(tree, 'pnpm-workspace.yaml'), readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8'));
    const apply = (...args: string[]) =>
      spawnSync('git', ['apply', ...args, '--include=pnpm-workspace.yaml', PATCH], {
        cwd: tree,
        encoding: 'utf8',
        env,
      });
    // On a copy, whose build put it on already, it comes off.
    const forward = apply();
    expect(forward.status === 0 || apply('--reverse', '--check').status === 0, forward.stderr).toBe(true);
    const { overrides } = parse(readFileSync(join(tree, 'pnpm-workspace.yaml'), 'utf8')) as {
      overrides?: Record<string, string>;
    };
    expect(Object.keys(overrides ?? {}).filter((key) => key.includes('css-what'))).toEqual([]);
  });
});

describe('X2’s own set-up, which a baseline with the set-up 22 and one without it both take', {
  timeout: 30_000,
}, () => {
  it('leans on no override beside its line in pnpm-workspace.yaml, only on allowBuilds and what follows', () => {
    // 22 December 2026: anchored on the last override, it stopped applying on the simulation's build, which has
    // main's css-what override after that line where the harness's baseline, with the set-up 22, has none.
    const patch = readFileSync(
      join(import.meta.dirname, '../staged/factory-x2/17-ejs-a-major-that-clears-a-critical.patch'),
      'utf8',
    );
    const hunks = patch.slice(patch.indexOf('diff --git a/pnpm-workspace.yaml')).split('\n').slice(4);
    const context = hunks.filter((line) => line.startsWith(' '));
    expect(context[0]).toBe(' allowBuilds:');
    expect(context.filter((line) => /^ {3}"|^ {3}#/.test(line))).toEqual([]);
  });
});

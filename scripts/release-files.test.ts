import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * A release pull request runs no tests (check.yml's `release` kind): it changes only the changelog, the release
 * manifest and the version line of package.json, and nothing the tests run reads any of them, so the commit on main
 * it is made on, which passed the tests in the merge queue before it landed, stands for it. Its static half still
 * runs, and its JSON is linted there.
 */

/** The tracked files that match, or none: `git grep` exits 1 when nothing does. */
const named = (pattern: string, ...paths: string[]) => {
  const grep = spawnSync('git', ['grep', '-lE', pattern, '--', ...paths], { encoding: 'utf-8' });
  if (grep.status !== 0 && grep.status !== 1) throw new Error(grep.stderr);
  return grep.stdout.split('\n').filter(Boolean);
};

describe('the files a release changes', () => {
  it('are named, but in prose, only where they are released or checked, never read from the checkout', () => {
    expect(named('CHANGELOG\\.md|release-please-manifest', ':!*.md', ':!scripts/release-files.test.ts')).toEqual([
      // release-please, which reads the manifest from main through GitHub's API.
      'apps/factory/src/github/releases.ts',
      // Biome leaves the manifest as release-please writes it.
      'biome.json',
      'release-please-config.json',
      // The kind job, which tells a release by them.
      'scripts/check-kind.sh',
      'scripts/check-kind.test.ts',
      // The review gate, which tags a change to them alone as a release.
      'scripts/review-routing.test.ts',
      'scripts/review-routing.ts',
    ]);
  });

  it('include a version no code reads', () => {
    // npm and pnpm hand a script its package's version in the environment.
    expect(named('npm_package_version', ':!scripts/release-files.test.ts')).toEqual([]);
    const code = ['*.ts', '*.tsx', '*.js', '*.mjs', '*.cjs', '*.mts', '*.sh', 'Makefile'];
    const readers = named('package\\.json', ...code, ':!scripts/release-files.test.ts').filter((file) =>
      /version/i.test(readFileSync(file, 'utf-8')),
    );
    expect(readers).toEqual([
      // The patching harness, which reads the app's scratch copy's dependencies' ranges, and names a test's move in a
      // scratch copy's manifest: never this checkout's version line.
      '.claude/skills/patching-harness/bin/catalogue.ts',
      '.claude/skills/patching-harness/bin/harness.ts',
      // The harness's young release, which adds a package to a scratch baseline's manifest at a pinned version, and
      // its tests: never this checkout's version line.
      '.claude/skills/patching-harness/bin/young.test.ts',
      '.claude/skills/patching-harness/bin/young.ts',
      // The patching simulation's build, whose test reads each image's package name from its manifest to hold it to the
      // Dockerfile's `--filter`: never the version line.
      '.claude/skills/patching-harness/sim/orchestrator/build.test.ts',
      // The GitHub worker's guard, which reads a manifest the pin step changed for its dependencies' ranges alone.
      'apps/factory/src/github/actions.ts',
      // The pin step's rule for a manifest's lines in the GitHub worker's guard: a dependency's range, and not its
      // version line, whose value is no pin.
      'apps/factory/src/github/paths.ts',
      // The coder's prompt, which tells it to move a dependency's range in package.json and never the lockfile.
      'apps/factory/src/line/agents/coder.ts',
      // The reviewer's prompt for a move, which names the range package.json gives the package as the pin step's.
      'apps/factory/src/line/agents/reviewer.ts',
      // The bench's dependency move, whose spec names package.json's range for a package and its locked version.
      'apps/factory/src/line/bench/fixtures.ts',
      // A move's pins before and after, which take the package's range in package.json from the diff.
      'apps/factory/src/line/moves.ts',
      // The duplicate watch's tests, whose pull requests of Dependabot's move a range in a manifest.
      'apps/factory/test/github/duplicates.test.ts',
      // The pin guard's tests, which give it a manifest the scan's pin step wrote, whole.
      'apps/factory/test/github/pin-guard.test.ts',
      // The moves the scan made, Playwright's image with its library among them, and the ranges it moved in a manifest.
      'apps/factory/test/github/pin-made.test.ts',
      // The pin step's guard and the bench's, on invented manifests' dependency ranges.
      'apps/factory/test/github/pin-step.test.ts',
      'apps/factory/test/line/bench.test.ts',
      // flagd's evaluation library's own package.json, for the version the sides were recorded with.
      'apps/factory/test/line/compare.test.ts',
      // The version the pin step wrote, read from its invented patches to package.json and the lockfile.
      'apps/factory/test/line/moves.test.ts',
      'apps/factory/test/line/pins.test.ts',
      // The reviewer told that the pin step writes package.json's range for a move.
      'apps/factory/test/line/reviewer.test.ts',
      // The app's pins' files as text, for the path's test: its Dockerfile copies package.json, and its pins have versions.
      'apps/factory/test/patching/app-checkout.ts',
      // A step's patch that changes a manifest, for the pin step's lockfile after it.
      'apps/factory/test/runners.test.ts',
      // package.json's packageManager, for another pnpm of its major, and a package.json of its own, written for a
      // scratch repository to run the runner image's prepare step on.
      'apps/runner/scripts/image-check.sh',
      // The pin step, which moves a dependency's range in a checkout's manifests to a version, and not its own version.
      'apps/runner/src/pins.ts',
      // A checkout's packageManager, for the pnpm it asks for, and not its version line.
      'apps/runner/src/prepare.ts',
      // package.json's packageManager, beside mise.lock's pnpm, and not its version line.
      'apps/runner/test/install-pnpm.test.ts',
      // The pin step's tests with pnpm itself, on manifests written for a registry of their own.
      'apps/runner/test/pins-exact.test.ts',
      // The pin step's tests, on invented manifests' ranges.
      'apps/runner/test/pins.test.ts',
      // A package.json of its own, written for a scratch copy.
      'apps/runner/test/prepare.test.ts',
      // Invented work items, whose changed files are named and whose releases have versions.
      'packages/samples/src/items/1262-pino.ts',
      'packages/samples/src/items/1276-otel-rollback.ts',
      // The kind job, which tells a release by the version line of package.json's change, and a package.json of its
      // own, written for a scratch repository to try it on.
      'scripts/check-kind.sh',
      'scripts/check-kind.test.ts',
      // The pin step's derivation's tests, on an invented manifest's range.
      'scripts/derive.test.ts',
      // flagd's evaluation library's own package.json, as for the test above.
      'scripts/flagd-sides.ts',
      // The move rule's tests, whose pin step writes a package.json of their own, and a package's version in it.
      'scripts/move.test.ts',
      // The overrides' check, which reads each parent's declared ranges from its package.json in pnpm's store, and not
      // this checkout's version line.
      'scripts/overrides.test.ts',
      // The review gate's tests, which tag a change to package.json, and read its verdict's version.
      'scripts/review-routing.test.ts',
      // package.json's packageManager, beside mise.lock's pnpm, and not its version line.
      'scripts/toolchain.test.ts',
      // The toolchain's upgrade, which moves package.json's packageManager with mise.lock's pnpm, and not its version
      // line.
      'scripts/upgrade-toolchain.ts',
    ]);
  });
});

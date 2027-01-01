import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * A release pull request runs no tests (check.yml's `release` kind): it changes only the changelog and the version line
 * of package.json, and nothing the tests run reads either from the checkout, so the commit on main it is made on, which
 * passed the tests in the merge queue before it landed, stands for it. Its static half still runs, and its JSON is
 * linted there.
 */

/** The tracked files that match, or none: `git grep` exits 1 when nothing does. */
const named = (pattern: string, ...paths: string[]) => {
  const grep = spawnSync('git', ['grep', '-lE', pattern, '--', ...paths], { encoding: 'utf-8' });
  if (grep.status !== 0 && grep.status !== 1) throw new Error(grep.stderr);
  return grep.stdout.split('\n').filter(Boolean);
};

describe('the files a release changes', () => {
  it('are named, but in prose, only where they are released or checked, never read from the checkout', () => {
    expect(named('CHANGELOG', ':!*.md', ':!scripts/release-files.test.ts')).toEqual([
      // The release watch, which reads them from main through GitHub's API.
      'apps/factory/src/github/release-notes.ts',
      'apps/factory/src/github/releases.ts',
      'apps/factory/test/github/releases.test.ts',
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
    // The patching harness and its simulation read a scratch copy's manifests, never this checkout's version line.
    const readers = named(
      'package\\.json',
      ...code,
      ':!scripts/release-files.test.ts',
      ':!.claude/skills/patching-harness/',
    ).filter((file) => /version/i.test(readFileSync(file, 'utf-8')));
    expect(readers).toEqual([
      // The pin step's rule for a manifest's lines in the GitHub worker's guard: a dependency's range, and not its
      // version line, whose value is no pin.
      'apps/factory/src/github/paths.ts',
      // The release watch and its tests, which read the version from GitHub, never from the checkout.
      'apps/factory/src/github/release-notes.ts',
      'apps/factory/src/github/releases.ts',
      // The coder's prompt, which tells it to move a dependency's range in package.json and never the lockfile.
      'apps/factory/src/line/agents/coder-prompt.ts',
      // The app's deploy queue's tests, whose App pin branch names package.json among its files.
      'apps/factory/test/github/deploy-queue-app.test.ts',
      // The duplicate watch's tests, whose pull requests of Dependabot's move a range in a manifest.
      'apps/factory/test/github/duplicates.test.ts',
      // The pin guard's tests, which give it a manifest the scan's pin step wrote, whole.
      'apps/factory/test/github/pin-guard.test.ts',
      // The moves the scan made, Playwright's image with its library among them, and the ranges it moved in a manifest.
      'apps/factory/test/github/pin-made.test.ts',
      // The pin step's guard's tests, on invented manifests' dependency ranges.
      'apps/factory/test/github/pin-step.test.ts',
      // The release notes' tests and the release watch's, on invented manifests.
      'apps/factory/test/github/release-notes.test.ts',
      'apps/factory/test/github/releases.test.ts',
      // The bench's tests, on an invented manifest's ranges.
      'apps/factory/test/line/bench.test.ts',
      // flagd's evaluation library's own package.json, for the version the sides were recorded with.
      'apps/factory/test/line/compare.test.ts',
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
      'packages/samples/src/items/1276-otel-rollback.ts',
      // The kind job, which tells a release by the version line of package.json's change, and a package.json of its
      // own, written for a scratch repository to try it on.
      'scripts/check-kind.sh',
      'scripts/check-kind.test.ts',
      // The pin step's derivation's tests, on an invented manifest's range.
      'scripts/derive.test.ts',
      // The vulnerability drill and its test, which print that no package.json names the drill's package, and read none.
      'scripts/drill-vulnerability.test.ts',
      'scripts/drill-vulnerability.ts',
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

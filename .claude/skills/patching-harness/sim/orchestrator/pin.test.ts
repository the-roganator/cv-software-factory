import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { git, gitEnv, show, subjects } from './git.ts';
import type { BuiltImage } from './needs.ts';
import { deploySubject, PIN_SUBJECT, pinBaseline, pinnedIn, pinOverlay, pinRefusal } from './pin.ts';

const OLD = `sha256:${'1'.repeat(64)}`;
const NEW = `sha256:${'2'.repeat(64)}`;
const CHILD = `sha256:${'3'.repeat(64)}`;
const REPO = 'the-roganator/cv-software-factory-scratch';

const OVERLAY = `images:
- digest: ${OLD}
  name: factory
  newName: ghcr.io/${REPO}/factory
- digest: ${OLD}
  name: factory-browser
  newName: ghcr.io/${REPO}/factory-browser
`;
const REFUSALS = `#!/usr/bin/env bash
factory_unsigned=ghcr.io/${REPO}/factory@${OLD}
website_unsigned=ghcr.io/the-roganator/cv-worlds-worst-website-scratch@${OLD}
factory_other=ghcr.io/${REPO}/factory@${OLD}
`;

function bare(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sim-pin-'));
  const work = join(dir, 'work');
  execFileSync('git', ['init', '-q', '-b', 'main', work], { env: gitEnv() });
  execFileSync('mkdir', ['-p', join(work, 'deploy/overlays/local/factory-image'), join(work, 'scripts')]);
  writeFileSync(join(work, 'deploy/overlays/local/factory-image/kustomization.yaml'), OVERLAY);
  writeFileSync(join(work, 'scripts/admission-refusals.sh'), REFUSALS, { mode: 0o755 });
  git({ dir: work }, ['add', '-A']);
  git({ dir: work }, ['commit', '-qm', 'the baseline']);
  const gitDir = join(dir, 'bare.git');
  execFileSync('git', ['clone', '-q', '--bare', work, gitDir], { env: gitEnv() });
  return gitDir;
}

const built = (commit: string): BuiltImage[] => [
  {
    image: `ghcr.io/${REPO}/factory`,
    commit,
    tags: [commit],
    digest: NEW,
    base: '',
    packages: [],
    created: '',
    signedOnMain: true,
  },
];

describe("the simulation's pin-images", () => {
  it("reads one image's overlay line", () => {
    expect(pinnedIn(pinOverlay(OVERLAY, 'factory-browser', NEW), 'factory-browser')).toBe(NEW);
    expect(pinnedIn(OVERLAY, 'factory')).toBe(OLD);
    expect(pinnedIn(OVERLAY, 'console')).toBeUndefined();
  });

  it("writes one image's overlay line and no other", () => {
    const text = pinOverlay(OVERLAY, 'factory', NEW);
    expect(text).toContain(`- digest: ${NEW}\n  name: factory\n`);
    expect(text).toContain(`- digest: ${OLD}\n  name: factory-browser\n`);
  });

  it('writes one line of the refusal record, by its key', () => {
    const text = pinRefusal(REFUSALS, 'factory_unsigned', CHILD);
    expect(text).toContain(`factory_unsigned=ghcr.io/${REPO}/factory@${CHILD}`);
    expect(text).toContain(`factory_other=ghcr.io/${REPO}/factory@${OLD}`);
  });

  it('pins main to the build of its head once, keeping each file its mode', () => {
    const gitDir = bare();
    const before = git({ gitDir }, ['rev-parse', 'main']).trim();
    let builtAt = '';
    const head = pinBaseline({
      gitDir,
      repo: REPO,
      build: (commit) => {
        builtAt = commit;
        return built(commit);
      },
      amd64: () => CHILD,
    });
    expect(builtAt).toBe(before);
    expect(head).toBeDefined();
    expect(subjects(gitDir, 'main')[0]).toBe(PIN_SUBJECT);
    expect(show(gitDir, 'main', 'deploy/overlays/local/factory-image/kustomization.yaml')).toContain(
      `- digest: ${NEW}\n  name: factory\n`,
    );
    expect(show(gitDir, 'main', 'scripts/admission-refusals.sh')).toContain(
      `factory_unsigned=ghcr.io/${REPO}/factory@${CHILD}`,
    );
    expect(git({ gitDir }, ['ls-tree', 'main', '--', 'scripts/admission-refusals.sh'])).toMatch(/^100755 /);
    // Once pinned, a kept opening's repository is left as it is.
    expect(pinBaseline({ gitDir, repo: REPO, build: built })).toBeUndefined();
  });

  it("writes the app's pin as a deploy pull request's squash of its build, and knows it as its own after", () => {
    const gitDir = bare();
    const before = git({ gitDir }, ['rev-parse', 'main']).trim();
    const pinned = pinBaseline({ gitDir, repo: REPO, build: built, asDeploy: true });
    expect(pinned?.built).toBe(before);
    expect(subjects(gitDir, 'main')[0]).toBe(deploySubject(before));
    expect(deploySubject(before)).toMatch(/^chore\(deploy\): run [0-9a-f]{7} on the local cluster$/);
    expect(pinBaseline({ gitDir, repo: REPO, build: built, asDeploy: true })).toBeUndefined();
  });

  it('pins the recorded image published again, where the world holds it, and keeps it as built on main', () => {
    const gitDir = bare();
    const again = `sha256:${'4'.repeat(64)}`;
    const asked: string[] = [];
    const kept: string[] = [];
    pinBaseline({
      gitDir,
      repo: REPO,
      build: built,
      amd64: (digest) => (digest === again ? CHILD : undefined),
      republish: (from, image) => {
        asked.push(`${image.image}@${from}`);
        return again;
      },
      remember: (image) => kept.push(image.digest),
    });
    expect(asked).toEqual([`ghcr.io/${REPO}/factory@${OLD}`]);
    expect(kept).toEqual([again]);
    expect(show(gitDir, 'main', 'deploy/overlays/local/factory-image/kustomization.yaml')).toContain(
      `- digest: ${again}\n  name: factory\n`,
    );
    expect(show(gitDir, 'main', 'scripts/admission-refusals.sh')).toContain(
      `factory_unsigned=ghcr.io/${REPO}/factory@${CHILD}`,
    );
  });

  it("writes the app's unsigned image it is handed beside its own, and gives its own back", () => {
    const gitDir = bare();
    const website = `sha256:${'5'.repeat(64)}`;
    const pinned = pinBaseline({
      gitDir,
      repo: REPO,
      build: built,
      amd64: () => CHILD,
      refusals: { website_unsigned: website },
    });
    expect(pinned?.unsigned).toBe(CHILD);
    const record = show(gitDir, 'main', 'scripts/admission-refusals.sh') ?? '';
    expect(record).toContain(`factory_unsigned=ghcr.io/${REPO}/factory@${CHILD}`);
    expect(record).toContain(`website_unsigned=ghcr.io/the-roganator/cv-worlds-worst-website-scratch@${website}`);
    expect(record).toContain(`factory_other=ghcr.io/${REPO}/factory@${OLD}`);
  });

  it("pins a baseline copies.sh's own pin-images pinned, whose images are of another commit", () => {
    const gitDir = bare();
    const work = mkdtempSync(join(tmpdir(), 'sim-pin-again-'));
    execFileSync('git', ['clone', '-q', gitDir, work], { env: gitEnv() });
    git({ dir: work }, [
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      "chore(scratch): pin the images this copy's build made from its baseline",
    ]);
    git({ dir: work }, ['push', '-q', 'origin', 'HEAD:main']);
    expect(pinBaseline({ gitDir, repo: REPO, build: built })).toBeDefined();
  });
});

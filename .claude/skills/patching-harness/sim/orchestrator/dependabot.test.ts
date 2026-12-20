import { afterEach, describe, expect, it } from 'vitest';
import { VirtualClock } from './clock.ts';
import { Dependabot, type DependabotPull, imageEdit, LOOK_MS, patchEdit, workflowPinsEdit } from './dependabot.ts';
import { refOf, show } from './git.ts';
import { EventLoop } from './loop.ts';
import { FakeGitHub } from './testing/fake-github.ts';

const FACTORY = 'the-roganator/cv-software-factory-scratch';
const APP = 'the-roganator/cv-worlds-worst-website-scratch';
const MINUTE = 60_000;
const sha = (c: string) => c.repeat(40);
const pinned = (commit: string) =>
  `jobs:\n  gates:\n    uses: ${FACTORY}/.github/workflows/app-gates.yml@${commit} # main\n  scan:\n    uses: ${FACTORY}/.github/workflows/vulnerabilities.yml@${commit} # main\n`;
const POSTGRES = `postgres:18.6-alpine3.24@sha256:${'1'.repeat(64)}`;
const POSTGRES_NEXT = `postgres:18.7-alpine3.24@sha256:${'2'.repeat(64)}`;

describe("Dependabot's edits", () => {
  const tree = (files: Record<string, string>) => ({
    read: (path: string) => files[path],
    list: (folder: string) => Object.keys(files).filter((f) => f.startsWith(`${folder}/`)),
  });

  it('moves an image wherever a file names it by its tag and digest, and leaves its bare name', () => {
    const edit = imageEdit(['deploy/base/postgres/statefulset.yaml'], 'postgres', POSTGRES_NEXT);
    const files = {
      'deploy/base/postgres/statefulset.yaml': `  serviceName: postgres\n      - name: postgres\n        image: ${POSTGRES}\n        name: postgres-exporter\n`,
    };
    expect(edit(tree(files))).toEqual({
      'deploy/base/postgres/statefulset.yaml': `  serviceName: postgres\n      - name: postgres\n        image: ${POSTGRES_NEXT}\n        name: postgres-exporter\n`,
    });
  });

  it("moves every pin of the factory's workflows to one commit, and no other line", () => {
    const edit = workflowPinsEdit(FACTORY, () => sha('b'));
    const files = {
      '.github/workflows/gates.yml': pinned(sha('a')),
      '.github/workflows/check.yml': 'jobs:\n  x:\n    uses: actions/checkout@v7\n',
    };
    expect(edit(tree(files))).toEqual({ '.github/workflows/gates.yml': pinned(sha('b')) });
  });

  it('makes a diff of main’s files, as git applies it, and refuses one that no longer applies', () => {
    const was = pinned(sha('a'));
    const lines = was.split('\n');
    const diff = [
      'diff --git a/.github/workflows/gates.yml b/.github/workflows/gates.yml',
      '--- a/.github/workflows/gates.yml',
      '+++ b/.github/workflows/gates.yml',
      '@@ -1,5 +1,5 @@',
      ` ${lines[0]}`,
      ` ${lines[1]}`,
      `-${lines[2]}`,
      `+${lines[2]?.replace(sha('a'), sha('c'))}`,
      ` ${lines[3]}`,
      ` ${lines[4]}`,
      '',
    ].join('\n');
    const edit = patchEdit(diff);
    const moved = was.replace(sha('a'), sha('c'));
    expect(edit(tree({ '.github/workflows/gates.yml': was }))).toEqual({ '.github/workflows/gates.yml': moved });
    expect(() => edit(tree({ '.github/workflows/gates.yml': pinned(sha('b')) }))).toThrow(/does not apply to main/);
    expect(() => edit(tree({}))).toThrow(/which main does not have/);
  });
});

describe('Dependabot', () => {
  let github: FakeGitHub;
  afterEach(() => github?.dispose());

  function setUp(spec?: Partial<DependabotPull>) {
    github = new FakeGitHub();
    const loop = new EventLoop(new VirtualClock('2026-12-19T00:00:00Z'));
    const factoryMain = github.init(FACTORY, { 'README.md': 'factory' });
    github.init(APP, { '.github/workflows/gates.yml': pinned(sha('a')), '.github/dependabot.yml': 'version: 2\n' });
    const dependabot = new Dependabot({ github, loop });
    let calledAt = factoryMain;
    const group: DependabotPull = {
      repo: APP,
      branch: 'dependabot/github_actions/factory-abc',
      title: 'chore(deps): bump the factory group across 1 directory with 2 updates',
      edit: workflowPinsEdit(FACTORY, () => calledAt),
      ...spec,
    };
    dependabot.keep(group);
    dependabot.start();
    return {
      loop,
      dependabot,
      group,
      moveFactory: (to: string) => {
        calledAt = to;
      },
      factoryMain,
    };
  }
  const pullsBy = (repo: string) => github.pulls.get(repo) ?? [];

  it('opens its pull request when summoned, with the edit on main, as its own login', async () => {
    const { loop, dependabot, factoryMain, group } = setUp();
    dependabot.summon(APP);
    await loop.advance(2 * MINUTE);
    const [pull] = pullsBy(APP);
    expect(pull).toMatchObject({
      title: group.title,
      state: 'open',
      user: { login: 'dependabot[bot]' },
      head: { ref: group.branch },
    });
    expect(show(github.gitDir(APP), pull?.head.sha ?? '', '.github/workflows/gates.yml')).toBe(pinned(factoryMain));
    expect(
      github.events.find((e) => e.name === 'push' && e.payload.ref === `refs/heads/${group.branch}`)?.payload.pusher,
    ).toEqual({
      name: 'dependabot[bot]',
    });
  });

  it('looks on its own once a day, and when a push to main changes dependabot.yml', async () => {
    const { loop } = setUp();
    await loop.advance(LOOK_MS - MINUTE);
    // Its first look is as it starts.
    expect(pullsBy(APP)).toHaveLength(1);
    github.pulls.set(APP, []);
    await github.commit(
      APP,
      { '.github/dependabot.yml': 'version: 2\n# Dependabot was last asked to look on now.\n' },
      'chore: summon',
    );
    await loop.advance(2 * MINUTE);
    expect(pullsBy(APP)).toHaveLength(1);
  });

  it('makes its branch again on main at `@dependabot recreate`, taking the newer target', async () => {
    const { loop, moveFactory } = setUp();
    await loop.advance(MINUTE);
    const [pull] = pullsBy(APP);
    const first = pull?.head.sha;
    const main = await github.commit(APP, { 'src/a.ts': 'a' }, 'feat: a');
    moveFactory(sha('c'));
    github.comment(APP, pull?.number ?? 0, '@dependabot recreate');
    await loop.advance(2 * MINUTE);
    expect(pull?.head.sha).not.toBe(first);
    const gitDir = github.gitDir(APP);
    expect(show(gitDir, pull?.head.sha ?? '', '.github/workflows/gates.yml')).toBe(pinned(sha('c')));
    expect(refOf(gitDir, `${pull?.head.sha}^`)).toBe(main);
    expect(github.events.some((e) => e.name === 'pull_request' && e.payload.action === 'synchronize')).toBe(true);
  });

  it('closes its own pull request once main has every version it moves, in its own words', async () => {
    const { loop, dependabot, factoryMain } = setUp({ name: 'the factory group' });
    await loop.advance(MINUTE);
    const [pull] = pullsBy(APP);
    await github.commit(APP, { '.github/workflows/gates.yml': pinned(factoryMain) }, 'chore(deps): the pins, by hand');
    await dependabot.look();
    expect(pull?.state).toBe('closed');
    expect(github.comments.at(-1)).toMatchObject({
      issue: pull?.number,
      login: 'dependabot[bot]',
      body: 'Looks like the factory group is up-to-date now, so this is no longer needed.',
    });
    expect(dependabot.did.map((d) => d.what)).toEqual(['opened', 'closed']);
  });

  it('does not open again a pull request a person closed', async () => {
    const { loop, dependabot } = setUp();
    await loop.advance(MINUTE);
    const [pull] = pullsBy(APP);
    github.close(APP, pull?.number ?? 0, 'martin');
    await dependabot.look();
    expect(pullsBy(APP)).toHaveLength(1);
    expect(dependabot.did.at(-1)?.what).toBe('left');
  });

  it('brings an open pull request up to main only where its files would now differ', async () => {
    const { loop, dependabot, moveFactory } = setUp();
    await loop.advance(MINUTE);
    const [pull] = pullsBy(APP);
    const first = pull?.head.sha;
    await github.commit(APP, { 'src/b.ts': 'b' }, 'feat: b');
    await dependabot.look();
    expect(pull?.head.sha).toBe(first);
    moveFactory(sha('d'));
    await dependabot.look();
    expect(pull?.head.sha).not.toBe(first);
    expect(dependabot.did.map((d) => d.what)).toEqual(['opened', 'updated']);
  });

  it('keeps one on a base from before main as it is: opened once, never brought up to main, closed or remade', async () => {
    github = new FakeGitHub();
    const loop = new EventLoop(new VirtualClock('2026-12-19T00:00:00Z'));
    const old = github.init(FACTORY, { 'Dockerfile.browser': 'FROM playwright:v1.64.0\n', 'README.md': 'factory' });
    const main = await github.commit(FACTORY, { 'Dockerfile.browser': 'FROM playwright:v1.65.0\n' }, 'chore: a move');
    const dependabot = new Dependabot({ github, loop });
    let asked = 0;
    dependabot.keep({
      repo: FACTORY,
      branch: 'dependabot/multi-ecosystem/playwright-abc',
      title: 'chore(deps): bump the "playwright" group with 2 updates across multiple ecosystems',
      base: () => {
        asked += 1;
        return old;
      },
      edit: (tree) => ({ 'Dockerfile.browser': (tree.read('Dockerfile.browser') ?? '').replace('v1.64.0', 'v1.64.1') }),
    });
    dependabot.start();
    await loop.advance(MINUTE);
    const [pull] = pullsBy(FACTORY);
    const head = pull?.head.sha ?? '';
    const gitDir = github.gitDir(FACTORY);
    expect(refOf(gitDir, `${head}^`)).toBe(old);
    expect(show(gitDir, head, 'Dockerfile.browser')).toBe('FROM playwright:v1.64.1\n');
    // main moves on, and even comes to have its version: it is neither brought up to main nor closed.
    await github.commit(FACTORY, { 'Dockerfile.browser': 'FROM playwright:v1.64.1\n' }, 'chore: back');
    github.comment(FACTORY, pull?.number ?? 0, '@dependabot recreate');
    await loop.advance(2 * MINUTE);
    await dependabot.look();
    expect(pull).toMatchObject({ state: 'open', head: { sha: head } });
    expect(refOf(gitDir, 'refs/heads/main')).not.toBe(main);
    // Closed by anyone, it is not opened again.
    github.close(FACTORY, pull?.number ?? 0, 'martin');
    await dependabot.look();
    expect(pullsBy(FACTORY)).toHaveLength(1);
    expect(asked).toBe(1);
    expect(dependabot.did.map((d) => d.what)).toEqual(['opened']);
  });
});

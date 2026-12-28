/**
 * The repository's own `pull-request.yml`, run by the runner as GitHub runs it: in the factory's copy on a pull request,
 * and called from the app's at a pinned commit, its `title` job checking out the factory at the workflow's own commit,
 * putting the Mac's Node on PATH and judging the title with the factory's script. The proof that the runner follows a
 * real workflow end to end, not only the ones its other tests write.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { GitHubEvent } from '../ports.ts';
import { FakeGitHub, FakeWorld, FixedClock, Repository } from './doubles.ts';
import { macTools } from './environment.ts';
import { type RunDetail, Runner } from './runner.ts';

const ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
const FILES = ['.github/workflows/pull-request.yml', 'scripts/commit-msg.ts', 'mise.toml', 'mise.lock'];
const FACTORY = 'the-roganator/cv-software-factory-scratch';
const APP = 'the-roganator/cv-worlds-worst-website-scratch';
const TOOLS = macTools(ROOT);
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'runner-workflows-'));
  const github = new FakeGitHub(root);
  const runner = new Runner({
    github,
    world: new FakeWorld(root),
    clock: new FixedClock(Date.now()),
    root,
    toolPaths: TOOLS,
  });
  await runner.start();
  cleanups.push(async () => {
    await runner.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const factory = new Repository(github.gitDir(FACTORY));
  const pinned = factory.commit(
    Object.fromEntries(FILES.map((file) => [file, readFileSync(join(ROOT, file), 'utf8')])),
  );
  return { github, runner, factory, pinned };
}

const pullRequest = (repo: string, base: string, head: string, title: string, number = 1): GitHubEvent => ({
  name: 'pull_request',
  repo,
  payload: {
    action: 'opened',
    number,
    pull_request: {
      number,
      title,
      user: { login: 'mrogan' },
      head: { sha: head, ref: 'feature', repo: { full_name: repo } },
      base: { sha: base, ref: 'main' },
    },
    repository: { full_name: repo, default_branch: 'main' },
    sender: { login: 'mrogan' },
  },
});

const jobs = (runner: Runner, id: number | undefined) =>
  Object.fromEntries((runner.run(id ?? -1) as RunDetail).jobs.map((job) => [job.name, job.conclusion]));

describe('the repository’s pull-request.yml, run', () => {
  it('judges a pull request’s title in the factory’s copy', async () => {
    const { github, runner, factory, pinned } = await setup();
    const head = factory.commit({ 'README.md': 'a change' }, { branch: 'feature', from: pinned });
    factory.merge(1, pinned, head);
    const [good] = await runner.handle(pullRequest(FACTORY, pinned, head, 'feat(patching): a title that holds'));
    expect(jobs(runner, good?.id)).toEqual({ title: 'success', 'review requested': 'success' });
    expect(github.check('title')).toMatchObject({ sha: head, conclusion: 'success' });
    const [bad] = await runner.handle(pullRequest(FACTORY, pinned, head, 'A title that does not'));
    expect(jobs(runner, bad?.id)).toEqual({ title: 'failure', 'review requested': 'success' });
  });

  it('judges one in the app’s, which calls the factory’s at a pinned commit', async () => {
    const { github, runner, pinned } = await setup();
    const app = new Repository(github.gitDir(APP));
    const base = app.commit({
      '.github/workflows/pull-request.yml': `name: pull request
on:
  pull_request:
    types: [opened, reopened, synchronize, ready_for_review, edited, unlabeled]
permissions: {}
jobs:
  pull-request:
    name: pull request
    permissions:
      contents: read
      pull-requests: read
    uses: ${FACTORY}/.github/workflows/pull-request.yml@${pinned}
`,
    });
    const head = app.commit({ 'index.html': 'a change' }, { branch: 'feature', from: base });
    app.merge(3, base, head);
    const [run] = await runner.handle(pullRequest(APP, base, head, 'fix: the app’s title', 3));
    expect(jobs(runner, run?.id)).toEqual({
      'pull request / title': 'success',
      'pull request / review requested': 'success',
    });
    expect(github.check('pull request / title')).toMatchObject({ repo: APP, sha: head, conclusion: 'success' });
    const title = (runner.run(run?.id ?? -1) as RunDetail).jobs.find((job) => job.name === 'pull request / title');
    expect(title?.log).toContain(`Fetched ${pinned} from https://github.com/${FACTORY}, 1 deep.`);
  });
});

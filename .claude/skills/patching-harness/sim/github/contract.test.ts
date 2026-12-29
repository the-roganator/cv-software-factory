/**
 * The fake GitHub against the factory's own client: the GitHub worker's `GitHub`, `LiveActions` and `LiveReads` run
 * as the worker runs them, with the App's key, through the fake's handler, and every answer is read through their own
 * Zod schemas. The main flows of patching: a pin pull request made with `createCommitOnBranch`, its checks read, queued,
 * merged through the queue; and GitHub's refusals the factory relies on.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LiveActions } from '../../../../../apps/factory/src/github/actions.ts';
import { GitHub, GitHubError } from '../../../../../apps/factory/src/github/client.ts';
import { LiveReads } from '../../../../../apps/factory/src/github/reads.ts';
import { ScanReads } from '../../../../../apps/factory/src/github/scanning.ts';
import { FACTORY, type World, world } from './fixture.ts';

/** The real App's identity, as this checkout's worker knows it (`APP_LOGIN`, `APP_USER`). */
const REAL_APP = { id: 5187559, slug: 'mrogan-software-factory', botId: 337_765_427 };

/** A logger that says nothing: the worker's logs are not what is tested. */
const quiet = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return quiet;
  },
} as unknown as ConstructorParameters<typeof GitHub>[0]['log'];

let w: World;
let github: GitHub;

beforeEach(() => {
  w = world({ factoryApp: REAL_APP });
  const handler = w.gh.handler();
  github = new GitHub({
    credentials: { clientId: w.gh.apps.factory.clientId, privateKey: w.gh.apps.factory.privateKey },
    api: 'https://api.github.com',
    log: quiet,
    fetch: (async (input: string | URL | Request, init?: RequestInit) =>
      handler(new Request(input, init))) as typeof fetch,
    now: () => w.clock.now(),
    sleep: async () => {},
  });
});
afterEach(() => w.close());

/** Every required check of the factory's copy on a commit, passed: GitHub Actions' jobs and the review gate's `review`. */
function passChecks(sha: string) {
  for (const { context, integrationId } of w.gh.checks.required(w.gh.repo(FACTORY))) {
    const app = integrationId === w.gh.apps.review.id ? w.gh.apps.review.slug : 'github-actions';
    w.gh.setCheck(FACTORY, sha, { name: context, app, status: 'completed', conclusion: 'success' });
  }
}

describe('the worker against the fake', { timeout: 30_000 }, () => {
  it('opens a pin pull request, reads its checks, queues it and sees it merged', async () => {
    const actions = new LiveActions(github);
    const reads = new LiveReads(github);
    const main = await reads.head(FACTORY, 'main');
    await actions.setBranch(FACTORY, 'factory/1-readme', main);
    const sha = await actions.commit(FACTORY, {
      branch: 'factory/1-readme',
      expectedHead: main,
      message: 'docs: say more\n\nA line for the reader.',
      changes: {
        additions: [{ path: 'README.md', contents: new TextEncoder().encode('the factory, and more\n') }],
        deletions: [],
      },
    });
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    const pull = await actions.openPullRequest(FACTORY, {
      head: 'factory/1-readme',
      base: 'main',
      title: 'docs: say more',
      body: 'A line for the reader.',
      labels: ['pin'],
    });
    const state = await reads.pullRequest(FACTORY, pull.number);
    expect(state.head.sha).toBe(sha);

    // The commit is the App's, made by GitHub and signed: what `isOwnCommit` asks of one.
    const commit = (await (await w.as(w.gh.tokenFor('mrogan'))(`/repos/${FACTORY}/commits/${sha}`)).json()) as {
      author: { login: string };
      committer: { login: string };
      commit: { verification: { verified: boolean } };
    };
    expect([commit.author.login, commit.committer.login, commit.commit.verification.verified]).toEqual([
      'mrogan-software-factory[bot]',
      'web-flow',
      true,
    ]);

    expect(await reads.requiredChecks(FACTORY, 'main')).toContain('review');
    expect(await reads.checkRuns(FACTORY, sha)).toEqual([]);
    passChecks(sha);
    expect((await reads.checkRuns(FACTORY, sha)).every((c) => c.conclusion === 'success')).toBe(true);
    expect((await reads.mergeability(FACTORY, pull.number)).conflicts).toBe(false);

    const entry = await actions.enqueuePullRequest(FACTORY, pull.number, sha);
    expect(entry).toEqual({ position: 1, state: 'AWAITING_CHECKS' });
    const queued = await reads.mergeQueue(FACTORY, pull.number);
    expect(queued.queued?.position).toBe(1);
    const queueCommit = queued.queued?.commit as string;
    expect(queueCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(w.gh.repo(FACTORY).git.refs('refs/heads/gh-readonly-queue/')).toEqual(
      new Map([[`refs/heads/gh-readonly-queue/main/pr-${pull.number}-${main}`, queueCommit]]),
    );

    passChecks(queueCommit);
    const merged = await reads.pullRequest(FACTORY, pull.number);
    expect([merged.state, merged.merged, merged.mergeCommit]).toEqual(['closed', true, queueCommit]);
    expect(await reads.head(FACTORY, 'main')).toBe(queueCommit);
    const after = await reads.mergeQueue(FACTORY, pull.number);
    expect(after.removed?.reason).toBe('MERGED');
    // The branch went with the merge, as the repository's settings ask.
    expect(w.gh.repo(FACTORY).git.resolve('refs/heads/factory/1-readme')).toBeUndefined();
  });

  it('reads the newest scan that ended, past one cancelled as it waited and a list of runs that is behind', async () => {
    const scan = (conclusion: 'failure' | 'cancelled') => {
      const { id } = w.gh.createRun(FACTORY, {
        workflowPath: '.github/workflows/vulnerabilities.yml',
        name: 'vulnerabilities',
        event: 'push',
        headSha: w.gh.repo(FACTORY).git.resolve('refs/heads/main') as string,
        headBranch: 'main',
        actor: 'mrogan',
      });
      w.gh.completeRun(id, conclusion);
      return id;
    };
    const reads = new ScanReads(github);
    const [older, newer] = [scan('failure'), scan('failure')];
    expect((await reads.moves(FACTORY)).run.id).toBe(newer);
    scan('cancelled');
    expect((await reads.moves(FACTORY)).run.id).toBe(newer);
    w.gh.actions.behind = older;
    expect((await reads.moves(FACTORY)).run.id).toBe(newer);
  });

  it('takes a pull request out of the queue when a required check fails on its commit', async () => {
    const actions = new LiveActions(github);
    const reads = new LiveReads(github);
    const main = await reads.head(FACTORY, 'main');
    await actions.setBranch(FACTORY, 'factory/2-readme', main);
    const sha = await actions.commit(FACTORY, {
      branch: 'factory/2-readme',
      expectedHead: main,
      message: 'docs: another line',
      changes: { additions: [{ path: 'README.md', contents: new TextEncoder().encode('again\n') }], deletions: [] },
    });
    const pull = await actions.openPullRequest(FACTORY, {
      head: 'factory/2-readme',
      base: 'main',
      title: 'docs: another line',
      body: '',
    });
    passChecks(sha);
    await actions.enqueuePullRequest(FACTORY, pull.number, sha);
    const queueCommit = (await reads.mergeQueue(FACTORY, pull.number)).queued?.commit as string;
    w.gh.setCheck(FACTORY, queueCommit, {
      name: 'title',
      app: 'github-actions',
      status: 'completed',
      conclusion: 'failure',
    });
    const out = await reads.mergeQueue(FACTORY, pull.number);
    expect(out.queued).toBeNull();
    expect(out.removed?.reason).toBe('FAILED_CHECKS');
    expect(out.removed?.person).toBe(false);
    expect(out.removed?.commit).toBe(queueCommit);
    expect(out.state).toBe('open');
  });

  it("refuses the App's commit of a workflow file, as GitHub refuses an App without `workflows`", async () => {
    const actions = new LiveActions(github);
    const main = await new LiveReads(github).head(FACTORY, 'main');
    await actions.setBranch(FACTORY, 'factory/3-workflow', main);
    const refused = await actions
      .commit(FACTORY, {
        branch: 'factory/3-workflow',
        expectedHead: main,
        message: 'ci: a step',
        changes: {
          additions: [{ path: '.github/workflows/check.yml', contents: new TextEncoder().encode('name: x\n') }],
          deletions: [],
        },
      })
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(GitHubError);
    expect((refused as GitHubError).kind).toBe('refused');
    expect((refused as GitHubError).message).toContain('without `workflows` permission');
  });

  it('answers a stale expected head as a conflict, and a branch outside the automation as the rulesets refuse it', async () => {
    const actions = new LiveActions(github);
    const main = await new LiveReads(github).head(FACTORY, 'main');
    await actions.setBranch(FACTORY, 'factory/4-stale', main);
    await actions.commit(FACTORY, {
      branch: 'factory/4-stale',
      expectedHead: main,
      message: 'docs: first',
      changes: { additions: [{ path: 'a.md', contents: new TextEncoder().encode('a\n') }], deletions: [] },
    });
    const stale = await actions
      .commit(FACTORY, {
        branch: 'factory/4-stale',
        expectedHead: main,
        message: 'docs: second',
        changes: { additions: [{ path: 'b.md', contents: new TextEncoder().encode('b\n') }], deletions: [] },
      })
      .catch((e: unknown) => e);
    expect((stale as GitHubError).kind).toBe('conflict');

    // `forged/…` is not the automation's: the `branches` ruleset lets only Martin and Dependabot make it.
    const made = await github
      .write(FACTORY, 'POST', `/repos/${FACTORY}/git/refs`, { ref: 'refs/heads/forged/x', sha: main })
      .catch((e: unknown) => e);
    expect((made as GitHubError).kind).toBe('conflict');
    expect((made as GitHubError).message).toContain('Cannot create ref due to creations being restricted.');
    const martin = await w.as(w.gh.tokenFor('mrogan'))(`/repos/${FACTORY}/git/refs`, {
      method: 'POST',
      body: { ref: 'refs/heads/forged/x', sha: main },
    });
    expect(martin.status).toBe(201);
    const tag = await w.as(w.gh.tokenFor('mrogan'))(`/repos/${FACTORY}/git/refs`, {
      method: 'POST',
      body: { ref: 'refs/tags/main', sha: main },
    });
    expect(tag.status).toBe(422);
  });
});

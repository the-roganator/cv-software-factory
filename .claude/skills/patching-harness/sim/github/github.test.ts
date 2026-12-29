/**
 * The fake GitHub's behaviour as the workflows, the harness and the scenarios meet it: the events it says and their
 * payloads, a `git push` through the gateway judged by the rulesets and the App's permissions, a pull request's refs,
 * reviews and timeline, the merge queue with more than one entry, and Dependabot as an actor.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { listenLocal } from '@software-factory/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GitHubEvent } from '../ports.ts';
import { APP, FACTORY, type World, world } from './fixture.ts';

const run = promisify(execFile);

let w: World;
let events: GitHubEvent[];

beforeEach(() => {
  w = world();
  events = [];
  w.gh.onEvent((e) => events.push(e));
});
afterEach(() => w.close());

const main = (repo = FACTORY) => w.gh.repo(repo).git.resolve('refs/heads/main') as string;

/** A branch with one commit of Martin's on main, changing a file. */
function branch(name: string, files: Record<string, string>, repo = FACTORY): string {
  const r = w.gh.repo(repo);
  const sha = w.gh.commitChanges(
    r,
    main(repo),
    Object.entries(files).map(([path, content]) => ({ path, content })),
    `change ${name}\n`,
    w.gh.account('mrogan'),
  );
  r.git.updateRef(`refs/heads/${name}`, sha);
  w.gh.sync();
  return sha;
}

async function openPull(head: string, title = `the ${head}`) {
  const answer = await w.gh.as('mrogan')('POST', `/repos/${FACTORY}/pulls`, { head, base: 'main', title, body: 'why' });
  expect(answer.status).toBe(201);
  return answer.body as { number: number; head: { sha: string } };
}

function passChecks(sha: string, failing?: string) {
  for (const { context, integrationId } of w.gh.checks.required(w.gh.repo(FACTORY))) {
    const app = integrationId === w.gh.apps.review.id ? w.gh.apps.review.slug : 'github-actions';
    w.gh.setCheck(FACTORY, sha, {
      name: context,
      app,
      status: 'completed',
      conclusion: context === failing ? 'failure' : 'success',
    });
  }
}

describe('pull requests', { timeout: 30_000 }, () => {
  it('says opened and synchronize in the payload the workflows read, and keeps GitHub refs for it', async () => {
    const first = branch('feature', { 'README.md': 'one\n' });
    const pull = await openPull('feature');
    const opened = events.find((e) => e.name === 'pull_request') as GitHubEvent;
    const payload = opened.payload as {
      action: string;
      number: number;
      pull_request: {
        title: string;
        user: { login: string };
        head: { sha: string; ref: string };
        base: { ref: string; sha: string };
      };
      repository: { full_name: string; default_branch: string };
      sender: { login: string };
    };
    expect([payload.action, payload.number, payload.pull_request.head.sha, payload.pull_request.base.ref]).toEqual([
      'opened',
      pull.number,
      first,
      'main',
    ]);
    expect([payload.pull_request.user.login, payload.sender.login, payload.repository.default_branch]).toEqual([
      'mrogan',
      'mrogan',
      'main',
    ]);

    // `refs/pull/<n>/merge`: main first, the head second, as `gates/base.sh` asks of a pull request's checkout.
    const git = w.gh.repo(FACTORY).git;
    const merge = git.commit(git.resolve(`refs/pull/${pull.number}/merge`) as string);
    expect(merge?.parents).toEqual([main(), first]);
    expect(git.resolve(`refs/pull/${pull.number}/head`)).toBe(first);
    const files = (await w.gh.as('mrogan')('GET', `/repos/${FACTORY}/pulls/${pull.number}/files`)).body;
    expect(files).toMatchObject([
      {
        filename: 'README.md',
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch: '@@ -1 +1 @@\n-the factory\n+one',
      },
    ]);

    const second = w.gh.commitChanges(
      w.gh.repo(FACTORY),
      first,
      [{ path: 'README.md', content: 'two\n' }],
      'again\n',
      w.gh.account('mrogan'),
    );
    git.updateRef('refs/heads/feature', second);
    const read = await w.gh.as('mrogan')('GET', `/repos/${FACTORY}/pulls/${pull.number}`);
    expect((read.body as { head: { sha: string } }).head.sha).toBe(second);
    const sync = events.find((e) => e.name === 'pull_request' && e.payload.action === 'synchronize');
    expect([sync?.payload.before, sync?.payload.after]).toEqual([first, second]);
    expect(events.filter((e) => e.name === 'push').map((e) => e.payload.ref)).toContain('refs/heads/feature');
  });

  it('records who labelled and when, and a review that asks for changes holds it from the queue', async () => {
    const head = branch('labelled', { 'README.md': 'three\n' });
    const pull = await openPull('labelled');
    w.clock.advance(60_000);
    const app = w.as(w.gh.tokens.installationToken(w.gh.apps.factory, undefined).token);
    expect(
      (await app(`/repos/${FACTORY}/issues/${pull.number}/labels`, { method: 'POST', body: { labels: ['pin'] } }))
        .status,
    ).toBe(200);
    const listed = (await (await app(`/repos/${FACTORY}/issues/${pull.number}/events`)).json()) as {
      event: string;
      actor: { login: string };
      label: { name: string };
      created_at: string;
    }[];
    expect(listed.map((e) => [e.event, e.actor.login, e.label.name, e.created_at])).toEqual([
      ['labeled', 'the-roganator-scratch-factory[bot]', 'pin', '2026-12-01T09:01:00Z'],
    ]);

    // The App approves nothing of its own, and Martin cannot approve his own; the App asks for changes on Martin's.
    const review = await app(`/repos/${FACTORY}/pulls/${pull.number}/reviews`, {
      method: 'POST',
      body: { event: 'REQUEST_CHANGES', body: 'not yet' },
    });
    expect(review.status).toBe(200);
    passChecks(head);
    const state = (await w.gh.as('mrogan')('GET', `/repos/${FACTORY}/pulls/${pull.number}`)).body as {
      mergeable_state: string;
    };
    expect(state.mergeable_state).toBe('blocked');
    const node = (w.gh.repo(FACTORY).issues.get(pull.number) as { nodeId: string }).nodeId;
    const enqueue = (
      await w.gh.as('mrogan')('POST', '/graphql', {
        query:
          'mutation($id: ID!, $head: GitObjectID!) { enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) { mergeQueueEntry { position } } }',
        variables: { id: node, head },
      })
    ).body as { errors?: { type: string; message: string }[] };
    expect(enqueue.errors?.[0]?.message).toBe('Changes have been requested on this pull request.');
    const timeline = (await w.gh.as('mrogan')('GET', `/repos/${FACTORY}/issues/${pull.number}/timeline`)).body as {
      event: string;
    }[];
    expect(timeline.map((e) => e.event)).toEqual(['labeled', 'reviewed']);
  });
});

describe("a job's token", { timeout: 30_000 }, () => {
  it('reads what a public repository shows anyone, whatever its workflow names, and writes only what it names', async () => {
    const head = branch('public', { 'README.md': 'four\n' });
    const pull = await openPull('public');
    const job = w.as(w.gh.jobToken(FACTORY, { contents: 'read' }, 1));
    expect((await job(`/repos/${FACTORY}/commits/${head}/check-runs`)).status).toBe(200);
    expect((await job(`/repos/${FACTORY}/issues/${pull.number}/events`)).status).toBe(200);
    expect((await job(`/repos/${FACTORY}/code-scanning/alerts`)).status).toBe(403);
    expect(
      (await job(`/repos/${FACTORY}/issues/${pull.number}/comments`, { method: 'POST', body: { body: 'x' } })).status,
    ).toBe(403);
  });

  it('reads a pull request of a private repository through the issues API with pull requests alone', async () => {
    branch('private', { 'README.md': 'five\n' });
    const pull = await openPull('private');
    const issue = (await w.gh.as('mrogan')('POST', `/repos/${FACTORY}/issues`, { title: 'an issue' })).body as {
      number: number;
    };
    w.gh.repo(FACTORY).private = true;
    // As the review gate's job names them: pull requests, and not issues.
    const gate = w.as(w.gh.jobToken(FACTORY, { contents: 'read', 'pull-requests': 'read' }, 1));
    for (const path of ['', '/events', '/comments', '/timeline'])
      expect((await gate(`/repos/${FACTORY}/issues/${pull.number}${path}`)).status, path).toBe(200);
    expect((await gate(`/repos/${FACTORY}/issues/${issue.number}`)).status).toBe(404);
  });
});

describe('the merge queue', { timeout: 30_000 }, () => {
  it('builds each entry on the one ahead, and builds the rest again when one fails', async () => {
    const a = branch('a', { 'a.md': 'a\n' });
    const b = branch('b', { 'b.md': 'b\n' });
    const first = await openPull('a');
    const second = await openPull('b');
    passChecks(a);
    passChecks(b);
    const enqueue = async (number: number, head: string) => {
      const node = (w.gh.repo(FACTORY).issues.get(number) as { nodeId: string }).nodeId;
      return w.gh.as('mrogan')('POST', '/graphql', {
        query:
          'mutation($id: ID!, $head: GitObjectID!) { enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) { mergeQueueEntry { position state } } }',
        variables: { id: node, head },
      });
    };
    await enqueue(first.number, a);
    await enqueue(second.number, b);
    const groups = events
      .filter((e) => e.name === 'merge_group')
      .map((e) => e.payload.merge_group as Record<string, string>);
    expect(groups.map((g) => g.base_sha)).toEqual([main(), groups[0]?.head_sha]);
    expect(groups[0]?.head_ref).toMatch(
      new RegExp(`^refs/heads/gh-readonly-queue/main/pr-${first.number}-[0-9a-f]{40}$`),
    );

    // The first's commit fails a required check: it leaves, and the second is built again on main.
    passChecks(groups[0]?.head_sha as string, 'title');
    const rebuilt = events.filter((e) => e.name === 'merge_group').at(-1)?.payload.merge_group as Record<
      string,
      string
    >;
    expect(rebuilt.base_sha).toBe(main());
    const timeline = (await w.gh.as('mrogan')('GET', `/repos/${FACTORY}/issues/${first.number}/timeline`)).body as {
      event: string;
      reason?: string;
    }[];
    expect(timeline.filter((e) => e.event.endsWith('merge_queue')).map((e) => [e.event, e.reason])).toEqual([
      ['added_to_merge_queue', undefined],
      ['removed_from_merge_queue', 'FAILED_CHECKS'],
    ]);

    // Checks that say nothing within the ruleset's hour take it out too, when the clock moves on.
    w.clock.advance(61 * 60_000);
    w.gh.tick();
    expect(w.gh.repo(FACTORY).queue).toEqual([]);
    expect(main()).not.toBe(rebuilt.head_sha);
  });
});

describe('a push through the gateway', { timeout: 30_000 }, () => {
  let server: Server;
  let gateway: string;
  const token = 'run-token';

  beforeEach(async () => {
    const handler = w.gh.handler();
    server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      if (request.headers['x-sim-token'] !== token) {
        response.writeHead(403).end();
        return;
      }
      const answer = await handler(
        new Request(String(request.headers['x-sim-url']), {
          method: request.method ?? 'GET',
          headers: { 'content-type': 'application/json' },
          body: Buffer.concat(chunks),
        }),
      );
      response
        .writeHead(answer.status, { 'content-type': 'application/json' })
        .end(Buffer.from(await answer.arrayBuffer()));
    });
    gateway = (await listenLocal(server)).url;
  });
  afterEach(() => server.close());

  /**
   * A clone of the factory's copy, as a job checks it out, and a push of a commit from it as `pusher`. Run as a child
   * process, never synchronously: the hook asks this process's gateway, which must be free to answer.
   */
  async function push(branchName: string, file: string, pusher: string): Promise<{ ok: boolean; output: string }> {
    const dir = mkdtempSync(join(tmpdir(), 'sim-push-'));
    const env = {
      PATH: process.env.PATH ?? '',
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'x',
      GIT_AUTHOR_EMAIL: 'x@example.com',
      GIT_COMMITTER_NAME: 'x',
      GIT_COMMITTER_EMAIL: 'x@example.com',
      SIM_GATEWAY: gateway,
      SIM_TOKEN: token,
      SIM_GIT_TOKEN: pusher,
    };
    const git = (...args: string[]) => run('git', args, { cwd: dir, env });
    await git('clone', '--quiet', `file://${w.gh.gitDir(FACTORY)}`, '.');
    await git('checkout', '--quiet', '-b', branchName);
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), 'pushed\n');
    await git('add', '-A');
    await git('commit', '--quiet', '-m', 'pushed');
    try {
      const { stderr } = await git('push', '--quiet', 'origin', branchName);
      return { ok: true, output: stderr };
    } catch (error) {
      return { ok: false, output: String((error as { stderr?: string }).stderr ?? error) };
    }
  }

  it("lets Martin's push in, says it as a push, and refuses the App's where the rulesets do", async () => {
    const martin = w.gh.tokenFor('mrogan');
    expect((await push('forged/martins', 'notes.md', martin)).ok).toBe(true);
    // The fake hears of it from the post-receive hook, with who pushed.
    const pushed = events.find((e) => e.name === 'push' && e.payload.ref === 'refs/heads/forged/martins');
    expect(pushed?.payload.pusher).toMatchObject({ name: 'mrogan' });

    const app = w.gh.tokens.installationToken(w.gh.apps.factory, undefined).token;
    const refused = await push('forged/apps', 'notes.md', app);
    expect(refused.ok).toBe(false);
    expect(refused.output).toContain('GH013: Repository rule violations found for refs/heads/forged/apps.');
    expect(refused.output).toContain('Cannot create ref due to creations being restricted.');

    const workflow = await push('factory/apps-workflow', '.github/workflows/new.yml', app);
    expect(workflow.ok).toBe(false);
    expect(workflow.output).toContain('without `workflows` permission');
    expect((await push('factory/apps-file', 'docs/new.md', app)).ok).toBe(true);
  });
});

describe('rulesets', { timeout: 30_000 }, () => {
  it('changes only what an update gives, as rulesets.sh turns one off and on by its enforcement alone', async () => {
    const as = w.gh.as('mrogan');
    const [set] = (await as('GET', `/repos/${APP}/rulesets`)).body as { id: number; name: string }[];
    if (!set) throw new Error('the app has no ruleset');
    const before = (await as('GET', `/repos/${APP}/rulesets/${set.id}`)).body as Record<string, unknown>;
    const off = await as('PUT', `/repos/${APP}/rulesets/${set.id}`, { enforcement: 'disabled' });
    expect(off.status).toBe(200);
    const after = (await as('GET', `/repos/${APP}/rulesets/${set.id}`)).body as Record<string, unknown>;
    expect(after).toMatchObject({ name: before.name, enforcement: 'disabled', rules: before.rules });
    await as('PUT', `/repos/${APP}/rulesets/${set.id}`, { enforcement: 'active' });
    expect(((await as('GET', `/repos/${APP}/rulesets/${set.id}`)).body as { enforcement: string }).enforcement).toBe(
      'active',
    );
  });
});

describe('Dependabot', { timeout: 30_000 }, () => {
  it('opens a pull request from its branch, rebases it on main, and hears what is asked of it', async () => {
    const pull = w.gh.dependabot.open(APP, {
      branch: 'npm_and_yarn/left-pad-1.3.1',
      title: 'chore(deps): bump left-pad from 1.3.0 to 1.3.1',
      files: { 'package.json': '{"dependencies":{"left-pad":"1.3.1"}}\n' },
    });
    const read = (await w.gh.as('mrogan')('GET', `/repos/${APP}/pulls/${pull.number}`)).body as {
      user: { login: string };
      head: { ref: string };
      labels: { name: string }[];
    };
    expect([read.user.login, read.head.ref, read.labels.map((l) => l.name)]).toEqual([
      'dependabot[bot]',
      'dependabot/npm_and_yarn/left-pad-1.3.1',
      ['dependencies'],
    ]);
    await w.gh.as('mrogan')('POST', `/repos/${APP}/issues/${pull.number}/comments`, { body: '@dependabot rebase' });
    expect(w.gh.dependabot.asked(APP).map((c) => [c.command, c.user.login])).toEqual([['rebase', 'mrogan']]);
    const before = pull.pull?.head.sha;
    // Main moves on, as a merge moves it; the rebase puts the same change on it.
    const app = w.gh.repo(APP);
    const moved = w.gh.commitChanges(
      app,
      main(APP),
      [{ path: 'NOTES.md', content: 'later\n' }],
      'later\n',
      w.gh.account('mrogan'),
    );
    w.gh.moveRef(app, 'refs/heads/main', moved, w.gh.account('mrogan'));
    const after = w.gh.dependabot.rebase(APP, pull.number);
    expect(
      events.some((e) => e.name === 'pull_request' && e.payload.action === 'synchronize' && e.payload.after === after),
    ).toBe(true);
    expect(after).not.toBe(before);
    expect(w.gh.repo(APP).git.commit(after)?.parents).toEqual([main(APP)]);
    w.gh.dependabot.close(APP, pull.number, 'Superseded.');
    expect(w.gh.dependabot.pulls(APP)).toEqual([]);
    expect(w.gh.repo(APP).git.resolve('refs/heads/dependabot/npm_and_yarn/left-pad-1.3.1')).toBeUndefined();
  });
});

describe('a deploy that merged before the run', { timeout: 30_000 }, () => {
  it("is the App's merged pull request from the deploy branch, with the review App's check at its head", async () => {
    const r = w.gh.repo(APP);
    const commit = w.gh.commitChanges(r, main(APP), [{ path: 'pin', content: 'x' }], 'pin\n', w.gh.account('mrogan'));
    r.git.updateRef('refs/heads/main', commit);
    w.gh.settle(APP);
    const number = w.gh.recordDeploy(APP, {
      commit,
      branch: 'deploy/local',
      title: 'chore(deploy): run 1234567 on the local cluster',
      label: 'deploy: local',
      review: (n) => `verdict of #${n}`,
    });
    const pulls = (await w.gh.as('mrogan')('GET', `/repos/${APP}/commits/${commit}/pulls`)).body as Record<
      string,
      unknown
    >[];
    expect(pulls).toHaveLength(1);
    expect(pulls[0]).toMatchObject({
      number,
      merge_commit_sha: commit,
      head: { ref: 'deploy/local', sha: commit },
      base: { ref: 'main' },
      user: { login: w.gh.apps.factory.bot.login },
      labels: [{ name: 'deploy: local' }],
    });
    expect(pulls[0]?.merged_at).toBeTruthy();
    const runs = (await w.gh.as('mrogan')('GET', `/repos/${APP}/commits/${commit}/check-runs`)).body as {
      check_runs: { name: string; output: { summary: string } }[];
    };
    const review = runs.check_runs.find((r) => r.name === 'review');
    expect(review).toMatchObject({ conclusion: 'success', app: { id: w.gh.apps.review.id } });
    expect(review?.output.summary).toBe(`verdict of #${number}`);
  });
});

/**
 * A small stand-in for the fake GitHub, for the stand-ins' own tests (build, checks, cluster, Dependabot): real bare
 * repositories in a folder of the test's, pushes to them said as `push` events, check runs and workflow runs recorded,
 * and as much of the REST API as `dependabot.ts` calls (pull requests and their comments). It checks no permission and
 * no ruleset: those are the fake GitHub's, which the simulation joins in their place.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { GitHubEvent, RunRecord } from '../../ports.ts';
import { git, gitEnv, refOf } from '../git.ts';
import type { Login } from '../needs.ts';

const LOGINS: Record<Login, string> = { martin: 'the-roganator', dependabot: 'dependabot[bot]' };

export interface Pull {
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  head: { ref: string; sha: string };
  base: { ref: string };
  user: { login: string };
  merged_at: string | null;
  closed_by?: string;
  created_at: string;
}

export interface Check {
  repo: string;
  sha: string;
  name: string;
  app: string;
  status: string;
  conclusion?: string;
}

export class FakeGitHub {
  readonly root = mkdtempSync(join(tmpdir(), 'sim-fake-github-'));
  readonly events: GitHubEvent[] = [];
  readonly checks: Check[] = [];
  readonly runs: (RunRecord & { repo: string; name: string; event: string; headSha: string; conclusion?: string })[] =
    [];
  readonly pulls = new Map<string, Pull[]>();
  readonly comments: { repo: string; issue: number; body: string; login: string }[] = [];
  readonly #listeners = new Set<(event: GitHubEvent) => void>();
  #number = 0;
  #run = 0;

  /** Removes the repositories. */
  dispose(): void {
    rmSync(this.root, { recursive: true, force: true });
  }

  gitDir(repo: string): string {
    return join(this.root, 'git', `${repo}.git`);
  }

  onEvent(listener: (event: GitHubEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  emit(event: GitHubEvent): void {
    this.events.push(event);
    for (const listener of [...this.#listeners]) listener(event);
  }

  token(login: Login): string {
    return `token-${login}`;
  }

  /** A repository whose `main` is one commit of these files. */
  init(repo: string, files: Record<string, string>, subject = 'the baseline'): string {
    const gitDir = this.gitDir(repo);
    mkdirSync(dirname(gitDir), { recursive: true });
    execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', gitDir], { env: gitEnv() });
    return this.#commit(repo, undefined, files, subject, 'main');
  }

  /** A commit of these files on a branch (main by default), pushed as Martin and said as a push. */
  async commit(repo: string, files: Record<string, string | null>, subject: string, branch = 'main'): Promise<string> {
    const before = refOf(this.gitDir(repo), `refs/heads/${branch}`);
    const after = this.#commit(repo, before, files, subject, branch);
    this.#pushed(repo, `refs/heads/${branch}`, before, after, 'martin');
    return after;
  }

  #commit(
    repo: string,
    parent: string | undefined,
    files: Record<string, string | null>,
    subject: string,
    branch: string,
  ) {
    const dir = mkdtempSync(join(tmpdir(), 'sim-fake-clone-'));
    try {
      execFileSync('git', ['clone', '--quiet', this.gitDir(repo), dir], { env: gitEnv(), stdio: 'pipe' });
      if (parent) git({ dir }, ['checkout', '--quiet', '--detach', parent]);
      for (const [path, text] of Object.entries(files)) {
        if (text === null) rmSync(join(dir, path), { force: true });
        else {
          mkdirSync(dirname(join(dir, path)), { recursive: true });
          writeFileSync(join(dir, path), text);
        }
      }
      git({ dir }, ['add', '-A']);
      git({ dir }, ['commit', '--quiet', '--allow-empty', '-m', subject]);
      git({ dir }, ['push', '--quiet', '--force', this.gitDir(repo), `HEAD:refs/heads/${branch}`]);
      return git({ dir }, ['rev-parse', 'HEAD']).trim();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** As `git push` through GitHub: the ref moved, a push said, and a pull request on the branch synchronized. */
  async push(login: Login, repo: string, clone: string, refspec: string): Promise<void> {
    const ref = refspec.replace(/^\+/, '').split(':')[1] ?? '';
    const before = refOf(this.gitDir(repo), ref);
    git({ dir: clone }, ['push', '--quiet', this.gitDir(repo), refspec]);
    const after = refOf(this.gitDir(repo), ref);
    this.#pushed(repo, ref, before, after, login);
  }

  #pushed(repo: string, ref: string, before: string | undefined, after: string | undefined, login: Login) {
    this.emit({
      name: 'push',
      repo,
      payload: { ref, before: before ?? '0'.repeat(40), after, pusher: { name: LOGINS[login] } },
    });
    const branch = ref.replace(/^refs\/heads\//, '');
    for (const pull of this.pulls.get(repo) ?? []) {
      if (pull.state !== 'open' || pull.head.ref !== branch || !after) continue;
      pull.head.sha = after;
      this.emit({
        name: 'pull_request',
        repo,
        payload: { action: 'synchronize', number: pull.number, pull_request: pull },
      });
    }
  }

  /** A comment on a pull request, said as `issue_comment`. */
  comment(repo: string, issue: number, body: string, login: Login = 'martin'): void {
    this.comments.push({ repo, issue, body, login: LOGINS[login] });
    this.emit({
      name: 'issue_comment',
      repo,
      payload: {
        action: 'created',
        issue: { number: issue, pull_request: {} },
        comment: { body, user: { login: LOGINS[login] } },
      },
    });
  }

  /** Closes a pull request as someone other than its author. */
  close(repo: string, number: number, login: Login = 'martin'): void {
    const pull = this.pulls.get(repo)?.find((p) => p.number === number);
    if (!pull) throw new Error(`no pull request #${number}`);
    pull.state = 'closed';
    pull.closed_by = LOGINS[login];
  }

  setCheck(repo: string, sha: string, check: Omit<Check, 'repo' | 'sha'>): void {
    this.checks.push({ repo, sha, ...check });
  }

  createRun(
    repo: string,
    run: {
      workflowPath: string;
      name: string;
      event: GitHubEvent['name'];
      headSha: string;
      headBranch: string;
      actor: string;
    },
  ): RunRecord {
    const record = {
      id: ++this.#run,
      runNumber: this.#run,
      attempt: 1,
      repo,
      name: run.name,
      event: run.event,
      headSha: run.headSha,
    };
    this.runs.push(record);
    return record;
  }

  startRun(_runId: number): void {}

  completeRun(runId: number, conclusion: 'success' | 'failure' | 'cancelled'): void {
    const run = this.runs.find((r) => r.id === runId);
    if (!run) throw new Error(`no run ${runId}`);
    run.conclusion = conclusion;
    this.emit({
      name: 'workflow_run',
      repo: run.repo,
      payload: { action: 'completed', workflow_run: { id: run.id, name: run.name, conclusion, head_sha: run.headSha } },
    });
  }

  /** The REST API, as far as `dependabot.ts` calls it. */
  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.host !== 'api.github.com') return new Response('not here', { status: 599 });
    const login = /^Bearer token-(\w+)$/.exec(request.headers.get('authorization') ?? '')?.[1] as Login | undefined;
    if (!login) return Response.json({ message: 'Bad credentials' }, { status: 401 });
    const [, owner, name, ...rest] = url.pathname.split('/').slice(1);
    const repo = `${owner}/${name}`;
    const path = rest.join('/');
    const body = request.method === 'GET' ? {} : ((await request.json()) as Record<string, unknown>);
    const pulls = this.pulls.get(repo) ?? [];
    this.pulls.set(repo, pulls);
    if (request.method === 'GET' && path === 'pulls') {
      const state = url.searchParams.get('state') ?? 'open';
      return Response.json(pulls.filter((p) => state === 'all' || p.state === state));
    }
    if (request.method === 'POST' && path === 'pulls') {
      const head = String(body.head);
      const sha = refOf(this.gitDir(repo), `refs/heads/${head}`);
      if (!sha) return Response.json({ message: 'Validation Failed' }, { status: 422 });
      const pull: Pull = {
        number: ++this.#number,
        title: String(body.title),
        body: String(body.body ?? ''),
        state: 'open',
        head: { ref: head, sha },
        base: { ref: String(body.base) },
        user: { login: LOGINS[login] },
        merged_at: null,
        created_at: new Date().toISOString(),
      };
      pulls.push(pull);
      this.emit({ name: 'pull_request', repo, payload: { action: 'opened', number: pull.number, pull_request: pull } });
      return Response.json(pull, { status: 201 });
    }
    const one = /^pulls\/(\d+)$/.exec(path);
    if (one) {
      const pull = pulls.find((p) => p.number === Number(one[1]));
      if (!pull) return Response.json({ message: 'Not Found' }, { status: 404 });
      if (request.method === 'PATCH' && body.state === 'closed') {
        pull.state = 'closed';
        pull.closed_by = LOGINS[login];
      }
      return Response.json(pull);
    }
    const comments = /^issues\/(\d+)\/comments$/.exec(path);
    if (request.method === 'POST' && comments) {
      this.comments.push({ repo, issue: Number(comments[1]), body: String(body.body), login: LOGINS[login] });
      return Response.json({ id: this.comments.length }, { status: 201 });
    }
    return Response.json({ message: `the fake has no ${request.method} ${path}` }, { status: 404 });
  };
}

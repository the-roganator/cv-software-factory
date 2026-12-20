/**
 * Dependabot, as an actor a scenario drives: it opens a pull request from a `dependabot/…` branch of its own with a
 * commit of the files it changes on `main`, brings one up to date with `main` (as `@dependabot rebase` asks), makes
 * one again (`@dependabot recreate`), and closes one, with its own words, deleting its branch. Its commits are signed,
 * as GitHub signs Dependabot's, and it pushes as the App the `branches` ruleset lets through.
 *
 * What is said to it is a comment that begins `@dependabot`; `asked()` lists them, so a scenario answers as Dependabot
 * would, and a test sees whether the factory asked.
 */
import type { FakeGitHub } from './github.ts';
import { Refusal } from './http.ts';
import type { Comment, Issue, Repository } from './state.ts';
import { DEPENDABOT_BOT } from './tokens.ts';

/** A file Dependabot changes: its new text, or null to take it out. */
export type Files = Record<string, string | null>;

export class Dependabot {
  readonly #gh: FakeGitHub;
  /** The files each of its pull requests changes, by repository and number, so it can make them again. */
  readonly #files = new Map<string, Files>();

  constructor(gh: FakeGitHub) {
    this.#gh = gh;
  }

  /** The files each of its pull requests changes, as plain data. */
  snapshot(): [string, Files][] {
    return [...this.#files];
  }

  /** Puts back what `snapshot` gave. */
  restore(state: [string, Files][]): void {
    for (const [key, files] of state) this.#files.set(key, files);
  }

  #commit(repo: Repository, base: string, files: Files, message: string): string {
    const sha = this.#gh.commitChanges(
      repo,
      base,
      Object.entries(files).map(([path, text]) => ({ path, content: text })),
      message,
      DEPENDABOT_BOT,
    );
    return sha;
  }

  #token(): string {
    return this.#gh.tokenFor(DEPENDABOT_BOT.login);
  }

  /** Opens a pull request from `dependabot/<branch>` into `main`, with one commit of the files on `main`'s head. */
  open(
    repoName: string,
    pull: { branch: string; title: string; body?: string; files: Files; labels?: string[] },
  ): Issue {
    const gh = this.#gh;
    const repo = gh.repo(repoName);
    const branch = pull.branch.startsWith('dependabot/') ? pull.branch : `dependabot/${pull.branch}`;
    const main = repo.git.resolve(`refs/heads/${repo.defaultBranch}`) as string;
    const sha = this.#commit(repo, main, pull.files, `${pull.title}\n\n${pull.body ?? ''}\n`);
    const caller = gh.tokens.callerOf(`token ${this.#token()}`);
    gh.writeRef(repo, `refs/heads/${branch}`, sha, caller, { expected: '0'.repeat(40), via: 'push' });
    const issue = gh.pulls.openPull(
      repo,
      { head: branch, base: repo.defaultBranch, title: pull.title, body: pull.body ?? '' },
      DEPENDABOT_BOT,
    );
    gh.pulls.addLabels(repo, issue, pull.labels ?? ['dependencies'], DEPENDABOT_BOT);
    this.#files.set(`${repo.fullName}#${issue.number}`, pull.files);
    return issue;
  }

  /**
   * Brings a pull request up to date: its commit made again on `main`'s head, with the same files, or new ones, and its
   * branch forced to it, as Dependabot's rebase does.
   */
  rebase(repoName: string, number: number, files?: Files): string {
    const gh = this.#gh;
    const repo = gh.repo(repoName);
    const issue = this.#own(repo, number);
    const p = issue.pull;
    if (!p) throw new Refusal(404, 'Not Found');
    const key = `${repo.fullName}#${number}`;
    const changes = files ?? this.#files.get(key) ?? {};
    this.#files.set(key, changes);
    const main = repo.git.resolve(`refs/heads/${repo.defaultBranch}`) as string;
    const sha = this.#commit(repo, main, changes, `${issue.title}\n\n${issue.body ?? ''}\n`);
    const caller = gh.tokens.callerOf(`token ${this.#token()}`);
    gh.writeRef(repo, `refs/heads/${p.head.ref}`, sha, caller, { force: true, via: 'push' });
    return sha;
  }

  /** Closes a pull request of its own with a comment, and deletes its branch, as Dependabot does when it is superseded. */
  close(repoName: string, number: number, comment?: string): void {
    const gh = this.#gh;
    const repo = gh.repo(repoName);
    const issue = this.#own(repo, number);
    if (comment) gh.pulls.comment(repo, issue, comment, DEPENDABOT_BOT);
    gh.pulls.close(repo, issue, DEPENDABOT_BOT);
    const branch = issue.pull?.head.ref;
    if (branch && repo.git.resolve(`refs/heads/${branch}`)) {
      gh.writeRef(repo, `refs/heads/${branch}`, null, gh.tokens.callerOf(`token ${this.#token()}`), { via: 'push' });
    }
  }

  /** Reopens a pull request of its own that someone closed, as `@dependabot reopen` asks. */
  reopen(repoName: string, number: number): void {
    const repo = this.#gh.repo(repoName);
    this.#gh.pulls.reopen(repo, this.#own(repo, number), DEPENDABOT_BOT);
  }

  /** Its open pull requests in a repository. */
  pulls(repoName: string): Issue[] {
    const repo = this.#gh.repo(repoName);
    return [...repo.issues.values()].filter(
      (i) => i.pull && i.user.login === DEPENDABOT_BOT.login && i.state === 'open',
    );
  }

  /** What was said to it, `@dependabot …`, on its pull requests in a repository, oldest first. */
  asked(repoName: string): (Comment & { command: string })[] {
    const repo = this.#gh.repo(repoName);
    return repo.comments
      .filter((c) => {
        const issue = repo.issues.get(c.issue);
        return issue?.user.login === DEPENDABOT_BOT.login && /^@dependabot\s+\S/.test(c.body.trim());
      })
      .map((c) => ({ ...c, command: (/^@dependabot\s+([\w-]+)/.exec(c.body.trim())?.[1] ?? '').toLowerCase() }));
  }

  #own(repo: Repository, number: number): Issue {
    const issue = this.#gh.pulls.pull(repo, number);
    if (issue.user.login !== DEPENDABOT_BOT.login) throw new Refusal(403, `#${number} is not Dependabot's`);
    return issue;
  }
}

/**
 * Dependabot, as the tests meet it: an actor that keeps a repository's pull requests of its own, through the fake
 * GitHub as its own login, as the real one does through GitHub. Each pull request is a spec a scenario gives (its
 * branch, its title, and the edit it makes of `main`'s files), as a baseline keeps them; on each look Dependabot opens
 * one that `main` still needs, brings an open one up to `main` where the edit now differs, and closes its own, with its
 * own words, once `main` has every version it moves. It does not open again a pull request someone else closed, as the
 * real one skips a version a person closed.
 *
 * One kept as it is (`base`, the harness's `DEPENDABOT_AS_IS_FACTORY`) stands on a commit from before `main`: it is
 * opened once, its edit made of that commit's files, and Dependabot then does nothing more with it, as the real one
 * answers nothing asked of a pull request on a base it no longer knows.
 *
 * It looks on its schedule (`LOOK_MS`), when a push to `main` changes `.github/dependabot.yml` (how the harness summons
 * it, `copies.sh summon-dependabot`), and when `summon()` asks; and it answers `@dependabot recreate` and
 * `@dependabot rebase` on an open pull request of its own by making the branch again on `main`, a minute later.
 *
 * Its pushes go through the fake GitHub as a `git push` of Dependabot's, so its rulesets and its events are GitHub's;
 * its reads of `main` are of the bare repository.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { GitHubEvent } from '../ports.ts';
import { changed, files, git, gitEnv, refOf, show } from './git.ts';
import type { EventLoop, Scheduled } from './loop.ts';
import type { Login } from './needs.ts';

/** Dependabot's login. */
export const DEPENDABOT = 'dependabot[bot]';
/** How often it looks on its own: daily, as the copies' `dependabot.yml` asks at the most. */
export const LOOK_MS = 24 * 3_600_000;
/** How soon it answers a comment, or a summons. */
const ANSWER_MS = 60_000;

/** A repository's files at `main`, as an edit reads them. */
export interface Tree {
  read(path: string): string | undefined;
  /** Every file under a folder. */
  list(folder: string): string[];
}

/** One pull request Dependabot keeps. */
export interface DependabotPull {
  repo: string;
  /** `dependabot/<ecosystem>/<folder>/<what>`. */
  branch: string;
  title: string;
  body?: string;
  /** What it moves, in its words when it closes: `postgres`; "these dependencies" when absent. */
  name?: string;
  /**
   * `main`'s files as the pull request has them, those it changes; a file whose text is the same is no change. For one
   * kept as it is, its base's files.
   */
  edit(tree: Tree): Record<string, string>;
  /**
   * The commit a pull request kept as it is stands on, asked of the bare repository once, as it is first opened: one
   * from before `main`, never brought up to it, never closed by Dependabot, and answering nothing asked of it.
   */
  base?: (gitDir: string) => string;
}

/** What Dependabot asks of the fake GitHub: its API, its login's token, a push as it, and the bare repositories. */
export interface DependabotGitHub {
  fetch: typeof fetch;
  token(login: Login): string;
  gitDir(repo: string): string;
  push(login: Login, repo: string, clone: string, refspec: string): Promise<void>;
  onEvent(listener: (event: GitHubEvent) => void): () => void;
}

export interface DependabotOptions {
  github: DependabotGitHub;
  loop: EventLoop;
  lookMs?: number;
}

const API = 'https://api.github.com';

interface ListedPull {
  number: number;
  state: string;
  title: string;
  head: { ref: string; sha: string };
  user: { login: string } | null;
  merged_at: string | null;
}

export class Dependabot {
  readonly #options: DependabotOptions;
  readonly #specs: DependabotPull[] = [];
  /** What it did, in order, for a scenario's account. */
  readonly did: { at: number; repo: string; branch: string; what: 'opened' | 'updated' | 'closed' | 'left' }[] = [];
  #schedule: Scheduled | undefined;
  /** The pull requests it closed itself, by `<repo>#<number>`: any other closed unmerged was a person's. */
  readonly #closedByMe = new Set<string>();

  constructor(options: DependabotOptions) {
    this.#options = options;
  }

  /** The pull requests it keeps, as a baseline keeps them. */
  keep(...specs: DependabotPull[]): void {
    this.#specs.push(...specs);
  }

  /** Looks on its schedule, and listens for a summons or a comment; returns what stops it. */
  start(): () => void {
    const { loop, github } = this.#options;
    this.#schedule = loop.every(this.#options.lookMs ?? LOOK_MS, 'Dependabot looks', () => this.look());
    const stop = github.onEvent((event) => this.#onEvent(event));
    return () => {
      this.#schedule?.cancel();
      stop();
    };
  }

  /** Asks it to look now, as a push of `.github/dependabot.yml` does. */
  summon(repo?: string): void {
    this.#options.loop.after(ANSWER_MS, `Dependabot summoned${repo ? ` on ${repo}` : ''}`, () => this.look(repo));
  }

  /** One look at each pull request it keeps (in one repository, or every one). */
  async look(repo?: string): Promise<void> {
    for (const spec of this.#specs.filter((s) => !repo || s.repo === repo)) await this.#lookAt(spec);
  }

  #onEvent(event: GitHubEvent): void {
    const p = event.payload as {
      ref?: string;
      before?: string;
      after?: string;
      action?: string;
      issue?: { number?: number };
      comment?: { body?: string };
    };
    if (event.name === 'push' && p.ref === 'refs/heads/main' && p.before && p.after && !/^0+$/.test(p.before)) {
      const gitDir = this.#options.github.gitDir(event.repo);
      try {
        if (changed(gitDir, p.before, p.after).includes('.github/dependabot.yml')) this.summon(event.repo);
      } catch {}
    }
    if (event.name === 'issue_comment' && p.action === 'created') {
      const asked = /^@dependabot (recreate|rebase)\b/m.exec(p.comment?.body ?? '')?.[1];
      const number = p.issue?.number;
      if (!asked || !number) return;
      this.#options.loop.after(ANSWER_MS, `Dependabot answers ${asked} on ${event.repo}#${number}`, () =>
        this.#answer(event.repo, number),
      );
    }
  }

  async #answer(repo: string, number: number): Promise<void> {
    const pull = (await this.#pulls(repo)).find((p) => p.number === number);
    if (pull?.state !== 'open' || pull.user?.login !== DEPENDABOT) return;
    const spec = this.#specs.find((s) => s.repo === repo && s.branch === pull.head.ref);
    if (!spec || spec.base) return;
    const main = this.#main(repo);
    const wanted = this.#wanted(spec, main);
    if (!Object.keys(wanted).length) return this.#close(spec, pull);
    await this.#write(spec, main, wanted);
    this.#did(spec, 'updated');
  }

  async #lookAt(spec: DependabotPull): Promise<void> {
    const mine = (await this.#pulls(spec.repo))
      .filter((p) => p.head.ref === spec.branch && p.user?.login === DEPENDABOT)
      .sort((a, b) => b.number - a.number);
    if (spec.base) {
      // Opened once, and then left as it is, whatever becomes of it.
      if (mine.length) return;
      const base = spec.base(this.#options.github.gitDir(spec.repo));
      const wanted = this.#wanted(spec, base);
      if (!Object.keys(wanted).length) throw new Error(`Dependabot's ${spec.branch} changes nothing on ${base}.`);
      await this.#open(spec, base, wanted);
      return;
    }
    const main = this.#main(spec.repo);
    const wanted = this.#wanted(spec, main);
    const open = mine.find((p) => p.state === 'open');
    if (open) {
      if (!Object.keys(wanted).length) return this.#close(spec, open);
      // Brought up to `main` only where its files would now differ: a change elsewhere on `main` leaves it as it is.
      const gitDir = this.#options.github.gitDir(spec.repo);
      const stale = Object.entries(wanted).some(([path, text]) => show(gitDir, open.head.sha, path) !== text);
      if (stale) {
        await this.#write(spec, main, wanted);
        this.#did(spec, 'updated');
      }
      return;
    }
    if (!Object.keys(wanted).length) return;
    // One a person closed, unmerged, is a version Dependabot is told to skip.
    const closed = mine[0];
    if (closed && !closed.merged_at && !this.#closedByMe.has(`${spec.repo}#${closed.number}`)) {
      this.#did(spec, 'left');
      return;
    }
    await this.#open(spec, main, wanted);
  }

  /** Its branch written on `base`, and its pull request opened into `main`. */
  async #open(spec: DependabotPull, base: string, wanted: Record<string, string>): Promise<void> {
    await this.#write(spec, base, wanted);
    await this.#api('POST', `repos/${spec.repo}/pulls`, {
      title: spec.title,
      head: spec.branch,
      base: 'main',
      body:
        spec.body ??
        `Bumps ${spec.name ?? 'these dependencies'}.\n\n---\n\nDependabot will resolve any conflicts with this PR as long as you don't alter it yourself.`,
    });
    this.#did(spec, 'opened');
  }

  async #close(spec: DependabotPull, pull: ListedPull): Promise<void> {
    const what = spec.name ? `${spec.name} is` : 'these dependencies are';
    await this.#api('POST', `repos/${spec.repo}/issues/${pull.number}/comments`, {
      body: `Looks like ${what} up-to-date now, so this is no longer needed.`,
    });
    await this.#api('PATCH', `repos/${spec.repo}/pulls/${pull.number}`, { state: 'closed' });
    this.#closedByMe.add(`${spec.repo}#${pull.number}`);
    this.#did(spec, 'closed');
  }

  #main(repo: string): string {
    const main = refOf(this.#options.github.gitDir(repo), 'refs/heads/main');
    if (!main) throw new Error(`${repo} has no main`);
    return main;
  }

  /**
   * The files the spec's edit changes on `main` (or the commit given), with their new text: none when it has every
   * version the edit moves.
   */
  #wanted(spec: DependabotPull, main: string): Record<string, string> {
    const gitDir = this.#options.github.gitDir(spec.repo);
    const tree: Tree = { read: (path) => show(gitDir, main, path), list: (folder) => files(gitDir, main, folder) };
    return Object.fromEntries(Object.entries(spec.edit(tree)).filter(([path, text]) => tree.read(path) !== text));
  }

  /** Its branch made again: one commit on `main` (or the base given) with the edit, pushed over whatever it held. */
  async #write(spec: DependabotPull, main: string, wanted: Record<string, string>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'sim-dependabot-'));
    const env = gitEnv({ name: 'dependabot[bot]', email: '49699333+dependabot[bot]@users.noreply.github.com' });
    try {
      execFileSync(
        'git',
        ['clone', '--quiet', '--shared', '--no-checkout', this.#options.github.gitDir(spec.repo), dir],
        {
          stdio: 'pipe',
          env,
        },
      );
      git({ dir }, ['checkout', '--quiet', '--detach', main], env);
      for (const [path, text] of Object.entries(wanted)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
      }
      git({ dir }, ['add', '-A'], env);
      git(
        { dir },
        ['commit', '--quiet', '-m', spec.title, '-m', spec.body ?? `Bumps ${spec.name ?? 'these dependencies'}.`],
        env,
      );
      await this.#options.github.push('dependabot', spec.repo, dir, `+HEAD:refs/heads/${spec.branch}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async #pulls(repo: string): Promise<ListedPull[]> {
    return (await this.#api('GET', `repos/${repo}/pulls?state=all&per_page=100`)) as ListedPull[];
  }

  async #api(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await this.#options.github.fetch(`${API}/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.#options.github.token('dependabot')}`,
        accept: 'application/vnd.github+json',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error(`Dependabot's ${method} ${path}: ${response.status} ${await response.text()}`);
    return response.json();
  }

  #did(spec: DependabotPull, what: Dependabot['did'][number]['what']): void {
    this.did.push({ at: this.#options.loop.clock.now(), repo: spec.repo, branch: spec.branch, what });
  }
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * An edit that moves an image in files: every reference to `image` (its repository, with a tag, a digest or both)
 * becomes `to`, as Dependabot's Docker update writes a `FROM` or an `image:` line. The bare name is no reference: a
 * file names its container or its service `postgres` too.
 */
export function imageEdit(paths: string[], image: string, to: string): DependabotPull['edit'] {
  const reference = new RegExp(
    `(?<![\\w./-])${escaped(image)}(?::[\\w.-]+(?:@sha256:[0-9a-f]{64})?|@sha256:[0-9a-f]{64})(?![\\w.-])`,
    'g',
  );
  return (tree) =>
    Object.fromEntries(
      paths.flatMap((path) => {
        const text = tree.read(path);
        return text === undefined ? [] : [[path, text.replace(reference, to)]];
      }),
    );
}

/**
 * An edit that moves a caller's pins of another repository's workflows (`uses: <repo>/.github/workflows/<x>.yml@<sha>`)
 * to one commit, in every workflow file, as Dependabot's group for the factory's workflows does (test 20). `commit` is
 * asked at each look: the called repository's `main`, as it is then.
 */
export function workflowPinsEdit(called: string, commit: () => string): DependabotPull['edit'] {
  const pin = new RegExp(`(uses:\\s*${escaped(called)}/\\.github/workflows/[\\w.-]+\\.ya?ml@)[0-9a-f]{40}`, 'g');
  return (tree) => {
    const to = commit();
    return Object.fromEntries(
      tree
        .list('.github/workflows')
        .filter((path) => /\.ya?ml$/.test(path))
        .flatMap((path) => {
          const text = tree.read(path) ?? '';
          const moved = text.replace(pin, `$1${to}`);
          return moved === text ? [] : [[path, moved]];
        }),
    );
  };
}

/**
 * An edit that makes a unified diff of `main`'s files (`diff --git a/<path> b/<path>`, as `git diff` writes one), as
 * `git apply` makes it: a change another tool worked out, such as the harness's forge's, made as Dependabot's. A diff
 * that does not apply to `main` as it now stands throws, with git's words.
 */
export function patchEdit(diff: string): DependabotPull['edit'] {
  const paths = [...diff.matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1] as string);
  return (tree) => {
    const dir = mkdtempSync(join(tmpdir(), 'sim-dependabot-patch-'));
    try {
      for (const path of paths) {
        const text = tree.read(path);
        if (text === undefined) throw new Error(`The diff changes ${path}, which main does not have.`);
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
      }
      try {
        execFileSync('git', ['apply', '--whitespace=nowarn', '-'], {
          cwd: dir,
          input: diff,
          stdio: 'pipe',
          env: gitEnv(),
        });
      } catch (error) {
        throw new Error(
          `The diff does not apply to main: ${String((error as { stderr?: unknown }).stderr ?? error).trim()}`,
        );
      }
      return Object.fromEntries(paths.map((path) => [path, readFileSync(join(dir, path), 'utf8')]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

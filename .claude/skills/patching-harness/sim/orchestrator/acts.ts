/**
 * The acts a scenario takes, each as the harness takes it on the real thing: Martin's controls in the store (the level
 * as `level.sh` writes it, the stop and start as `make stop-the-line` and `make start-the-line` append them), his review
 * through the API as his login (`gh pr review`), and a commit on a copy's `main` as `copies.sh` makes one, its branch
 * rulesets off for the one push and on again after (`revert-move`, `move-on-main`). Nothing here reaches past the
 * simulation: the store is the run's own database, and GitHub the fake, through the in-process router.
 *
 * Product modules are imported when an act is taken, never as this module loads: the simulation names the copies'
 * repositories before the first product module is loaded (`product.ts`).
 */
// biome-ignore-all lint/suspicious/noExplicitAny: it reads GitHub's JSON as the fake gives it, untyped
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Sql } from './deps.ts';
import type { Login } from './needs.ts';

export type Level = 'supervised' | 'guarded' | 'lights-out';

/** What the acts ask of the fake GitHub: its API by the in-process router, a login's token, and a push as a login. */
export interface ActsGitHub {
  fetch: typeof fetch;
  token(login: Login): string;
  /** The bare repository on disk, which a clone is made from. */
  gitDir(repo: string): string;
  /**
   * Pushes `refspec` from a clone, as `git push https://github.com/<repo> <refspec>` does with the login's
   * credentials: through the repository's rulesets, and said as a `push` event.
   */
  push(login: Login, repo: string, clone: string, refspec: string): Promise<void>;
}

const API = 'https://api.github.com';
const STORE = '../../../../../packages/store/src/index.ts';
const EVENTS = '../../../../../packages/events/src/index.ts';
const ADMIN_LINE = '../../../../../apps/factory/src/admin/line.ts';
const ADMIN_STORE = '../../../../../apps/factory/src/admin/store.ts';
const POLICY_LINE = '../../../../../policy/line.ts';

/** What every scratch commit's body says, as copies.sh's do. */
const SCRATCH = 'Scratch copy for the patching tests: not the real repository.';

export class Acts {
  readonly #github: ActsGitHub;
  /** The store as Martin's operator role, which his command line appends as. */
  readonly #operator: Sql | undefined;

  constructor(github: ActsGitHub, operator?: Sql) {
    this.#github = github;
    this.#operator = operator;
  }

  #store(): Sql {
    if (!this.#operator) throw new Error('This act needs the store, and the simulation runs none.');
    return this.#operator;
  }

  /** A request of the fake GitHub's API as a login; its JSON, or a failure that names the request. */
  async api(login: Login, method: string, path: string, body?: unknown): Promise<any> {
    const response = await this.#github.fetch(`${API}/${path.replace(/^\//, '')}`, {
      method,
      headers: {
        authorization: `Bearer ${this.#github.token(login)}`,
        accept: 'application/vnd.github+json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path} as ${login}: ${response.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : undefined;
  }

  /** The level, as `level.sh` sets it: Martin's change of the controls, every other control kept. */
  async setLevel(level: Level): Promise<void> {
    await this.#change({ autonomy: level });
  }

  /** New work on or off, as `make new-work`. */
  async newWork(on: boolean): Promise<void> {
    await this.#change({ newWork: on });
  }

  /** A work item added to what the line takes, as `make take-the-line ONLY=<work item>`. */
  async take(workItem: string): Promise<void> {
    await this.#change({ take: { kind: 'just-one', add: workItem } });
  }

  /**
   * The line parked: Just one, with no work item chosen, so a line started takes nothing it is not given. It is what
   * the harness's park leaves (`make take-the-line ONLY=<spare>`, then the spare closed), which a store with no ticket
   * to spare reaches by Martin's change written as it is: no request of the console's names an empty Just one.
   */
  async park(): Promise<void> {
    const sql = this.#store();
    const { changedEvent } = await import(ADMIN_LINE);
    const { appendMartins } = await import(ADMIN_STORE);
    const { latestControls, lockAppends } = await import(STORE);
    const { controlsInForce } = await import(POLICY_LINE);
    await sql.begin(async (tx: any) => {
      await lockAppends(tx);
      const { outside: _, ...before } = controlsInForce(await latestControls(tx));
      const after = { kind: 'just-one', workItems: [] };
      if (JSON.stringify(before.take) === JSON.stringify(after)) return;
      const change = { control: 'take', before: before.take, after };
      await appendMartins(sql, tx, [changedEvent({ ...before, take: after }, change)]);
    });
  }

  async #change(asked: Record<string, unknown>): Promise<void> {
    const sql = this.#store();
    const { changedEvent, decideChange } = await import(ADMIN_LINE);
    const { appendMartins } = await import(ADMIN_STORE);
    await sql.begin(async (tx: any) => {
      const decided = await decideChange(tx, asked);
      if (decided.change) await appendMartins(sql, tx, [changedEvent(decided.controls, decided.change)]);
    });
  }

  /** The line stopped, as `make stop-the-line` appends it; nothing to stop on a line never started. */
  async stopLine(reason = 'Stopped for a patching test'): Promise<void> {
    const sql = this.#store();
    const { EventWriter, DiskArtifacts, lineState, lockAppends } = await import(STORE);
    const writer = new EventWriter(sql, { kind: 'real', artifacts: new DiskArtifacts('/nonexistent') });
    const event = await this.#lineEvent('line.stopped', `The line stopped: ${reason}`, { reason });
    await sql.begin(async (tx: any) => {
      await lockAppends(tx);
      if ((await lineState(tx)) === 'not-started') return;
      await writer.appendWithin(tx, event);
    });
  }

  /** The line started, as `make start-the-line` appends it. */
  async startLine(reason?: string): Promise<void> {
    const sql = this.#store();
    const { EventWriter, DiskArtifacts } = await import(STORE);
    const writer = new EventWriter(sql, { kind: 'real', artifacts: new DiskArtifacts('/nonexistent') });
    await writer.append(await this.#lineEvent('line.started', 'The line started', reason ? { reason } : {}));
  }

  /** The line running with new work off, as `stop.sh running` leaves it for a run the worker queues in. */
  async lineRunning(): Promise<void> {
    await this.newWork(false);
    const { lineState } = await import(STORE);
    if ((await lineState(this.#store())) !== 'running') await this.startLine();
  }

  async #lineEvent(type: 'line.started' | 'line.stopped', summary: string, payload: object) {
    const { VERSIONS } = await import(EVENTS);
    return {
      id: crypto.randomUUID(),
      ts: new Date().toISOString(),
      work_item: null,
      type,
      version: VERSIONS[type],
      actor: 'martin',
      summary,
      payload,
      artifacts: [],
    };
  }

  /** Martin's review of a pull request, as `gh pr review`: changes asked for (test 25), an approval, or a comment. */
  async review(
    repo: string,
    number: number,
    event: 'REQUEST_CHANGES' | 'APPROVE' | 'COMMENT',
    body = 'Asked for a patching test.',
  ): Promise<void> {
    await this.api('martin', 'POST', `repos/${repo}/pulls/${number}/reviews`, { event, body });
  }

  /**
   * A workflow run on a branch, as Martin's `gh workflow run` (the harness's dispatch of `vulnerabilities.yml` on a
   * copy's `main`): the fake GitHub says it as `workflow_dispatch`, and the runner starts it.
   */
  async dispatch(repo: string, workflow: string, ref = 'main', inputs: Record<string, string> = {}): Promise<void> {
    await this.api('martin', 'POST', `repos/${repo}/actions/workflows/${workflow}/dispatches`, { ref, inputs });
  }

  /**
   * A repository variable set as Martin, as `gh variable set` does: made, or changed where it is already set. The
   * harness's `confirm.sh` sets W1's and W2's this way before their run (`harness.ts variables`).
   */
  async setVariable(repo: string, name: string, value: string): Promise<void> {
    const listed = (await this.api('martin', 'GET', `repos/${repo}/actions/variables?per_page=100`)) as {
      variables: { name: string }[];
    };
    if (listed.variables.some((v) => v.name === name))
      await this.api('martin', 'PATCH', `repos/${repo}/actions/variables/${name}`, { name, value });
    else await this.api('martin', 'POST', `repos/${repo}/actions/variables`, { name, value });
  }

  /** A repository variable deleted as Martin, as `gh variable delete`, and as `confirm.sh` clears W1's after its run. */
  async deleteVariable(repo: string, name: string): Promise<void> {
    await this.api('martin', 'DELETE', `repos/${repo}/actions/variables/${name}`);
  }

  /** A comment on a pull request or an issue, as a login: `@dependabot recreate`, as the harness's reset asks. */
  async comment(login: Login, repo: string, number: number, body: string): Promise<void> {
    await this.api(login, 'POST', `repos/${repo}/issues/${number}/comments`, { body });
  }

  /**
   * A merged move's pins put back on `main`, as Martin reverting its merge (tests 27 and 34, `copies.sh revert-move`):
   * `git revert` of the merge's one commit, `[skip ci]` in the subject. The new `main`.
   */
  async revertOnMain(repo: string, merge: string): Promise<string> {
    return this.#onMain(repo, `chore(scratch): put back what ${merge.slice(0, 7)} moved [skip ci]`, (clone) => {
      git(clone, 'merge-base', '--is-ancestor', merge, 'HEAD');
      try {
        git(clone, 'revert', '--no-commit', merge);
      } catch (error) {
        throw new Error(`revert-move: ${merge} does not revert cleanly on main: ${String(error)}`);
      }
      return `This reverts commit ${merge}.`;
    });
  }

  /**
   * An image's move put on `main` before the line takes its ticket (W3b, `copies.sh move-on-main`): the pin's tag, and
   * its digest if it has one, written to `to` (`tag@sha256:…`) in the file that pins it. The new `main`.
   */
  async moveOnMain(repo: string, file: string, image: string, from: string, to: string): Promise<string> {
    if (!/^[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/.test(to))
      throw new Error(`move-on-main: ${to} is not a tag and a digest`);
    return this.#onMain(repo, `chore(scratch): move ${image} to ${to.split('@')[0]}`, (clone) => {
      const path = join(clone, file);
      const was = readFileSync(path, 'utf8');
      const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const now = was.replace(
        new RegExp(`${escaped(image)}:${escaped(from)}(@sha256:[0-9a-f]{64})?(?!\\S)`, 'g'),
        `${image}:${to}`,
      );
      writeFileSync(path, now);
      return undefined;
    });
  }

  /** Any change to `main`'s files as one commit of Martin's, rulesets off for the push: `edit` writes the clone. */
  async commitOnMain(repo: string, subject: string, edit: (clone: string) => void): Promise<string> {
    return this.#onMain(repo, subject, (clone) => {
      edit(clone);
      return undefined;
    });
  }

  async #onMain(repo: string, subject: string, edit: (clone: string) => string | undefined): Promise<string> {
    const clone = mkdtempSync(join(tmpdir(), 'sim-act-'));
    try {
      execFileSync('git', ['clone', '-q', '--branch', 'main', this.#github.gitDir(repo), clone], {
        stdio: 'pipe',
        env: gitEnv(),
      });
      const said = edit(clone);
      git(clone, 'add', '-A');
      if (!git(clone, 'status', '--porcelain').trim())
        throw new Error(`${subject}: nothing on ${repo}'s main to change`);
      git(clone, 'commit', '-q', '-m', subject, ...(said ? ['-m', said] : []), '-m', SCRATCH);
      await this.#withRulesetsOff(repo, () => this.#github.push('martin', repo, clone, 'HEAD:refs/heads/main'));
      return git(clone, 'rev-parse', 'HEAD').trim();
    } finally {
      rmSync(clone, { recursive: true, force: true });
    }
  }

  /** The repository's branch rulesets off for `push` alone, and on again whatever it came to (`rulesets.sh`). */
  async #withRulesetsOff(repo: string, push: () => Promise<void>): Promise<void> {
    const ids = ((await this.api('martin', 'GET', `repos/${repo}/rulesets`)) as any[])
      .filter((r) => r.target === 'branch')
      .map((r) => r.id as number);
    for (const id of ids) await this.api('martin', 'PUT', `repos/${repo}/rulesets/${id}`, { enforcement: 'disabled' });
    try {
      await push();
    } finally {
      for (const id of ids) await this.api('martin', 'PUT', `repos/${repo}/rulesets/${id}`, { enforcement: 'active' });
    }
  }
}

/** Git with no config of the Mac's: Martin's name on the commit, no signing, and no protocol but `file`. */
function gitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: tmpdir(),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Martin Rogan',
    GIT_AUTHOR_EMAIL: 'martin@sim.invalid',
    GIT_COMMITTER_NAME: 'Martin Rogan',
    GIT_COMMITTER_EMAIL: 'martin@sim.invalid',
    // A commit is dated by the simulation's clock, as the fakes' are.
    GIT_AUTHOR_DATE: new Date().toISOString(),
    GIT_COMMITTER_DATE: new Date().toISOString(),
  };
}

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe', env: gitEnv() });
}

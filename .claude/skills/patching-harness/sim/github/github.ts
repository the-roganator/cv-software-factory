/**
 * The simulation's GitHub: one stateful fake of the parts of GitHub the factory, its workflows and the harness use,
 * answering REST and GraphQL in GitHub's own shapes, with each repository a real bare git repository on disk.
 *
 * It is a `RunnerGitHub` for the runner (runs, jobs, artifacts, check runs, SARIF, tokens, events), a set of
 * `HostHandler`s for the gateway and the in-process worker (`handlers()`), and a stage for a scenario: seed the copies,
 * act as Martin or Dependabot, read what happened.
 *
 * Every change it makes goes through one place for each kind of thing, so GitHub's rules hold whoever asks: a ref
 * moves only through `writeRef` (the token's permissions, the App's lack of `workflows`, the rulesets), or by GitHub
 * itself (the merge queue, a squash merge); a ref a process moved by `git push` is checked by the repository's
 * pre-receive hook, which asks here, and noticed by `sync()` before every request. Each change is said as GitHub's
 * webhook events say it, in order, to every listener.
 *
 * Time is the simulation clock's alone; nothing here sleeps.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ArtifactFile,
  type GitHubEvent,
  type HostHandler,
  isNoAnswer,
  NO_ANSWER,
  type Permission,
  type RunnerGitHub,
  type RunRecord,
  type SimClock,
} from '../ports.ts';
import { Actions, type ActionsState } from './actions.ts';
import { Checks } from './checks.ts';
import type { Files } from './dependabot.ts';
import { Dependabot } from './dependabot.ts';
import { type Commit, type Change as FileChangeIn, GitRepo, ZERO } from './git.ts';
import { GraphQL } from './graphql.ts';
import { installHooks } from './hooks.ts';
import { type Call, error as errorResponse, iso, type Method, Refusal, Router } from './http.ts';
import { Pulls } from './pulls.ts';
import { MergeQueue } from './queue.ts';
import { releaseRoutes } from './releases.ts';
import { routes } from './routes.ts';
import { type Actor, appIdOf, judge, pushWords, readSettings, restWords, type Settings } from './rulesets.ts';
import { Scanning, type ScanningState } from './scanning.ts';
import * as shapes from './shapes.ts';
import type { Repository, RulesetRecord } from './state.ts';
import {
  type Account,
  type AppRecord,
  type Caller,
  DEPENDABOT_BOT,
  demand,
  GITHUB_ACTIONS_BOT,
  MARTIN,
  Tokens,
  type TokensState,
  WEB_FLOW,
} from './tokens.ts';

/**
 * Everything the fake holds but its git objects, as plain data (`FakeGitHub.snapshot`): one object graph, so that what
 * one part keeps of another's records (code scanning's sightings of the alerts' instances) is theirs again once read.
 */
export interface GitHubState {
  id: number;
  /** Each repository's records, its git left out: the bare repository is on disk, where the caller copies it. */
  repos: Omit<Repository, 'git'>[];
  /** Each App's key, by its name here, which the fake made for its run. */
  keys: Record<'factory' | 'review' | 'driftCheck', { privateKey: string; publicKey: string }>;
  tokens: TokensState;
  signed: string[];
  settings: Settings | undefined;
  pushers: [string, Account][];
  requests: FakeGitHub['requests'];
  actions: ActionsState;
  scanning: ScanningState;
  dependabot: [string, Files][];
}

export interface FakeGitHubOptions {
  clock: SimClock;
  /** The run's folder: repositories go in `<root>/git/<owner>/<name>.git`, scratch files in `<root>/github/`. */
  root: string;
  /**
   * The factory's App as the worker holds it: by default the scratch copies' (`the-roganator-scratch-factory`), as the
   * baselines name it. Its key is made here unless one is given.
   */
  factoryApp?: { id: number; slug: string; botId: number; clientId?: string; privateKey?: string };
  /** Addresses that are Martin's, for matching commits to his account, as GitHub matches a commit's email. */
  martinEmails?: string[];
  /**
   * What answers for a repository the fake does not hold, on `api.github.com` and `github.com` (a tool's releases,
   * k3s's): the simulation's world. Without one, such a request is GitHub's 404.
   */
  foreign?: HostHandler;
}

/** The scratch App's identity, as the baselines rename the factory's to it (`bin/rename.pl`). */
export const SCRATCH_APP = { id: 5774780, slug: 'the-roganator-scratch-factory', botId: 357_103_795 };
/** The review gate's App, as `scripts/github-settings.ts` names it. */
export const REVIEW_APP = { id: 5470762, slug: 'the-roganator-review-gate', botId: 357_000_001 };
export const DRIFT_CHECK_APP = { id: 5470763, slug: 'the-roganator-drift-check', botId: 357_000_002 };

/** The merge queue's own bot, which GitHub names as the actor of a removal it makes. */
export const MERGE_QUEUE_BOT: Account = { login: 'github-merge-queue[bot]', id: 118344674, type: 'Bot' };

/** What a ref write is, for the rules it must pass. */
export interface RefWrite {
  /** Moved only if it is still at this (GitHub's `expectedHeadOid`, or a fast-forward check). */
  expected?: string;
  /** Whether a move that is not a fast-forward is allowed (`PATCH .../git/refs` with `force`). */
  force?: boolean;
  /** Objects a push holds in quarantine, which git must see to judge it. */
  objectEnv?: Record<string, string>;
  /** How it came: the REST API, GraphQL, or a push; each is refused in its own words. */
  via: 'rest' | 'graphql' | 'push';
}

type Listener = (event: GitHubEvent) => void;

/** A job of a workflow run as it starts and as it ends: what a scenario times a change of the world by. */
export interface JobChange {
  repo: string;
  runId: number;
  /** The workflow file the run is of, `.github/workflows/<file>`. */
  workflow: string;
  /** Its check run's name. */
  name: string;
  status: 'in_progress' | 'completed';
  conclusion?: string;
}

export class FakeGitHub implements RunnerGitHub {
  readonly clock: SimClock;
  readonly root: string;
  readonly tokens: Tokens;
  readonly repos = new Map<string, Repository>();
  readonly router = new Router();
  readonly apps: { factory: AppRecord; review: AppRecord; driftCheck: AppRecord };
  readonly checks: Checks;
  readonly pulls: Pulls;
  readonly queue: MergeQueue;
  readonly actions: Actions;
  readonly scanning: Scanning;
  readonly graphql: GraphQL;
  readonly dependabot: Dependabot;
  /** Every request the fake answered, in order: who asked, what, and its status. */
  readonly requests: { method: string; url: string; status: number; caller: string }[] = [];
  /** The commits GitHub made and signed itself: the API's, the merges', the queue's. */
  readonly signed = new Set<string>();
  readonly #listeners = new Set<Listener>();
  readonly #jobListeners = new Set<(job: JobChange) => void>();
  readonly #drops = new Set<(request: Request, caller: Caller) => boolean>();
  readonly #martinEmails: Set<string>;
  #id = 1_000_000;
  #foreign: HostHandler | undefined;
  #settings: Settings | undefined;
  #syncing = false;

  constructor(options: FakeGitHubOptions) {
    this.clock = options.clock;
    this.root = options.root;
    this.tokens = new Tokens(this.clock);
    this.#martinEmails = new Set((options.martinEmails ?? []).map((e) => e.toLowerCase()));
    this.#foreign = options.foreign;
    const factory = options.factoryApp ?? SCRATCH_APP;
    this.apps = {
      factory: this.tokens.registerApp({
        id: factory.id,
        slug: factory.slug,
        botId: factory.botId,
        ...(options.factoryApp?.clientId && { clientId: options.factoryApp.clientId }),
        ...(options.factoryApp?.privateKey && { privateKey: options.factoryApp.privateKey }),
        permissions: {
          actions: 'read',
          checks: 'write',
          contents: 'write',
          issues: 'write',
          metadata: 'read',
          pull_requests: 'write',
        },
      }),
      review: this.tokens.registerApp({
        ...REVIEW_APP,
        clientId: 'Iv23liFNqAvApddT27zU',
        permissions: { checks: 'write', metadata: 'read', pull_requests: 'read' },
      }),
      driftCheck: this.tokens.registerApp({
        ...DRIFT_CHECK_APP,
        permissions: { actions: 'read', administration: 'read', environments: 'read', metadata: 'read' },
      }),
    };
    mkdirSync(join(this.root, 'github'), { recursive: true });
    this.checks = new Checks(this);
    this.pulls = new Pulls(this);
    this.queue = new MergeQueue(this);
    this.actions = new Actions(this);
    this.scanning = new Scanning(this);
    this.graphql = new GraphQL(this);
    this.dependabot = new Dependabot(this);
    this.router.add(...routes(this), ...releaseRoutes(this), ...this.actions.routes(), ...this.scanning.routes());
  }

  /**
   * Everything it holds but its git objects, as plain data, for a fake of another run to take up (`restore`): its
   * repositories' records, every part's own, the tokens and the Apps' keys. Taken with nothing under way (no request
   * being answered, no push being received), which the caller sees to.
   */
  snapshot(): GitHubState {
    const key = (app: AppRecord) => ({ privateKey: app.privateKey, publicKey: app.publicKey });
    return {
      id: this.#id,
      repos: [...this.repos.values()].map(({ git: _, ...records }) => records),
      keys: { factory: key(this.apps.factory), review: key(this.apps.review), driftCheck: key(this.apps.driftCheck) },
      tokens: this.tokens.snapshot(),
      signed: [...this.signed],
      settings: this.#settings,
      pushers: [...this.#pushers],
      requests: this.requests,
      actions: this.actions.snapshot(),
      scanning: this.scanning.snapshot(),
      dependabot: this.dependabot.snapshot(),
    };
  }

  /**
   * Takes up what another run's fake held (`snapshot`), in place of anything here: a fake made as that one was, with
   * nothing seeded, whose `<root>/git` holds copies of its bare repositories. Each is given this fake's hooks.
   */
  restore(state: GitHubState): void {
    if (this.repos.size) throw new Error('A fake takes up another run only before anything is seeded in it.');
    this.#id = state.id;
    for (const [name, key] of Object.entries(state.keys))
      Object.assign(this.apps[name as keyof GitHubState['keys']], key);
    for (const records of state.repos) {
      const dir = join(this.root, 'git', records.owner, `${records.name}.git`);
      installHooks(dir);
      this.repos.set(records.fullName.toLowerCase(), { ...records, git: new GitRepo(dir, this.clock) });
    }
    this.tokens.restore(state.tokens);
    for (const sha of state.signed) this.signed.add(sha);
    this.#settings = state.settings;
    for (const [key, account] of state.pushers) this.#pushers.set(key, account);
    this.requests.push(...state.requests);
    this.actions.restore(state.actions);
    this.scanning.restore(state.scanning);
    this.dependabot.restore(state.dependabot);
  }

  /** Sets what answers for the repositories the fake does not hold (`FakeGitHubOptions.foreign`). */
  setForeign(handler: HostHandler | undefined): void {
    this.#foreign = handler;
  }

  /** Whether the fake holds a repository. */
  holds(fullName: string): boolean {
    return this.repos.has(fullName.toLowerCase());
  }

  nextId(): number {
    this.#id += 1;
    return this.#id;
  }

  now(): number {
    return this.clock.now();
  }

  // ─── Repositories ──────────────────────────────────────────────────────────────────────────────────────────────

  /** A repository by `owner/name`, or GitHub's 404. */
  repo(fullName: string): Repository {
    const repo = this.repos.get(fullName.toLowerCase());
    if (!repo) throw new Refusal(404, 'Not Found');
    return repo;
  }

  gitDir(repo: string): string {
    return this.repo(repo).git.dir;
  }

  /**
   * A repository, made from a local clone: `main` at its HEAD (or `ref`), its workflows registered from `main`, and
   * hooks that ask the fake about every push. Rulesets come with `applySettings`, once the factory's copy is seeded.
   */
  seed(fullName: string, from: string, options: { ref?: string; tags?: boolean; private?: boolean } = {}): Repository {
    const [owner, name] = fullName.split('/') as [string, string];
    const dir = join(this.root, 'git', owner, `${name}.git`);
    mkdirSync(join(this.root, 'git', owner), { recursive: true });
    const git = GitRepo.seed(dir, from, this.clock, options);
    installHooks(dir);
    const id = this.nextId();
    const repo: Repository = {
      fullName,
      owner,
      name,
      id,
      nodeId: shapes.nodeId('R', id),
      private: options.private ?? false,
      defaultBranch: 'main',
      createdAt: this.now(),
      git,
      seen: git.branchesAndTags(),
      nextNumber: 1,
      issues: new Map(),
      comments: [],
      events: [],
      reviews: [],
      reviewComments: [],
      threads: new Map(),
      labels: new Map(),
      checkRuns: [],
      checkSuites: [],
      statuses: [],
      queue: [],
      workflows: new Map(),
      runs: [],
      jobs: [],
      artifacts: [],
      analyses: [],
      alerts: [],
      sarifs: new Map(),
      rulesets: [],
      ruleSuites: [],
      secrets: new Map(),
      variables: new Map(),
      environments: new Map(),
      releases: [],
      activity: [],
      settings: {},
    };
    this.repos.set(fullName.toLowerCase(), repo);
    this.actions.registerWorkflows(repo);
    return repo;
  }

  /**
   * The factory's settings, read from `scripts/github-settings.ts` on its copy's `main`, applied to both copies as the
   * script applies them: the rulesets, the environments that hold keys (each limited to `main`), and the label the
   * deploy pull requests carry. Returns what it read.
   */
  applySettings(factory: string, app: string): Settings {
    const repo = this.repo(factory);
    const main = repo.git.resolve('refs/heads/main');
    if (!main) throw new Error(`${factory} has no main`);
    const settings = readSettings(repo.git, main, join(this.root, 'github'), { factory, app });
    this.#settings = settings;
    for (const [name, declared] of Object.entries(settings.rulesets)) {
      const target = this.repos.get(name.toLowerCase());
      if (!target) continue;
      target.rulesets = declared.map((r) => ({
        ...structuredClone(r),
        id: this.nextId(),
        createdAt: this.now(),
        updatedAt: this.now(),
      })) as RulesetRecord[];
      for (const environment of settings.environments[name] ?? []) {
        this.environment(target, environment.name);
      }
      this.pulls.label(target, 'deploy: local', '0e8a16', 'Moves an image pin in the local profile');
    }
    return settings;
  }

  get settings(): Settings | undefined {
    return this.#settings;
  }

  /** An environment of a repository, made if it is not there, limited to `main` as the settings script limits them. */
  environment(repo: Repository, name: string) {
    let environment = repo.environments.get(name);
    if (!environment) {
      environment = {
        id: this.nextId(),
        name,
        secrets: new Map(),
        variables: new Map(),
        branchPolicies: [{ id: this.nextId(), name: 'main', type: 'branch' }],
        protectedBranches: false,
        customBranchPolicies: true,
        createdAt: this.now(),
      };
      repo.environments.set(name, environment);
    }
    return environment;
  }

  /** Sets a repository secret, or an environment's when one is named. */
  setSecret(repoName: string, name: string, value: string, environment?: string): void {
    const repo = this.repo(repoName);
    (environment ? this.environment(repo, environment).secrets : repo.secrets).set(name, value);
  }

  /** Sets a repository variable (`vars.`), as Martin does in the settings. */
  setVariable(repoName: string, name: string, value: string): void {
    const repo = this.repo(repoName);
    const was = repo.variables.get(name);
    repo.variables.set(name, { value, createdAt: was?.createdAt ?? this.now(), updatedAt: this.now() });
  }

  deleteVariable(repoName: string, name: string): void {
    this.repo(repoName).variables.delete(name);
  }

  secrets(repoName: string, environment?: string): Record<string, string> {
    const repo = this.repo(repoName);
    const out = Object.fromEntries(repo.secrets);
    if (environment) Object.assign(out, Object.fromEntries(repo.environments.get(environment)?.secrets ?? []));
    return out;
  }

  variables(repoName: string): Record<string, string> {
    return Object.fromEntries([...this.repo(repoName).variables].map(([k, v]) => [k, v.value]));
  }

  // ─── Accounts, commits and tokens ──────────────────────────────────────────────────────────────────────────────

  /** The account GitHub matches a commit's author or committer to, by address, or null. */
  readonly match = (person: { name: string; email: string }): Account | null => {
    const email = person.email.toLowerCase();
    if (email === 'noreply@github.com') return WEB_FLOW;
    const noreply = /^(\d+)\+(.+)@users\.noreply\.github\.com$/.exec(email);
    if (noreply) {
      const login = noreply[2] as string;
      if (login === MARTIN.login) return MARTIN;
      return { login, id: Number(noreply[1]), type: login.endsWith('[bot]') ? 'Bot' : 'User' };
    }
    if (this.#martinEmails.has(email)) return MARTIN;
    return null;
  };

  /** An account's address for a commit it makes, as GitHub writes one. */
  emailOf(account: Account): string {
    return `${account.id}+${account.login}@users.noreply.github.com`;
  }

  commitOf(repo: Repository, sha: string): Commit {
    const commit = repo.git.commit(sha);
    if (!commit) throw new Refusal(422, `No commit found for SHA: ${sha}`);
    return commit;
  }

  /**
   * A commit GitHub makes and signs: an App's through the API, a squash merge, the queue's. Its author is the account
   * named; its committer GitHub itself (`web-flow`), as GitHub's are.
   */
  makeCommit(repo: Repository, tree: string, parents: string[], message: string, author: Account): string {
    const sha = repo.git.commitTree(
      tree,
      parents,
      message,
      { name: author.login, email: this.emailOf(author) },
      {
        name: 'GitHub',
        email: 'noreply@github.com',
      },
    );
    this.signed.add(sha);
    return sha;
  }

  /** A commit of file changes on a commit, by an account, as `createCommitOnBranch` and the contents API make one. */
  commitChanges(repo: Repository, parent: string, changes: FileChangeIn[], message: string, author: Account): string {
    const base = this.commitOf(repo, parent).tree;
    const tree = repo.git.treeWith(base, changes);
    return this.makeCommit(repo, tree, [parent], message, author);
  }

  /**
   * The account GitHub has for a login: Martin, Dependabot, GitHub Actions, the merge queue, an App's bot, or anyone
   * else as a user of a made-up id.
   */
  account(login: string): Account {
    const known = [
      MARTIN,
      DEPENDABOT_BOT,
      GITHUB_ACTIONS_BOT,
      MERGE_QUEUE_BOT,
      WEB_FLOW,
      ...[...this.tokens.apps.values()].map((a) => a.bot),
    ];
    const found = known.find((a) => a.login === login);
    if (found) return found;
    let id = 0;
    for (const char of login) id = (id * 31 + char.charCodeAt(0)) % 90_000_000;
    return { login, id: 10_000_000 + id, type: login.endsWith('[bot]') ? 'Bot' : 'User' };
  }

  /** A login's token, for a scenario's own acts: Martin's (`mrogan`) or Dependabot's. */
  tokenFor(login: string): string {
    const account = login === MARTIN.login ? MARTIN : login === DEPENDABOT_BOT.login ? DEPENDABOT_BOT : undefined;
    if (!account) throw new Error(`the fake GitHub knows no login ${login}`);
    return this.tokens.userToken(account);
  }

  /**
   * A login's acts through the API, as a scenario makes them (Martin's review, his label, his dequeue): each a request
   * to the fake's own handler with the login's token, answered with its status and its body as JSON (or text).
   */
  as(login: string): (method: string, path: string, body?: unknown) => Promise<{ status: number; body: unknown }> {
    const token = this.tokenFor(login);
    const handler = this.handler();
    return async (method, path, body) => {
      const response = await handler(
        new Request(path.startsWith('https://') ? path : `https://api.github.com${path}`, {
          method,
          headers: {
            authorization: `token ${token}`,
            accept: 'application/vnd.github+json',
            ...(body !== undefined && { 'content-type': 'application/json' }),
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        }),
      );
      const text = await response.text();
      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        // Not JSON: the text as it came.
      }
      return { status: response.status, body: parsed };
    };
  }

  jobToken(repo: string, permissions: Record<string, Permission>, runId: number): string {
    return this.tokens.jobToken(repo, permissions, runId);
  }

  /** The account a caller acts as. */
  actorOf(caller: Caller): Account {
    switch (caller.kind) {
      case 'installation':
      case 'jwt':
        return caller.app.bot;
      case 'job':
        return GITHUB_ACTIONS_BOT;
      case 'user':
        return caller.account;
      default:
        throw new Refusal(401, 'Requires authentication');
    }
  }

  /** The caller as a ruleset's bypass list would name it. */
  rulesetActor(caller: Caller): Actor {
    if (caller.kind === 'installation' || caller.kind === 'jwt')
      return { account: caller.app.bot, appId: caller.app.id };
    if (caller.kind === 'job') return { account: GITHUB_ACTIONS_BOT, appId: 15368 };
    if (caller.kind === 'user') return { account: caller.account, appId: appIdOf(caller.account) };
    return { account: undefined, appId: undefined };
  }

  /** A permission a caller must hold on a repository, or GitHub's refusal. */
  demand(caller: Caller, repo: Repository, permission: string, need: 'read' | 'write'): void {
    demand(caller, repo.fullName, permission, need, !repo.private);
  }

  // ─── Refs ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Moves, makes or deletes a ref for a caller, as GitHub allows it: `contents: write`, no workflow file changed by an
   * App or a job's token, the rulesets, and the expected old value. Throws GitHub's refusal; on success says what
   * happened (`push`, and what follows for pull requests and the queue).
   */
  writeRef(repo: Repository, ref: string, sha: string | null, caller: Caller, write: RefWrite): void {
    this.sync();
    this.demand(caller, repo, 'contents', 'write');
    const before = repo.git.refs(ref).get(ref) ?? ZERO;
    const after = sha ?? ZERO;
    if (write.expected !== undefined && write.expected !== before) {
      if (write.via === 'graphql') {
        throw new Refusal(409, `Expected branch to point to "${write.expected}" but it did not. Pull and try again.`);
      }
      throw new Refusal(422, 'Reference update failed');
    }
    if (after !== ZERO && !repo.git.has(after)) throw new Refusal(422, 'Object does not exist');
    const verdict = this.judgeRef(repo, ref, before, after, caller, write.objectEnv);
    if (verdict) throw verdict;
    if (
      write.via === 'rest' &&
      before !== ZERO &&
      after !== ZERO &&
      !write.force &&
      !repo.git.isAncestor(before, after)
    ) {
      throw new Refusal(422, 'Update is not a fast forward');
    }
    if (after === ZERO) repo.git.deleteRef(ref);
    else if (!repo.git.updateRef(ref, after, before)) throw new Refusal(422, 'Reference update failed');
    this.refMoved(repo, ref, before, after, this.actorOf(caller));
  }

  /**
   * What GitHub would refuse of a change of a ref by a caller, or undefined: the App's or a job's change of a workflow
   * file without `workflows`, then the rulesets. Records the verdict as the rulesets' record of pushes does.
   */
  judgeRef(
    repo: Repository,
    ref: string,
    before: string,
    after: string,
    caller: Caller,
    objectEnv?: Record<string, string>,
  ): Refusal | undefined {
    const env = objectEnv ?? {};
    if (after !== ZERO && (caller.kind === 'installation' || caller.kind === 'job')) {
      const workflows = caller.permissions.workflows === 'write';
      if (!workflows) {
        const touched = repo.git
          .text(['log', '--format=', '--name-only', after, '--not', '--all', '--', '.github/workflows'], { env })
          .split('\n')
          .filter(Boolean);
        if (touched.length) {
          return new Refusal(
            403,
            // A job's token is GitHub Actions' installation token, refused in the same words.
            `refusing to allow a GitHub App to create or update workflow \`${touched[0]}\` without \`workflows\` permission`,
          );
        }
      }
    }
    if (!repo.rulesets.length) return undefined;
    const brought =
      after === ZERO ? [] : repo.git.text(['rev-list', after, '--not', '--all'], { env }).split('\n').filter(Boolean);
    const merges =
      after === ZERO
        ? []
        : repo.git.text(['rev-list', '--min-parents=2', after, '--not', '--all'], { env }).split('\n').filter(Boolean);
    const change = {
      ref,
      before,
      after,
      fastForward: before === ZERO || after === ZERO || isAncestorWith(repo, before, after, env),
      bringsMerge: merges.length > 0,
      bringsUnsigned: brought.some((sha) => !this.signed.has(sha)),
    };
    const actor = this.rulesetActor(caller);
    const { broken, bypassed } = judge(repo.rulesets, change, actor, repo.defaultBranch);
    if (broken.length || bypassed.length) {
      repo.ruleSuites.push({
        id: this.nextId(),
        actorId: actor.account?.id ?? null,
        actorName: actor.account?.login ?? '',
        beforeSha: before,
        afterSha: after,
        ref,
        pushedAt: this.now(),
        result: broken.length ? 'fail' : 'pass',
        evaluationResult: broken.length ? 'fail' : 'pass',
      });
    }
    if (!broken.length) return undefined;
    return new Refusal(422, restWords(broken), [{ message: pushWords(ref, broken) }]);
  }

  /**
   * GitHub moving one of its refs itself (a merge, the queue's branches, `refs/pull/…`): no rule is asked, and only a
   * branch or a tag is said as a push.
   */
  moveRef(repo: Repository, ref: string, sha: string | null, by: Account): void {
    const before = repo.git.refs(ref).get(ref) ?? ZERO;
    const after = sha ?? ZERO;
    if (before === after) return;
    if (after === ZERO) repo.git.deleteRef(ref);
    else repo.git.updateRef(ref, after);
    if (ref.startsWith('refs/heads/') || ref.startsWith('refs/tags/')) this.refMoved(repo, ref, before, after, by);
  }

  /** What follows a branch's or tag's move: the push event, then the pull requests and the queue it touches. */
  refMoved(repo: Repository, ref: string, before: string, after: string, pusher: Account | undefined): void {
    if (after === ZERO) repo.seen.delete(ref);
    else repo.seen.set(ref, after);
    repo.activity.push({
      id: this.nextId(),
      ref,
      before,
      after,
      timestamp: this.now(),
      type:
        before === ZERO
          ? 'branch_creation'
          : after === ZERO
            ? 'branch_deletion'
            : repo.git.isAncestor(before, after)
              ? 'push'
              : 'force_push',
      actor: pusher ?? null,
    });
    this.emit('push', repo, this.pushPayload(repo, ref, before, after, pusher));
    if (ref.startsWith('refs/heads/'))
      this.pulls.branchMoved(repo, ref.slice('refs/heads/'.length), before, after, pusher);
  }

  /**
   * Takes a repository's refs as they stand on disk as seen, saying no push: a commit the baseline itself carries, made
   * before the run (`orchestrator/pin.ts`), as `seed` takes the refs it was given.
   */
  settle(fullName: string): void {
    const repo = this.repo(fullName);
    repo.seen = repo.git.branchesAndTags();
  }

  /**
   * Records a commit of `main`'s as the squash of a deploy pull request the factory's App opened from `branch` and
   * Martin's queue merged, with the review App's check at its head giving the verdict `review(number)` writes: what
   * GitHub shows of a deploy that merged before the run. The pin commit a baseline carries (`orchestrator/pin.ts`) is
   * one on GitHub, so the worker reads it as its deploy watch's own. Its head is the commit itself, and no event is said.
   */
  recordDeploy(
    fullName: string,
    deploy: { commit: string; branch: string; title: string; label: string; review: (number: number) => string },
  ): number {
    const repo = this.repo(fullName);
    const base = repo.git.resolve(`${deploy.commit}^`);
    if (!base) throw new Error(`${deploy.commit} has no parent in ${fullName}`);
    const pull = this.pulls.openIssue(repo, { title: deploy.title, labels: [deploy.label] }, this.apps.factory.bot);
    const at = this.now();
    pull.state = 'closed';
    pull.stateReason = null;
    pull.closedAt = at;
    pull.closedBy = MARTIN;
    pull.pull = {
      head: { ref: deploy.branch, sha: deploy.commit, repo: fullName },
      base: { ref: 'main', sha: base },
      draft: false,
      mergedAt: at,
      mergedBy: MARTIN,
      mergeCommitSha: deploy.commit,
      mergeSha: deploy.commit,
      maintainerCanModify: false,
      requestedReviewers: [],
    };
    const { id, slug, name } = this.apps.review;
    this.checks.create(repo, {
      headSha: deploy.commit,
      name: 'review',
      app: { id, slug, name },
      conclusion: 'success',
      title: 'exact-pin',
      summary: deploy.review(pull.number),
    });
    return pull.number;
  }

  /**
   * Notices a ref a process moved with `git push` that no hook told the fake of: each is said as a push by whoever the
   * hook named, or nobody.
   */
  sync(): void {
    if (this.#syncing) return;
    this.#syncing = true;
    try {
      for (const repo of this.repos.values()) {
        const now = repo.git.branchesAndTags();
        for (const [ref, sha] of now) {
          const was = repo.seen.get(ref);
          if (was !== sha)
            this.refMoved(repo, ref, was ?? ZERO, sha, this.#pushers.get(`${repo.fullName} ${ref} ${sha}`));
        }
        for (const [ref, was] of [...repo.seen]) {
          if (!now.has(ref)) this.refMoved(repo, ref, was, ZERO, this.#pushers.get(`${repo.fullName} ${ref} ${ZERO}`));
        }
      }
    } finally {
      this.#syncing = false;
    }
  }

  /** Who pushed each ref update a hook told the fake of, until `sync()` says it. */
  readonly #pushers = new Map<string, Account>();

  /**
   * A push's ref updates, as the pre-receive hook asks: each judged for the caller its token stands for. Returns the
   * refusal's words for git to print, or undefined to let it in.
   */
  receive(
    repoName: string,
    token: string | undefined,
    updates: { before: string; after: string; ref: string }[],
    objectEnv: Record<string, string>,
  ): string | undefined {
    const repo = this.repo(repoName);
    let caller: Caller;
    try {
      caller = this.tokens.callerOf(token ? `token ${token}` : null);
    } catch {
      return 'Invalid username or token. Password authentication is not supported for Git operations.';
    }
    if (caller.kind === 'anonymous') return `Permission to ${repo.fullName}.git denied to anonymous.`;
    try {
      this.demand(caller, repo, 'contents', 'write');
    } catch {
      return `Permission to ${repo.fullName}.git denied to ${this.actorOf(caller).login}.`;
    }
    for (const update of updates) {
      const refusal = this.judgeRef(repo, update.ref, update.before, update.after, caller, objectEnv);
      if (refusal) {
        const words = (refusal.errors?.[0] as { message?: string } | undefined)?.message ?? refusal.message;
        return words;
      }
    }
    for (const update of updates)
      this.#pushers.set(`${repo.fullName} ${update.ref} ${update.after}`, this.actorOf(caller));
    return undefined;
  }

  // ─── Events ────────────────────────────────────────────────────────────────────────────────────────────────────

  onEvent(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Says an event to every listener, with GitHub's `repository` and `sender` added to its payload. */
  emit(name: GitHubEvent['name'], repo: Repository, payload: Record<string, unknown>, sender?: Account): void {
    const full = {
      ...payload,
      repository: shapes.repository(repo),
      organization: { login: repo.owner },
      sender: shapes.user(sender ?? (payload.sender as Account | undefined) ?? MARTIN),
    };
    for (const listener of [...this.#listeners]) listener({ name, repo: repo.fullName, payload: full });
  }

  /** A `schedule` event, as the orchestrator's clock reaches a workflow's cron. */
  schedule(repoName: string, cron: string): void {
    const repo = this.repo(repoName);
    for (const listener of [...this.#listeners]) {
      listener({
        name: 'schedule',
        repo: repo.fullName,
        payload: { schedule: cron, repository: shapes.repository(repo) },
      });
    }
  }

  pushPayload(repo: Repository, ref: string, before: string, after: string, pusher: Account | undefined) {
    const created = before === ZERO;
    const deleted = after === ZERO;
    const shas = deleted ? [] : repo.git.between(created ? undefined : before, after).slice(-20);
    const commitOf = (sha: string) => {
      const c = this.commitOf(repo, sha);
      return {
        id: c.sha,
        tree_id: c.tree,
        distinct: true,
        message: c.message.replace(/\n$/, ''),
        timestamp: iso(c.committer.date),
        url: `${shapes.WEB}/${repo.fullName}/commit/${c.sha}`,
        author: { name: c.author.name, email: c.author.email, username: this.match(c.author)?.login },
        committer: { name: c.committer.name, email: c.committer.email, username: this.match(c.committer)?.login },
        added: [],
        removed: [],
        modified: [],
      };
    };
    const who = pusher ?? { login: 'unknown', id: 0, type: 'User' as const };
    return {
      ref,
      before,
      after,
      created,
      deleted,
      forced: !created && !deleted && !repo.git.isAncestor(before, after),
      base_ref: null,
      compare: `${shapes.WEB}/${repo.fullName}/compare/${before.slice(0, 12)}...${after.slice(0, 12)}`,
      commits: created ? [] : shas.map(commitOf),
      head_commit: deleted ? null : commitOf(after),
      pusher: { name: who.login, email: this.emailOf(who) },
      sender: who,
    };
  }

  // ─── The runner's part ─────────────────────────────────────────────────────────────────────────────────────────

  createRun(repo: string, run: Parameters<RunnerGitHub['createRun']>[1]): RunRecord {
    return this.actions.createRun(repo, run);
  }
  startRun(runId: number): void {
    this.actions.startRun(runId);
  }
  createJob(runId: number, name: string): { id: number } {
    const created = this.actions.createJob(runId, name);
    this.#jobChanged(runId, { name, status: 'in_progress' });
    return created;
  }
  completeJob(
    jobId: number,
    conclusion: 'success' | 'failure' | 'cancelled' | 'skipped',
    steps: { name: string; conclusion: string }[],
    log: string,
  ): void {
    this.actions.completeJob(jobId, conclusion, steps, log);
    for (const repo of this.repos.values()) {
      const job = repo.jobs.find((each) => each.id === jobId);
      if (job) this.#jobChanged(job.runId, { name: job.name, status: 'completed', conclusion });
    }
  }

  /**
   * Hears each job of every run as it starts and as it ends, which no webhook here says: a scenario that changes the
   * world for one job alone (40: GitHub's API silent for the pin step, as the harness silences it for that job's
   * runner alone) starts and ends the change by it. What it puts back.
   */
  onJob(listener: (job: JobChange) => void): () => void {
    this.#jobListeners.add(listener);
    return () => this.#jobListeners.delete(listener);
  }

  /**
   * Gives no answer to each request to the API `drop` names, by the request and who made it, as a connection the other
   * side closed: the client's `fetch` fails as it does on GitHub when one does (8a: each move job's first request).
   * What it puts back.
   */
  dropWhere(drop: (request: Request, caller: Caller) => boolean): () => void {
    this.#drops.add(drop);
    return () => this.#drops.delete(drop);
  }

  #jobChanged(runId: number, change: Pick<JobChange, 'name' | 'status' | 'conclusion'>): void {
    if (!this.#jobListeners.size) return;
    for (const repo of this.repos.values()) {
      const run = repo.runs.find((each) => each.id === runId);
      if (!run) continue;
      for (const listener of [...this.#jobListeners])
        listener({ repo: repo.fullName, runId, workflow: run.path, ...change });
    }
  }
  completeRun(runId: number, conclusion: 'success' | 'failure' | 'cancelled'): void {
    this.actions.completeRun(runId, conclusion);
  }
  annotate(
    runId: number,
    annotations: {
      level: 'failure' | 'warning' | 'notice';
      message: string;
      path?: string;
      line?: number;
      title?: string;
      jobId?: number;
    }[],
  ): void {
    this.actions.annotate(runId, annotations);
  }
  uploadArtifact(runId: number, name: string, files: ArtifactFile[]): void {
    this.actions.uploadArtifact(runId, name, files);
  }
  artifact(repo: string, runId: number, name: string): ArtifactFile[] | undefined {
    return this.actions.artifact(repo, runId, name);
  }
  uploadSarif(repo: string, upload: { commitSha: string; ref: string; sarif: unknown; category?: string }): string {
    return this.scanning.upload(this.repo(repo), { ...upload, analysisKey: undefined });
  }
  setCheck(repo: string, sha: string, check: Parameters<RunnerGitHub['setCheck']>[2]): void {
    this.checks.post(this.repo(repo), sha, check);
  }

  /**
   * What the clock moving on does: the merge queue's timeouts. The orchestrator calls it each time it moves the clock.
   */
  tick(): void {
    this.sync();
    this.queue.settleAll();
  }

  // ─── HTTP ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /** The handlers by host, for the gateway and the in-process router. */
  handlers(): Map<string, HostHandler> {
    const handler = this.handler();
    return new Map([
      ['api.github.com', handler],
      ['uploads.github.com', handler],
      ['github.com', handler],
      [ARTIFACT_HOST, handler],
    ]);
  }

  /** One handler for every host the fake stands for, routed by the request's host. */
  handler(): HostHandler {
    return async (request: Request) => this.#handle(request);
  }

  async #handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    let caller: Caller = { kind: 'anonymous' };
    let response: Response;
    try {
      if (url.host === ARTIFACT_HOST) response = this.actions.serveBlob(url);
      else if (url.host === 'github.com') response = await this.#web(request, url);
      else if (url.host === 'api.github.com' || url.host === 'uploads.github.com') {
        this.sync();
        caller = this.tokens.callerOf(request.headers.get('authorization'));
        const asked = caller;
        if ([...this.#drops].some((drop) => drop(request, asked)))
          throw Object.assign(new Error(`api.github.com dropped ${request.method} ${url.pathname}`), {
            name: NO_ANSWER,
          });
        response = await this.#api(request, url, caller);
      } else response = errorResponse(404, `the fake GitHub does not stand for ${url.host}`);
    } catch (thrown) {
      // A host it hands a request on to that gives no answer at all is no answer of GitHub's either: the connection drops.
      if (isNoAnswer(thrown)) throw thrown;
      response = this.#failure(thrown);
    }
    this.requests.push({
      method: request.method,
      url: request.url,
      status: response.status,
      caller: caller.kind === 'anonymous' ? 'anonymous' : this.actorOf(caller).login,
    });
    return response;
  }

  #failure(thrown: unknown): Response {
    if (thrown instanceof Refusal) return errorResponse(thrown.status, thrown.message, thrown.errors);
    const message = thrown instanceof Error ? (thrown.stack ?? thrown.message) : String(thrown);
    return errorResponse(500, `the fake GitHub failed: ${message}`);
  }

  async #api(request: Request, url: URL, caller: Caller): Promise<Response> {
    const method = request.method.toUpperCase() as Method;
    const bytes = new Uint8Array(await request.arrayBuffer());
    let body: unknown;
    const type = request.headers.get('content-type') ?? '';
    if (bytes.length && (type.includes('json') || type === '' || type.startsWith('text/'))) {
      try {
        body = JSON.parse(Buffer.from(bytes).toString('utf-8'));
      } catch {
        if (type.includes('json')) throw new Refusal(400, 'Problems parsing JSON');
      }
    }
    // GitHub answers the same path with or without a trailing slash.
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (path === '/graphql' && method === 'POST') return this.graphql.answer(caller, body);
    const held = /^\/repos\/([^/]+)\/([^/]+)/.exec(path);
    if (held && !this.holds(`${held[1]}/${held[2]}`)) {
      if (!this.#foreign) throw new Refusal(404, 'Not Found');
      return this.#foreign(
        new Request(url, { method, headers: request.headers, ...(bytes.length && { body: bytes }) }),
      );
    }
    const found = this.router.match(method, path);
    if (found === undefined) throw new Refusal(404, `Not Found (the fake GitHub has no route for ${method} ${path})`);
    if (found === 'method') throw new Refusal(404, 'Not Found');
    const repo = found.params.owner && found.params.repo ? `${found.params.owner}/${found.params.repo}` : undefined;
    const call: Call = {
      method,
      path,
      params: found.params,
      query: url.searchParams,
      headers: request.headers,
      body,
      bytes,
      caller,
      repo,
    };
    return found.route.handler(call);
  }

  /** `github.com` itself: the pushes the hooks ask about, and a run's or a job's page, which only names itself. */
  async #web(request: Request, url: URL): Promise<Response> {
    const hook = /^\/_sim\/(pre|post)-receive\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (hook && request.method === 'POST') {
      const asked = (await request.json()) as {
        token?: string;
        updates: { before: string; after: string; ref: string }[];
        objectEnv?: Record<string, string>;
      };
      const repo = `${hook[2]}/${hook[3]}`;
      if (hook[1] === 'pre') {
        const refused = this.receive(repo, asked.token, asked.updates, asked.objectEnv ?? {});
        return plain({ ok: refused === undefined, message: refused ?? '' });
      }
      this.sync();
      return plain({ ok: true, message: '' });
    }
    if (this.#foreign) return this.#foreign(request);
    return new Response('Not Found', { status: 404 });
  }
}

/** Where an artifact's download redirects to: GitHub's storage, which the link's own grant lets through. */
export const ARTIFACT_HOST = 'productionresultssa0.blob.core.windows.net';

function plain(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function isAncestorWith(repo: Repository, ancestor: string, of: string, env: Record<string, string>): boolean {
  try {
    repo.git.run(['merge-base', '--is-ancestor', ancestor, of], { env });
    return true;
  } catch {
    return false;
  }
}

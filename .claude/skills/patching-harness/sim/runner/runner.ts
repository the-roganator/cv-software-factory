/**
 * GitHub Actions, simulated: for each event the fake GitHub says happened, the workflow files of the repository at the
 * event's commit are read from its bare repository and every workflow the event starts is run as GitHub runs it. Its
 * concurrency group first, then its jobs in the order their `needs` allow, each judged by its `if:`, each step by bash
 * or, for the few actions the workflows use, natively; a job that calls a reusable workflow runs that workflow's jobs,
 * read from the repository and commit it names, with the inputs and secrets it passes. Every run, job, check,
 * annotation and artifact is recorded in the fake GitHub through its `RunnerGitHub` methods, so the code under test
 * reads them back through the API as it reads GitHub's.
 *
 * Runs are real processes in real time. Time inside them is the simulation's: each process is started with
 * `SIM_CLOCK_OFFSET_MS`, the clock's time less the real time as it starts, which the preload moves `Date` by. Nothing a
 * step starts reaches the network: its fetches go to the gateway, which answers from the fakes or refuses, its proxy
 * refuses, and git may use `file` alone.
 *
 * The jobs whose work is outside the simulation are stubs (`stubs.ts`), each concluding as the orchestrator says.
 * Anything a workflow asks that the runner does not do fails loudly with a `WorkflowError` naming the file, the line and
 * the construct, rather than run differently from GitHub.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, globSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GitHubEvent, HostHandler, Permission, RunnerGitHub, RunRecord, SimClock, WorldPort } from '../ports.ts';
import { timed } from '../profile.ts';
import { ActionFailed } from './action.ts';
import { ACTIONS, actionName } from './actions/index.ts';
import { type Annotation, CommandReader, mask, readPairs, readPath } from './commands.ts';
import { Concurrency } from './concurrency.ts';
import { findMise, PRELOAD, processEnvironment, SHIMS } from './environment.ts';
import { type Where, WorkflowError } from './errors.ts';
import { condition, interpolate, type Scope, type Status, stringify, value } from './expressions.ts';
import { Gateway, RefusingProxy } from './gateway.ts';
import { Bare } from './git.ts';
import { type Combination, combinationName, expand } from './matrix.ts';
import { killAll, runScript } from './steps.ts';
import { STUBBED, type StubbedJob, type StubRule, type Stubs, stubRule } from './stubs.ts';
import { accepts, assertSupported } from './support.ts';
import { type Occasion, occasion, starts } from './triggers.ts';
import {
  ancestors,
  type Job,
  type Located,
  narrowed,
  readWorkflow,
  type Step,
  scopes,
  type Trigger,
  type Workflow,
} from './workflow.ts';

export interface RunnerOptions {
  github: RunnerGitHub;
  world: WorldPort;
  clock: SimClock;
  /** The simulation's folder for this run of it; the runner keeps its own files under `<root>/runner`. */
  root: string;
  /** The orchestrator's conclusion for each stubbed job; every one succeeds when not given. */
  stubs?: Stubs;
  /** The jobs stubbed, `STUBBED` when not given. */
  stubbed?: StubRule[];
  /** Fakes beyond the world's, by host: the fake GitHub's `api.github.com` among them. */
  hosts?: Map<string, HostHandler>;
  /** The Mac's mise tools' folders; `mise bin-paths` in the simulation's own checkout when not given. */
  toolPaths?: string[];
  /** Where the runner says what it does, a line at a time; nowhere when not given. */
  log?: (line: string) => void;
  /**
   * How it says which of its work runs side by side, for a clock that moves only while none of it is awake (the
   * orchestrator's loop): each of an event's runs, each of a run's jobs and each combination of a matrix is forked,
   * and each wait on them, or on a turn in a concurrency group, is a wait. Plain promises when not given.
   */
  strands?: Strands;
}

/** Work run side by side, as the runner tells its clock (`RunnerOptions.strands`). */
export interface Strands {
  fork<T>(work: () => Promise<T>): Promise<T>;
  wait<T>(other: Promise<T>): Promise<T>;
}

const PLAIN: Strands = { fork: (work) => work(), wait: (other) => other };

export type Conclusion = 'success' | 'failure' | 'cancelled' | 'skipped';

export interface StepDetail {
  name: string;
  outcome: Conclusion;
  conclusion: Conclusion;
}

export interface JobDetail {
  id: number;
  /** Its check run's name. */
  name: string;
  /** The job's id in the workflow that writes it, and that workflow. */
  job: string;
  workflow: string;
  conclusion: Conclusion;
  stubbed: string | undefined;
  steps: StepDetail[];
  outputs: Record<string, string>;
  log: string;
  summary: string;
  annotations: Annotation[];
}

/** A run as the runner saw it: more than GitHub's API gives back, for a scenario to read. */
export interface RunDetail extends RunRecord {
  repo: string;
  workflow: string;
  name: string;
  displayTitle: string;
  event: GitHubEvent['name'];
  headSha: string;
  conclusion: 'success' | 'failure' | 'cancelled' | undefined;
  jobs: JobDetail[];
}

const ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
const ARCH = process.arch === 'arm64' ? 'ARM64' : 'X64';
/** GitHub's limit on a job that names none, in minutes. */
const JOB_TIMEOUT_MINUTES = 360;
/** The events on which a run Dependabot starts has a read-only token and no Actions secrets. */
const DEPENDABOT_EVENTS = new Set(['push', 'pull_request', 'pull_request_review', 'merge_group']);
/** GitHub's limit on workflows calling workflows. */
const CALL_DEPTH = 10;

/**
 * The real time, from the process's monotonic clock and its start: the simulation's own process puts its virtual
 * clock behind `Date`, and a step's offset is the virtual time less this.
 */
const realNow = () => performance.timeOrigin + performance.now();

/** The Mac's mise tools, as the simulation's own checkout resolves them. */
export function macTools(cwd = ROOT): string[] {
  const out = execFileSync(findMise(), ['bin-paths'], {
    cwd,
    encoding: 'utf8',
    env: { HOME: process.env.HOME ?? '', PATH: '/usr/bin:/bin', MISE_OFFLINE: '1', MISE_YES: '1' },
  });
  return out.split('\n').filter(Boolean);
}

/** A reusable workflow a job calls, read where its `uses:` says. */
interface Resolved {
  called: Workflow;
  call: Trigger;
  repository: string;
  sha: string;
  /** `job.workflow_ref`'s ref: the commit, or the branch or tag the call names. */
  ref: string;
}

interface Result {
  result: Conclusion;
  outputs: Record<string, string>;
}

/** One run, while it runs. */
class Run {
  readonly detail: RunDetail;
  readonly occasion: Occasion;
  readonly folder: string;
  readonly eventPath: string;
  readonly controller = new AbortController();
  cancelledWhy: string | undefined;
  /** The run's own workflow, whose name and ref a called workflow's jobs see in `github` too. */
  readonly workflow: Workflow;
  constructor(detail: RunDetail, occasion: Occasion, workflow: Workflow, folder: string) {
    this.detail = detail;
    this.workflow = workflow;
    this.occasion = occasion;
    this.folder = folder;
    mkdirSync(folder, { recursive: true });
    this.eventPath = join(folder, 'event.json');
    writeFileSync(this.eventPath, JSON.stringify(occasion.event.payload, null, 2));
  }
  cancel(why: string) {
    if (this.cancelledWhy !== undefined) return;
    this.cancelledWhy = why;
    this.controller.abort(why);
  }
  get cancelled() {
    return this.cancelledWhy !== undefined;
  }
}

/** A workflow's jobs as one level of a run sees them: the run's own workflow, or one a job calls. */
interface Level {
  workflow: Workflow;
  /** `job.workflow_repository`, `job.workflow_sha`, `job.workflow_ref`: where the workflow file was read. */
  repository: string;
  sha: string;
  ref: string;
  /** What a called workflow's check names start with: `caller / `. */
  prefix: string;
  inputs: Record<string, unknown>;
  /** The secrets a job of this level has, in the environment it names. */
  secrets(environment: string | undefined): Record<string, string>;
  /** The permissions a job of this level may have at most: its caller's. */
  cap: Record<string, Permission> | undefined;
  depth: number;
}

export class Runner {
  readonly github: RunnerGitHub;
  readonly world: WorldPort;
  readonly clock: SimClock;
  readonly root: string;
  readonly gateway: Gateway;
  readonly proxy = new RefusingProxy();
  private readonly stubs: Stubs;
  private readonly stubbed: StubRule[];
  private readonly toolPaths: string[];
  private readonly concurrency = new Concurrency();
  private readonly strands: Strands;
  private readonly details = new Map<number, RunDetail>();
  private readonly active = new Map<number, Run>();
  private readonly calls = new Map<string, Promise<Resolved | string>>();
  private readonly say: (line: string) => void;
  private gitRootCache: string | undefined;
  private readonly hosts: Map<string, HostHandler>;

  constructor(options: RunnerOptions) {
    this.github = options.github;
    this.world = options.world;
    this.clock = options.clock;
    this.root = join(options.root, 'runner');
    this.stubs = options.stubs ?? (() => ({ conclusion: 'success' }));
    this.stubbed = options.stubbed ?? STUBBED;
    this.toolPaths = options.toolPaths ?? macTools();
    this.say = options.log ?? (() => {});
    this.strands = options.strands ?? PLAIN;
    this.hosts = options.hosts ?? new Map();
    this.gateway = new Gateway();
    this.registerHosts();
    mkdirSync(this.root, { recursive: true });
  }

  /** Puts the world's fakes and the others behind the gateway, as they stand: a scenario may add a host as it goes. */
  private registerHosts() {
    for (const [host, handler] of this.world.handlers()) this.gateway.register(host, handler);
    for (const [host, handler] of this.hosts) this.gateway.register(host, handler);
  }

  /** Starts the gateway and the refusing proxy, which every step's process is pointed at. */
  async start() {
    await this.gateway.start();
    await this.proxy.start();
  }

  /** Stops every run still going, and every process its steps started, then the gateway and the proxy. */
  async stop() {
    for (const detail of this.details.values()) this.active.get(detail.id)?.cancel('the runner stopped');
    killAll();
    await this.gateway.stop();
    await this.proxy.stop();
  }

  /**
   * Every run it ran, for a runner of another run to take up (`restore`), with the Actions caches its folder holds
   * (`cacheFolder`), which the caller copies. Taken with nothing under way: a run still going has no ending to keep.
   */
  snapshot(): RunDetail[] {
    if (this.active.size) throw new Error(`The runner is running ${[...this.active.keys()].join(', ')}.`);
    return this.runs();
  }

  /** Takes up the runs another run's runner ran (`snapshot`), before this one has run any. */
  restore(runs: RunDetail[]): void {
    if (this.details.size) throw new Error('A runner takes up another run only before it runs anything.');
    for (const run of runs) this.details.set(run.id, run);
  }

  /** Where Actions' caches are kept (`actions/cache`), by repository and scope. */
  get cacheFolder(): string {
    return join(this.root, 'caches');
  }

  /** A run the runner ran, with its jobs, their steps, logs and outputs. */
  run(id: number): RunDetail | undefined {
    return this.details.get(id);
  }

  /** Every run the runner ran, oldest first. */
  runs(): RunDetail[] {
    return [...this.details.values()];
  }

  /**
   * The environment of a process the simulation starts outside any job (a scenario's own tool, as the harness's forge),
   * fenced as a step's is: the shims first on `PATH` (then `extraPath`, then the Mac's mise tools), the preload, the
   * gateway, the refusing proxy, git's rewrite to the bare repositories of `repo`'s fake, the simulation's time, and a
   * `HOME` and `TMPDIR` of its own under the runner's folder. `env` goes on top, a secret among it kept only as given.
   */
  toolEnvironment(
    name: string,
    repo: string,
    env: Record<string, string> = {},
    extraPath: string[] = [],
  ): Record<string, string> {
    const dir = join(this.root, 'tools', name);
    return processEnvironment(
      {
        root: this.root,
        home: join(dir, 'home'),
        tmp: join(dir, 'tmp'),
        shimDirs: [this.world.shimDir(), SHIMS],
        toolPaths: this.toolPaths,
        extraPath,
        gateway: this.gateway.url,
        token: this.gateway.token,
        proxy: this.proxy.url,
        clockOffsetMs: this.clock.now() - realNow(),
        preload: PRELOAD,
        gitRoot: this.gitRoot(repo),
      },
      env,
    );
  }

  /** The crons the default branch's workflows run on, for whatever fires `schedule` events. */
  async schedules(repo: string): Promise<{ workflow: string; cron: string }[]> {
    const bare = new Bare(this.github.gitDir(repo));
    const branch = await bare.defaultBranch();
    const sha = await bare.resolve(`refs/heads/${branch}`);
    if (!sha) return [];
    const out: { workflow: string; cron: string }[] = [];
    for (const file of await bare.workflows(sha)) {
      const workflow = readWorkflow(file, (await bare.read(sha, file)) ?? '');
      for (const cron of workflow.on.get('schedule')?.crons ?? []) out.push({ workflow: file, cron });
    }
    return out;
  }

  /**
   * Runs everything one event starts, each run to its end, and gives the runs in the order GitHub lists the workflow
   * files. A run's own completion is an event of its own (`workflow_run`), which the fake GitHub says and the caller
   * hands back here.
   */
  async handle(event: GitHubEvent): Promise<RunRecord[]> {
    this.registerHosts();
    const bare = new Bare(this.github.gitDir(event.repo));
    const found = await occasion(event, bare);
    if ('nothing' in found) {
      this.say(`${event.repo} ${event.name}: nothing runs, as ${found.nothing}`);
      return [];
    }
    const runs: Promise<RunRecord>[] = [];
    for (const file of await bare.workflows(found.sha)) {
      const text = (await bare.read(found.sha, file)) ?? '';
      const workflow = readWorkflow(file, text);
      if (!starts(workflow, found)) continue;
      assertSupported(workflow, this.stubbed);
      runs.push(this.strands.fork(() => this.startRun(workflow, found)));
    }
    return this.strands.wait(Promise.all(runs));
  }

  /** The folder holding every `owner/name.git`, from where the fake GitHub keeps a repository it holds. */
  private gitRoot(repo: string): string {
    if (this.gitRootCache) return this.gitRootCache;
    const dir = this.github.gitDir(repo);
    const suffix = `/${repo}.git`;
    if (!dir.endsWith(suffix)) throw new Error(`the fake GitHub keeps ${repo} at ${dir}, not <root>${suffix}`);
    this.gitRootCache = dir.slice(0, -suffix.length);
    return this.gitRootCache;
  }

  private async startRun(workflow: Workflow, occasion: Occasion): Promise<RunRecord> {
    const repo = occasion.event.repo;
    const record = this.github.createRun(repo, {
      workflowPath: workflow.file,
      name: workflow.name,
      event: occasion.event.name,
      headSha: occasion.headSha,
      headBranch: occasion.headBranch,
      actor: occasion.actor,
    });
    const detail: RunDetail = {
      ...record,
      repo,
      workflow: workflow.file,
      name: workflow.name,
      displayTitle: '',
      event: occasion.event.name,
      headSha: occasion.headSha,
      conclusion: undefined,
      jobs: [],
    };
    this.details.set(record.id, detail);
    const run = new Run(detail, occasion, workflow, join(this.root, 'runs', String(record.id)));
    this.active.set(record.id, run);
    const vars = this.github.variables(repo);
    const inputs = this.dispatchInputs(workflow, occasion);
    const github = this.githubContext(run, '');
    const scope = (where: Where): Scope => ({ contexts: { github, inputs, vars }, where });
    detail.displayTitle = workflow.runName
      ? interpolate(workflow.runName.value, scope(workflow.runName.where))
      : this.defaultTitle(occasion, workflow);
    if (detail.displayTitle === '') detail.displayTitle = this.defaultTitle(occasion, workflow);

    // What GitHub checks as it makes the run: every workflow it calls, found, and called as it declares.
    const problem = await this.callProblem(workflow, repo, occasion.sha, undefined, 0);
    if (problem) {
      this.say(`${repo} ${workflow.file} #${record.id}: ${problem}`);
      this.github.annotate(record.id, [{ level: 'failure', message: problem }]);
      detail.conclusion = 'failure';
      this.github.completeRun(record.id, 'failure');
      return record;
    }

    let release: (() => void) | undefined;
    if (workflow.concurrency) {
      const group = interpolate(workflow.concurrency.group.value, scope(workflow.concurrency.group.where));
      const cancel = this.truth(
        workflow.concurrency.cancelInProgress,
        scope(workflow.concurrency.cancelInProgress.where),
      );
      release = await this.acquire(`${repo}\n${group}`, cancel, (why) => run.cancel(why), run.detail.id);
      if (!release) {
        this.say(`${repo} ${workflow.file} #${record.id}: ${run.cancelledWhy ?? 'replaced'}`);
        detail.conclusion = 'cancelled';
        this.github.completeRun(record.id, 'cancelled');
        return record;
      }
    }
    this.github.startRun(record.id);
    this.say(`${repo} ${workflow.file} #${record.id} (${occasion.event.name}) starts`);
    try {
      const level: Level = {
        workflow,
        repository: repo,
        sha: occasion.sha,
        ref: occasion.ref,
        prefix: '',
        inputs,
        secrets: (environment) => this.github.secrets(repo, environment),
        cap: undefined,
        depth: 0,
      };
      const results = await timed('workflow', `${workflow.file} (${occasion.event.name})`, () =>
        this.runJobs(run, level),
      );
      const all = [...results.values()].map((result) => result.result);
      detail.conclusion = run.cancelled
        ? 'cancelled'
        : all.includes('failure')
          ? 'failure'
          : all.includes('cancelled')
            ? 'cancelled'
            : 'success';
    } catch (error) {
      // The runner cannot go on as GitHub would: whatever of the run still runs is stopped, and the error goes to the
      // caller, which stops the simulation. The run is left unfinished in the fake GitHub, as no verdict stands on it.
      run.cancel(`the runner stopped: ${(error as Error).message}`);
      throw error;
    } finally {
      release?.();
    }
    this.active.delete(record.id);
    this.say(`${repo} ${workflow.file} #${record.id}: ${detail.conclusion}`);
    this.github.completeRun(record.id, detail.conclusion ?? 'failure');
    return record;
  }

  /** GitHub's title for a run whose workflow names none: a pull request's title, a push's commit, or the workflow's name. */
  private defaultTitle(occasion: Occasion, workflow: Workflow): string {
    const payload = occasion.event.payload as Record<string, Record<string, unknown> | undefined>;
    const pull = payload.pull_request;
    if (pull && typeof pull.title === 'string') return pull.title;
    const head = payload.head_commit as { message?: string } | undefined;
    if (occasion.event.name === 'push' && head?.message) return head.message.split('\n')[0] ?? '';
    return workflow.name;
  }

  /** `workflow_dispatch`'s inputs, typed as the workflow declares them. */
  private dispatchInputs(workflow: Workflow, occasion: Occasion): Record<string, unknown> {
    if (occasion.event.name !== 'workflow_dispatch') return {};
    const given = (occasion.event.payload.inputs ?? {}) as Record<string, unknown>;
    const declared = workflow.on.get('workflow_dispatch')?.inputs ?? {};
    const out: Record<string, unknown> = {};
    for (const [name, input] of Object.entries(declared)) {
      const raw = name in given ? given[name] : input.default;
      out[name] = input.type === 'boolean' ? raw === true || raw === 'true' : raw === undefined ? '' : raw;
    }
    return out;
  }

  /** The `github` context a job sees: the run's, which a called workflow's jobs share. */
  private githubContext(run: Run, job: string, token = ''): Record<string, unknown> {
    const { occasion, workflow } = run;
    const repo = occasion.event.repo;
    const refName = occasion.ref.replace(/^refs\/(heads|tags)\//, '');
    return {
      action: '',
      action_path: '',
      actor: occasion.actor,
      actor_id: '',
      api_url: 'https://api.github.com',
      base_ref: occasion.baseRef,
      event: occasion.event.payload,
      event_name: occasion.event.name,
      event_path: run.eventPath,
      graphql_url: 'https://api.github.com/graphql',
      head_ref: occasion.headRef,
      job,
      ref: occasion.ref,
      ref_name: occasion.ref.startsWith('refs/pull/')
        ? occasion.ref.replace(/^refs\/pull\/(\d+)\/merge$/, '$1/merge')
        : refName,
      ref_protected: false,
      ref_type: occasion.ref.startsWith('refs/tags/') ? 'tag' : 'branch',
      repository: repo,
      repository_owner: repo.split('/')[0],
      repositoryUrl: `git://github.com/${repo}.git`,
      retention_days: '90',
      run_id: String(run.detail.id),
      run_number: String(run.detail.runNumber),
      run_attempt: String(run.detail.attempt),
      secret_source: 'Actions',
      server_url: 'https://github.com',
      sha: occasion.sha,
      token,
      triggering_actor: occasion.actor,
      workflow: workflow.name,
      workflow_ref: `${repo}/${workflow.file}@${occasion.ref}`,
      workflow_sha: occasion.sha,
      workspace: '',
    };
  }

  private truth(located: Located<boolean | string>, scope: Scope): boolean {
    if (typeof located.value === 'boolean') return located.value;
    const got = value(located.value, scope);
    return got === true || got === 'true';
  }

  /** A turn in a concurrency group, which another run may hold meanwhile: a wait on it (`Concurrency.acquire`). */
  private acquire(...args: Parameters<Concurrency['acquire']>): ReturnType<Concurrency['acquire']> {
    return this.strands.wait(this.concurrency.acquire(...args));
  }

  /** A level's jobs, each started once its needs are done, side by side as GitHub runs them. */
  private async runJobs(run: Run, level: Level): Promise<Map<string, Result>> {
    const results = new Map<string, Result>();
    const waiting = new Map(level.workflow.jobs.map((job) => [job.id, job]));
    const running = new Map<string, Promise<void>>();
    while (waiting.size > 0 || running.size > 0) {
      for (const [id, job] of waiting) {
        if (job.needs.every((need) => results.has(need))) {
          waiting.delete(id);
          running.set(
            id,
            this.strands
              .fork(() => this.runJob(run, level, job, results))
              .then((result) => {
                results.set(id, result);
                running.delete(id);
              }),
          );
        }
      }
      if (running.size === 0) break;
      await this.strands.wait(Promise.race(running.values()));
    }
    return results;
  }

  /** The status functions for a job's `if:`: over every job it needs, directly or not. */
  private jobStatus(run: Run, level: Level, job: Job, results: Map<string, Result>): Status {
    const before = [...ancestors(level.workflow, job.id)].map((id) => results.get(id)?.result);
    return {
      success: () => !run.cancelled && before.every((result) => result === 'success'),
      failure: () => before.some((result) => result === 'failure'),
      cancelled: () => run.cancelled,
    };
  }

  private async runJob(run: Run, level: Level, job: Job, results: Map<string, Result>): Promise<Result> {
    const needs: Record<string, unknown> = {};
    for (const need of job.needs) {
      const result = results.get(need) as Result;
      needs[need] = { result: result.result, outputs: result.outputs };
    }
    const vars = this.github.variables(run.occasion.event.repo);
    const github = this.githubContext(run, job.id);
    const status = this.jobStatus(run, level, job, results);
    const ifScope: Scope = {
      contexts: { github, needs, vars, inputs: level.inputs },
      status,
      where: job.if?.where ?? job.where,
    };
    const baseName = job.name && !/\$\{\{/.test(job.name.value) ? job.name.value : job.id;
    if (!condition(job.if?.value ?? 'success()', ifScope)) {
      this.skipJob(run, level, job, `${level.prefix}${baseName}`);
      return { result: 'skipped', outputs: {} };
    }

    // A matrix's combinations, each a job of its own.
    let combinations: (Combination | undefined)[] = [undefined];
    let failFast = true;
    if (job.strategy) {
      const strategyScope: Scope = {
        contexts: { github, needs, vars, inputs: level.inputs },
        where: job.strategy.matrix.where,
      };
      const matrix = this.evaluateDeep(job.strategy.matrix.value, strategyScope);
      try {
        combinations = expand(matrix);
      } catch (error) {
        throw new WorkflowError(job.strategy.matrix.where, (error as Error).message);
      }
      if (job.strategy.failFast) failFast = this.truth(job.strategy.failFast, strategyScope);
      if (combinations.length === 0) {
        throw new WorkflowError(job.strategy.matrix.where, `job \`${job.id}\`'s matrix has no combination`);
      }
    }
    const strategyOf = (index: number) => ({
      'fail-fast': failFast,
      'job-index': index,
      'job-total': combinations.length,
      'max-parallel': combinations.length,
    });
    const siblings = new AbortController();
    const one = async (combination: Combination | undefined, index: number): Promise<Result> => {
      const matrix = combination ?? {};
      const scope: Scope = {
        contexts: { github, needs, vars, inputs: level.inputs, matrix, strategy: strategyOf(index) },
        where: job.name?.where ?? job.where,
      };
      let name = job.name ? interpolate(job.name.value, scope) : job.id;
      if (combination && !(job.name && /matrix\./i.test(job.name.value))) name = combinationName(name, combination);
      name = `${level.prefix}${name}`;
      const result = await this.runOne(run, level, job, { needs, matrix, strategy: strategyOf(index), name }, siblings);
      if (failFast && result.result === 'failure' && combination) siblings.abort('a sibling of the matrix failed');
      return result;
    };
    const all = await this.strands.wait(
      Promise.all(combinations.map((combination, index) => this.strands.fork(() => one(combination, index)))),
    );
    const outputs = Object.assign({}, ...all.map((result) => result.outputs)) as Record<string, string>;
    const conclusions = all.map((result) => result.result);
    const result: Conclusion = conclusions.includes('failure')
      ? 'failure'
      : conclusions.includes('cancelled')
        ? 'cancelled'
        : conclusions.every((conclusion) => conclusion === 'skipped')
          ? 'skipped'
          : 'success';
    return { result, outputs };
  }

  /** A matrix's value with every expression in it evaluated: a whole matrix may be one `fromJSON`. */
  private evaluateDeep(raw: unknown, scope: Scope): unknown {
    if (typeof raw === 'string') return value(raw, scope);
    if (Array.isArray(raw)) return raw.map((item) => this.evaluateDeep(item, scope));
    if (raw && typeof raw === 'object') {
      return Object.fromEntries(Object.entries(raw).map(([key, item]) => [key, this.evaluateDeep(item, scope)]));
    }
    return raw;
  }

  private skipJob(run: Run, level: Level, job: Job, name: string) {
    const created = this.github.createJob(run.detail.id, name);
    this.github.completeJob(created.id, 'skipped', [], '');
    this.check(run, name, 'completed', 'skipped');
    run.detail.jobs.push({
      id: created.id,
      name,
      job: job.id,
      workflow: level.workflow.file,
      conclusion: 'skipped',
      stubbed: undefined,
      steps: [],
      outputs: {},
      log: '',
      summary: '',
      annotations: [],
    });
  }

  private check(run: Run, name: string, status: 'in_progress' | 'completed', conclusion?: Conclusion) {
    this.github.setCheck(run.occasion.event.repo, run.occasion.headSha, {
      name,
      app: 'github-actions',
      status,
      ...(conclusion ? { conclusion } : {}),
    });
  }

  /** One job, or one combination of a matrix's, after its `if:` passed. */
  private async runOne(
    run: Run,
    level: Level,
    job: Job,
    given: { needs: Record<string, unknown>; matrix: Record<string, unknown>; strategy: unknown; name: string },
    siblings: AbortController,
  ): Promise<Result> {
    const repo = run.occasion.event.repo;
    const vars = this.github.variables(repo);
    const github = this.githubContext(run, job.id);
    const scope = (where: Where): Scope => ({
      contexts: {
        github,
        needs: given.needs,
        vars,
        inputs: level.inputs,
        matrix: given.matrix,
        strategy: given.strategy,
      },
      where,
    });

    // Its concurrency group, which a newer job of the same group replaces it in while it waits.
    let release: (() => void) | undefined;
    const cancelJob = new AbortController();
    const onRunCancel = () => cancelJob.abort(run.cancelledWhy);
    run.controller.signal.addEventListener('abort', onRunCancel, { once: true });
    const onSibling = () => cancelJob.abort('a sibling of the matrix failed');
    siblings.signal.addEventListener('abort', onSibling, { once: true });
    if (run.cancelled) cancelJob.abort(run.cancelledWhy);
    try {
      if (job.concurrency) {
        const group = interpolate(job.concurrency.group.value, scope(job.concurrency.group.where));
        const cancel = this.truth(job.concurrency.cancelInProgress, scope(job.concurrency.cancelInProgress.where));
        release = await this.acquire(`${repo}\n${group}`, cancel, (why) => cancelJob.abort(why), run.detail.id);
        if (!release) {
          const created = this.github.createJob(run.detail.id, given.name);
          const why = String(cancelJob.signal.reason ?? 'replaced in its concurrency group');
          this.github.completeJob(created.id, 'cancelled', [], why);
          this.check(run, given.name, 'completed', 'cancelled');
          run.detail.jobs.push(this.emptyDetail(created.id, given.name, job, level, 'cancelled', why));
          return { result: 'cancelled', outputs: {} };
        }
      }
      if (cancelJob.signal.aborted) {
        const created = this.github.createJob(run.detail.id, given.name);
        this.github.completeJob(created.id, 'cancelled', [], String(cancelJob.signal.reason));
        this.check(run, given.name, 'completed', 'cancelled');
        run.detail.jobs.push(this.emptyDetail(created.id, given.name, job, level, 'cancelled', ''));
        return { result: 'cancelled', outputs: {} };
      }

      const rule = stubRule(level.workflow.file, job.id, this.stubbed);
      if (rule) return await this.runStub(run, level, job, given, rule);
      if (job.uses) return await this.runCall(run, level, job, given, cancelJob.signal);
      return await timed('job', `${level.workflow.file}: ${job.id}`, () =>
        this.runSteps(run, level, job, given, cancelJob),
      );
    } finally {
      release?.();
      run.controller.signal.removeEventListener('abort', onRunCancel);
      siblings.signal.removeEventListener('abort', onSibling);
    }
  }

  private emptyDetail(
    id: number,
    name: string,
    job: Job,
    level: Level,
    conclusion: Conclusion,
    log: string,
  ): JobDetail {
    return {
      id,
      name,
      job: job.id,
      workflow: level.workflow.file,
      conclusion,
      stubbed: undefined,
      steps: [],
      outputs: {},
      log,
      summary: '',
      annotations: [],
    };
  }

  private async runStub(
    run: Run,
    level: Level,
    job: Job,
    given: { needs: Record<string, unknown>; matrix: Record<string, unknown>; name: string },
    rule: StubRule,
  ): Promise<Result> {
    const created = this.github.createJob(run.detail.id, given.name);
    this.check(run, given.name, 'in_progress');
    const verdict = await this.stubs({
      repo: run.occasion.event.repo,
      workflow: level.workflow.file,
      workflowRepository: level.repository,
      workflowSha: level.sha,
      job: job.id,
      name: given.name,
      event: run.occasion.event,
      headSha: run.occasion.headSha,
      sha: run.occasion.sha,
      ref: run.occasion.ref,
      matrix: Object.keys(given.matrix).length > 0 ? given.matrix : undefined,
      needs: given.needs as StubbedJob['needs'],
      reason: rule.reason,
    });
    const log = verdict.log ?? `Stubbed by the simulation: ${rule.reason}.`;
    this.github.completeJob(created.id, verdict.conclusion, [], log);
    this.check(run, given.name, 'completed', verdict.conclusion);
    const outputs = verdict.outputs ?? {};
    run.detail.jobs.push({
      ...this.emptyDetail(created.id, given.name, job, level, verdict.conclusion, log),
      stubbed: rule.reason,
      outputs,
    });
    return { result: verdict.conclusion, outputs };
  }

  /** A called workflow, read from the repository and commit its `uses:` names; what is missing, when it is. */
  private resolveCall(repository: string, sha: string, uses: Located<string>): Promise<Resolved | string> {
    const key = `${repository}@${sha}:${uses.value}`;
    const known = this.calls.get(key);
    if (known) return known;
    const resolving = (async (): Promise<Resolved | string> => {
      const local = /^\.\/(\.github\/workflows\/[^@]+\.ya?ml)$/.exec(uses.value);
      const remote = /^([^/\s]+\/[^/\s]+)\/(\.github\/workflows\/[^@]+\.ya?ml)@(\S+)$/.exec(uses.value);
      let target: string;
      let ref: string;
      let file: string;
      if (local) [target, ref, file] = [repository, sha, local[1] as string];
      else if (remote) [target, file, ref] = [remote[1] as string, remote[2] as string, remote[3] as string];
      else throw new WorkflowError(uses.where, `\`uses: ${uses.value}\` is no reusable workflow the runner can read`);
      const dir = this.github.gitDir(target);
      if (!existsSync(dir)) return `${uses.value}: the repository ${target} is not found`;
      const bare = new Bare(dir);
      const isSha = /^[0-9a-f]{40}$/.test(ref);
      const tag = !isSha && !(await bare.resolve(`refs/heads/${ref}`)) && (await bare.resolve(`refs/tags/${ref}`));
      const at = isSha ? await bare.resolve(ref) : await bare.resolve(tag ? `refs/tags/${ref}` : `refs/heads/${ref}`);
      if (!at) return `${uses.value}: ${target} has no ${ref}`;
      const text = await bare.read(at, file);
      if (text === undefined) return `${uses.value}: ${target} has no ${file} at ${ref}`;
      const called = readWorkflow(file, text);
      const call = called.on.get('workflow_call');
      if (!call) return `${uses.value} is not a reusable workflow: it has no workflow_call`;
      assertSupported(called, this.stubbed);
      return {
        called,
        call,
        repository: target,
        sha: at,
        ref: isSha ? ref : tag ? `refs/tags/${ref}` : `refs/heads/${ref}`,
      };
    })();
    this.calls.set(key, resolving);
    return resolving;
  }

  /** What a job that calls a workflow may give that workflow's jobs: its own permissions, within its caller's. */
  private callerCap(level: { workflow: Workflow; cap: Record<string, Permission> | undefined }, job: Job) {
    const asked = job.permissions ?? level.workflow.permissions;
    if (!level.cap) return scopes(asked);
    return asked ? narrowed(level.cap, scopes(asked)) : level.cap;
  }

  /**
   * What fails a run as GitHub makes it, before any job runs: a called workflow that is not there, an input or secret
   * it does not declare or a required one not given, or a job of it asking for more than its caller gives.
   */
  private async callProblem(
    workflow: Workflow,
    repository: string,
    sha: string,
    cap: Record<string, Permission> | undefined,
    depth: number,
  ): Promise<string | undefined> {
    for (const job of workflow.jobs) {
      if (!job.uses || stubRule(workflow.file, job.id, this.stubbed)) continue;
      if (depth + 1 > CALL_DEPTH) return `${job.uses.value}: workflows call each other too deeply`;
      const resolved = await this.resolveCall(repository, sha, job.uses);
      if (typeof resolved === 'string') return resolved;
      const { called, call } = resolved;
      const where = `${workflow.file}, job ${job.id}`;
      const inputs = call.inputs ?? {};
      for (const name of Object.keys(job.with)) {
        if (!(name in inputs)) return `${where}: Invalid input, ${name} is not defined in the referenced workflow.`;
      }
      for (const [name, input] of Object.entries(inputs)) {
        if (input.required && input.default === undefined && !(name in job.with)) {
          return `${where}: Input ${name} is required, but not provided while calling.`;
        }
      }
      const secrets = call.secrets ?? {};
      if (job.secrets && job.secrets !== 'inherit') {
        for (const name of Object.keys(job.secrets)) {
          if (!(name in secrets)) return `${where}: Invalid secret, ${name} is not defined in the referenced workflow.`;
        }
        for (const [name, secret] of Object.entries(secrets)) {
          if (secret.required && !(name in job.secrets)) {
            return `${where}: Secret ${name} is required, but not provided while calling.`;
          }
        }
      }
      const allowed = this.callerCap({ workflow, cap }, job);
      const rank = { none: 0, read: 1, write: 2 } as const;
      for (const inner of called.jobs) {
        const asked = inner.permissions ?? called.permissions;
        if (inner.uses || !asked) continue;
        for (const [name, level] of Object.entries(scopes(asked))) {
          const given = allowed[name] ?? 'none';
          if (rank[level] > rank[given]) {
            return `${where}: The nested job '${inner.id}' is requesting '${name}: ${level}', but is only allowed '${name}: ${given}'.`;
          }
        }
      }
      const deeper = await this.callProblem(called, resolved.repository, resolved.sha, allowed, depth + 1);
      if (deeper) return deeper;
    }
    return undefined;
  }

  /** A job that calls a reusable workflow: that workflow's jobs, read where `uses:` says, run as a level of the run. */
  private async runCall(
    run: Run,
    level: Level,
    job: Job,
    given: { needs: Record<string, unknown>; matrix: Record<string, unknown>; strategy: unknown; name: string },
    signal: AbortSignal,
  ): Promise<Result> {
    const uses = job.uses as Located<string>;
    if (level.depth + 1 > CALL_DEPTH) throw new WorkflowError(uses.where, 'workflows call each other too deeply');
    const fail = (message: string): Result => {
      const created = this.github.createJob(run.detail.id, given.name);
      this.github.completeJob(created.id, 'failure', [], message);
      this.check(run, given.name, 'completed', 'failure');
      const annotation: Annotation = { level: 'failure', message, properties: {} };
      this.github.annotate(run.detail.id, [{ level: 'failure', message }]);
      run.detail.jobs.push({
        ...this.emptyDetail(created.id, given.name, job, level, 'failure', message),
        annotations: [annotation],
      });
      return { result: 'failure', outputs: {} };
    };
    const resolved = await this.resolveCall(level.repository, level.sha, uses);
    if (typeof resolved === 'string') return fail(resolved);
    const { called, call, repository, sha, ref } = resolved;

    const repo = run.occasion.event.repo;
    const vars = this.github.variables(repo);
    const github = this.githubContext(run, job.id);
    const scope = (where: Where): Scope => ({
      contexts: {
        github,
        needs: given.needs,
        vars,
        inputs: level.inputs,
        matrix: given.matrix,
        strategy: given.strategy,
      },
      where,
    });
    // Its inputs, as it declares them: what it does not declare, or a required one not given, failed the run as it
    // was made; a value of the wrong type fails the job that calls it, as on GitHub.
    const inputs: Record<string, unknown> = {};
    const declared = call.inputs ?? {};
    for (const [name, raw] of Object.entries(job.with)) {
      inputs[name] = typeof raw.value === 'string' ? value(raw.value, scope(raw.where)) : raw.value;
    }
    for (const [name, input] of Object.entries(declared)) {
      if (!(name in inputs)) {
        inputs[name] = input.default ?? (input.type === 'boolean' ? false : input.type === 'number' ? 0 : '');
      }
      const got = inputs[name];
      if (input.type === 'boolean' && typeof got !== 'boolean') {
        return fail(
          `The input ${name} of ${uses.value}: unexpected type of value '${stringify(got)}', expected type: Boolean.`,
        );
      }
      if (input.type === 'number' && (typeof got !== 'number' || Number.isNaN(got))) {
        return fail(
          `The input ${name} of ${uses.value}: unexpected type of value '${stringify(got)}', expected type: Number.`,
        );
      }
      if (input.type !== 'boolean' && input.type !== 'number')
        inputs[name] = typeof got === 'string' ? got : stringify(got);
    }
    // Its secrets: those the caller passes, by name or all with `inherit`, each resolved in the environment the called
    // job names, as GitHub resolves an environment's secret a caller passes by name.
    const passed = job.secrets;
    const secrets = (environment: string | undefined): Record<string, string> => {
      if (passed === undefined) return {};
      const caller = level.secrets(environment);
      if (passed === 'inherit') return caller;
      const out: Record<string, string> = {};
      for (const [name, secret] of Object.entries(passed)) {
        out[name] = interpolate(secret.value, {
          contexts: { ...scope(secret.where).contexts, secrets: caller },
          where: secret.where,
        });
      }
      return out;
    };
    const cap = this.callerCap(level, job);
    const inner: Level = {
      workflow: called,
      repository,
      sha,
      ref,
      prefix: `${given.name} / `,
      inputs,
      secrets,
      cap,
      depth: level.depth + 1,
    };
    // A called workflow's own concurrency group holds its jobs.
    let release: (() => void) | undefined;
    if (called.concurrency) {
      const innerScope: Scope = { contexts: { github, inputs, vars }, where: called.concurrency.group.where };
      const group = interpolate(called.concurrency.group.value, innerScope);
      const cancel = this.truth(called.concurrency.cancelInProgress, innerScope);
      release = await this.acquire(`${repo}\n${group}`, cancel, (why) => run.cancel(why), run.detail.id);
      if (!release) return { result: 'cancelled', outputs: {} };
    }
    try {
      if (signal.aborted) return { result: 'cancelled', outputs: {} };
      const results = await this.runJobs(run, inner);
      const jobs: Record<string, unknown> = {};
      for (const [id, result] of results) jobs[id] = { result: result.result, outputs: result.outputs };
      const outputs: Record<string, string> = {};
      for (const [name, output] of Object.entries(call.outputs ?? {})) {
        outputs[name] = interpolate(output.value, { contexts: { github, inputs, vars, jobs }, where: output.where });
      }
      const all = [...results.values()].map((result) => result.result);
      const result: Conclusion = all.includes('failure')
        ? 'failure'
        : all.includes('cancelled')
          ? 'cancelled'
          : 'success';
      return { result, outputs };
    } finally {
      release?.();
    }
  }

  /** A job's steps, in a workspace of its own, each process given the simulation's environment. */
  private async runSteps(
    run: Run,
    level: Level,
    job: Job,
    given: { needs: Record<string, unknown>; matrix: Record<string, unknown>; strategy: unknown; name: string },
    cancelJob: AbortController,
  ): Promise<Result> {
    if (job.unsupported.length > 0) {
      const [first] = job.unsupported as [Located<string>];
      throw new WorkflowError(first.where, `job \`${job.id}\`'s \`${first.value}\` is not done by the runner`);
    }
    const repo = run.occasion.event.repo;
    const { occasion } = run;
    const workflow = level.workflow;
    const created = this.github.createJob(run.detail.id, given.name);
    const folder = join(run.folder, String(created.id));
    const workspace = join(folder, 'workspace');
    const temp = join(folder, 'temp');
    const home = join(folder, 'home');
    const files = join(folder, 'files');
    const tmp = join(folder, 'tmp');
    for (const dir of [workspace, temp, home, files, tmp]) mkdirSync(dir, { recursive: true });

    const vars = this.github.variables(repo);
    const asked = job.permissions ?? workflow.permissions;
    // A called workflow's job that asks for none has its caller's.
    let permissions = level.cap ? (asked ? narrowed(level.cap, scopes(asked)) : level.cap) : scopes(asked);
    // A run Dependabot starts on its own events gets a read-only token and none of the Actions secrets, as on GitHub.
    const dependabot = occasion.actor === 'dependabot[bot]' && DEPENDABOT_EVENTS.has(occasion.event.name);
    if (dependabot) {
      permissions = Object.fromEntries(
        Object.entries(permissions).map(([name, level]) => [name, level === 'write' ? 'read' : level]),
      ) as Record<string, Permission>;
    }
    const token = this.github.jobToken(repo, permissions, run.detail.id);
    const baseScope = (where: Where, extra: Partial<Scope['contexts']> = {}): Scope => ({
      contexts: {
        github: this.githubContext(run, job.id, token),
        needs: given.needs,
        vars,
        inputs: level.inputs,
        matrix: given.matrix,
        strategy: given.strategy,
        ...extra,
      },
      where,
    });
    const environment = job.environment
      ? interpolate(job.environment.value, baseScope(job.environment.where))
      : undefined;
    const secrets = { ...(dependabot ? {} : level.secrets(environment)), GITHUB_TOKEN: token };
    const masks = new Set<string>([token, ...Object.values(secrets).filter((secret) => secret.length > 0)]);
    const github: Record<string, unknown> = { ...this.githubContext(run, job.id, token), workspace };
    const runnerContext = {
      os: 'Linux',
      arch: ARCH,
      name: 'simulation',
      temp,
      tool_cache: join(this.root, 'tool-cache'),
      environment: 'github-hosted',
      debug: '',
    };
    const jobContext = {
      status: 'success',
      workflow_repository: level.repository,
      workflow_sha: level.sha,
      workflow_ref: `${level.repository}/${workflow.file}@${level.ref}`,
      workflow_file_path: workflow.file,
      container: {},
      services: {},
    };
    const contexts = (extra: Partial<Scope['contexts']> = {}) => ({
      github,
      needs: given.needs,
      vars,
      inputs: level.inputs,
      matrix: given.matrix,
      strategy: given.strategy,
      secrets,
      runner: runnerContext,
      job: jobContext,
      ...extra,
    });
    // The workflow's env, then the job's: each evaluated where it stands.
    const env: Record<string, string> = {};
    for (const [name, raw] of Object.entries(workflow.env)) {
      env[name] = interpolate(raw.value, {
        contexts: { github, secrets, inputs: level.inputs, vars },
        where: raw.where,
      });
    }
    for (const [name, raw] of Object.entries(job.env)) {
      env[name] = interpolate(raw.value, { contexts: contexts(), where: raw.where });
    }
    const fromFiles: Record<string, string> = {};
    const extraPath: string[] = [];
    const steps: Record<string, { outputs: Record<string, string>; outcome: Conclusion; conclusion: Conclusion }> = {};
    const details: StepDetail[] = [];
    const log: string[] = [];
    const annotations: Annotation[] = [];
    let summary = '';
    let status: 'success' | 'failure' = 'success';
    const write = (line: string) => log.push(mask(line, masks));
    const annotate = (annotation: Annotation) => {
      annotations.push({ ...annotation, message: mask(annotation.message, masks) });
    };
    const hashFiles = (patterns: string[]) => hashFilesIn(workspace, patterns);

    this.check(run, given.name, 'in_progress');
    const jobTimeout = job.timeoutMinutes
      ? Number(
          typeof job.timeoutMinutes.value === 'number'
            ? job.timeoutMinutes.value
            : value(job.timeoutMinutes.value, baseScope(job.timeoutMinutes.where)),
        )
      : JOB_TIMEOUT_MINUTES;
    let timedOut = false;
    const jobTimer = setTimeout(() => {
      timedOut = true;
      cancelJob.abort(`the job ran past its ${jobTimeout} minutes`);
    }, jobTimeout * 60_000);
    const cancelled = () => cancelJob.signal.aborted;

    try {
      for (const step of job.steps) {
        jobContext.status = status;
        const stepStatus: Status = {
          success: () => status === 'success' && !cancelled(),
          failure: () => status === 'failure',
          cancelled: cancelled,
        };
        const stepEnv = { ...env, ...fromFiles };
        const stepScope = (where: Where): Scope => ({
          contexts: contexts({ steps, env: stepEnv }),
          status: stepStatus,
          hashFiles,
          where,
        });
        const name = this.stepName(step, stepScope);
        const runs = condition(step.if?.value ?? 'success()', stepScope(step.if?.where ?? step.where));
        if (!runs) {
          details.push({ name, outcome: 'skipped', conclusion: 'skipped' });
          if (step.id) steps[step.id] = { outputs: {}, outcome: 'skipped', conclusion: 'skipped' };
          continue;
        }
        write(
          `##[group]${step.run ? `Run ${step.run.value.split('\n')[0]?.trim() ?? ''}` : `Run ${step.uses?.value ?? ''}`}`,
        );
        for (const [key, raw] of Object.entries(step.env)) {
          stepEnv[key] = interpolate(raw.value, stepScope(raw.where));
        }
        const continueOnError = step.continueOnError
          ? this.truth(step.continueOnError, stepScope(step.continueOnError.where))
          : false;
        const stepTimeout = step.timeoutMinutes
          ? Number(
              typeof step.timeoutMinutes.value === 'number'
                ? step.timeoutMinutes.value
                : value(step.timeoutMinutes.value, stepScope(step.timeoutMinutes.where)),
            )
          : undefined;
        let outcome: Conclusion = 'success';
        let outputs: Record<string, string> = {};
        const prefix = `${step.index}`;
        const outputFile = join(files, `${prefix}.output`);
        const envFile = join(files, `${prefix}.env`);
        const pathFile = join(files, `${prefix}.path`);
        const summaryFile = join(files, `${prefix}.summary`);
        const stateFile = join(files, `${prefix}.state`);
        for (const file of [outputFile, envFile, pathFile, summaryFile, stateFile]) writeFileSync(file, '');
        const defaults: Record<string, string> = {
          CI: 'true',
          GITHUB_ACTION: step.id ?? `__run_${step.index}`,
          GITHUB_ACTIONS: 'true',
          GITHUB_ACTOR: occasion.actor,
          GITHUB_API_URL: 'https://api.github.com',
          GITHUB_BASE_REF: occasion.baseRef,
          GITHUB_ENV: envFile,
          GITHUB_EVENT_NAME: occasion.event.name,
          GITHUB_EVENT_PATH: run.eventPath,
          GITHUB_GRAPHQL_URL: 'https://api.github.com/graphql',
          GITHUB_HEAD_REF: occasion.headRef,
          GITHUB_JOB: job.id,
          GITHUB_OUTPUT: outputFile,
          GITHUB_PATH: pathFile,
          GITHUB_REF: occasion.ref,
          GITHUB_REF_NAME: String(github.ref_name),
          GITHUB_REF_PROTECTED: 'false',
          GITHUB_REF_TYPE: String(github.ref_type),
          GITHUB_REPOSITORY: repo,
          GITHUB_REPOSITORY_OWNER: String(github.repository_owner),
          GITHUB_RETENTION_DAYS: '90',
          GITHUB_RUN_ATTEMPT: String(run.detail.attempt),
          GITHUB_RUN_ID: String(run.detail.id),
          GITHUB_RUN_NUMBER: String(run.detail.runNumber),
          GITHUB_SERVER_URL: 'https://github.com',
          GITHUB_SHA: occasion.sha,
          GITHUB_STATE: stateFile,
          GITHUB_STEP_SUMMARY: summaryFile,
          GITHUB_TRIGGERING_ACTOR: occasion.actor,
          GITHUB_WORKFLOW: run.workflow.name,
          GITHUB_WORKFLOW_REF: String(github.workflow_ref),
          GITHUB_WORKFLOW_SHA: occasion.sha,
          GITHUB_WORKSPACE: workspace,
          RUNNER_ARCH: ARCH,
          RUNNER_ENVIRONMENT: 'github-hosted',
          RUNNER_NAME: 'simulation',
          RUNNER_OS: 'Linux',
          RUNNER_TEMP: temp,
          RUNNER_TOOL_CACHE: runnerContext.tool_cache,
        };
        // GitHub's own variables cannot be set by a workflow: they go last.
        const processEnv = processEnvironment(
          {
            root: this.root,
            home,
            tmp,
            shimDirs: [this.world.shimDir(), SHIMS],
            toolPaths: this.toolPaths,
            extraPath,
            gateway: this.gateway.url,
            token: this.gateway.token,
            proxy: this.proxy.url,
            clockOffsetMs: this.clock.now() - realNow(),
            preload: PRELOAD,
            gitRoot: this.gitRoot(repo),
          },
          { ...stepEnv, ...defaults },
        );
        const reader = new CommandReader();
        const onLine = (line: string) => {
          const said = reader.read(line);
          if (said.kind === 'mask') masks.add(said.value);
          else if (said.kind === 'annotation') {
            annotate(said.annotation);
            write(said.line);
          } else if (said.kind === 'refused') {
            annotate({ level: 'failure', message: said.why, properties: {} });
            write(`Error: ${said.why}`);
          } else write(said.line);
        };
        const stepSignal = cancelled() ? new AbortController().signal : cancelJob.signal;
        if (step.run) {
          const where = step.run.where;
          const script = interpolate(step.run.value, stepScope(where));
          const shell = step.shell?.value ?? job.defaults.shell?.value ?? workflow.defaults.shell?.value;
          const directory =
            step.workingDirectory ?? job.defaults.workingDirectory ?? workflow.defaults.workingDirectory;
          const cwd = directory
            ? resolve(workspace, interpolate(directory.value, stepScope(directory.where)))
            : workspace;
          if (!existsSync(cwd)) {
            outcome = 'failure';
            const message = `the working directory ${relative(workspace, cwd) || '.'} does not exist`;
            annotate({ level: 'failure', message, properties: {} });
            write(`Error: ${message}`);
          } else {
            const result = await timed('step', `${workflow.file} ${job.id}: ${name}`, () =>
              runScript({
                script,
                shell,
                where,
                cwd,
                env: processEnv,
                temp,
                timeoutMs: stepTimeout === undefined ? undefined : stepTimeout * 60_000,
                // A step that runs once the job is cancelled (`always()`, `cancelled()`) runs to its end, as on GitHub.
                signal: stepSignal,
                onLine,
              }),
            );
            if (result.cancelled) {
              outcome = 'cancelled';
              write('Error: The operation was canceled.');
            } else if (result.timedOut) {
              outcome = 'failure';
              const message = `The action '${name}' has timed out after ${stepTimeout} minutes.`;
              annotate({ level: 'failure', message, properties: {} });
              write(`Error: ${message}`);
            } else if (result.exitCode !== 0) {
              outcome = 'failure';
              const message = `Process completed with exit code ${result.exitCode ?? 'none'}.`;
              annotate({ level: 'failure', message, properties: {} });
              write(`Error: ${message}`);
            }
          }
        } else {
          const uses = step.uses as Located<string>;
          const action = ACTIONS[actionName(uses.value)];
          if (!action) {
            throw new WorkflowError(uses.where, `the action \`${uses.value}\` is not one the runner does`);
          }
          const inputs: Record<string, string> = {};
          for (const [key, raw] of Object.entries(step.with)) {
            if (!accepts(action.inputs, key)) {
              throw new WorkflowError(raw.where, `the action \`${uses.value}\` has no input \`${key}\``);
            }
            inputs[key] = interpolate(raw.value, stepScope(raw.where));
          }
          try {
            outputs = await timed('action', actionName(uses.value), () =>
              action.run({
                repo,
                defaultBranch: occasion.defaultBranch,
                runId: run.detail.id,
                github: this.github,
                clock: this.clock,
                sha: occasion.sha,
                ref: occasion.ref,
                baseRef: occasion.baseRef,
                workspace,
                temp,
                home,
                state: this.root,
                token,
                inputs,
                path: processEnv.PATH ?? '',
                gitRoot: this.gitRoot(repo),
                fetch: this.gateway.fetch,
                log: (line) => onLine(line),
                warn: (message) => onLine(`::warning::${message}`),
                mask: (secret) => masks.add(secret),
              }),
            );
          } catch (error) {
            if (!(error instanceof ActionFailed)) throw error;
            outcome = 'failure';
            annotate({ level: 'failure', message: error.message, properties: {} });
            write(`Error: ${error.message}`);
          }
        }
        // What the step wrote for the steps after it.
        try {
          for (const [key, got] of readPairs(readFileSync(outputFile, 'utf8'))) outputs[key] = got;
          for (const [key, got] of readPairs(readFileSync(envFile, 'utf8'))) {
            if (/^(GITHUB|RUNNER)_/.test(key) || key === 'NODE_OPTIONS') {
              write(`Warning: ${key} cannot be set by a step`);
            } else fromFiles[key] = got;
          }
        } catch (error) {
          outcome = 'failure';
          annotate({ level: 'failure', message: (error as Error).message, properties: {} });
        }
        for (const dir of readPath(readFileSync(pathFile, 'utf8'))) extraPath.unshift(dir);
        const said = readFileSync(summaryFile, 'utf8');
        if (said) summary += said.endsWith('\n') ? said : `${said}\n`;
        write('##[endgroup]');
        const conclusion: Conclusion = outcome === 'failure' && continueOnError ? 'success' : outcome;
        if (conclusion === 'failure') status = 'failure';
        details.push({ name, outcome, conclusion });
        if (step.id) steps[step.id] = { outputs, outcome, conclusion };
      }
    } finally {
      clearTimeout(jobTimer);
    }

    let conclusion: Conclusion = timedOut ? 'failure' : cancelled() ? 'cancelled' : status;
    if (timedOut) {
      const message = `The job has exceeded the maximum execution time of ${jobTimeout} minutes.`;
      annotate({ level: 'failure', message, properties: {} });
      write(`Error: ${message}`);
    }
    jobContext.status = conclusion;
    const outputs: Record<string, string> = {};
    for (const [name, raw] of Object.entries(job.outputs)) {
      const got = interpolate(raw.value, { contexts: contexts({ steps, env }), where: raw.where });
      if ([...masks].some((secret) => secret.length >= 2 && got.includes(secret))) {
        write(`Warning: Skip output '${name}' since it may contain secret.`);
        continue;
      }
      outputs[name] = got;
    }
    const continueOnError = job.continueOnError
      ? this.truth(job.continueOnError, baseScope(job.continueOnError.where))
      : false;
    if (annotations.length > 0) {
      this.github.annotate(
        run.detail.id,
        annotations.map((annotation) => ({ level: annotation.level, message: annotation.message })),
      );
    }
    const text = log.join('\n');
    this.github.completeJob(
      created.id,
      conclusion,
      details.map((step) => ({ name: step.name, conclusion: step.conclusion })),
      text,
    );
    this.check(run, given.name, 'completed', conclusion);
    run.detail.jobs.push({
      id: created.id,
      name: given.name,
      job: job.id,
      workflow: workflow.file,
      conclusion,
      stubbed: undefined,
      steps: details,
      outputs,
      log: text,
      summary,
      annotations,
    });
    if (conclusion === 'failure' && continueOnError) conclusion = 'success';
    return { result: conclusion, outputs };
  }

  /** A step's name: its own, or GitHub's `Run <first line>` and `Run <action>`. */
  private stepName(step: Step, scope: (where: Where) => Scope): string {
    if (step.name) {
      try {
        return interpolate(step.name.value, scope(step.name.where));
      } catch {
        return step.name.value;
      }
    }
    if (step.run) return `Run ${step.run.value.split('\n')[0]?.trim() ?? ''}`;
    return `Run ${step.uses?.value ?? ''}`;
  }
}

/** `hashFiles()`: the SHA-256 of each matching file's SHA-256, in order of path, or '' when none matches. */
export function hashFilesIn(workspace: string, patterns: string[]): string {
  const included = new Set<string>();
  for (const pattern of patterns.filter((entry) => !entry.startsWith('!'))) {
    const relativePattern = isAbsolute(pattern) ? relative(workspace, pattern) : pattern;
    for (const match of globSync(relativePattern, { cwd: workspace })) included.add(match);
  }
  for (const pattern of patterns.filter((entry) => entry.startsWith('!'))) {
    for (const match of globSync(pattern.slice(1), { cwd: workspace })) included.delete(match);
  }
  const files = [...included].filter((file) => statSync(join(workspace, file)).isFile()).sort();
  if (files.length === 0) return '';
  const all = createHash('sha256');
  for (const file of files)
    all.update(
      createHash('sha256')
        .update(readFileSync(join(workspace, file)))
        .digest(),
    );
  return all.digest('hex');
}

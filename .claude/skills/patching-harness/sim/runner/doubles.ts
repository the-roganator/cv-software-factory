/**
 * In-memory stand-ins for the fake GitHub and the world, for the runner's own tests: they keep what the runner tells
 * them (runs, jobs, checks, annotations, artifacts, SARIF, tokens asked for) where a test reads it, and bare git
 * repositories on disk where the runner reads workflows and checks out. The scenarios use the real fakes, never these.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  ArtifactFile,
  GitHubEvent,
  HostHandler,
  Permission,
  RunnerGitHub,
  RunRecord,
  SimClock,
  WorldPort,
} from '../ports.ts';
import { gitEnvironment } from './git.ts';

export interface RunRow {
  record: RunRecord;
  repo: string;
  workflowPath: string;
  name: string;
  event: string;
  headSha: string;
  headBranch: string;
  status: 'queued' | 'in_progress' | 'completed';
  conclusion?: string;
}

export interface JobRow {
  id: number;
  runId: number;
  name: string;
  conclusion?: string;
  steps: { name: string; conclusion: string }[];
  log: string;
}

export interface CheckRow {
  repo: string;
  sha: string;
  name: string;
  app: string;
  status: string;
  conclusion?: string | undefined;
}

export class FakeGitHub implements RunnerGitHub {
  readonly root: string;
  readonly runs: RunRow[] = [];
  readonly jobs: JobRow[] = [];
  readonly checks: CheckRow[] = [];
  readonly annotations: { runId: number; level: string; message: string }[] = [];
  readonly artifacts = new Map<string, ArtifactFile[]>();
  readonly sarifs: { repo: string; commitSha: string; ref: string; sarif: unknown; category?: string | undefined }[] =
    [];
  readonly tokens: { repo: string; permissions: Record<string, Permission>; runId: number; token: string }[] = [];
  readonly secretsByRepo = new Map<string, Record<string, string>>();
  readonly variablesByRepo = new Map<string, Record<string, string>>();
  private readonly listeners = new Set<(event: GitHubEvent) => void>();
  private nextId = 100;

  constructor(root: string) {
    this.root = root;
  }

  gitDir(repo: string): string {
    return join(this.root, 'git', `${repo}.git`);
  }

  onEvent(listener: (event: GitHubEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: GitHubEvent) {
    for (const listener of this.listeners) listener(event);
  }

  jobToken(repo: string, permissions: Record<string, Permission>, runId: number): string {
    const token = `ghs_job${this.tokens.length}x${runId}`;
    this.tokens.push({ repo, permissions, runId, token });
    return token;
  }

  createRun(
    repo: string,
    run: { workflowPath: string; name: string; event: GitHubEvent['name']; headSha: string; headBranch: string },
  ): RunRecord {
    const record = { id: this.nextId++, runNumber: this.runs.length + 1, attempt: 1 };
    this.runs.push({ record, repo, ...run, status: 'queued' });
    return record;
  }

  private row(runId: number): RunRow {
    const row = this.runs.find((candidate) => candidate.record.id === runId);
    if (!row) throw new Error(`no run ${runId}`);
    return row;
  }

  startRun(runId: number) {
    this.row(runId).status = 'in_progress';
  }

  createJob(runId: number, name: string) {
    const id = this.nextId++;
    this.jobs.push({ id, runId, name, steps: [], log: '' });
    return { id };
  }

  completeJob(
    jobId: number,
    conclusion: 'success' | 'failure' | 'cancelled' | 'skipped',
    steps: { name: string; conclusion: string }[],
    log: string,
  ) {
    const job = this.jobs.find((candidate) => candidate.id === jobId);
    if (!job) throw new Error(`no job ${jobId}`);
    Object.assign(job, { conclusion, steps, log });
  }

  completeRun(runId: number, conclusion: 'success' | 'failure' | 'cancelled') {
    const row = this.row(runId);
    row.status = 'completed';
    row.conclusion = conclusion;
    this.emit({
      name: 'workflow_run',
      repo: row.repo,
      payload: {
        action: 'completed',
        workflow_run: {
          id: runId,
          name: row.name,
          head_branch: row.headBranch,
          head_sha: row.headSha,
          event: row.event,
          conclusion,
          path: row.workflowPath,
          head_repository: { full_name: row.repo },
        },
        workflow: { name: row.name, path: row.workflowPath },
        repository: { full_name: row.repo, default_branch: 'main' },
      },
    });
  }

  annotate(runId: number, annotations: { level: 'failure' | 'warning' | 'notice'; message: string }[]) {
    for (const annotation of annotations) this.annotations.push({ runId, ...annotation });
  }

  uploadArtifact(runId: number, name: string, files: ArtifactFile[]) {
    this.artifacts.set(`${runId}/${name}`, files);
  }

  artifact(_repo: string, runId: number, name: string) {
    return this.artifacts.get(`${runId}/${name}`);
  }

  uploadSarif(repo: string, upload: { commitSha: string; ref: string; sarif: unknown; category?: string }) {
    return `upload-${this.sarifs.push({ repo, ...upload })}`;
  }

  setCheck(repo: string, sha: string, check: { name: string; app: string; status: string; conclusion?: string }) {
    this.checks.push({ repo, sha, ...check });
  }

  secrets(repo: string, environment?: string): Record<string, string> {
    return {
      ...this.secretsByRepo.get(repo),
      ...(environment ? this.secretsByRepo.get(`${repo}@${environment}`) : {}),
    };
  }

  variables(repo: string): Record<string, string> {
    return { ...this.variablesByRepo.get(repo) };
  }

  /** The last check of a name on a commit, as GitHub shows it. */
  check(name: string): CheckRow | undefined {
    return this.checks.filter((check) => check.name === name).at(-1);
  }
}

/** A repository's history, made in a bare repository the runner reads: each commit the files it changes. */
export class Repository {
  readonly bare: string;
  private readonly work: string;
  private readonly env = gitEnvironment({
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  });

  constructor(bare: string) {
    this.bare = bare;
    mkdirSync(bare, { recursive: true });
    this.git(['init', '--quiet', '--bare', '--initial-branch=main', bare]);
    this.work = mkdtempSync(join(tmpdir(), 'runner-work-'));
    this.git(['init', '--quiet', '--initial-branch=main', this.work]);
  }

  private git(args: string[], cwd?: string) {
    return execFileSync('git', args, { cwd, env: this.env, encoding: 'utf8' }).trim();
  }

  /** Commits the files on a branch (from where it is, or from `from`) and pushes it; gives the commit. */
  commit(files: Record<string, string>, options: { branch?: string; from?: string; message?: string } = {}): string {
    const branch = options.branch ?? 'main';
    const exists = this.git(['branch', '--list', branch], this.work) !== '';
    if (options.from) this.git(['checkout', '--quiet', '-B', branch, options.from], this.work);
    else if (exists) this.git(['checkout', '--quiet', branch], this.work);
    else this.git(['checkout', '--quiet', '-B', branch], this.work);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(this.work, path)), { recursive: true });
      writeFileSync(join(this.work, path), content);
    }
    this.git(['add', '--all'], this.work);
    this.git(['commit', '--quiet', '--allow-empty', '-m', options.message ?? 'a commit'], this.work);
    this.git(['push', '--quiet', '--force', this.bare, `HEAD:refs/heads/${branch}`], this.work);
    return this.git(['rev-parse', 'HEAD'], this.work);
  }

  /** A pull request's merge commit, at `refs/pull/<n>/merge`, as GitHub makes it: the head merged into the base. */
  merge(number: number, base: string, head: string): string {
    this.git(['checkout', '--quiet', '--detach', base], this.work);
    this.git(['merge', '--quiet', '--no-ff', '--no-edit', head], this.work);
    const sha = this.git(['rev-parse', 'HEAD'], this.work);
    this.git(['push', '--quiet', '--force', this.bare, `HEAD:refs/pull/${number}/merge`], this.work);
    this.git(['push', '--quiet', '--force', this.bare, `${head}:refs/pull/${number}/head`], this.work);
    return sha;
  }
}

export class FakeWorld implements WorldPort {
  readonly hosts = new Map<string, HostHandler>();
  private readonly shims: string;
  constructor(root: string) {
    this.shims = join(root, 'world-shims');
    mkdirSync(this.shims, { recursive: true });
  }
  handlers() {
    return this.hosts;
  }
  shimDir() {
    return this.shims;
  }
}

export class FixedClock implements SimClock {
  time: number;
  constructor(time: number) {
    this.time = time;
  }
  now() {
    return this.time;
  }
}

/**
 * GitHub Actions as GitHub keeps it, apart from running anything: the workflows a repository's default branch holds, the
 * runs the runner (`runner/`) records of them, their jobs, annotations, logs and artifacts, and the settings that are
 * Actions' (variables, secrets, environments, permissions), answered through REST in GitHub's own shapes.
 *
 * The runner says what happened through the methods here, and GitHub's part follows as GitHub's does: a run has a check
 * suite of GitHub Actions' and a job a check run of the job's own id, a run that ends takes back its jobs' tokens, and
 * each change of a run's status is said as `workflow_run`. A dispatch is checked against the workflow file at the ref
 * and said as `workflow_dispatch`, for the runner to start.
 *
 * An artifact's or a log's download is answered as GitHub answers it, a 302 to its storage with a link that carries its
 * own grant for a minute of real time, and the storage (`ARTIFACT_HOST`) is answered here too (`serveBlob`), so a reader that
 * follows the link without the token, as the factory's client does, reads the bytes.
 *
 * Time is the simulation clock's alone, but for that link's minute.
 */
import { createHash, randomBytes } from 'node:crypto';
import { parse } from 'yaml';
import type { ArtifactFile, RunnerGitHub, RunRecord } from '../ports.ts';
import { ARTIFACT_HOST, type FakeGitHub } from './github.ts';
import {
  bodyOf,
  type Call,
  conditional,
  field,
  iso,
  json,
  noContent,
  notFound,
  paged,
  Refusal,
  type Route,
} from './http.ts';
import * as shapes from './shapes.ts';
import type { Artifact, Environment, Job, Repository, Run, Workflow } from './state.ts';
import { GITHUB_ACTIONS_APP } from './tokens.ts';
import { zip } from './zip.ts';

const WORKFLOWS = '.github/workflows';
const DAY = 86_400_000;
/** How long an artifact is kept: GitHub's default retention. */
const RETENTION = 90 * DAY;
/**
 * How long a download's link to storage is good for, as GitHub's are, in real time: it is followed at once, and the
 * virtual clock may move on minutes between the redirect and the read, while a job's real work runs beside another
 * job asleep (`EventLoop.idle`).
 */
const GRANT = 60_000;

type JobConclusion = 'success' | 'failure' | 'cancelled' | 'skipped';
type RunConclusion = 'success' | 'failure' | 'cancelled';

/** The runner's run, with the title it may have evaluated from `run-name:`. */
export type RunRequest = Parameters<RunnerGitHub['createRun']>[1] & { displayTitle?: string };

export interface RunAnnotation {
  level: 'failure' | 'warning' | 'notice';
  message: string;
  path?: string;
  line?: number;
  title?: string;
  /** The job that wrote it; the run's latest job when not named. */
  jobId?: number;
}

/** What a download's link stands for while it is good. */
interface Grant {
  repo: string;
  /** `performance.now()`'s time it ends at: real time, not the clock's. */
  expiresAt: number;
  artifact?: number;
  log?: number;
}

/** The repository's Actions permissions, as `scripts/github-settings.ts` applies them. */
interface Permissions {
  actions: { enabled: boolean; allowed_actions: string; sha_pinning_required: boolean };
  workflow: { default_workflow_permissions: string; can_approve_pull_request_reviews: boolean };
  forks: { approval_policy: string };
}

/** What `Actions` keeps of its own, as plain data (`Actions.snapshot`). */
export interface ActionsState {
  numbers: [number, number][];
  grants: [string, Grant][];
  permissions: [string, Permissions][];
  secretTimes: [string, { createdAt: number; updatedAt: number }][];
}

const APPROVAL_POLICIES = [
  'first_time_contributors_new_to_github',
  'first_time_contributors',
  'all_external_contributors',
];

/** A run's status filter as GitHub reads it: one of these is a status, anything else a conclusion. */
const STATUSES = ['queued', 'in_progress', 'completed', 'waiting', 'requested', 'pending', 'action_required'];

/**
 * How long GitHub's list of runs, asked for by a status or a conclusion, goes on reading a finished run as still in
 * progress. Its filter is an index that lags: it left a finished scan out of `status=completed` for more than 45
 * minutes while the unfiltered list had it first, and the worker read the scan before it (#1354). The fake lags every
 * time, so code that leans on the filter fails here, and not only on a day GitHub is slow.
 */
export const STATUS_FILTER_LAG_MS = 50 * 60_000;

export class Actions {
  readonly #gh: FakeGitHub;
  /**
   * Set by a test, for the next list of runs asked for: the list as it stood when this run was the newest. GitHub's own,
   * with no filter, has once been six days behind (28 December 2026, on the factory's copy), and had been right minutes
   * before.
   */
  behind: number | undefined;
  /** Each workflow's next run number, by its id, so a deleted run's number is never given again. */
  readonly #numbers = new Map<number, number>();
  readonly #grants = new Map<string, Grant>();
  /** The settings this part keeps, by repository, out of `repo.settings`, which the repository's own shape spreads. */
  readonly #permissions = new WeakMap<Repository, Permissions>();
  /** When each secret was set, as GitHub lists it: `<repo> <environment or ''> <name>`. */
  readonly #secretTimes = new Map<string, { createdAt: number; updatedAt: number }>();

  constructor(gh: FakeGitHub) {
    this.#gh = gh;
  }

  /** What this part keeps of its own, as plain data: each repository's settings by its name. */
  snapshot(): ActionsState {
    const permissions: [string, Permissions][] = [];
    for (const repo of this.#gh.repos.values()) {
      const held = this.#permissions.get(repo);
      if (held) permissions.push([repo.fullName, held]);
    }
    return {
      numbers: [...this.#numbers],
      grants: [...this.#grants],
      permissions,
      secretTimes: [...this.#secretTimes],
    };
  }

  /** Puts back what `snapshot` gave, once the repositories it names are back. */
  restore(state: ActionsState): void {
    for (const [id, number] of state.numbers) this.#numbers.set(id, number);
    for (const [link, grant] of state.grants) this.#grants.set(link, grant);
    for (const [name, held] of state.permissions) this.#permissions.set(this.#gh.repo(name), held);
    for (const [key, times] of state.secretTimes) this.#secretTimes.set(key, times);
  }

  // ─── Workflows ─────────────────────────────────────────────────────────────────────────────────────────────────

  /** Registers each workflow file on the default branch not yet known, and takes up a renamed one's new name. */
  registerWorkflows(repo: Repository): void {
    const main = repo.git.resolve(`refs/heads/${repo.defaultBranch}`);
    if (!main) return;
    const folder = repo.git.at(main, WORKFLOWS);
    if (folder?.type !== 'tree') return;
    for (const entry of folder.entries) {
      if (entry.type !== 'blob' || !/\.ya?ml$/.test(entry.path)) continue;
      const path = `${WORKFLOWS}/${entry.path}`;
      const name = nameOf(repo.git.blob(entry.sha)?.toString('utf-8'), path);
      const known = repo.workflows.get(path);
      if (known) known.name = name;
      else this.#addWorkflow(repo, path, name);
    }
  }

  #addWorkflow(repo: Repository, path: string, name: string): Workflow {
    const id = this.#gh.nextId();
    const workflow: Workflow = {
      id,
      nodeId: shapes.nodeId('W', id),
      name,
      path,
      state: 'active',
      createdAt: this.#gh.now(),
    };
    repo.workflows.set(path, workflow);
    return workflow;
  }

  /** A workflow by its id or its file's name, looked for on the default branch again when it is not yet known. */
  #workflow(repo: Repository, idOrFile: string): Workflow {
    const find = () =>
      [...repo.workflows.values()].find(
        (w) => String(w.id) === idOrFile || w.path === idOrFile || w.path === `${WORKFLOWS}/${idOrFile}`,
      );
    let found = find();
    if (!found) {
      this.registerWorkflows(repo);
      found = find();
    }
    if (!found) throw notFound();
    return found;
  }

  // ─── Runs ──────────────────────────────────────────────────────────────────────────────────────────────────────

  createRun(repoName: string, request: RunRequest): RunRecord {
    const gh = this.#gh;
    const repo = gh.repo(repoName);
    const workflow =
      repo.workflows.get(request.workflowPath) ?? this.#addWorkflow(repo, request.workflowPath, request.name);
    const commit = gh.commitOf(repo, request.headSha);
    const runNumber = (this.#numbers.get(workflow.id) ?? 0) + 1;
    this.#numbers.set(workflow.id, runNumber);
    const id = gh.nextId();
    const suite = gh.checks.suite(repo, request.headSha, GITHUB_ACTIONS_APP, {
      runId: id,
      headBranch: request.headBranch,
    });
    // GitHub lists the open pull requests of the repository's own whose head the run ran on; never a queue's.
    const pulls =
      request.event === 'merge_group'
        ? []
        : gh.pulls
            .openAt(repo, request.headSha)
            .filter(
              (i) =>
                i.pull?.head.ref === request.headBranch &&
                (i.pull.head.repo ?? repo.fullName).toLowerCase() === repo.fullName.toLowerCase(),
            );
    const subject = commit.message.split('\n')[0] ?? '';
    const titled = ['pull_request', 'pull_request_review', 'pull_request_target'].includes(request.event);
    const displayTitle =
      request.displayTitle ??
      (titled && pulls[0]
        ? pulls[0].title
        : ['schedule', 'workflow_dispatch', 'workflow_run'].includes(request.event)
          ? workflow.name
          : subject);
    const actor = gh.account(request.actor);
    const now = gh.now();
    const run: Run = {
      id,
      nodeId: shapes.nodeId('WFR', id),
      name: request.name,
      displayTitle,
      workflowId: workflow.id,
      path: workflow.path,
      runNumber,
      attempt: 1,
      event: request.event,
      status: 'queued',
      conclusion: null,
      headSha: request.headSha,
      headBranch: request.headBranch,
      actor,
      triggeringActor: actor,
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      suiteId: suite.id,
      pullNumbers: pulls.map((i) => i.number),
    };
    repo.runs.push(run);
    this.#said(repo, run, 'requested');
    return { id, runNumber, attempt: run.attempt };
  }

  startRun(runId: number): void {
    const { repo, run } = this.#run(runId);
    run.status = 'in_progress';
    run.startedAt = this.#gh.now();
    run.updatedAt = run.startedAt;
    this.#said(repo, run, 'in_progress');
  }

  /** Ends the run: its jobs' tokens are taken back, and it is said as `workflow_run` completed. */
  completeRun(runId: number, conclusion: RunConclusion): void {
    const { repo, run } = this.#run(runId);
    if (run.status === 'completed') throw new Error(`run ${runId} has already completed`);
    run.status = 'completed';
    run.conclusion = conclusion;
    run.updatedAt = this.#gh.now();
    this.#gh.tokens.revokeRun(runId);
    this.#said(repo, run, 'completed');
  }

  /** `workflow_run`, as GitHub says each change of a run's status. */
  #said(repo: Repository, run: Run, action: 'requested' | 'in_progress' | 'completed'): void {
    const workflow = this.#workflowOf(repo, run);
    this.#gh.emit(
      'workflow_run',
      repo,
      { action, workflow_run: this.#runShape(repo, run), workflow: this.#workflowShape(repo, workflow) },
      run.triggeringActor,
    );
  }

  #run(runId: number): { repo: Repository; run: Run } {
    for (const repo of this.#gh.repos.values()) {
      const run = repo.runs.find((r) => r.id === runId);
      if (run) return { repo, run };
    }
    throw new Error(`the fake GitHub has no run ${runId}`);
  }

  #workflowOf(repo: Repository, run: Run): Workflow {
    const found = [...repo.workflows.values()].find((w) => w.id === run.workflowId);
    if (!found) throw new Error(`run ${run.id}'s workflow is not known`);
    return found;
  }

  // ─── Jobs ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /** A job of a run, in progress, with a check run of GitHub Actions' that has the job's id. */
  createJob(runId: number, name: string): { id: number } {
    const gh = this.#gh;
    const { repo, run } = this.#run(runId);
    const id = gh.nextId();
    const suite = repo.checkSuites.find((s) => s.id === run.suiteId);
    gh.checks.create(repo, {
      id,
      jobId: id,
      headSha: run.headSha,
      name,
      app: GITHUB_ACTIONS_APP,
      status: 'in_progress',
      ...(suite && { suite }),
      detailsUrl: `${shapes.WEB}/${repo.fullName}/actions/runs/${run.id}/job/${id}`,
    });
    const job: Job = {
      id,
      nodeId: shapes.nodeId('CR', id),
      runId,
      attempt: run.attempt,
      name,
      status: 'in_progress',
      conclusion: null,
      startedAt: gh.now(),
      completedAt: null,
      steps: [],
      log: '',
      checkRunId: id,
    };
    repo.jobs.push(job);
    run.updatedAt = gh.now();
    return { id };
  }

  /** Ends a job and its check run, keeping its steps, numbered, and its log. */
  completeJob(jobId: number, conclusion: JobConclusion, steps: { name: string; conclusion: string }[], log: string) {
    const gh = this.#gh;
    const { repo, job } = this.#job(jobId);
    job.status = 'completed';
    job.conclusion = conclusion;
    job.completedAt = gh.now();
    job.steps = steps.map((step, i) => ({
      name: step.name,
      status: 'completed',
      conclusion: step.conclusion,
      number: i + 1,
    }));
    job.log = log;
    const check = repo.checkRuns.find((c) => c.id === job.checkRunId);
    if (check) gh.checks.update(repo, check, { conclusion });
  }

  #job(jobId: number): { repo: Repository; job: Job } {
    for (const repo of this.#gh.repos.values()) {
      const job = repo.jobs.find((j) => j.id === jobId);
      if (job) return { repo, job };
    }
    throw new Error(`the fake GitHub has no job ${jobId}`);
  }

  /** What a run's steps wrote as workflow commands, as its job's check run's annotations. */
  annotate(runId: number, annotations: RunAnnotation[]): void {
    const { repo, run } = this.#run(runId);
    for (const note of annotations) {
      const job =
        note.jobId === undefined
          ? repo.jobs.findLast((j) => j.runId === run.id)
          : repo.jobs.find((j) => j.id === note.jobId && j.runId === run.id);
      if (!job) throw new Error(`run ${runId} has no job to hold an annotation`);
      const check = repo.checkRuns.find((c) => c.id === job.checkRunId);
      if (!check) throw new Error(`job ${job.id} has no check run`);
      const line = note.line ?? 1;
      this.#gh.checks.update(repo, check, {
        annotations: [
          {
            path: note.path ?? '.github',
            start_line: line,
            end_line: line,
            annotation_level: note.level,
            message: note.message,
            title: note.title ?? null,
          },
        ],
      });
    }
  }

  // ─── Artifacts ─────────────────────────────────────────────────────────────────────────────────────────────────

  /** Keeps a run's artifact and its archive; a second of the same name in the run fails, as upload-artifact's does. */
  uploadArtifact(runId: number, name: string, files: ArtifactFile[]): void {
    const gh = this.#gh;
    const { repo, run } = this.#run(runId);
    if (repo.artifacts.some((a) => a.runId === run.id && a.name === name)) {
      throw new Error(
        `Failed to CreateArtifact: Received non-retryable error: Failed request: (409) Conflict: an artifact with this name already exists on the workflow run: ${name}`,
      );
    }
    const now = gh.now();
    const archive = zip(files, now);
    const id = gh.nextId();
    const artifact: Artifact = {
      id,
      nodeId: shapes.nodeId('MDg', id),
      runId,
      name,
      files: files.map((f) => ({ path: f.path, bytes: new Uint8Array(f.bytes) })),
      zip: archive,
      createdAt: now,
      expiresAt: now + RETENTION,
      digest: `sha256:${createHash('sha256').update(archive).digest('hex')}`,
    };
    repo.artifacts.push(artifact);
  }

  artifact(repoName: string, runId: number, name: string): ArtifactFile[] | undefined {
    return this.#gh.repo(repoName).artifacts.find((a) => a.runId === runId && a.name === name)?.files;
  }

  /** A link to storage that stands for an artifact or a log, good for a minute. */
  #grant(repo: Repository, what: { artifact: number } | { log: number }): string {
    const token = randomBytes(24).toString('base64url');
    this.#grants.set(token, { repo: repo.fullName, expiresAt: performance.now() + GRANT, ...what });
    for (const [key, grant] of this.#grants) if (grant.expiresAt <= performance.now()) this.#grants.delete(key);
    return `https://${ARTIFACT_HOST}/actions-results/${token}`;
  }

  /** Storage's answer to a link: the bytes it stands for while it is good, as Azure's storage refuses one after. */
  serveBlob(url: URL): Response {
    const token = /^\/actions-results\/([\w-]+)$/.exec(url.pathname)?.[1];
    const grant = token ? this.#grants.get(token) : undefined;
    if (!grant) return storageError(404, 'ResourceNotFound', 'The specified resource does not exist.');
    if (grant.expiresAt <= performance.now()) {
      return storageError(
        403,
        'AuthenticationFailed',
        'Server failed to authenticate the request. Signed expiry time has to be after signed start time.',
      );
    }
    const repo = this.#gh.repos.get(grant.repo.toLowerCase());
    if (grant.artifact !== undefined) {
      const artifact = repo?.artifacts.find((a) => a.id === grant.artifact);
      if (!artifact) return storageError(404, 'BlobNotFound', 'The specified blob does not exist.');
      return new Response(new Uint8Array(artifact.zip), {
        status: 200,
        headers: { 'content-type': 'application/zip', 'content-length': String(artifact.zip.length) },
      });
    }
    const job = repo?.jobs.find((j) => j.id === grant.log);
    if (!job) return storageError(404, 'BlobNotFound', 'The specified blob does not exist.');
    const bytes = Buffer.from(job.log, 'utf-8');
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'content-length': String(bytes.length) },
    });
  }

  // ─── Shapes ────────────────────────────────────────────────────────────────────────────────────────────────────

  #workflowShape(repo: Repository, w: Workflow) {
    return {
      id: w.id,
      node_id: w.nodeId,
      name: w.name,
      path: w.path,
      state: w.state,
      created_at: iso(w.createdAt),
      updated_at: iso(w.createdAt),
      url: `${shapes.API}/repos/${repo.fullName}/actions/workflows/${w.id}`,
      html_url: `${shapes.WEB}/${repo.fullName}/blob/${repo.defaultBranch}/${w.path}`,
      badge_url: `${shapes.WEB}/${repo.fullName}/workflows/${encodeURIComponent(w.name)}/badge.svg`,
    };
  }

  #runShape(repo: Repository, run: Run, options: { attempt?: number; withPulls?: boolean } = {}) {
    const api = `${shapes.API}/repos/${repo.fullName}/actions/runs/${run.id}`;
    const commit = this.#gh.commitOf(repo, run.headSha);
    const suite = repo.checkSuites.find((s) => s.id === run.suiteId);
    const attempt = options.attempt ?? run.attempt;
    const repoRef = { id: repo.id, url: `${shapes.API}/repos/${repo.fullName}`, name: repo.name };
    const pulls =
      options.withPulls === false
        ? []
        : run.pullNumbers.flatMap((number) => {
            const pull = repo.issues.get(number)?.pull;
            if (!pull) return [];
            const issue = repo.issues.get(number);
            return [
              {
                id: issue?.id,
                number,
                url: `${shapes.API}/repos/${repo.fullName}/pulls/${number}`,
                head: { ref: pull.head.ref, sha: pull.head.sha, repo: repoRef },
                base: { ref: pull.base.ref, sha: pull.base.sha, repo: repoRef },
              },
            ];
          });
    return {
      id: run.id,
      name: run.name,
      node_id: run.nodeId,
      head_branch: run.headBranch,
      head_sha: run.headSha,
      path: run.path,
      display_title: run.displayTitle,
      run_number: run.runNumber,
      event: run.event,
      status: run.status,
      conclusion: run.conclusion,
      workflow_id: run.workflowId,
      check_suite_id: run.suiteId,
      check_suite_node_id: suite?.nodeId ?? shapes.nodeId('CS', run.suiteId),
      url: api,
      html_url: `${shapes.WEB}/${repo.fullName}/actions/runs/${run.id}`,
      pull_requests: pulls,
      created_at: iso(run.createdAt),
      updated_at: iso(run.updatedAt),
      actor: shapes.user(run.actor),
      run_attempt: attempt,
      referenced_workflows: [],
      run_started_at: iso(run.startedAt),
      triggering_actor: shapes.user(run.triggeringActor),
      jobs_url: `${api}/jobs`,
      logs_url: `${api}/logs`,
      check_suite_url: `${shapes.API}/repos/${repo.fullName}/check-suites/${run.suiteId}`,
      artifacts_url: `${api}/artifacts`,
      cancel_url: `${api}/cancel`,
      rerun_url: `${api}/rerun`,
      previous_attempt_url: attempt > 1 ? `${api}/attempts/${attempt - 1}` : null,
      workflow_url: `${shapes.API}/repos/${repo.fullName}/actions/workflows/${run.workflowId}`,
      head_commit: {
        id: commit.sha,
        tree_id: commit.tree,
        message: commit.message.replace(/\n$/, ''),
        timestamp: iso(commit.committer.date),
        author: { name: commit.author.name, email: commit.author.email },
        committer: { name: commit.committer.name, email: commit.committer.email },
      },
      repository: shapes.repository(repo),
      head_repository: shapes.repository(repo),
    };
  }

  #jobShape(repo: Repository, job: Job, run: Run) {
    const api = `${shapes.API}/repos/${repo.fullName}`;
    return {
      id: job.id,
      run_id: job.runId,
      workflow_name: run.name,
      head_branch: run.headBranch,
      run_url: `${api}/actions/runs/${run.id}`,
      run_attempt: job.attempt,
      node_id: job.nodeId,
      head_sha: run.headSha,
      url: `${api}/actions/jobs/${job.id}`,
      html_url: `${shapes.WEB}/${repo.fullName}/actions/runs/${run.id}/job/${job.id}`,
      status: job.status,
      conclusion: job.conclusion,
      created_at: iso(job.startedAt),
      started_at: iso(job.startedAt),
      completed_at: job.completedAt === null ? null : iso(job.completedAt),
      name: job.name,
      steps: job.steps.map((step) => ({
        name: step.name,
        status: step.status,
        conclusion: step.conclusion,
        number: step.number,
        started_at: iso(job.startedAt),
        completed_at: job.completedAt === null ? null : iso(job.completedAt),
      })),
      check_run_url: `${api}/check-runs/${job.checkRunId}`,
      labels: ['ubuntu-latest'],
      runner_id: 1000 + (job.id % 1000),
      runner_name: `GitHub Actions ${1000 + (job.id % 1000)}`,
      runner_group_id: 2,
      runner_group_name: 'GitHub Actions',
    };
  }

  #artifactShape(repo: Repository, a: Artifact) {
    const run = repo.runs.find((r) => r.id === a.runId);
    const url = `${shapes.API}/repos/${repo.fullName}/actions/artifacts/${a.id}`;
    return {
      id: a.id,
      node_id: a.nodeId,
      name: a.name,
      size_in_bytes: a.zip.length,
      url,
      archive_download_url: `${url}/zip`,
      expired: a.expiresAt <= this.#gh.now(),
      created_at: iso(a.createdAt),
      updated_at: iso(a.createdAt),
      expires_at: iso(a.expiresAt),
      digest: a.digest,
      workflow_run: {
        id: a.runId,
        repository_id: repo.id,
        head_repository_id: repo.id,
        head_branch: run?.headBranch ?? null,
        head_sha: run?.headSha ?? null,
      },
    };
  }

  #environmentShape(repo: Repository, e: Environment) {
    const limited = e.protectedBranches || e.customBranchPolicies;
    return {
      id: e.id,
      node_id: shapes.nodeId('EN', e.id),
      name: e.name,
      url: `${shapes.API}/repos/${repo.fullName}/environments/${encodeURIComponent(e.name)}`,
      html_url: `${shapes.WEB}/${repo.fullName}/deployments/activity_log?environments_filter=${encodeURIComponent(e.name)}`,
      created_at: iso(e.createdAt),
      updated_at: iso(e.createdAt),
      can_admins_bypass: true,
      protection_rules: limited
        ? [{ id: e.id + 1, node_id: shapes.nodeId('GA', e.id + 1), type: 'branch_policy' }]
        : [],
      deployment_branch_policy: limited
        ? { protected_branches: e.protectedBranches, custom_branch_policies: e.customBranchPolicies }
        : null,
    };
  }

  #policyShape(p: Environment['branchPolicies'][number]) {
    return { id: p.id, node_id: shapes.nodeId('DBP', p.id), name: p.name, type: p.type };
  }

  // ─── Settings ──────────────────────────────────────────────────────────────────────────────────────────────────

  #permissionsOf(repo: Repository): Permissions {
    let held = this.#permissions.get(repo);
    if (!held) {
      held = {
        actions: { enabled: true, allowed_actions: 'all', sha_pinning_required: true },
        workflow: { default_workflow_permissions: 'read', can_approve_pull_request_reviews: false },
        forks: { approval_policy: 'all_external_contributors' },
      };
      this.#permissions.set(repo, held);
    }
    return held;
  }

  #secretKey(repo: Repository, environment: string, name: string): string {
    return `${repo.fullName} ${environment} ${name}`;
  }

  /** When a secret was set here; one a scenario set with `setSecret` dates from the repository's making. */
  #secretTime(repo: Repository, environment: string, name: string) {
    return (
      this.#secretTimes.get(this.#secretKey(repo, environment, name)) ?? {
        createdAt: repo.createdAt,
        updatedAt: repo.createdAt,
      }
    );
  }

  /**
   * A permission GitHub gives only where it is granted: an App's token holds it or is refused, whatever the
   * repository's visibility, and anyone else is asked as everywhere. A job's token reads variables with `actions`.
   */
  #held(call: Call, repo: Repository, permission: string, need: 'read' | 'write'): void {
    const caller = call.caller;
    if (permission === 'variables' && caller.kind === 'job') {
      if (caller.repo.toLowerCase() !== repo.fullName.toLowerCase())
        throw new Refusal(403, 'Resource not accessible by integration');
      const level = caller.permissions.actions ?? 'none';
      if (level === 'write' || (need === 'read' && level === 'read')) return;
      throw new Refusal(403, 'Resource not accessible by integration');
    }
    if (caller.kind === 'job' && caller.permissions[permission] === undefined) {
      // Nothing of a repository's settings is public: a job's token reads them only where its workflow names them.
      throw new Refusal(403, 'Resource not accessible by integration');
    }
    if (caller.kind === 'installation') {
      this.#gh.demand(caller, repo, 'metadata', 'read');
      const level = caller.permissions[permission] ?? 'none';
      if (level === 'write' || (need === 'read' && level === 'read')) return;
      throw new Refusal(403, 'Resource not accessible by integration');
    }
    this.#gh.demand(caller, repo, permission, need);
  }

  // ─── REST ──────────────────────────────────────────────────────────────────────────────────────────────────────

  routes(): Route[] {
    const gh = this.#gh;
    const repoOf = (call: Call) => gh.repo(call.repo as string);
    const reading = (call: Call) => {
      const repo = repoOf(call);
      gh.demand(call.caller, repo, 'actions', 'read');
      return repo;
    };
    const writing = (call: Call) => {
      const repo = repoOf(call);
      gh.demand(call.caller, repo, 'actions', 'write');
      return repo;
    };
    const runOf = (repo: Repository, id: string | undefined) => {
      const run = repo.runs.find((r) => r.id === Number(id));
      if (!run) throw notFound();
      return run;
    };
    const jobOf = (repo: Repository, id: string | undefined) => {
      const job = repo.jobs.find((j) => j.id === Number(id));
      if (!job) throw notFound();
      return { job, run: runOf(repo, String(job.runId)) };
    };
    const artifactOf = (repo: Repository, id: string | undefined) => {
      const artifact = repo.artifacts.find((a) => a.id === Number(id));
      if (!artifact) throw notFound();
      return artifact;
    };
    const environmentOf = (repo: Repository, name: string | undefined) => {
      const environment = repo.environments.get(name ?? '');
      if (!environment) throw notFound();
      return environment;
    };
    const listRuns = (call: Call, repo: Repository, runs: Run[]) => {
      const q = call.query;
      const { behind = Number.POSITIVE_INFINITY } = this;
      this.behind = undefined;
      let out = runs.filter((r) => r.id <= behind);
      const branch = q.get('branch');
      const event = q.get('event');
      const status = q.get('status');
      const actor = q.get('actor');
      const headSha = q.get('head_sha');
      const suite = q.get('check_suite_id');
      const created = q.get('created');
      if (branch) out = out.filter((r) => r.headBranch === branch);
      if (event) out = out.filter((r) => r.event === event);
      if (status) {
        const now = this.#gh.now();
        // A run finished within the lag is still in progress to the filter, with no conclusion.
        const indexed = (r: Run) =>
          r.status === 'completed' && now - r.updatedAt < STATUS_FILTER_LAG_MS
            ? { status: 'in_progress', conclusion: null }
            : r;
        out = out.filter((r) =>
          STATUSES.includes(status) ? indexed(r).status === status : indexed(r).conclusion === status,
        );
      }
      if (actor) out = out.filter((r) => r.actor.login === actor);
      if (headSha) out = out.filter((r) => r.headSha === headSha);
      if (suite) out = out.filter((r) => r.suiteId === Number(suite));
      if (created) out = out.filter(within(created));
      const withPulls = q.get('exclude_pull_requests') !== 'true';
      const shaped = [...out].sort((a, b) => b.id - a.id).map((r) => this.#runShape(repo, r, { withPulls }));
      return paged(call, shaped, (page, total) => ({ total_count: total, workflow_runs: page }));
    };
    const listJobs = (call: Call, repo: Repository, run: Run, attempt?: number) => {
      const all = call.query.get('filter') === 'all';
      const jobs = repo.jobs
        .filter(
          (j) =>
            j.runId === run.id && (attempt !== undefined ? j.attempt === attempt : all || j.attempt === run.attempt),
        )
        .map((j) => this.#jobShape(repo, j, run));
      return paged(call, jobs, (page, total) => ({ total_count: total, jobs: page }));
    };
    const listArtifacts = (call: Call, repo: Repository, artifacts: Artifact[]) => {
      const name = call.query.get('name');
      const shaped = artifacts
        .filter((a) => !name || a.name === name)
        .sort((a, b) => b.id - a.id)
        .map((a) => this.#artifactShape(repo, a));
      return paged(call, shaped, (page, total) => ({ total_count: total, artifacts: page }));
    };
    const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
    const variableShape = (name: string, v: { value: string; createdAt: number; updatedAt: number }) => ({
      name,
      value: v.value,
      created_at: iso(v.createdAt),
      updated_at: iso(v.updatedAt),
    });

    const rows: Route[] = [
      // Workflows.
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/workflows',
        about: "the repository's workflows",
        handler: (call) => {
          const repo = reading(call);
          this.registerWorkflows(repo);
          const workflows = [...repo.workflows.values()].map((w) => this.#workflowShape(repo, w));
          return paged(call, workflows, (page, total) => ({ total_count: total, workflows: page }));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/workflows/{workflow_id}',
        about: 'one workflow, by id or file name',
        handler: (call) => {
          const repo = reading(call);
          return conditional(call, this.#workflowShape(repo, this.#workflow(repo, call.params.workflow_id as string)));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs',
        about: "a workflow's runs, newest first",
        handler: (call) => {
          const repo = reading(call);
          const workflow = this.#workflow(repo, call.params.workflow_id as string);
          return listRuns(
            call,
            repo,
            repo.runs.filter((r) => r.workflowId === workflow.id),
          );
        },
      },
      {
        method: 'POST',
        path: '/repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches',
        about: 'run a workflow by hand',
        handler: (call) => {
          const repo = writing(call);
          const workflow = this.#workflow(repo, call.params.workflow_id as string);
          const body = bodyOf(call);
          const asked = field(call, 'ref');
          const ref = asked.startsWith('refs/')
            ? asked
            : repo.git.resolve(`refs/heads/${asked}`)
              ? `refs/heads/${asked}`
              : `refs/tags/${asked}`;
          const sha = repo.git.resolve(ref);
          if (!sha) throw new Refusal(422, `No ref found for: ${asked}`);
          const declared = dispatchInputs(repo.git.file(sha, workflow.path)?.toString('utf-8'));
          if (!declared) throw new Refusal(422, "Workflow does not have 'workflow_dispatch' trigger");
          const inputs = (body.inputs ?? {}) as Record<string, unknown>;
          const unexpected = Object.keys(inputs).filter((k) => !(k in declared));
          if (unexpected.length) throw new Refusal(422, `Unexpected inputs provided: ${JSON.stringify(unexpected)}`);
          for (const [name, input] of Object.entries(declared)) {
            if (input?.required === true && input.default === undefined && inputs[name] === undefined)
              throw new Refusal(422, `Required input '${name}' not provided`);
          }
          gh.emit('workflow_dispatch', repo, { inputs, ref, workflow: workflow.path }, gh.actorOf(call.caller));
          return noContent();
        },
      },
      // Runs.
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/runs',
        about: "the repository's runs, newest first",
        handler: (call) => {
          const repo = reading(call);
          return listRuns(call, repo, repo.runs);
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/runs/{run_id}',
        about: 'one run',
        handler: (call) => {
          const repo = reading(call);
          return conditional(call, this.#runShape(repo, runOf(repo, call.params.run_id)));
        },
      },
      {
        method: 'DELETE',
        path: '/repos/{owner}/{repo}/actions/runs/{run_id}',
        about: 'delete a run, with its jobs and artifacts',
        handler: (call) => {
          const repo = writing(call);
          const run = runOf(repo, call.params.run_id);
          repo.runs = repo.runs.filter((r) => r !== run);
          repo.jobs = repo.jobs.filter((j) => j.runId !== run.id);
          repo.artifacts = repo.artifacts.filter((a) => a.runId !== run.id);
          return noContent();
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}',
        about: 'one attempt of a run',
        handler: (call) => {
          const repo = reading(call);
          const run = runOf(repo, call.params.run_id);
          const attempt = Number(call.params.attempt_number);
          if (!Number.isInteger(attempt) || attempt < 1 || attempt > run.attempt) throw notFound();
          return conditional(call, this.#runShape(repo, run, { attempt }));
        },
      },
      // Jobs.
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/runs/{run_id}/jobs',
        about: "a run's jobs, its latest attempt's or all",
        handler: (call) => {
          const repo = reading(call);
          return listJobs(call, repo, runOf(repo, call.params.run_id));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs',
        about: "one attempt's jobs",
        handler: (call) => {
          const repo = reading(call);
          const run = runOf(repo, call.params.run_id);
          const attempt = Number(call.params.attempt_number);
          if (!Number.isInteger(attempt) || attempt < 1 || attempt > run.attempt) throw notFound();
          return listJobs(call, repo, run, attempt);
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/jobs/{job_id}',
        about: 'one job',
        handler: (call) => {
          const repo = reading(call);
          const { job, run } = jobOf(repo, call.params.job_id);
          return conditional(call, this.#jobShape(repo, job, run));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/jobs/{job_id}/logs',
        about: "a job's log, by a link to storage",
        handler: (call) => {
          const repo = reading(call);
          const { job } = jobOf(repo, call.params.job_id);
          return redirect(this.#grant(repo, { log: job.id }));
        },
      },
      // Artifacts.
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/runs/{run_id}/artifacts',
        about: "a run's artifacts",
        handler: (call) => {
          const repo = reading(call);
          const run = runOf(repo, call.params.run_id);
          return listArtifacts(
            call,
            repo,
            repo.artifacts.filter((a) => a.runId === run.id),
          );
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/artifacts',
        about: "the repository's artifacts",
        handler: (call) => {
          const repo = reading(call);
          return listArtifacts(call, repo, repo.artifacts);
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/artifacts/{artifact_id}',
        about: 'one artifact',
        handler: (call) => {
          const repo = reading(call);
          return conditional(call, this.#artifactShape(repo, artifactOf(repo, call.params.artifact_id)));
        },
      },
      {
        method: 'DELETE',
        path: '/repos/{owner}/{repo}/actions/artifacts/{artifact_id}',
        about: 'delete an artifact',
        handler: (call) => {
          const repo = writing(call);
          const artifact = artifactOf(repo, call.params.artifact_id);
          repo.artifacts = repo.artifacts.filter((a) => a !== artifact);
          return noContent();
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/artifacts/{artifact_id}/{archive_format}',
        about: "an artifact's archive, by a link to storage",
        handler: (call) => {
          const repo = reading(call);
          if (call.params.archive_format !== 'zip') throw notFound();
          // GitHub hands an archive to a caller who is signed in, even of a public repository.
          if (call.caller.kind === 'anonymous')
            throw new Refusal(401, 'You must have the actions scope to download artifacts.');
          const artifact = artifactOf(repo, call.params.artifact_id);
          if (artifact.expiresAt <= gh.now()) throw new Refusal(410, 'Artifact has expired');
          return redirect(this.#grant(repo, { artifact: artifact.id }));
        },
      },
      // Variables.
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/variables',
        about: "the repository's variables",
        handler: (call) => {
          const repo = repoOf(call);
          this.#held(call, repo, 'variables', 'read');
          const variables = [...repo.variables]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([name, v]) => variableShape(name, v));
          return paged(call, variables, (page, total) => ({ total_count: total, variables: page }));
        },
      },
      {
        method: 'POST',
        path: '/repos/{owner}/{repo}/actions/variables',
        about: 'make a variable',
        handler: (call) => {
          const repo = repoOf(call);
          this.#held(call, repo, 'variables', 'write');
          const name = field(call, 'name');
          const value = bodyOf(call).value;
          if (typeof value !== 'string') throw new Refusal(422, 'Invalid request.\n\n"value" wasn\'t supplied.');
          if (repo.variables.has(name)) throw new Refusal(409, 'Already exists - Variable already exists');
          gh.setVariable(repo.fullName, name, value);
          return json({}, 201);
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/variables/{name}',
        about: 'one variable',
        handler: (call) => {
          const repo = repoOf(call);
          this.#held(call, repo, 'variables', 'read');
          const name = call.params.name as string;
          const variable = repo.variables.get(name);
          if (!variable) throw notFound();
          return conditional(call, variableShape(name, variable));
        },
      },
      {
        method: 'PATCH',
        path: '/repos/{owner}/{repo}/actions/variables/{name}',
        about: 'change a variable',
        handler: (call) => {
          const repo = repoOf(call);
          this.#held(call, repo, 'variables', 'write');
          const name = call.params.name as string;
          const variable = repo.variables.get(name);
          if (!variable) throw notFound();
          const body = bodyOf(call);
          const renamed = typeof body.name === 'string' && body.name !== '' ? body.name : name;
          const value = typeof body.value === 'string' ? body.value : variable.value;
          repo.variables.delete(name);
          repo.variables.set(renamed, { value, createdAt: variable.createdAt, updatedAt: gh.now() });
          return noContent();
        },
      },
      {
        method: 'DELETE',
        path: '/repos/{owner}/{repo}/actions/variables/{name}',
        about: 'delete a variable',
        handler: (call) => {
          const repo = repoOf(call);
          this.#held(call, repo, 'variables', 'write');
          if (!repo.variables.delete(call.params.name as string)) throw notFound();
          return noContent();
        },
      },
      // Secrets: their names, never their values.
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/secrets',
        about: "the names of the repository's secrets",
        handler: (call) => {
          const repo = repoOf(call);
          this.#held(call, repo, 'secrets', 'read');
          const secrets = [...repo.secrets.keys()].sort().map((name) => {
            const at = this.#secretTime(repo, '', name);
            return { name, created_at: iso(at.createdAt), updated_at: iso(at.updatedAt) };
          });
          return paged(call, secrets, (page, total) => ({ total_count: total, secrets: page }));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/secrets/public-key',
        about: "the key a secret's value is sealed with",
        handler: (call) => {
          const repo = repoOf(call);
          this.#held(call, repo, 'secrets', 'read');
          const key = createHash('sha256').update(`${repo.fullName} secrets`).digest('base64');
          return conditional(call, { key_id: String(repo.id), key });
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/actions/secrets/{secret_name}',
        about: "one secret's name",
        handler: (call) => {
          const repo = repoOf(call);
          this.#held(call, repo, 'secrets', 'read');
          const name = call.params.secret_name as string;
          if (!repo.secrets.has(name)) throw notFound();
          const at = this.#secretTime(repo, '', name);
          return conditional(call, { name, created_at: iso(at.createdAt), updated_at: iso(at.updatedAt) });
        },
      },
      {
        method: 'PUT',
        path: '/repos/{owner}/{repo}/actions/secrets/{secret_name}',
        about: 'set a secret',
        handler: (call) => {
          const repo = repoOf(call);
          this.#held(call, repo, 'secrets', 'write');
          const name = call.params.secret_name as string;
          const value = field(call, 'encrypted_value');
          const existed = repo.secrets.has(name);
          const key = this.#secretKey(repo, '', name);
          const was = this.#secretTimes.get(key);
          this.#secretTimes.set(key, { createdAt: was?.createdAt ?? gh.now(), updatedAt: gh.now() });
          repo.secrets.set(name, value);
          return existed ? noContent() : json({}, 201);
        },
      },
      {
        method: 'DELETE',
        path: '/repos/{owner}/{repo}/actions/secrets/{secret_name}',
        about: 'delete a secret',
        handler: (call) => {
          const repo = repoOf(call);
          this.#held(call, repo, 'secrets', 'write');
          if (!repo.secrets.delete(call.params.secret_name as string)) throw notFound();
          return noContent();
        },
      },
      // Environments.
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/environments',
        about: "the repository's environments",
        handler: (call) => {
          const repo = reading(call);
          const environments = [...repo.environments.values()]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((e) => this.#environmentShape(repo, e));
          return paged(call, environments, (page, total) => ({ total_count: total, environments: page }));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/environments/{environment_name}',
        about: 'one environment',
        handler: (call) => {
          const repo = reading(call);
          return conditional(call, this.#environmentShape(repo, environmentOf(repo, call.params.environment_name)));
        },
      },
      {
        method: 'PUT',
        path: '/repos/{owner}/{repo}/environments/{environment_name}',
        about: 'make or change an environment',
        handler: (call) => {
          const repo = repoOf(call);
          this.#held(call, repo, 'administration', 'write');
          const name = call.params.environment_name as string;
          const body = bodyOf(call);
          const existed = repo.environments.has(name);
          const environment = gh.environment(repo, name);
          // One made here starts with no branch policies, as GitHub's does; the default one limits it to main.
          if (!existed) environment.branchPolicies = [];
          if ('deployment_branch_policy' in body || !existed) {
            const policy = body.deployment_branch_policy as
              | { protected_branches?: unknown; custom_branch_policies?: unknown }
              | null
              | undefined;
            const protectedBranches = policy?.protected_branches === true;
            const custom = policy?.custom_branch_policies === true;
            if (policy && protectedBranches === custom) {
              throw new Refusal(
                422,
                'Validation Failed: deployment_branch_policy must have exactly one of protected_branches and custom_branch_policies set to true',
              );
            }
            environment.protectedBranches = protectedBranches;
            environment.customBranchPolicies = custom;
            if (!custom) environment.branchPolicies = [];
          }
          return json(this.#environmentShape(repo, environment));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/environments/{environment_name}/deployment-branch-policies',
        about: "an environment's branch policies",
        handler: (call) => {
          const repo = reading(call);
          const environment = environmentOf(repo, call.params.environment_name);
          const policies = environment.branchPolicies.map((p) => this.#policyShape(p));
          return paged(call, policies, (page, total) => ({ total_count: total, branch_policies: page }));
        },
      },
      {
        method: 'POST',
        path: '/repos/{owner}/{repo}/environments/{environment_name}/deployment-branch-policies',
        about: 'add a branch policy',
        handler: (call) => {
          const repo = repoOf(call);
          this.#held(call, repo, 'administration', 'write');
          const environment = environmentOf(repo, call.params.environment_name);
          const name = field(call, 'name');
          const type = bodyOf(call).type === 'tag' ? 'tag' : 'branch';
          const policy = { id: gh.nextId(), name, type } as const;
          environment.branchPolicies.push(policy);
          return json(this.#policyShape(policy));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/environments/{environment_name}/deployment-branch-policies/{branch_policy_id}',
        about: 'one branch policy',
        handler: (call) => {
          const repo = reading(call);
          const environment = environmentOf(repo, call.params.environment_name);
          const policy = environment.branchPolicies.find((p) => p.id === Number(call.params.branch_policy_id));
          if (!policy) throw notFound();
          return conditional(call, this.#policyShape(policy));
        },
      },
      {
        method: 'DELETE',
        path: '/repos/{owner}/{repo}/environments/{environment_name}/deployment-branch-policies/{branch_policy_id}',
        about: 'delete a branch policy',
        handler: (call) => {
          const repo = repoOf(call);
          this.#held(call, repo, 'administration', 'write');
          const environment = environmentOf(repo, call.params.environment_name);
          const id = Number(call.params.branch_policy_id);
          if (!environment.branchPolicies.some((p) => p.id === id)) throw notFound();
          environment.branchPolicies = environment.branchPolicies.filter((p) => p.id !== id);
          return noContent();
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/environments/{environment_name}/secrets',
        about: "the names of an environment's secrets",
        handler: (call) => {
          const repo = repoOf(call);
          this.#held(call, repo, 'environments', 'read');
          const environment = environmentOf(repo, call.params.environment_name);
          const secrets = [...environment.secrets.keys()].sort().map((name) => {
            const at = this.#secretTime(repo, environment.name, name);
            return { name, created_at: iso(at.createdAt), updated_at: iso(at.updatedAt) };
          });
          return paged(call, secrets, (page, total) => ({ total_count: total, secrets: page }));
        },
      },
      // Permissions.
      ...this.#setting(
        '/repos/{owner}/{repo}/actions/permissions',
        'whether Actions runs, and what',
        (held, body) => {
          if (typeof body.enabled !== 'boolean')
            throw new Refusal(422, 'Invalid request.\n\n"enabled" wasn\'t supplied.');
          held.actions.enabled = body.enabled;
          if (typeof body.allowed_actions === 'string') held.actions.allowed_actions = body.allowed_actions;
          if (typeof body.sha_pinning_required === 'boolean')
            held.actions.sha_pinning_required = body.sha_pinning_required;
        },
        (held) => ({
          enabled: held.actions.enabled,
          ...(held.actions.enabled && { allowed_actions: held.actions.allowed_actions }),
          sha_pinning_required: held.actions.sha_pinning_required,
        }),
      ),
      ...this.#setting(
        '/repos/{owner}/{repo}/actions/permissions/workflow',
        "a workflow token's default permissions",
        (held, body) => {
          if (body.default_workflow_permissions === 'read' || body.default_workflow_permissions === 'write')
            held.workflow.default_workflow_permissions = body.default_workflow_permissions;
          if (typeof body.can_approve_pull_request_reviews === 'boolean')
            held.workflow.can_approve_pull_request_reviews = body.can_approve_pull_request_reviews;
        },
        (held) => held.workflow,
      ),
      ...this.#setting(
        '/repos/{owner}/{repo}/actions/permissions/fork-pr-contributor-approval',
        'whose workflows from a fork wait for approval',
        (held, body) => {
          if (typeof body.approval_policy !== 'string' || !APPROVAL_POLICIES.includes(body.approval_policy))
            throw new Refusal(422, 'Invalid request.\n\n"approval_policy" is not a permitted value.');
          held.forks.approval_policy = body.approval_policy;
        },
        (held) => held.forks,
      ),
    ];
    return rows;
  }

  /** A setting's GET and PUT, read with `administration` read and written with write, as GitHub asks. */
  #setting(
    path: string,
    about: string,
    write: (held: Permissions, body: Record<string, unknown>) => void,
    read: (held: Permissions) => unknown,
  ): Route[] {
    return [
      {
        method: 'GET',
        path,
        about,
        handler: (call) => {
          const repo = this.#gh.repo(call.repo as string);
          this.#held(call, repo, 'administration', 'read');
          return conditional(call, read(this.#permissionsOf(repo)));
        },
      },
      {
        method: 'PUT',
        path,
        about: `set ${about}`,
        handler: (call) => {
          const repo = this.#gh.repo(call.repo as string);
          this.#held(call, repo, 'administration', 'write');
          write(this.#permissionsOf(repo), bodyOf(call));
          return noContent();
        },
      },
    ];
  }
}

/** A workflow's name, as GitHub shows it: its `name:`, or its path where it has none or cannot be read. */
function nameOf(text: string | undefined, path: string): string {
  try {
    const name = (parse(text ?? '') as { name?: unknown } | null)?.name;
    return typeof name === 'string' && name !== '' ? name : path;
  } catch {
    return path;
  }
}

/**
 * The inputs a workflow file declares for `workflow_dispatch`, or undefined when it has no such trigger: `on` may be
 * one event, a list of them, or a map of each to its settings.
 */
function dispatchInputs(
  text: string | undefined,
): Record<string, { required?: unknown; default?: unknown } | null> | undefined {
  if (text === undefined) return undefined;
  let on: unknown;
  try {
    const parsed = parse(text) as Record<string, unknown> | null;
    on = parsed?.on ?? parsed?.true;
  } catch {
    return undefined;
  }
  if (on === 'workflow_dispatch') return {};
  if (Array.isArray(on)) return on.includes('workflow_dispatch') ? {} : undefined;
  if (on && typeof on === 'object' && 'workflow_dispatch' in on) {
    const trigger = (on as Record<string, unknown>).workflow_dispatch as { inputs?: unknown } | null;
    const inputs = trigger?.inputs;
    return inputs && typeof inputs === 'object' ? (inputs as Record<string, { required?: unknown }>) : {};
  }
  return undefined;
}

/** GitHub's `created` filter: `>=`, `>`, `<=` or `<` a date, a range `from..to`, or a day. */
function within(created: string): (run: Run) => boolean {
  const at = (text: string, end: boolean) => {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(text);
    return Date.parse(day ? `${text}T00:00:00Z` : text) + (day && end ? DAY - 1 : 0);
  };
  const range = /^(.+)\.\.(.+)$/.exec(created);
  if (range) return (r) => r.createdAt >= at(range[1] as string, false) && r.createdAt <= at(range[2] as string, true);
  const compared = /^(>=|<=|>|<)(.+)$/.exec(created);
  if (compared) {
    const op = compared[1];
    const when = at(compared[2] as string, op === '>' || op === '<=');
    return (r) =>
      op === '>='
        ? r.createdAt >= when
        : op === '>'
          ? r.createdAt > when
          : op === '<='
            ? r.createdAt <= when
            : r.createdAt < when;
  }
  return (r) => r.createdAt >= at(created, false) && r.createdAt <= at(created, true);
}

/** Azure storage's refusal, as an artifact's storage words one. */
function storageError(status: number, code: string, message: string): Response {
  const body = `<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`;
  return new Response(body, { status, headers: { 'content-type': 'application/xml', 'x-ms-error-code': code } });
}

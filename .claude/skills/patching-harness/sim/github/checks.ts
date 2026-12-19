/**
 * Checks: check runs and their suites, their annotations, and commit statuses, as GitHub keeps them on a commit.
 *
 * A check run belongs to the App that posts it (GitHub Actions for a job's, the review gate's App for `review`, the
 * factory's for its own), in a suite of that App's for the commit; GitHub Actions' suite is its workflow run's, and a
 * job's check run has the job's id, as GitHub's do. A check that changes is said to the merge queue and the pull
 * requests at that commit, since what is required of them may have passed or failed with it.
 */
import type { RunnerGitHub } from '../ports.ts';
import type { FakeGitHub } from './github.ts';
import { bodyOf, type Call, conditional, json, notFound, paged, Refusal, type Route } from './http.ts';
import * as shapes from './shapes.ts';
import type {
  Annotation,
  App,
  CheckConclusion,
  CheckRun,
  CheckStatus,
  CheckSuite,
  Repository,
  Status,
} from './state.ts';
import { GITHUB_ACTIONS_APP } from './tokens.ts';

const SHA = /^[0-9a-f]{40}$/;

/** What a required check counts as: passed, failed, or not yet said. Skipped and neutral pass, as GitHub counts them. */
export type Verdict = 'pass' | 'fail' | 'pending';

export function verdictOf(run: CheckRun | undefined): Verdict {
  if (run?.status !== 'completed') return 'pending';
  return run.conclusion === 'success' || run.conclusion === 'skipped' || run.conclusion === 'neutral' ? 'pass' : 'fail';
}

export class Checks {
  readonly #gh: FakeGitHub;

  constructor(gh: FakeGitHub) {
    this.#gh = gh;
  }

  /** The App a check is posted as, by slug, as `RunnerGitHub.setCheck` names it. */
  appOf(slug: string): App {
    if (slug === 'github-actions') return GITHUB_ACTIONS_APP;
    const app = this.#gh.tokens.appBySlug(slug);
    if (!app) throw new Error(`the fake GitHub knows no App ${slug}`);
    return { id: app.id, slug: app.slug, name: app.name };
  }

  /** The suite of an App's checks on a commit, made if there is none; GitHub Actions makes one for each run. */
  suite(
    repo: Repository,
    sha: string,
    app: App,
    options: { runId?: number; headBranch?: string | null } = {},
  ): CheckSuite {
    if (options.runId === undefined) {
      const found = repo.checkSuites.find((s) => s.headSha === sha && s.app.id === app.id && s.runId === undefined);
      if (found) return found;
    }
    const id = this.#gh.nextId();
    const suite: CheckSuite = {
      id,
      nodeId: shapes.nodeId('CS', id),
      headSha: sha,
      headBranch: options.headBranch ?? null,
      app,
      ...(options.runId !== undefined && { runId: options.runId }),
    };
    repo.checkSuites.push(suite);
    return suite;
  }

  /**
   * A new check run. A job's passes its own id (`jobId`) as the run's, and its run's suite. Said to the queue and the
   * pull requests at its commit.
   */
  create(
    repo: Repository,
    run: {
      headSha: string;
      name: string;
      app: App;
      status?: CheckStatus;
      conclusion?: CheckConclusion | null;
      title?: string | null;
      summary?: string | null;
      text?: string | null;
      detailsUrl?: string | null;
      externalId?: string | null;
      suite?: CheckSuite;
      id?: number;
      jobId?: number;
      startedAt?: number;
    },
  ): CheckRun {
    const id = run.id ?? this.#gh.nextId();
    const status = run.conclusion ? 'completed' : (run.status ?? 'queued');
    const now = this.#gh.now();
    const check: CheckRun = {
      id,
      nodeId: shapes.nodeId('CR', id),
      headSha: run.headSha,
      name: run.name,
      app: run.app,
      status,
      conclusion: status === 'completed' ? (run.conclusion ?? 'success') : null,
      startedAt: run.startedAt ?? now,
      completedAt: status === 'completed' ? now : null,
      output: { title: run.title ?? null, summary: run.summary ?? null, text: run.text ?? null, annotations: [] },
      detailsUrl: run.detailsUrl ?? null,
      externalId: run.externalId ?? null,
      suiteId: (run.suite ?? this.suite(repo, run.headSha, run.app)).id,
      ...(run.jobId !== undefined && { jobId: run.jobId }),
    };
    repo.checkRuns.push(check);
    this.changed(repo, check.headSha);
    return check;
  }

  update(
    repo: Repository,
    check: CheckRun,
    change: {
      status?: CheckStatus;
      conclusion?: CheckConclusion | null;
      title?: string | null;
      summary?: string | null;
      text?: string | null;
      detailsUrl?: string | null;
      externalId?: string | null;
      annotations?: Annotation[];
    },
  ): void {
    if (change.conclusion) {
      check.status = 'completed';
      check.conclusion = change.conclusion;
      check.completedAt = this.#gh.now();
    } else if (change.status) {
      check.status = change.status;
      if (change.status === 'completed') {
        check.conclusion ??= 'success';
        check.completedAt = this.#gh.now();
      }
    }
    if (change.title !== undefined) check.output.title = change.title;
    if (change.summary !== undefined) check.output.summary = change.summary;
    if (change.text !== undefined) check.output.text = change.text;
    if (change.detailsUrl !== undefined) check.detailsUrl = change.detailsUrl;
    if (change.externalId !== undefined) check.externalId = change.externalId;
    if (change.annotations) check.output.annotations.push(...change.annotations);
    this.changed(repo, check.headSha);
  }

  /** `RunnerGitHub.setCheck`: the App's latest run of that name on the commit, made or moved on. */
  post(repo: Repository, sha: string, check: Parameters<RunnerGitHub['setCheck']>[2]): CheckRun {
    const app = this.appOf(check.app);
    const latest = repo.checkRuns.findLast((c) => c.headSha === sha && c.name === check.name && c.app.id === app.id);
    if (latest && latest.status !== 'completed') {
      this.update(repo, latest, {
        status: check.status,
        conclusion: check.conclusion ?? null,
        ...(check.title !== undefined && { title: check.title }),
        ...(check.summary !== undefined && { summary: check.summary }),
      });
      return latest;
    }
    return this.create(repo, {
      headSha: sha,
      name: check.name,
      app,
      status: check.status,
      conclusion: check.conclusion ?? null,
      title: check.title ?? null,
      summary: check.summary ?? null,
    });
  }

  /** The latest check run of each name an App posted on a commit, as GitHub counts a required check. */
  latest(repo: Repository, sha: string, name: string, appId?: number): CheckRun | undefined {
    return repo.checkRuns.findLast(
      (c) => c.headSha === sha && c.name === name && (appId === undefined || c.app.id === appId),
    );
  }

  /** The rulesets' required checks on the default branch: each context and the App it must come from. */
  required(repo: Repository): { context: string; integrationId: number | undefined }[] {
    const out: { context: string; integrationId: number | undefined }[] = [];
    for (const ruleset of repo.rulesets) {
      if (ruleset.enforcement !== 'active' || ruleset.target !== 'branch') continue;
      if (!ruleset.conditions.ref_name.include.includes('~DEFAULT_BRANCH')) continue;
      for (const rule of ruleset.rules) {
        if (rule.type !== 'required_status_checks') continue;
        const parameters = rule.parameters as {
          required_status_checks?: { context: string; integration_id?: number }[];
        };
        for (const check of parameters.required_status_checks ?? [])
          out.push({ context: check.context, integrationId: check.integration_id });
      }
    }
    return out;
  }

  /**
   * How a commit stands on the required checks: passed when every one passed, failed when any failed, pending
   * otherwise; with the names of those failed and those not yet said. A status of the same context counts as GitHub
   * counts one, where no App is required of it.
   */
  requiredAt(repo: Repository, sha: string): { verdict: Verdict; failed: string[]; pending: string[] } {
    const failed: string[] = [];
    const pending: string[] = [];
    for (const { context, integrationId } of this.required(repo)) {
      let verdict = verdictOf(this.latest(repo, sha, context, integrationId));
      if (verdict === 'pending' && integrationId === undefined) {
        const status = repo.statuses.findLast((s) => s.sha === sha && s.context === context);
        if (status) verdict = status.state === 'success' ? 'pass' : status.state === 'pending' ? 'pending' : 'fail';
      }
      if (verdict === 'fail') failed.push(context);
      if (verdict === 'pending') pending.push(context);
    }
    return { verdict: failed.length ? 'fail' : pending.length ? 'pending' : 'pass', failed, pending };
  }

  /** What follows a check's change: the queue judges its entries again. */
  changed(repo: Repository, sha: string): void {
    this.#gh.queue.checksChanged(repo, sha);
  }

  #run(repo: Repository, id: string): CheckRun {
    const found = repo.checkRuns.find((c) => c.id === Number(id));
    if (!found) throw notFound();
    return found;
  }

  #suiteOf(repo: Repository, check: CheckRun) {
    return repo.checkSuites.find((s) => s.id === check.suiteId);
  }

  /** Which App a caller posts checks as: only an App may, GitHub Actions for a job's token. */
  #callerApp(call: Call): App {
    const caller = call.caller;
    if (caller.kind === 'installation') return { id: caller.app.id, slug: caller.app.slug, name: caller.app.name };
    if (caller.kind === 'job') return GITHUB_ACTIONS_APP;
    throw new Refusal(403, 'You must authenticate via a GitHub App.');
  }

  routes(): Route[] {
    const gh = this.#gh;
    const repoOf = (call: Call) => gh.repo(call.repo as string);
    const listShape = (repo: Repository, runs: CheckRun[]) =>
      runs.map((c) => shapes.checkRun(repo, c, this.#suiteOf(repo, c)));
    const filtered = (call: Call, repo: Repository, runs: CheckRun[]) => {
      let out = runs;
      const name = call.query.get('check_name');
      const status = call.query.get('status');
      const appId = call.query.get('app_id');
      if (name) out = out.filter((c) => c.name === name);
      if (status) out = out.filter((c) => c.status === status);
      if (appId) out = out.filter((c) => c.app.id === Number(appId));
      // `filter=latest`, GitHub's default, keeps each name's latest run of each App.
      if ((call.query.get('filter') ?? 'latest') === 'latest') {
        const seen = new Set<string>();
        out = [...out].reverse().filter((c) => {
          const key = `${c.app.id} ${c.name}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        out.reverse();
      }
      // Newest first, as GitHub lists them.
      return [...out].sort((a, b) => b.id - a.id).filter(() => repo !== undefined);
    };
    const resolveSha = (repo: Repository, ref: string) => {
      const sha = SHA.test(ref)
        ? ref
        : (repo.git.resolve(ref.startsWith('refs/') ? ref : `refs/heads/${ref}`) ?? repo.git.resolve(ref));
      if (!sha) throw new Refusal(422, `No commit found for SHA: ${ref}`);
      return sha;
    };
    return [
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/commits/{ref+}/check-runs',
        about: 'check runs on a commit',
        handler: (call) => {
          const repo = repoOf(call);
          gh.demand(call.caller, repo, 'checks', 'read');
          const sha = resolveSha(repo, call.params.ref as string);
          const runs = filtered(
            call,
            repo,
            repo.checkRuns.filter((c) => c.headSha === sha),
          );
          return paged(call, listShape(repo, runs), (page, total) => ({ total_count: total, check_runs: page }));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/commits/{ref+}/check-suites',
        about: 'check suites on a commit',
        handler: (call) => {
          const repo = repoOf(call);
          gh.demand(call.caller, repo, 'checks', 'read');
          const sha = resolveSha(repo, call.params.ref as string);
          const suites = repo.checkSuites
            .filter((s) => s.headSha === sha)
            .map((s) =>
              shapes.checkSuite(
                repo,
                s,
                repo.checkRuns.filter((c) => c.suiteId === s.id),
              ),
            );
          return paged(call, suites, (page, total) => ({ total_count: total, check_suites: page }));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/check-suites/{id}/check-runs',
        about: "a suite's check runs",
        handler: (call) => {
          const repo = repoOf(call);
          gh.demand(call.caller, repo, 'checks', 'read');
          const runs = filtered(
            call,
            repo,
            repo.checkRuns.filter((c) => c.suiteId === Number(call.params.id)),
          );
          return paged(call, listShape(repo, runs), (page, total) => ({ total_count: total, check_runs: page }));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/check-runs/{id}',
        about: 'one check run',
        handler: (call) => {
          const repo = repoOf(call);
          gh.demand(call.caller, repo, 'checks', 'read');
          const check = this.#run(repo, call.params.id as string);
          return conditional(call, shapes.checkRun(repo, check, this.#suiteOf(repo, check)));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/check-runs/{id}/annotations',
        about: "a check run's annotations",
        handler: (call) => {
          const repo = repoOf(call);
          gh.demand(call.caller, repo, 'checks', 'read');
          const check = this.#run(repo, call.params.id as string);
          return paged(
            call,
            check.output.annotations.map((a) => shapes.annotation(check, a)),
          );
        },
      },
      {
        method: 'POST',
        path: '/repos/{owner}/{repo}/check-runs',
        about: 'post a check run',
        handler: (call) => {
          const repo = repoOf(call);
          gh.demand(call.caller, repo, 'checks', 'write');
          const app = this.#callerApp(call);
          const body = bodyOf(call);
          const headSha = String(body.head_sha ?? '');
          if (!SHA.test(headSha) || !repo.git.has(headSha))
            throw new Refusal(422, `No commit found for SHA: ${headSha}`);
          if (typeof body.name !== 'string' || !body.name)
            throw new Refusal(422, 'Invalid request.\n\n"name" wasn\'t supplied.');
          const output = (body.output ?? {}) as Record<string, unknown>;
          if (typeof output.summary === 'string' && output.summary.length > 65535) {
            throw new Refusal(422, 'Invalid request.\n\nOnly 65535 characters are allowed; 65536 were supplied.');
          }
          const check = this.create(repo, {
            headSha,
            name: body.name,
            app,
            status: (body.status as CheckStatus | undefined) ?? 'queued',
            conclusion: (body.conclusion as CheckConclusion | undefined) ?? null,
            title: (output.title as string | undefined) ?? null,
            summary: (output.summary as string | undefined) ?? null,
            text: (output.text as string | undefined) ?? null,
            detailsUrl: (body.details_url as string | undefined) ?? null,
            externalId: (body.external_id as string | undefined) ?? null,
          });
          if (Array.isArray(output.annotations))
            this.update(repo, check, { annotations: output.annotations as Annotation[] });
          return json(shapes.checkRun(repo, check, this.#suiteOf(repo, check)), 201);
        },
      },
      {
        method: 'PATCH',
        path: '/repos/{owner}/{repo}/check-runs/{id}',
        about: 'update a check run',
        handler: (call) => {
          const repo = repoOf(call);
          gh.demand(call.caller, repo, 'checks', 'write');
          const app = this.#callerApp(call);
          const check = this.#run(repo, call.params.id as string);
          if (check.app.id !== app.id)
            throw new Refusal(
              403,
              `Invalid app_id \`${app.id}\` - check run can only be modified by the GitHub App that created it.`,
            );
          const body = bodyOf(call);
          const output = (body.output ?? undefined) as Record<string, unknown> | undefined;
          this.update(repo, check, {
            ...(body.status !== undefined && { status: body.status as CheckStatus }),
            ...(body.conclusion !== undefined && { conclusion: body.conclusion as CheckConclusion }),
            ...(output?.title !== undefined && { title: output.title as string }),
            ...(output?.summary !== undefined && { summary: output.summary as string }),
            ...(output?.text !== undefined && { text: output.text as string }),
            ...(body.details_url !== undefined && { detailsUrl: body.details_url as string }),
            ...(body.external_id !== undefined && { externalId: body.external_id as string }),
            ...(Array.isArray(output?.annotations) && { annotations: output.annotations as Annotation[] }),
          });
          return json(shapes.checkRun(repo, check, this.#suiteOf(repo, check)));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/commits/{ref+}/statuses',
        about: "a commit's statuses",
        handler: (call) => {
          const repo = repoOf(call);
          const sha = resolveSha(repo, call.params.ref as string);
          const statuses = repo.statuses
            .filter((s) => s.sha === sha)
            .reverse()
            .map((s) => shapes.status(repo, s));
          return paged(call, statuses);
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/commits/{ref+}/status',
        about: "a commit's combined status",
        handler: (call) => {
          const repo = repoOf(call);
          const sha = resolveSha(repo, call.params.ref as string);
          const latest = new Map<string, Status>();
          for (const s of repo.statuses.filter((s) => s.sha === sha)) latest.set(s.context, s);
          const all = [...latest.values()];
          const state = all.some((s) => s.state === 'failure' || s.state === 'error')
            ? 'failure'
            : all.length && all.every((s) => s.state === 'success')
              ? 'success'
              : 'pending';
          return conditional(call, {
            state,
            statuses: all.map((s) => shapes.status(repo, s)),
            sha,
            total_count: all.length,
            repository: shapes.repository(repo),
          });
        },
      },
      {
        method: 'POST',
        path: '/repos/{owner}/{repo}/statuses/{sha}',
        about: 'post a commit status',
        handler: (call) => {
          const repo = repoOf(call);
          gh.demand(call.caller, repo, 'statuses', 'write');
          const body = bodyOf(call);
          const sha = call.params.sha as string;
          if (!repo.git.has(sha)) throw new Refusal(422, `No commit found for SHA: ${sha}`);
          const id = gh.nextId();
          const status: Status = {
            id,
            nodeId: shapes.nodeId('SC', id),
            sha,
            state: body.state as Status['state'],
            context: (body.context as string | undefined) ?? 'default',
            description: (body.description as string | undefined) ?? null,
            targetUrl: (body.target_url as string | undefined) ?? null,
            creator: gh.actorOf(call.caller),
            createdAt: gh.now(),
            updatedAt: gh.now(),
          };
          repo.statuses.push(status);
          this.changed(repo, sha);
          return json(shapes.status(repo, status), 201);
        },
      },
    ];
  }
}

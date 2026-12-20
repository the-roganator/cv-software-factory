import { afterEach, expect, it, vi } from 'vitest';
import { GitHub } from '../../../../../apps/factory/src/github/client.ts';
import { zipEntry } from '../../../../../apps/factory/src/vulnerabilities/zip.ts';
import { type GitHubEvent, NO_ANSWER } from '../ports.ts';
import { STATUS_FILTER_LAG_MS } from './actions.ts';
import { APP, FACTORY, type World, world } from './fixture.ts';
import { ARTIFACT_HOST } from './github.ts';
import type { Issue } from './state.ts';
import { MARTIN } from './tokens.ts';

let w: World | undefined;
afterEach(() => w?.close());

const main = (w: World, repo = FACTORY) => w.gh.repo(repo).git.resolve('refs/heads/main') as string;

/** A run of the scan on main, as a push starts it. */
function scanRun(w: World, extra: { event?: GitHubEvent['name']; headBranch?: string; actor?: string } = {}) {
  return w.gh.createRun(FACTORY, {
    workflowPath: '.github/workflows/vulnerabilities.yml',
    name: 'vulnerabilities',
    event: extra.event ?? 'push',
    headSha: main(w),
    headBranch: extra.headBranch ?? 'main',
    actor: extra.actor ?? MARTIN.login,
  });
}

/** An open pull request from a branch at a commit, as the pull requests' part keeps one. */
function openPull(w: World, number: number, ref: string, sha: string): void {
  const repo = w.gh.repo(FACTORY);
  const pull: Issue = {
    number,
    id: 7000 + number,
    nodeId: `PR_${number}`,
    title: 'fix(scan): read the moves',
    body: null,
    state: 'open',
    stateReason: null,
    user: MARTIN,
    labels: [],
    assignees: [],
    createdAt: w.clock.now(),
    updatedAt: w.clock.now(),
    closedAt: null,
    closedBy: null,
    locked: false,
    pull: {
      head: { ref, sha, repo: FACTORY },
      base: { ref: 'main', sha },
      draft: false,
      mergedAt: null,
      mergedBy: null,
      mergeCommitSha: null,
      mergeSha: null,
      maintainerCanModify: false,
      requestedReviewers: [],
    },
  };
  repo.issues.set(number, pull);
}

/** GitHub's words for a refusal. */
const message = async (response: Response) => ((await response.json()) as { message: string }).message;

/** A logger that says nothing, as the factory's client is given one. */
const silent: ConstructorParameters<typeof GitHub>[0]['log'] = Object.assign(Object.create(null), {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child: () => silent,
});

const read = async (response: Response) => {
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  // biome-ignore lint/suspicious/noExplicitAny: the API's answer, read as the readers read it.
  return (await response.json()) as any;
};

it('takes a run from requested to completed, says each as workflow_run, and takes back its tokens', async () => {
  w = world();
  const said: GitHubEvent[] = [];
  w.gh.onEvent((event) => {
    if (event.name === 'workflow_run') said.push(event);
  });
  const run = scanRun(w);
  expect(run).toMatchObject({ runNumber: 1, attempt: 1 });
  const token = w.gh.jobToken(FACTORY, { actions: 'read' }, run.id);
  const as = w.as(w.gh.tokenFor('mrogan'));

  const queued = await read(await as(`/repos/${FACTORY}/actions/runs/${run.id}`));
  expect(queued).toMatchObject({
    status: 'queued',
    conclusion: null,
    event: 'push',
    head_branch: 'main',
    head_sha: main(w),
    path: '.github/workflows/vulnerabilities.yml',
    display_title: 'chore(scratch): the baseline',
    html_url: `https://github.com/${FACTORY}/actions/runs/${run.id}`,
    actor: { login: 'mrogan' },
    triggering_actor: { login: 'mrogan' },
    head_repository: { full_name: FACTORY },
    head_commit: { id: main(w), message: 'chore(scratch): the baseline' },
  });

  w.clock.advance(1000);
  w.gh.startRun(run.id);
  const job = w.gh.createJob(run.id, 'scan');
  w.gh.completeJob(job.id, 'success', [{ name: 'Scan', conclusion: 'success' }], 'scanned\n');
  expect((await w.as(token)(`/repos/${FACTORY}/actions/runs/${run.id}`)).status).toBe(200);
  w.gh.completeRun(run.id, 'success');

  expect(said.map((e) => e.payload.action)).toEqual(['requested', 'in_progress', 'completed']);
  const completed = said[2]?.payload as Record<string, Record<string, unknown>>;
  expect(completed.workflow_run).toMatchObject({ id: run.id, status: 'completed', conclusion: 'success' });
  expect(completed.workflow).toMatchObject({ name: 'vulnerabilities', path: '.github/workflows/vulnerabilities.yml' });
  expect(completed.sender).toMatchObject({ login: 'mrogan' });
  expect((await w.as(token)(`/repos/${FACTORY}/actions/runs/${run.id}`)).status).toBe(401);
  expect(scanRun(w).runNumber).toBe(2);
});

it("gives a job its check run's id, under GitHub Actions' suite for the run, with its steps and log", async () => {
  w = world();
  const run = scanRun(w);
  w.gh.startRun(run.id);
  const job = w.gh.createJob(run.id, 'scan');
  w.gh.completeJob(
    job.id,
    'failure',
    [
      { name: 'Set up job', conclusion: 'success' },
      { name: 'Scan', conclusion: 'failure' },
    ],
    'it failed\n',
  );
  const as = w.as(w.gh.tokenFor('mrogan'));
  const listed = await read(await as(`/repos/${FACTORY}/actions/runs/${run.id}`));
  const checks = await read(await as(`/repos/${FACTORY}/commits/${main(w)}/check-runs`));
  const check = checks.check_runs.find((c: { id: number }) => c.id === job.id);
  expect(check).toMatchObject({
    name: 'scan',
    status: 'completed',
    conclusion: 'failure',
    app: { slug: 'github-actions' },
    check_suite: { id: listed.check_suite_id },
  });

  const jobs = await read(await as(`/repos/${FACTORY}/actions/runs/${run.id}/attempts/1/jobs?per_page=100`));
  expect(jobs.total_count).toBe(1);
  expect(jobs.jobs[0]).toMatchObject({
    id: job.id,
    run_id: run.id,
    name: 'scan',
    conclusion: 'failure',
    check_run_url: `https://api.github.com/repos/${FACTORY}/check-runs/${job.id}`,
    steps: [
      { name: 'Set up job', status: 'completed', conclusion: 'success', number: 1 },
      { name: 'Scan', status: 'completed', conclusion: 'failure', number: 2 },
    ],
  });
  expect((await read(await as(`/repos/${FACTORY}/actions/jobs/${job.id}`))).id).toBe(job.id);

  const logs = await as(`/repos/${FACTORY}/actions/jobs/${job.id}/logs`);
  expect(logs.status).toBe(302);
  expect(await (await w.fetch(logs.headers.get('location') as string)).text()).toBe('it failed\n');
});

it('puts a run’s annotations on its job’s check run, as GitHub writes a workflow command’s', async () => {
  w = world();
  const run = scanRun(w);
  const first = w.gh.createJob(run.id, 'list');
  const second = w.gh.createJob(run.id, 'scan');
  w.gh.annotate(run.id, [
    { level: 'warning', message: 'ghcr.io/x/y:1 was not pulled' },
    { level: 'failure', message: 'no moves', path: 'deploy/a.yaml', line: 4, title: 'moves', jobId: first.id },
  ]);
  const as = w.as(w.gh.tokenFor('mrogan'));
  const onSecond = await read(await as(`/repos/${FACTORY}/check-runs/${second.id}/annotations`));
  expect(onSecond).toEqual([
    expect.objectContaining({
      annotation_level: 'warning',
      message: 'ghcr.io/x/y:1 was not pulled',
      path: '.github',
      start_line: 1,
      end_line: 1,
    }),
  ]);
  const onFirst = await read(await as(`/repos/${FACTORY}/check-runs/${first.id}/annotations`));
  expect(onFirst).toEqual([
    expect.objectContaining({ annotation_level: 'failure', path: 'deploy/a.yaml', start_line: 4, title: 'moves' }),
  ]);
});

it('lists runs newest first, filtered as the scan, the state and the gate ask', async () => {
  w = world();
  const sha = main(w);
  openPull(w, 5, 'fix-scan', sha);
  const push = scanRun(w);
  const dispatched = scanRun(w, { event: 'workflow_dispatch', actor: 'dependabot[bot]' });
  const pulled = w.gh.createRun(FACTORY, {
    workflowPath: '.github/workflows/check.yml',
    name: 'check',
    event: 'pull_request',
    headSha: sha,
    headBranch: 'fix-scan',
    actor: MARTIN.login,
  });
  const queued = w.gh.createRun(FACTORY, {
    workflowPath: '.github/workflows/check.yml',
    name: 'check',
    event: 'merge_group',
    headSha: sha,
    headBranch: 'gh-readonly-queue/main/pr-5-abc',
    actor: MARTIN.login,
  });
  w.gh.completeRun(push.id, 'success');
  w.gh.completeRun(dispatched.id, 'failure');
  const as = w.as(w.gh.tokenFor('mrogan'));
  const ids = async (path: string) =>
    (await read(await as(`/repos/${FACTORY}/actions/${path}`))).workflow_runs.map((r: { id: number }) => r.id);

  expect(await ids('runs')).toEqual([queued.id, pulled.id, dispatched.id, push.id]);
  expect(await ids('workflows/vulnerabilities.yml/runs?branch=main&event=push&per_page=20')).toEqual([push.id]);
  // GitHub's filter lags behind a run's end: the two just finished are still in progress to it, and have no conclusion.
  expect(await ids('workflows/vulnerabilities.yml/runs?status=completed')).toEqual([]);
  expect(await ids('workflows/vulnerabilities.yml/runs?status=in_progress')).toEqual([dispatched.id, push.id]);
  expect(await ids('workflows/vulnerabilities.yml/runs?status=failure')).toEqual([]);
  w.clock.advance(STATUS_FILTER_LAG_MS - 1);
  expect(await ids('workflows/vulnerabilities.yml/runs?status=completed')).toEqual([]);
  w.clock.advance(1);
  expect(await ids('workflows/vulnerabilities.yml/runs?status=completed')).toEqual([dispatched.id, push.id]);
  expect(await ids('workflows/vulnerabilities.yml/runs?status=failure')).toEqual([dispatched.id]);
  expect(await ids('workflows/vulnerabilities.yml/runs?status=queued')).toEqual([]);
  expect(await ids('workflows/vulnerabilities.yml/runs?actor=dependabot%5Bbot%5D')).toEqual([dispatched.id]);
  expect(await ids(`runs?head_sha=${sha}&event=pull_request&per_page=100`)).toEqual([pulled.id]);

  const pullRun = await read(await as(`/repos/${FACTORY}/actions/runs/${pulled.id}`));
  expect(pullRun.display_title).toBe('fix(scan): read the moves');
  expect(pullRun.pull_requests).toEqual([
    {
      id: 7005,
      number: 5,
      url: `https://api.github.com/repos/${FACTORY}/pulls/5`,
      head: { ref: 'fix-scan', sha, repo: expect.objectContaining({ name: 'cv-software-factory-scratch' }) },
      base: { ref: 'main', sha, repo: expect.objectContaining({ url: `https://api.github.com/repos/${FACTORY}` }) },
    },
  ]);
  const excluded = await read(await as(`/repos/${FACTORY}/actions/runs?head_sha=${sha}&exclude_pull_requests=true`));
  expect(excluded.workflow_runs.every((r: { pull_requests: unknown[] }) => r.pull_requests.length === 0)).toBe(true);
  expect((await read(await as(`/repos/${FACTORY}/actions/runs/${queued.id}`))).pull_requests).toEqual([]);
  const dispatchedRun = await read(await as(`/repos/${FACTORY}/actions/runs/${dispatched.id}`));
  expect(dispatchedRun.display_title).toBe('vulnerabilities');

  const first = await as(`/repos/${FACTORY}/actions/runs?per_page=3`);
  expect(first.headers.get('link')).toContain(
    `<https://api.github.com/repos/${FACTORY}/actions/runs?per_page=3&page=2>; rel="next"`,
  );
  expect((await read(first)).total_count).toBe(4);

  expect((await as(`/repos/${FACTORY}/actions/runs/${push.id}`, { method: 'DELETE' })).status).toBe(204);
  expect((await as(`/repos/${FACTORY}/actions/runs/${push.id}`)).status).toBe(404);
});

it('keeps an artifact, lists it, and hands it out by a link to storage the factory’s client follows', async () => {
  w = world();
  const run = scanRun(w);
  const state = new TextEncoder().encode('{"sealed":true}');
  w.gh.uploadArtifact(run.id, 'state', [{ path: 'state.json', bytes: state }]);
  w.gh.uploadArtifact(run.id, 'moves', [{ path: 'moves.json', bytes: new TextEncoder().encode('[]') }]);
  expect(() => w?.gh.uploadArtifact(run.id, 'state', [])).toThrow(/already exists.*state/);
  expect(w.gh.artifact(FACTORY, run.id, 'state')?.[0]?.path).toBe('state.json');
  const token = w.gh.tokenFor('mrogan');
  const as = w.as(token);

  const listed = await read(await as(`/repos/${FACTORY}/actions/runs/${run.id}/artifacts?name=state&per_page=10`));
  expect(listed.total_count).toBe(1);
  const artifact = listed.artifacts[0];
  expect(artifact).toMatchObject({
    name: 'state',
    expired: false,
    archive_download_url: `https://api.github.com/repos/${FACTORY}/actions/artifacts/${artifact.id}/zip`,
    expires_at: '2027-03-01T09:00:00Z',
    digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    workflow_run: { id: run.id, head_branch: 'main', head_sha: main(w) },
  });
  expect((await read(await as(`/repos/${FACTORY}/actions/artifacts?name=moves`))).artifacts).toHaveLength(1);

  // As a reader that follows the link itself, with no header: the bytes, their length, and the file in them.
  const redirect = await as(`/repos/${FACTORY}/actions/artifacts/${artifact.id}/zip`);
  expect(redirect.status).toBe(302);
  const location = redirect.headers.get('location') as string;
  expect(new URL(location).host).toBe(ARTIFACT_HOST);
  const stored = await w.fetch(location);
  expect(stored.headers.get('content-type')).toBe('application/zip');
  expect(Number(stored.headers.get('content-length'))).toBe(artifact.size_in_bytes);
  const archive = Buffer.from(await stored.arrayBuffer());
  expect(zipEntry(archive, 'state.json', 1024)?.toString()).toBe('{"sealed":true}');

  // As the factory's client downloads it.
  const client = new GitHub({
    api: 'https://api.github.com',
    log: silent,
    fetch: (input, init) => {
      const request = new Request(input, init);
      // A request to the API carries Martin's token; the link to storage is followed bare, as the client sends it.
      if (new URL(request.url).host === 'api.github.com') request.headers.set('authorization', `token ${token}`);
      return w?.gh.handler()(request) as Promise<Response>;
    },
  });
  const downloaded = await client.download(FACTORY, `/repos/${FACTORY}/actions/artifacts/${artifact.id}/zip`, 4096);
  expect(zipEntry(downloaded, 'state.json', 1024)?.toString()).toBe('{"sealed":true}');

  // The link is good for a minute of real time, however far the clock moves meanwhile; the artifact for ninety days.
  w.clock.advance(2 * 60_000);
  expect((await w.fetch(location)).status).toBe(200);
  const real = performance.now();
  const later = vi.spyOn(performance, 'now').mockReturnValue(real + 61_000);
  try {
    expect((await w.fetch(location)).status).toBe(403);
  } finally {
    later.mockRestore();
  }
  w.clock.advance(90 * 86_400_000);
  const expired = await as(`/repos/${FACTORY}/actions/artifacts/${artifact.id}`);
  expect((await read(expired)).expired).toBe(true);
  const gone = await as(`/repos/${FACTORY}/actions/artifacts/${artifact.id}/zip`);
  expect(gone.status).toBe(410);
  expect(await message(gone)).toBe('Artifact has expired');

  expect((await as(`/repos/${FACTORY}/actions/artifacts/${artifact.id}`, { method: 'DELETE' })).status).toBe(204);
  expect((await read(await as(`/repos/${FACTORY}/actions/runs/${run.id}/artifacts`))).total_count).toBe(1);
});

it('hands an artifact to the factory’s client as the App, by its installation token', async () => {
  w = world();
  const run = scanRun(w);
  w.gh.uploadArtifact(run.id, 'state', [{ path: 'state.json', bytes: new TextEncoder().encode('sealed') }]);
  const id = w.gh.repo(FACTORY).artifacts[0]?.id;
  const client = new GitHub({
    credentials: { clientId: w.gh.apps.factory.clientId, privateKey: w.gh.apps.factory.privateKey },
    api: 'https://api.github.com',
    log: silent,
    now: () => w?.clock.now() ?? 0,
    fetch: (input, init) => w?.gh.handler()(new Request(input, init)) as Promise<Response>,
  });
  const archive = await client.download(FACTORY, `/repos/${FACTORY}/actions/artifacts/${id}/zip`, 4096);
  expect(zipEntry(archive, 'state.json', 1024)?.toString()).toBe('sealed');
});

it('dispatches a workflow that has the trigger at the ref, and says so for the runner', async () => {
  w = world();
  const said: GitHubEvent[] = [];
  w.gh.onEvent((event) => said.push(event));
  const as = w.as(w.gh.tokenFor('mrogan'));
  const workflows = await read(await as(`/repos/${FACTORY}/actions/workflows`));
  expect(workflows.workflows.map((x: { name: string }) => x.name)).toEqual(['check', 'vulnerabilities']);
  const scan = await read(await as(`/repos/${FACTORY}/actions/workflows/vulnerabilities.yml`));
  expect((await read(await as(`/repos/${FACTORY}/actions/workflows/${scan.id}`))).path).toBe(
    '.github/workflows/vulnerabilities.yml',
  );

  const dispatch = (workflow: string, ref: string, token = w?.gh.tokenFor('mrogan') as string) =>
    w?.as(token)(`/repos/${FACTORY}/actions/workflows/${workflow}/dispatches`, {
      method: 'POST',
      body: { ref },
    }) as Promise<Response>;
  expect((await dispatch('vulnerabilities.yml', 'main')).status).toBe(204);
  expect(said).toEqual([
    expect.objectContaining({
      name: 'workflow_dispatch',
      repo: FACTORY,
      payload: expect.objectContaining({
        inputs: {},
        ref: 'refs/heads/main',
        workflow: '.github/workflows/vulnerabilities.yml',
        sender: expect.objectContaining({ login: 'mrogan' }),
      }),
    }),
  ]);

  const untriggered = await dispatch('check.yml', 'main');
  expect([untriggered.status, await message(untriggered)]).toEqual([
    422,
    "Workflow does not have 'workflow_dispatch' trigger",
  ]);
  const nowhere = await dispatch('vulnerabilities.yml', 'no-such-branch');
  expect([nowhere.status, await message(nowhere)]).toEqual([422, 'No ref found for: no-such-branch']);
  const reader = w.gh.jobToken(FACTORY, { actions: 'read' }, 1);
  expect((await dispatch('vulnerabilities.yml', 'main', reader)).status).toBe(403);
  expect(said).toHaveLength(1);
});

it('finds a workflow added to main after the repository was seeded', async () => {
  w = world();
  const repo = w.gh.repo(APP);
  const before = main(w, APP);
  const sha = w.gh.commitChanges(
    repo,
    before,
    [{ path: '.github/workflows/release.yaml', content: 'name: release\non: [push, workflow_dispatch]\njobs: {}\n' }],
    'ci: release',
    MARTIN,
  );
  repo.git.updateRef('refs/heads/main', sha, before);
  const as = w.as(w.gh.tokenFor('mrogan'));
  expect((await read(await as(`/repos/${APP}/actions/workflows/release.yaml`))).name).toBe('release');
  expect(
    (await as(`/repos/${APP}/actions/workflows/release.yaml/dispatches`, { method: 'POST', body: { ref: 'main' } }))
      .status,
  ).toBe(204);
  expect((await as(`/repos/${APP}/actions/workflows/nothing.yml`)).status).toBe(404);
});

it("keeps the repository's variables, which Martin writes and a job's token with actions reads", async () => {
  w = world();
  const martin = w.as(w.gh.tokenFor('mrogan'));
  const base = `/repos/${FACTORY}/actions/variables`;
  expect((await martin(base, { method: 'POST', body: { name: 'AUTONOMY', value: 'guarded' } })).status).toBe(201);
  expect((await martin(base, { method: 'POST', body: { name: 'AUTONOMY', value: 'x' } })).status).toBe(409);
  w.clock.advance(60_000);
  expect((await martin(`${base}/AUTONOMY`, { method: 'PATCH', body: { value: 'lights-out' } })).status).toBe(204);
  expect(w.gh.variables(FACTORY)).toEqual({ AUTONOMY: 'lights-out' });

  const job = w.as(w.gh.jobToken(FACTORY, { actions: 'read' }, 1));
  expect(await read(await job(`${base}?per_page=100`))).toEqual({
    total_count: 1,
    variables: [
      { name: 'AUTONOMY', value: 'lights-out', created_at: '2026-12-01T09:00:00Z', updated_at: '2026-12-01T09:01:00Z' },
    ],
  });
  expect((await read(await job(`${base}/AUTONOMY`))).value).toBe('lights-out');
  expect((await job(`${base}/AUTONOMY`, { method: 'DELETE' })).status).toBe(403);
  expect((await w.as(w.gh.jobToken(FACTORY, { contents: 'read' }, 1))(base)).status).toBe(403);
  expect((await w.fetch(`https://api.github.com${base}`)).status).toBe(404);

  expect((await martin(`${base}/AUTONOMY`, { method: 'DELETE' })).status).toBe(204);
  expect((await read(await martin(base))).total_count).toBe(0);
});

it("answers the settings script's environments, secrets' names and Actions permissions", async () => {
  w = world();
  const martin = w.as(w.gh.tokenFor('mrogan'));
  const base = `/repos/${FACTORY}`;
  expect(
    (await martin(`${base}/actions/secrets/REVIEW_KEY`, { method: 'PUT', body: { encrypted_value: 'k', key_id: '1' } }))
      .status,
  ).toBe(201);
  expect(w.gh.secrets(FACTORY)).toEqual({ REVIEW_KEY: 'k' });
  expect((await read(await martin(`${base}/actions/secrets`))).secrets).toEqual([
    expect.objectContaining({ name: 'REVIEW_KEY' }),
  ]);

  const put = await martin(`${base}/environments/drill`, {
    method: 'PUT',
    body: { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } },
  });
  expect(await read(put)).toMatchObject({
    name: 'drill',
    deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
  });
  const policies = `${base}/environments/drill/deployment-branch-policies`;
  expect((await read(await martin(policies))).branch_policies).toEqual([]);
  const added = await read(await martin(policies, { method: 'POST', body: { name: 'main', type: 'branch' } }));
  expect((await read(await martin(policies))).branch_policies).toEqual([
    expect.objectContaining({ id: added.id, name: 'main', type: 'branch' }),
  ]);
  expect((await martin(`${policies}/${added.id}`, { method: 'DELETE' })).status).toBe(204);
  w.gh.setSecret(FACTORY, 'DRILL_KEY', 'secret', 'drill');
  expect((await read(await martin(`${base}/environments/drill/secrets?per_page=100`))).secrets).toEqual([
    expect.objectContaining({ name: 'DRILL_KEY' }),
  ]);
  const environments = await read(await martin(`${base}/environments`));
  expect(environments.environments.map((e: { name: string }) => e.name)).toContain('drill');

  expect(await read(await martin(`${base}/actions/permissions`))).toEqual({
    enabled: true,
    allowed_actions: 'all',
    sha_pinning_required: true,
  });
  expect(
    (
      await martin(`${base}/actions/permissions/workflow`, {
        method: 'PUT',
        body: { default_workflow_permissions: 'write', can_approve_pull_request_reviews: true },
      })
    ).status,
  ).toBe(204);
  expect(await read(await martin(`${base}/actions/permissions/workflow`))).toEqual({
    default_workflow_permissions: 'write',
    can_approve_pull_request_reviews: true,
  });
  expect(await read(await martin(`${base}/actions/permissions/fork-pr-contributor-approval`))).toEqual({
    approval_policy: 'all_external_contributors',
  });
  const job = w.as(w.gh.jobToken(FACTORY, { actions: 'write' }, 1));
  expect((await job(`${base}/actions/permissions`)).status).toBe(403);
  expect((await job(`${base}/actions/secrets`)).status).toBe(403);
});

it('says each job as it starts and as it ends, with its run and workflow, to whoever listens', () => {
  w = world();
  const heard: unknown[] = [];
  const off = w.gh.onJob((job) => heard.push(job));
  const run = scanRun(w);
  w.gh.startRun(run.id);
  const job = w.gh.createJob(run.id, 'pins');
  w.gh.completeJob(job.id, 'success', [], '');
  off();
  w.gh.completeJob(w.gh.createJob(run.id, 'scan').id, 'success', [], '');
  const said = { repo: FACTORY, runId: run.id, workflow: '.github/workflows/vulnerabilities.yml', name: 'pins' };
  expect(heard).toEqual([
    { ...said, status: 'in_progress' },
    { ...said, status: 'completed', conclusion: 'success' },
  ]);
});

it('gives no answer for a repository it does not hold whose host gives none, and fails for a fault of what answers', async () => {
  w = world();
  const silent = new Error('api.github.com gives no answer');
  silent.name = NO_ANSWER;
  w.gh.setForeign(async () => {
    throw silent;
  });
  await expect(w.gh.handler()(new Request('https://api.github.com/repos/k3d-io/k3d/releases'))).rejects.toBe(silent);
  w.gh.setForeign(async () => {
    throw new Error('a fault in the world');
  });
  const failed = await w.gh.handler()(new Request('https://api.github.com/repos/k3d-io/k3d/releases'));
  expect(failed.status).toBe(500);
});

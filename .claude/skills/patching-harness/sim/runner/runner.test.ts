// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the workflows here are written with GitHub's `${{ }}`.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitHubEvent } from '../ports.ts';
import { FakeGitHub, FakeWorld, FixedClock, Repository } from './doubles.ts';
import { macTools, SHIMS } from './environment.ts';
import { WorkflowError } from './errors.ts';
import { type RunDetail, Runner, type RunnerOptions } from './runner.ts';

const ROOT = join(import.meta.dirname, '../../../../..');
const TOOLS = macTools(ROOT);
const NOW = Date.parse('2027-03-04T05:06:07Z');
const started: { runner: Runner; root: string }[] = [];

afterEach(async () => {
  for (const { runner, root } of started.splice(0)) {
    await runner.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

async function setup(options: Partial<RunnerOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'runner-test-'));
  const github = new FakeGitHub(root);
  const world = new FakeWorld(root);
  const clock = new FixedClock(NOW);
  const runner = new Runner({ github, world, clock, root, toolPaths: TOOLS, ...options });
  await runner.start();
  started.push({ runner, root });
  const repo = (name: string) => new Repository(github.gitDir(name));
  return { root, github, world, clock, runner, repo };
}

const push = (repo: string, after: string, before = '0'.repeat(40), ref = 'refs/heads/main'): GitHubEvent => ({
  name: 'push',
  repo,
  payload: {
    ref,
    before,
    after,
    repository: { full_name: repo, default_branch: 'main' },
    sender: { login: 'mrogan' },
  },
});

const detail = (runner: Runner, id: number | undefined) => runner.run(id ?? -1) as RunDetail;
const job = (run: RunDetail, name: string) => {
  const found = run.jobs.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no job ${name} in ${run.jobs.map((candidate) => candidate.name).join(', ')}`);
  return found;
};

describe('the runner', { timeout: 30_000 }, () => {
  it('runs a push’s workflow: env at every level, outputs, needs, the files a step writes, annotations and masks', async () => {
    const { github, runner, repo } = await setup();
    github.secretsByRepo.set('acme/app', { MY_SECRET: 's3cret-value' });
    const app = repo('acme/app');
    const workflow = `
name: one
on:
  push:
    branches: [main]
    paths: ['src/**']
env:
  TOP: top
jobs:
  first:
    runs-on: ubuntu-24.04
    outputs:
      said: \${{ steps.say.outputs.said }}
    env:
      MIDDLE: middle-\${{ github.event_name }}
    steps:
      - id: say
        env:
          STEP: step
        run: |
          echo "said=$TOP $MIDDLE $STEP" >> "$GITHUB_OUTPUT"
          echo "LATER=later" >> "$GITHUB_ENV"
          mkdir -p "$RUNNER_TEMP/bin"
          printf '#!/bin/sh\\necho from-the-path\\n' > "$RUNNER_TEMP/bin/mytool"
          chmod +x "$RUNNER_TEMP/bin/mytool"
          echo "$RUNNER_TEMP/bin" >> "$GITHUB_PATH"
          echo "::warning::careful now"
          echo "# Summary" >> "$GITHUB_STEP_SUMMARY"
      - name: Read what came before
        env:
          SECRET: \${{ secrets.MY_SECRET }}
        run: |
          test "$LATER" = later
          mytool
          echo "::add-mask::hidden-value"
          echo "this has hidden-value in it"
          echo "the secret is $SECRET"
          test "$GITHUB_EVENT_NAME" = push && test "$GITHUB_REPOSITORY" = acme/app && test -f "$GITHUB_EVENT_PATH"
          test "$GITHUB_JOB" = first && test -d "$GITHUB_WORKSPACE" && test -z "\${GITHUB_TOKEN:-}"
  second:
    needs: first
    if: needs.first.outputs.said != ''
    runs-on: ubuntu-24.04
    steps:
      - run: echo "got \${{ needs.first.outputs.said }}"
  never:
    needs: first
    if: needs.first.result == 'failure'
    runs-on: ubuntu-24.04
    steps:
      - run: exit 1
`;
    const first = app.commit({ '.github/workflows/one.yml': workflow, 'src/a.txt': 'a' });
    const [record] = await runner.handle(push('acme/app', first));
    const run = detail(runner, record?.id);
    expect(run.conclusion).toBe('success');
    const one = job(run, 'first');
    expect(one.outputs).toEqual({ said: 'top middle-push step' });
    expect(one.log).toContain('from-the-path');
    expect(one.log).toContain('this has *** in it');
    expect(one.log).toContain('the secret is ***');
    expect(one.log).not.toContain('s3cret-value');
    expect(one.summary).toBe('# Summary\n');
    expect(one.steps.map((step) => step.name)).toEqual([
      'Run echo "said=$TOP $MIDDLE $STEP" >> "$GITHUB_OUTPUT"',
      'Read what came before',
    ]);
    expect(job(run, 'second').log).toContain('got top middle-push step');
    expect(job(run, 'never').conclusion).toBe('skipped');
    expect(github.annotations).toContainEqual({ runId: run.id, level: 'warning', message: 'careful now' });
    expect(github.check('first')).toMatchObject({ sha: first, status: 'completed', conclusion: 'success' });
    expect(github.check('never')).toMatchObject({ conclusion: 'skipped' });
    expect(github.runs[0]).toMatchObject({ status: 'completed', conclusion: 'success', headSha: first });

    // A push that changes nothing the paths filter names starts nothing, and nor does a branch it does not name.
    const second = app.commit({ 'docs/b.txt': 'b' });
    expect(await runner.handle(push('acme/app', second, first))).toEqual([]);
    const third = app.commit({ 'src/c.txt': 'c' }, { branch: 'feature' });
    expect(await runner.handle(push('acme/app', third, second, 'refs/heads/feature'))).toEqual([]);
  });

  it('judges each step and job by its status as GitHub does', async () => {
    const { github, runner, repo } = await setup();
    const app = repo('acme/app');
    const sha = app.commit({
      '.github/workflows/two.yml': `
name: two
on: push
jobs:
  fails:
    runs-on: ubuntu-24.04
    steps:
      - run: echo first
      - id: forgiven
        continue-on-error: true
        run: exit 2
      - run: test "\${{ steps.forgiven.outcome }}" = failure && test "\${{ steps.forgiven.conclusion }}" = success
      - run: exit 3
      - run: echo never
      - if: failure()
        run: echo "on failure"
      - if: always()
        run: echo "always"
  skipped:
    needs: fails
    runs-on: ubuntu-24.04
    steps:
      - run: echo never
  despite:
    needs: [fails, skipped]
    if: \${{ !cancelled() }}
    runs-on: ubuntu-24.04
    steps:
      - run: echo "\${{ needs.fails.result }} \${{ needs.skipped.result }}"
`,
    });
    const [record] = await runner.handle(push('acme/app', sha));
    const run = detail(runner, record?.id);
    expect(run.conclusion).toBe('failure');
    const fails = job(run, 'fails');
    expect(fails.steps.map((step) => step.conclusion)).toEqual([
      'success',
      'success',
      'success',
      'failure',
      'skipped',
      'success',
      'success',
    ]);
    expect(fails.log).toContain('on failure');
    expect(job(run, 'skipped').conclusion).toBe('skipped');
    expect(job(run, 'despite').log).toContain('failure skipped');
    expect(github.annotations.map((annotation) => annotation.message)).toContain('Process completed with exit code 3.');
  });

  it('calls a reusable workflow at a pinned commit of another repository, with its inputs, secrets and permissions', async () => {
    const { github, runner, repo } = await setup();
    const lib = repo('acme/lib');
    const pinned = lib.commit({
      '.github/workflows/called.yml': `
on:
  workflow_call:
    inputs:
      skip:
        type: boolean
        default: false
      word:
        type: string
        required: true
    secrets:
      KEY:
        required: false
    outputs:
      echoed:
        value: \${{ jobs.inner.outputs.echoed }}
permissions: {}
jobs:
  inner:
    name: inner job
    if: \${{ !inputs.skip }}
    environment: keys
    permissions:
      contents: read
    outputs:
      echoed: \${{ steps.e.outputs.echoed }}
    runs-on: ubuntu-24.04
    steps:
      - id: e
        env:
          KEY: \${{ secrets.KEY }}
          OTHER: \${{ secrets.OTHER }}
          REPO: \${{ job.workflow_repository }}
          AT: \${{ job.workflow_sha }}
        run: echo "echoed=\${{ inputs.word }} $REPO $AT key=\${#KEY} other=\${#OTHER} \${{ github.repository }} \${{ github.workflow }}" >> "$GITHUB_OUTPUT"
  skipped:
    if: inputs.skip
    runs-on: ubuntu-24.04
    steps:
      - run: exit 1
`,
    });
    // A later commit of the library, which the pin does not see.
    lib.commit({ '.github/workflows/called.yml': 'on: push\njobs: {}\n' });
    github.secretsByRepo.set('acme/app', { OTHER: 'other', KEY: 'repo-key' });
    github.secretsByRepo.set('acme/app@keys', { KEY: 'environment-key' });
    const app = repo('acme/app');
    const sha = app.commit({
      '.github/workflows/caller.yml': `
name: caller
on: push
permissions: {}
jobs:
  call:
    name: the call
    permissions:
      contents: read
    uses: acme/lib/.github/workflows/called.yml@${pinned}
    with:
      word: hello
    secrets:
      KEY: \${{ secrets.KEY }}
  after:
    needs: call
    runs-on: ubuntu-24.04
    steps:
      - run: echo "out=\${{ needs.call.outputs.echoed }}"
`,
    });
    const [record] = await runner.handle(push('acme/app', sha));
    const run = detail(runner, record?.id);
    expect(run.conclusion).toBe('success');
    const inner = job(run, 'the call / inner job');
    expect(inner.outputs.echoed).toBe(`hello acme/lib ${pinned} key=15 other=0 acme/app caller`);
    expect(job(run, 'the call / skipped').conclusion).toBe('skipped');
    expect(job(run, 'after').log).toContain(`out=hello acme/lib ${pinned}`);
    expect(github.check('the call / inner job')).toMatchObject({ conclusion: 'success', sha });
    expect(github.tokens.find((token) => token.runId === run.id)?.permissions).toEqual({
      contents: 'read',
      metadata: 'read',
    });
  });

  it.each([
    [
      'a job of it asking for more than its caller gives',
      'permissions:\n      contents: read',
      'jobs:\n  inner:\n    permissions:\n      checks: write\n    runs-on: x\n    steps:\n      - run: echo',
      "The nested job 'inner' is requesting 'checks: write', but is only allowed 'checks: none'.",
    ],
    [
      'an input it does not declare',
      'with:\n      nope: 1',
      'jobs:\n  inner:\n    runs-on: x\n    steps:\n      - run: echo',
      'Invalid input, nope is not defined in the referenced workflow.',
    ],
    [
      'a secret it does not declare',
      'secrets:\n      NOPE: x',
      'jobs:\n  inner:\n    runs-on: x\n    steps:\n      - run: echo',
      'Invalid secret, NOPE is not defined in the referenced workflow.',
    ],
    ['a commit that is not there', 'PIN', '', `has no ${'f'.repeat(40)}`],
  ])(
    'fails a run that calls a workflow with %s as GitHub makes it, before any job',
    async (_, caller, called, message) => {
      const { github, runner, repo } = await setup();
      const pinned = repo('acme/lib').commit({
        '.github/workflows/called.yml': `on:\n  workflow_call:\n${called || 'jobs:\n  inner:\n    runs-on: x\n    steps:\n      - run: echo'}\n`,
      });
      const at = caller === 'PIN' ? 'f'.repeat(40) : pinned;
      const sha = repo('acme/app').commit({
        '.github/workflows/caller.yml': `name: caller\non: push\njobs:\n  first:\n    runs-on: x\n    steps:\n      - run: echo\n  call:\n    uses: acme/lib/.github/workflows/called.yml@${at}\n    ${caller === 'PIN' ? '' : caller}\n`,
      });
      const [record] = await runner.handle(push('acme/app', sha));
      const run = detail(runner, record?.id);
      expect(run.conclusion).toBe('failure');
      expect(run.jobs).toEqual([]);
      expect(github.annotations.map((annotation) => annotation.message).join('\n')).toContain(message);
    },
  );

  it('gives a run Dependabot starts a read-only token and no secrets', async () => {
    const { github, runner, repo } = await setup();
    github.secretsByRepo.set('acme/app', { MY_SECRET: 'never' });
    const sha = repo('acme/app').commit({
      '.github/workflows/d.yml':
        'name: d\non: push\npermissions:\n  contents: write\njobs:\n  j:\n    runs-on: x\n    steps:\n      - run: echo "secret=${{ secrets.MY_SECRET }}"\n',
    });
    const event = push('acme/app', sha);
    event.payload.sender = { login: 'dependabot[bot]' };
    const [record] = await runner.handle(event);
    expect(job(detail(runner, record?.id), 'j').log).toContain('secret=\n');
    expect(github.tokens.at(-1)?.permissions).toEqual({ contents: 'read', metadata: 'read' });
  });

  it('expands a matrix, and stubs the jobs outside the simulation with the orchestrator’s conclusion', async () => {
    const asked: string[] = [];
    const { github, runner, repo } = await setup({
      stubbed: [{ workflow: 'three.yml', jobs: ['outside'], reason: 'a test' }],
      stubs: (stub) => {
        asked.push(`${stub.name}:${stub.reason}`);
        return { conclusion: 'failure', outputs: { verdict: 'red' } };
      },
    });
    const sha = repo('acme/app').commit({
      '.github/workflows/three.yml': `
name: three
on: push
jobs:
  outside:
    name: outside job
    runs-on: ubuntu-24.04
    container: node:24
    steps:
      - run: exit 1
  grid:
    needs: outside
    if: always()
    strategy:
      matrix:
        os: [linux, mac]
        n: [1, 2]
        exclude:
          - os: mac
            n: 2
        include:
          - os: linux
            extra: yes
          - os: windows
            n: 9
    runs-on: ubuntu-24.04
    steps:
      - run: echo "\${{ matrix.os }}-\${{ matrix.n }}-\${{ matrix.extra }} \${{ strategy.job-index }}/\${{ strategy.job-total }} \${{ needs.outside.outputs.verdict }}"
  named:
    strategy:
      matrix:
        arch: [arm64]
    name: build \${{ matrix.arch }}
    runs-on: \${{ matrix.arch == 'arm64' && 'ubuntu-24.04-arm' || 'ubuntu-24.04' }}
    steps:
      - run: echo ok
`,
    });
    const [record] = await runner.handle(push('acme/app', sha));
    const run = detail(runner, record?.id);
    expect(asked).toEqual(['outside job:a test']);
    expect(job(run, 'outside job')).toMatchObject({ conclusion: 'failure', stubbed: 'a test' });
    expect(run.jobs.map((each) => each.name).filter((name) => name.startsWith('grid'))).toEqual(
      expect.arrayContaining(['grid (linux, 1, yes)', 'grid (linux, 2, yes)', 'grid (mac, 1)', 'grid (windows, 9)']),
    );
    expect(job(run, 'grid (linux, 2, yes)').log).toContain('linux-2-yes 1/4 red');
    expect(job(run, 'build arm64').conclusion).toBe('success');
    expect(github.check('outside job')?.conclusion).toBe('failure');
  });

  it('keeps one run and one waiting in a concurrency group, the newest replacing the one that waits', async () => {
    const { github, runner, repo } = await setup();
    const app = repo('acme/app');
    const workflow = (cancel: boolean) => `
name: grouped
on: push
concurrency:
  group: the-group-\${{ github.repository }}
  cancel-in-progress: ${cancel}
jobs:
  slow:
    runs-on: ubuntu-24.04
    steps:
      - run: sleep 1
`;
    const sha = app.commit({ '.github/workflows/grouped.yml': workflow(false) });
    const handled = [
      runner.handle(push('acme/app', sha)),
      runner.handle(push('acme/app', sha)),
      runner.handle(push('acme/app', sha)),
    ];
    const records = (await Promise.all(handled)).flat().sort((a, b) => a.id - b.id);
    expect(records.map((record) => detail(runner, record.id).conclusion)).toEqual(['success', 'cancelled', 'success']);
    expect(detail(runner, records[1]?.id).jobs).toEqual([]);

    const cancelling = app.commit({ '.github/workflows/grouped.yml': workflow(true) });
    const first = runner.handle(push('acme/app', cancelling));
    await new Promise((resolve) => setTimeout(resolve, 400));
    const second = runner.handle(push('acme/app', cancelling));
    const [a, b] = [...(await first), ...(await second)];
    expect(detail(runner, a?.id).conclusion).toBe('cancelled');
    expect(detail(runner, b?.id).conclusion).toBe('success');
    expect(github.runs.map((row) => row.status)).toEqual(Array(5).fill('completed'));
  });

  it('runs a pull request’s workflows on its merge commit, posts its checks on its head, and starts what waits on its run', async () => {
    const { github, runner, repo } = await setup();
    const app = repo('acme/app');
    const base = app.commit({
      '.github/workflows/pr.yml': `
name: pull request
on:
  pull_request:
    types: [opened, synchronize]
jobs:
  look:
    runs-on: ubuntu-24.04
    steps:
      - run: echo "$GITHUB_REF $GITHUB_SHA $GITHUB_HEAD_REF $GITHUB_BASE_REF \${{ github.event.pull_request.title }}"
`,
      '.github/workflows/after.yml': `
name: after
on:
  workflow_run:
    workflows: [pull request]
    types: [completed]
jobs:
  judge:
    if: github.event.workflow_run.conclusion == 'success'
    runs-on: ubuntu-24.04
    steps:
      - run: echo "judging after \${{ github.event.workflow.name }} at $GITHUB_REF"
`,
    });
    const head = app.commit({ 'src/x.txt': 'x' }, { branch: 'feature', from: base });
    const merge = app.merge(7, base, head);
    const event = (action: string, number: number): GitHubEvent => ({
      name: 'pull_request',
      repo: 'acme/app',
      payload: {
        action,
        number,
        pull_request: {
          number,
          title: 'feat: a change',
          user: { login: 'mrogan' },
          head: { sha: head, ref: 'feature', repo: { full_name: 'acme/app' } },
          base: { sha: base, ref: 'main' },
        },
        repository: { full_name: 'acme/app', default_branch: 'main' },
        sender: { login: 'mrogan' },
      },
    });
    const events: GitHubEvent[] = [];
    github.onEvent((happened) => events.push(happened));
    const [record] = await runner.handle(event('opened', 7));
    const run = detail(runner, record?.id);
    expect(job(run, 'look').log).toContain(`refs/pull/7/merge ${merge} feature main feat: a change`);
    expect(github.check('look')).toMatchObject({ sha: head, conclusion: 'success' });
    expect(await runner.handle(event('labeled', 7))).toEqual([]);
    // No merge commit, as for a conflict: nothing runs.
    expect(await runner.handle(event('opened', 8))).toEqual([]);

    const completed = events.find((happened) => happened.name === 'workflow_run');
    expect(completed).toBeDefined();
    const [after] = await runner.handle(completed as GitHubEvent);
    const judged = detail(runner, after?.id);
    expect(job(judged, 'judge').log).toContain('judging after pull request at refs/heads/main');
    expect(judged.headSha).toBe(base);
  });

  it('gives each step a process that reaches only the fakes, holds no token of the Mac’s and keeps the simulation’s time', async () => {
    const { world, runner, repo } = await setup();
    world.hosts.set(
      'registry.npmjs.org',
      async (request) => new Response(`npm answered ${new URL(request.url).pathname}`),
    );
    process.env.GH_TOKEN = 'a-token-of-the-macs';
    process.env.NPM_TOKEN = 'another';
    try {
      const sha = repo('acme/app').commit({
        '.github/workflows/fenced.yml': `
name: fenced
on: push
jobs:
  fenced:
    runs-on: ubuntu-24.04
    steps:
      - run: |
          echo "tokens: \${GH_TOKEN:-none} \${NPM_TOKEN:-none}"
          node -e '
            (async () => {
              console.log("npm:", await (await fetch("https://registry.npmjs.org/left-pad")).text());
              const refused = await fetch("https://example.com/");
              console.log("example:", refused.status, await refused.text());
              console.log("now:", new Date().toISOString().slice(0, 16));
            })();
          '
          echo "day: $(date -u +%Y-%m-%d)"
          curl --silent --max-time 5 https://example.com/ && echo "curl reached it" || echo "curl refused"
          git ls-remote https://example.com/x.git 2>&1 | head -1 || true
      - env:
          GH_TOKEN: \${{ github.token }}
        run: 'test -n "$GH_TOKEN" && echo "passed: yes"'
`,
      });
      const [record] = await runner.handle(push('acme/app', sha));
      const log = job(detail(runner, record?.id), 'fenced').log;
      expect(log).toContain('tokens: none none');
      expect(log).toContain('npm: npm answered /left-pad');
      expect(log).toContain('example: 599 simulation: no fake answers for example.com');
      expect(log).toContain('now: 2027-03-04T05:06');
      expect(log).toContain('day: 2027-03-04');
      expect(log).toContain('curl refused');
      expect(log).toMatch(/transport 'https' not allowed/);
      expect(log).toContain('passed: yes');
    } finally {
      delete process.env.GH_TOKEN;
      delete process.env.NPM_TOKEN;
    }
  });

  it('keeps the simulation’s time in a step when the simulation’s own process has its clock behind Date', async () => {
    const { runner, repo } = await setup();
    // As the orchestrator's `fakeDate` does: this process's Date reads the virtual clock.
    const now = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const sha = repo('acme/app').commit({
        '.github/workflows/time.yml': `
name: time
on: push
jobs:
  time:
    runs-on: ubuntu-24.04
    steps:
      - run: echo "at $(date -u +%Y-%m-%dT%H:%M)"
`,
      });
      const [record] = await runner.handle(push('acme/app', sha));
      expect(job(detail(runner, record?.id), 'time').log).toContain('at 2027-03-04T05:06');
    } finally {
      now.mockRestore();
    }
  });

  it('answers a step’s `gh api` from the fake GitHub, as gh calls it', async () => {
    const asked: string[] = [];
    const api = async (request: Request) => {
      const url = new URL(request.url);
      asked.push(`${request.method} ${url.pathname}${url.search} ${request.headers.get('authorization') ?? ''}`);
      if (url.pathname === '/graphql') {
        const { variables } = (await request.json()) as { variables: { n: number; owner: string } };
        return Response.json({ data: { n: variables.n + 1, owner: variables.owner } });
      }
      if (url.pathname.endsWith('/missing')) return Response.json({ message: 'Not Found' }, { status: 404 });
      return Response.json({ title: 'chore(pin): move postgres', user: { login: 'someone' } });
    };
    const { runner, repo } = await setup({ hosts: new Map([['api.github.com', api]]) });
    const sha = repo('acme/app').commit({
      '.github/workflows/gh.yml': `
name: gh
on: push
jobs:
  gh:
    runs-on: ubuntu-24.04
    steps:
      - env:
          GH_TOKEN: \${{ github.token }}
        run: |
          echo "title: $(gh api repos/acme/app/pulls/1 --jq .title)"
          echo "graphql: $(gh api graphql -f owner=acme -F n=3 -f query='query { x }' --jq '"\\(.data.n) \\(.data.owner)"')"
          gh api repos/acme/app/missing > /dev/null 2> err.txt || echo "failed: $(cat err.txt)"
          [ "$(gh auth token)" = "$GH_TOKEN" ] && echo "auth token: the one it sends"
`,
    });
    const [record] = await runner.handle(push('acme/app', sha));
    const log = job(detail(runner, record?.id), 'gh').log;
    expect(log).toContain('title: chore(pin): move postgres');
    expect(log).toContain('graphql: 4 acme');
    expect(log).toContain('failed: gh: Not Found (HTTP 404)');
    expect(log).toContain('auth token: the one it sends');
    expect(asked[0]).toMatch(/^GET \/repos\/acme\/app\/pulls\/1 token \S+/);
    expect(asked[1]).toMatch(/^POST \/graphql /);
  });

  it('downloads a run’s artifact for `gh run download`, through its storage’s redirect', async () => {
    const made = mkdtempSync(join(tmpdir(), 'runner-zip-'));
    writeFileSync(join(made, 'moves.json'), '{"moves":[]}\n');
    execFileSync('zip', ['-q', join(made, 'moves.zip'), 'moves.json'], { cwd: made });
    const zip = readFileSync(join(made, 'moves.zip'));
    const api = async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (path === '/repos/acme/app/actions/runs/7/artifacts')
        return Response.json({
          total_count: 1,
          artifacts: [
            { name: 'moves', archive_download_url: 'https://api.github.com/repos/acme/app/actions/artifacts/9/zip' },
          ],
        });
      if (path === '/repos/acme/app/actions/artifacts/9/zip')
        return new Response(null, { status: 302, headers: { location: 'https://blob.example/9.zip?sig=x' } });
      return Response.json({ message: 'Not Found' }, { status: 404 });
    };
    const blob = async () => new Response(zip, { headers: { 'content-type': 'application/zip' } });
    const { runner, repo } = await setup({
      hosts: new Map([
        ['api.github.com', api],
        ['blob.example', blob],
      ]),
    });
    const sha = repo('acme/app').commit({
      '.github/workflows/download.yml': `
name: download
on: push
jobs:
  download:
    runs-on: ubuntu-24.04
    steps:
      - env:
          GH_TOKEN: \${{ github.token }}
        run: |
          gh run download 7 -R acme/app -n moves -D got
          echo "moves: $(cat got/moves.json)"
          gh run download 7 -R acme/app -n state -D other 2> err.txt || echo "none: $(cat err.txt)"
`,
    });
    const [record] = await runner.handle(push('acme/app', sha));
    const log = job(detail(runner, record?.id), 'download').log;
    expect(log).toContain('moves: {"moves":[]}');
    expect(log).toContain('none: gh: no artifact matches');
  });

  it('fences a process the simulation starts outside any job as it fences a step', async () => {
    const { runner, world, repo } = await setup();
    repo('acme/app');
    process.env.GH_TOKEN = 'a-token-of-the-macs';
    try {
      const env = runner.toolEnvironment('forge', 'acme/app', { GH_TOKEN: 'martins-in-the-fake' }, ['/scenario/bin']);
      const path = env.PATH?.split(':') ?? [];
      expect(path.slice(0, 3)).toEqual([world.shimDir(), SHIMS, '/scenario/bin']);
      expect(env.GH_TOKEN).toBe('martins-in-the-fake');
      expect(env.NODE_OPTIONS).toContain('preload.ts');
      expect(env.SIM_GATEWAY).toBe(runner.gateway.url);
      expect(env.HTTPS_PROXY).toBe(runner.proxy.url);
      expect(env.GIT_ALLOW_PROTOCOL).toBe('file');
      expect(env.HOME).toMatch(/\/tools\/forge\/home$/);
    } finally {
      delete process.env.GH_TOKEN;
    }
  });

  it('runs a cancelled job’s always() steps to their end', async () => {
    const { runner, repo } = await setup();
    const sha = repo('acme/app').commit({
      '.github/workflows/c.yml': `name: c
on: push
concurrency:
  group: one
  cancel-in-progress: true
jobs:
  j:
    runs-on: x
    steps:
      - run: if [ "$GITHUB_RUN_NUMBER" = 1 ]; then sleep 20; fi
      - if: always()
        run: sleep 0.5 && echo "tidied after \${{ job.status }}"
      - run: echo never
`,
    });
    const first = runner.handle(push('acme/app', sha));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const second = runner.handle(push('acme/app', sha));
    const [a] = await first;
    const [b] = await second;
    const cancelled = job(detail(runner, a?.id), 'j');
    expect(cancelled.conclusion).toBe('cancelled');
    expect(cancelled.steps.map((step) => step.conclusion)).toEqual(['cancelled', 'success', 'skipped']);
    expect(detail(runner, b?.id).conclusion).toBe('success');
    expect(cancelled.log).toContain('tidied after');
  });

  it('stops a step at its timeout and fails it', async () => {
    const { runner, repo, github } = await setup();
    const sha = repo('acme/app').commit({
      '.github/workflows/slow.yml': `
name: slow
on: push
jobs:
  slow:
    runs-on: ubuntu-24.04
    steps:
      - timeout-minutes: 0.01
        run: sleep 30
`,
    });
    const before = Date.now();
    const [record] = await runner.handle(push('acme/app', sha));
    expect(Date.now() - before).toBeLessThan(10_000);
    expect(job(detail(runner, record?.id), 'slow').conclusion).toBe('failure');
    expect(github.annotations.map((annotation) => annotation.message)).toContain(
      "The action 'Run sleep 30' has timed out after 0.01 minutes.",
    );
  });

  it.each([
    ['an unknown function', 'steps:\n      - run: echo ${{ nothing() }}', /unknown\.yml:8: .*nothing/],
    [
      'an action it does not do',
      'steps:\n      - uses: some/action@v1',
      /unknown\.yml:8: the action `some\/action@v1` is not one the runner does/,
    ],
    ['a shell it does not have', 'steps:\n      - shell: pwsh\n        run: echo', /unknown\.yml:8: the shell `pwsh`/],
    [
      'a container',
      'container: node:24\n    steps:\n      - run: echo',
      /unknown\.yml:7: job `j`'s `container` is not done by the runner/,
    ],
    ['an unknown key', 'stepz: []', /unknown\.yml:7: job `j` has `stepz`/],
  ])('fails loudly on %s, naming the file and the line', async (_, body, message) => {
    const { runner, repo } = await setup();
    const sha = repo('acme/app').commit({
      '.github/workflows/unknown.yml': `name: unknown\non: push\njobs:\n  j:\n    runs-on: ubuntu-24.04\n\n    ${body}\n`,
    });
    const handled = runner.handle(push('acme/app', sha));
    await expect(handled).rejects.toThrow(WorkflowError);
    await expect(handled).rejects.toThrow(message);
  });
});

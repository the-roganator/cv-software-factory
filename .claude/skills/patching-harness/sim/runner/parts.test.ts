// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the workflows here are written with GitHub's `${{ }}`.
import { describe, expect, it } from 'vitest';
import { skipsWorkflows } from '../ports.ts';
import { CommandReader, mask, readPairs, readPath } from './commands.ts';
import { Concurrency } from './concurrency.ts';
import { WorkflowError } from './errors.ts';
import { matches, pathsPass } from './filters.ts';
import type { Bare } from './git.ts';
import { combinationName, expand } from './matrix.ts';
import type { Occasion } from './triggers.ts';
import { occasion, starts } from './triggers.ts';
import { narrowed, readWorkflow, scopes } from './workflow.ts';

describe('filter patterns', () => {
  it.each([
    [['main'], 'main', true],
    [['main'], 'mainly', false],
    [['releases/*'], 'releases/1', true],
    [['releases/*'], 'releases/1/2', false],
    [['releases/**'], 'releases/1/2', true],
    [['apps/factory/src/vulnerabilities/**'], 'apps/factory/src/vulnerabilities/kinds/wait.ts', true],
    [['**/Dockerfile'], 'Dockerfile', true],
    [['**/Dockerfile'], 'deploy/images/trivy/Dockerfile', true],
    [['*.ts'], 'a/b.ts', false],
    [['**.ts'], 'a/b.ts', true],
    [['v[12].*'], 'v2.0', true],
    [['ab?c'], 'ac', true],
    [['ab+c'], 'abbbc', true],
    [['docs/**', '!docs/secret/**'], 'docs/secret/x', false],
    [['docs/**', '!docs/secret/**', 'docs/secret/ok'], 'docs/secret/ok', true],
  ])('%j matches %s: %s', (patterns, name, expected) => {
    expect(matches(patterns, name)).toBe(expected);
  });

  it('lets a change through a paths filter when any file passes', () => {
    expect(pathsPass(['README.md', 'mise.toml'], ['mise.toml'], undefined)).toBe(true);
    expect(pathsPass(['README.md'], ['mise.toml'], undefined)).toBe(false);
    expect(pathsPass(['docs/a.md'], undefined, ['docs/**'])).toBe(false);
    expect(pathsPass(['docs/a.md', 'b.ts'], undefined, ['docs/**'])).toBe(true);
    expect(pathsPass(undefined, ['x'], undefined)).toBe(true);
  });
});

describe('the triggers', () => {
  const workflow = readWorkflow(
    '.github/workflows/w.yml',
    `
on:
  push:
    branches: [main]
    paths: ['src/**']
  pull_request:
    types: [opened, unlabeled]
    branches: [main]
  merge_group:
  workflow_run:
    workflows: [pull request]
    types: [completed]
  schedule:
    - cron: '17 4 * * *'
  workflow_dispatch:
jobs:
  j:
    runs-on: ubuntu-24.04
    steps:
      - run: echo
`,
  );
  const at = (name: Occasion['event']['name'], payload: Record<string, unknown>, extra: Partial<Occasion> = {}) =>
    starts(workflow, {
      event: { name, repo: 'o/r', payload },
      action: typeof payload.action === 'string' ? payload.action : undefined,
      defaultBranch: 'main',
      ref: 'refs/heads/main',
      sha: 'a',
      headSha: 'a',
      headBranch: 'main',
      headRef: '',
      baseRef: 'main',
      actor: 'x',
      changed: ['src/a.ts'],
      ...extra,
    }) !== undefined;

  it('starts on what its filters let through, and on nothing else', () => {
    expect(at('push', {})).toBe(true);
    expect(at('push', {}, { changed: ['docs/a.md'] })).toBe(false);
    expect(at('push', {}, { ref: 'refs/heads/other' })).toBe(false);
    expect(at('push', {}, { ref: 'refs/tags/v1' })).toBe(false);
    expect(at('pull_request', { action: 'opened' })).toBe(true);
    expect(at('pull_request', { action: 'synchronize' })).toBe(false);
    expect(at('pull_request', { action: 'opened' }, { baseRef: 'feature' })).toBe(false);
    expect(at('merge_group', { action: 'checks_requested' })).toBe(true);
    expect(at('workflow_run', { action: 'completed', workflow_run: { name: 'pull request' } })).toBe(true);
    expect(at('workflow_run', { action: 'completed', workflow_run: { name: 'check' } })).toBe(false);
    expect(at('workflow_run', { action: 'requested', workflow_run: { name: 'pull request' } })).toBe(false);
    expect(at('schedule', { schedule: '17 4 * * *' })).toBe(true);
    expect(at('schedule', { schedule: '41 4 * * *' })).toBe(false);
    expect(at('workflow_dispatch', { workflow: '.github/workflows/w.yml' })).toBe(true);
    expect(at('workflow_dispatch', { workflow: '.github/workflows/other.yml' })).toBe(false);
    expect(at('pull_request_review', { action: 'submitted' })).toBe(false);
  });
});

describe('a push that asks to skip workflows', () => {
  const bare = (message: string) =>
    ({
      defaultBranch: async () => 'main',
      message: async () => message,
      changed: async () => ['src/a.ts'],
    }) as unknown as Bare;
  const push = (message: string, payload: Record<string, unknown> = {}) =>
    occasion(
      {
        name: 'push',
        repo: 'o/r',
        payload: { ref: 'refs/heads/main', before: 'b'.repeat(40), after: 'a'.repeat(40), ...payload },
      },
      bare(message),
    );

  it("reads GitHub's five words, in any case, and no other", () => {
    for (const words of ['[skip ci]', '[ci skip]', '[no ci]', '[skip actions]', '[actions skip]', '[Skip CI]'])
      expect(skipsWorkflows(`chore: a ${words}`)).toBe(true);
    expect(skipsWorkflows('chore: skip ci')).toBe(false);
    expect(skipsWorkflows('chore: [skip-ci]')).toBe(false);
  });

  it('starts nothing for a head commit that says so, by the payload or, without one, by the commit', async () => {
    expect(await push('chore(scratch): put back what abc1234 moved [skip ci]')).toMatchObject({
      nothing: expect.stringMatching(/asks to skip workflows/),
    });
    expect(await push('fix: a', { head_commit: { message: 'fix: a [ci skip]' } })).toMatchObject({
      nothing: expect.any(String),
    });
    expect(await push('fix: a')).toMatchObject({ sha: 'a'.repeat(40), changed: ['src/a.ts'] });
  });
});

describe('reading a workflow', () => {
  it('keeps each value’s line', () => {
    const workflow = readWorkflow(
      '.github/workflows/w.yml',
      'name: w\non: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - id: s\n        run: echo\n',
    );
    expect(workflow.jobs[0]?.steps[0]?.run?.where).toEqual({ file: '.github/workflows/w.yml', line: 8 });
  });

  it.each([
    ['an unknown key', 'name: w\non: push\njobz: {}\n', /w\.yml:3: the workflow has `jobz`/],
    ['an unknown event', 'on: pushed\njobs: {}\n', /w\.yml:1: `on` names `pushed`/],
    [
      'a need that is no job',
      'on: push\njobs:\n  a:\n    needs: b\n    runs-on: x\n    steps: [{run: x}]\n',
      /needs `b`/,
    ],
    [
      'a cycle',
      'on: push\njobs:\n  a:\n    needs: b\n    runs-on: x\n    steps: [{run: x}]\n  b:\n    needs: a\n    runs-on: x\n    steps: [{run: x}]\n',
      /cycle/,
    ],
    [
      'a step with run and uses',
      'on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: x\n        uses: y\n',
      /both `run` and `uses`/,
    ],
    ['an unknown permission', 'on: push\npermissions:\n  everything: write\njobs: {}\n', /w\.yml:3: .*`everything`/],
    ['YAML GitHub cannot read', 'on: push\njobs: [\n', /w\.yml:\d+: not YAML/],
  ])('refuses %s, naming the line', (_, text, message) => {
    expect(() => readWorkflow('.github/workflows/w.yml', text)).toThrow(WorkflowError);
    expect(() => readWorkflow('.github/workflows/w.yml', text)).toThrow(message);
  });

  it('gives a token no more than its caller gave', () => {
    expect(scopes(undefined)).toEqual({ contents: 'read', packages: 'read', metadata: 'read' });
    expect(scopes({})).toEqual({ metadata: 'read' });
    expect(scopes('read-all').contents).toBe('read');
    expect(
      narrowed({ contents: 'read', metadata: 'read' }, { contents: 'write', checks: 'write', metadata: 'read' }),
    ).toEqual({ contents: 'read', checks: 'none', metadata: 'read' });
  });
});

describe('a matrix', () => {
  it('expands as GitHub does', () => {
    expect(
      expand({
        a: [1, 2],
        b: ['x', 'y'],
        exclude: [{ a: 2, b: 'y' }],
        include: [
          { a: 1, c: 'extra' },
          { a: 3, b: 'z' },
          { b: 'x', d: 'also' },
        ],
      }),
    ).toEqual([
      { a: 1, b: 'x', c: 'extra', d: 'also' },
      { a: 1, b: 'y', c: 'extra' },
      { a: 2, b: 'x', d: 'also' },
      { a: 3, b: 'z' },
    ]);
    expect(expand({ include: [{ image: 'console' }, { image: 'factory' }] })).toEqual([
      { image: 'console' },
      { image: 'factory' },
    ]);
    expect(combinationName('test', { a: 1, b: 'x' })).toBe('test (1, x)');
  });
});

describe('what a step says', () => {
  it('turns workflow commands into annotations, masks and log lines', () => {
    const reader = new CommandReader();
    expect(reader.read('::error file=a.ts,line=3::it broke%0Atwice')).toMatchObject({
      kind: 'annotation',
      annotation: { level: 'failure', message: 'it broke\ntwice', properties: { file: 'a.ts', line: '3' } },
    });
    expect(reader.read('::notice::fine')).toMatchObject({ kind: 'annotation', annotation: { level: 'notice' } });
    expect(reader.read('::add-mask::s3cret')).toEqual({ kind: 'mask', value: 's3cret' });
    expect(reader.read('::group::A group')).toEqual({ kind: 'log', line: '##[group]A group' });
    expect(reader.read('::set-output name=a::b')).toMatchObject({ kind: 'refused' });
    expect(reader.read('::stop-commands::pause')).toMatchObject({ kind: 'log' });
    expect(reader.read('::error::not now')).toEqual({ kind: 'log', line: '::error::not now' });
    expect(reader.read('::pause::')).toMatchObject({ kind: 'log' });
    expect(reader.read('::error::now')).toMatchObject({ kind: 'annotation' });
    expect(mask('a s3cret here', ['s3cret'])).toBe('a *** here');
  });

  it('reads the files a step writes', () => {
    expect(readPairs('a=1\nb<<EOF\nline one\nline two\nEOF\nc=x=y\n')).toEqual(
      new Map([
        ['a', '1'],
        ['b', 'line one\nline two'],
        ['c', 'x=y'],
      ]),
    );
    expect(() => readPairs('b<<EOF\nnever closed\n')).toThrow(/never closed/);
    expect(readPath('/a\n/b\n')).toEqual(['/a', '/b']);
  });
});

describe('a concurrency group', () => {
  it('runs one, keeps one waiting, and cancels the one a newer one replaces', async () => {
    const groups = new Concurrency();
    const cancelled: string[] = [];
    const first = await groups.acquire('g', false, () => cancelled.push('first'), 1);
    const second = groups.acquire('g', false, () => cancelled.push('second'), 2);
    const third = groups.acquire('g', false, () => cancelled.push('third'), 3);
    expect(await second).toBeUndefined();
    expect(cancelled).toEqual(['second']);
    first?.();
    const released = await third;
    expect(released).toBeTypeOf('function');
    const fourth = groups.acquire('g', true, () => cancelled.push('fourth'), 4);
    expect(cancelled).toEqual(['second', 'third']);
    released?.();
    expect(await fourth).toBeTypeOf('function');
  });

  it('cancels a run that asks for a group it already holds, as GitHub cancels a deadlock', async () => {
    const groups = new Concurrency();
    const said: string[] = [];
    expect(await groups.acquire('repo\nshared', false, () => said.push('caller'), 7)).toBeTypeOf('function');
    expect(await groups.acquire('repo\nshared', false, (why) => said.push(why), 7)).toBeUndefined();
    expect(said).toEqual(["Canceling since a deadlock for concurrency group 'shared' was detected"]);
  });
});

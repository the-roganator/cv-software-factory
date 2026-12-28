import { generateKeyPairSync, verify } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { processed, realApi } from '../../../../../../apps/factory/src/vulnerabilities/alerts.ts';
import { LIMITS, sarif as scanned } from '../../../../../../apps/factory/src/vulnerabilities/sarif.ts';
import { FACTORY, world } from '../../github/fixture.ts';
import type { ArtifactFile, RunnerGitHub } from '../../ports.ts';
import type { ActionContext, NativeAction } from '../action.ts';
import { git, gitEnvironment } from '../git.ts';
import { ACTIONS, actionName } from './index.ts';

const root = mkdtempSync(join(tmpdir(), 'sim-actions-'));
const gitRoot = join(root, 'git');
const commits: Record<string, string> = {};
afterAll(() => rmSync(root, { recursive: true, force: true }));

const AUTHOR = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];

/** A bare repository `owner/name` with the commits given, each a set of files added on top of the one before. */
async function repository(name: string, history: Record<string, string>[], refs: Record<string, number> = {}) {
  const bare = join(gitRoot, `${name}.git`);
  mkdirSync(dirname(bare), { recursive: true });
  await git(['init', '--quiet', '--bare', '--initial-branch=main', bare]);
  const work = mkdtempSync(join(root, 'work-'));
  await git(['init', '--quiet', '--initial-branch=main', work]);
  const made: string[] = [];
  for (const files of history) {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), content);
    }
    await git(['add', '-A'], { cwd: work });
    await git([...AUTHOR, 'commit', '--quiet', '-m', `commit ${made.length + 1}`], { cwd: work });
    made.push((await git(['rev-parse', 'HEAD'], { cwd: work })).trim());
  }
  await git(['push', '--quiet', bare, 'HEAD:refs/heads/main'], { cwd: work, env: gitEnvironment() });
  for (const [ref, index] of Object.entries(refs)) {
    await git(['push', '--quiet', bare, `${made[index]}:${ref}`], { cwd: work, env: gitEnvironment() });
  }
  return made;
}

/** The simulated GitHub, as far as the actions use it. */
class GitHubDouble implements RunnerGitHub {
  artifacts = new Map<string, ArtifactFile[]>();
  sarifs: { repo: string; upload: { commitSha: string; ref: string; sarif: unknown; category?: string } }[] = [];
  gitDir = (repo: string) => join(gitRoot, `${repo}.git`);
  onEvent = () => () => {};
  jobToken = () => 'job-token';
  createRun = () => ({ id: 1, runNumber: 1, attempt: 1 });
  startRun = () => {};
  createJob = () => ({ id: 1 });
  completeJob = () => {};
  completeRun = () => {};
  annotate = () => {};
  uploadArtifact = (runId: number, name: string, files: ArtifactFile[]) => {
    this.artifacts.set(`owner/app#${runId}/${name}`, files);
  };
  artifact = (repo: string, runId: number, name: string) => this.artifacts.get(`${repo}#${runId}/${name}`);
  uploadSarif = (repo: string, upload: { commitSha: string; ref: string; sarif: unknown; category?: string }) => {
    return `upload-${this.sarifs.push({ repo, upload })}`;
  };
  setCheck = () => {};
  secrets = () => ({});
  variables = () => ({});
}

interface Seen {
  paths: string[];
  logs: string[];
  warnings: string[];
  masks: string[];
}

const github = new GitHubDouble();
const state = join(root, 'state');
let jobs = 0;

/** A job's context: folders of its own, the run's GitHub and state, and the inputs given. */
function job(inputs: Record<string, string>, over: Partial<ActionContext> = {}): ActionContext & Seen {
  const folder = join(root, 'jobs', String(++jobs));
  const seen: Seen = { paths: [], logs: [], warnings: [], masks: [] };
  for (const name of ['workspace', 'temp', 'home']) mkdirSync(join(folder, name), { recursive: true });
  return {
    repo: 'owner/app',
    defaultBranch: 'main',
    runId: 10,
    github,
    clock: { now: () => Date.UTC(2026, 11, 19, 4, 17) + jobs * 1000 },
    sha: commits.c3 as string,
    ref: 'refs/heads/main',
    baseRef: '',
    workspace: join(folder, 'workspace'),
    temp: join(folder, 'temp'),
    home: join(folder, 'home'),
    state,
    token: 'job-token',
    inputs,
    path: '',
    addPaths: (dirs) => seen.paths.push(...dirs),
    gitRoot,
    fetch: () => Promise.reject(new Error('no fetch in this test')),
    log: (line) => seen.logs.push(line),
    warn: (message) => seen.warnings.push(message),
    mask: (value) => seen.masks.push(value),
    ...seen,
    ...over,
  };
}

const run = (name: string, context: ActionContext) => (ACTIONS[name] as NativeAction).run(context);
const inGit = async (cwd: string, ...args: string[]) => (await git(args, { cwd })).trim();

beforeAll(async () => {
  const [c1, c2, c3, merge] = await repository(
    'owner/app',
    [{ 'a.txt': 'a' }, { 'b.txt': 'b' }, { 'dir/c.txt': 'c', 'mise.toml': '' }, { 'pr.txt': 'pr' }],
    { 'refs/pull/1/merge': 3, 'refs/tags/v1': 0 },
  );
  // main is the third commit; the fourth is the pull request's merge commit alone.
  await git(['--git-dir', join(gitRoot, 'owner/app.git'), 'update-ref', 'refs/heads/main', c3 as string]);
  Object.assign(commits, { c1, c2, c3, merge });
  const [b1] = await repository('owner/factory', [{ 'mise.toml': 'm', 'x/1.txt': '1', 'y/2.txt': '2' }]);
  commits.b1 = b1 as string;
});

describe('actionName', () => {
  it('drops the ref an action is pinned at, and keeps its path', () => {
    expect(actionName('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1')).toBe('actions/checkout');
    expect(actionName('actions/cache/restore@v6')).toBe('actions/cache/restore');
    expect(actionName('github/codeql-action/upload-sarif@abc')).toBe('github/codeql-action/upload-sarif');
  });
});

describe('actions/checkout', () => {
  it("checks out the run's repository at its commit, on the branch its ref names", async () => {
    const context = job({}, { sha: commits.c2 as string });
    const out = await run('actions/checkout', context);
    expect(out.commit).toBe(commits.c2);
    expect(out.ref).toBe('refs/heads/main');
    expect(await inGit(context.workspace, 'branch', '--show-current')).toBe('main');
    expect(existsSync(join(context.workspace, 'b.txt'))).toBe(true);
    expect(existsSync(join(context.workspace, 'dir/c.txt'))).toBe(false);
    expect(await inGit(context.workspace, 'remote', 'get-url', 'origin')).toBe('https://github.com/owner/app');
  });

  it("checks out a pull request's merge commit detached, as refs/remotes/pull/<n>/merge", async () => {
    const context = job({}, { sha: commits.merge as string, ref: 'refs/pull/1/merge' });
    await run('actions/checkout', context);
    expect(await inGit(context.workspace, 'rev-parse', 'HEAD')).toBe(commits.merge);
    expect(await inGit(context.workspace, 'rev-parse', 'refs/remotes/pull/1/merge')).toBe(commits.merge);
    expect(await inGit(context.workspace, 'branch', '--show-current')).toBe('');
    expect(readFileSync(join(context.workspace, 'pr.txt'), 'utf8')).toBe('pr');
  });

  it('checks out only the sparse paths of another repository at a commit, in a path', async () => {
    const context = job({
      repository: 'owner/factory',
      ref: commits.b1 as string,
      path: 'factory',
      'sparse-checkout': 'mise.toml\nx/\n',
      'sparse-checkout-cone-mode': 'false',
    });
    const out = await run('actions/checkout', context);
    expect(out.commit).toBe(commits.b1);
    expect(existsSync(join(context.workspace, 'factory/mise.toml'))).toBe(true);
    expect(existsSync(join(context.workspace, 'factory/x/1.txt'))).toBe(true);
    expect(existsSync(join(context.workspace, 'factory/y/2.txt'))).toBe(false);
  });

  it("checks out another repository's default branch, or a branch or tag it names", async () => {
    const other = job({ repository: 'owner/factory' });
    expect((await run('actions/checkout', other)).commit).toBe(commits.b1);
    const tagged = job({ ref: 'v1' });
    expect((await run('actions/checkout', tagged)).commit).toBe(commits.c1);
    const branch = job({ ref: 'main' }, { sha: commits.c1 as string });
    expect((await run('actions/checkout', branch)).commit).toBe(commits.c3);
  });

  it('fetches as deep as fetch-depth asks, and everything with its tags at 0', async () => {
    const count = async (depth: string) => {
      const context = job({ 'fetch-depth': depth });
      await run('actions/checkout', context);
      return { commits: await inGit(context.workspace, 'rev-list', '--count', 'HEAD'), context };
    };
    expect((await count('1')).commits).toBe('1');
    expect((await count('2')).commits).toBe('2');
    const all = await count('0');
    expect(all.commits).toBe('3');
    expect(await inGit(all.context.workspace, 'tag', '--list')).toBe('v1');
  });

  it("keeps the job's token in git's configuration unless told not to", async () => {
    const kept = job({});
    await run('actions/checkout', kept);
    const header = await inGit(kept.workspace, 'config', '--local', 'http.https://github.com/.extraheader');
    expect(header).toBe(`AUTHORIZATION: basic ${Buffer.from('x-access-token:job-token').toString('base64')}`);
    expect(kept.masks).toContain(Buffer.from('x-access-token:job-token').toString('base64'));
    const dropped = job({ 'persist-credentials': 'false' });
    await run('actions/checkout', dropped);
    await expect(
      inGit(dropped.workspace, 'config', '--local', 'http.https://github.com/.extraheader'),
    ).rejects.toThrow();
  });

  it('empties a workspace that holds files already', async () => {
    const context = job({});
    writeFileSync(join(context.workspace, 'stale.txt'), 'x');
    await run('actions/checkout', context);
    expect(existsSync(join(context.workspace, 'stale.txt'))).toBe(false);
  });

  it('fails for a repository that does not exist, a path outside the workspace, and submodules', async () => {
    await expect(run('actions/checkout', job({ repository: 'owner/none' }))).rejects.toThrow(
      'Repository not found: owner/none',
    );
    await expect(run('actions/checkout', job({ path: '../elsewhere' }))).rejects.toThrow('is not under');
    await expect(run('actions/checkout', job({ submodules: 'true' }))).rejects.toThrow('submodules');
    await expect(run('actions/checkout', job({ ref: 'no-such-branch' }))).rejects.toThrow('could not be found');
  });
});

describe('jdx/mise-action', () => {
  const bin = join(root, 'bin');
  beforeAll(() => {
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'node'), '#!/bin/sh\n');
    chmodSync(join(bin, 'node'), 0o755);
    writeFileSync(join(bin, 'pnpm'), 'not executable');
  });

  it("finds each tool asked for on the job's PATH and installs nothing", async () => {
    const context = job({ install_args: 'node', version: '2026.12.0' }, { path: `/nowhere:${bin}` });
    expect(await run('jdx/mise-action', context)).toEqual({ 'cache-hit': 'false' });
    expect(context.logs.join('\n')).toContain(join(bin, 'node'));
  });

  it("puts the tools its checkout pins before the job's own", async () => {
    const data = join(root, 'mise-data');
    const held = join(data, 'installs', 'pnpm', '12.30.1');
    mkdirSync(held, { recursive: true });
    writeFileSync(join(held, 'pnpm'), '#!/bin/sh\n', { mode: 0o755 });
    const context = job({ install_args: 'node pnpm', working_directory: 'factory' }, { path: bin });
    mkdirSync(join(context.workspace, 'factory'));
    writeFileSync(join(context.workspace, 'factory', 'mise.toml'), '[tools]\npnpm = "12.30.1"\n');
    const was = process.env.MISE_DATA_DIR;
    process.env.MISE_DATA_DIR = data;
    try {
      await run('jdx/mise-action', context);
    } finally {
      if (was === undefined) delete process.env.MISE_DATA_DIR;
      else process.env.MISE_DATA_DIR = was;
    }
    expect(context.paths).toEqual([held]);
    expect(context.logs.join('\n')).toContain(join(held, 'pnpm'));
  });

  it("fails naming a tool the Mac's mise does not put on PATH", async () => {
    const context = job({ install_args: 'node pnpm@12 cosign' }, { path: bin });
    await expect(run('jdx/mise-action', context)).rejects.toThrow("the Mac's mise has no pnpm, cosign on PATH");
  });
});

describe('actions/cache', () => {
  const fill = (context: ActionContext, content: string) => {
    mkdirSync(join(context.temp, 'trivy/fanal'), { recursive: true });
    writeFileSync(join(context.temp, 'trivy/fanal/layer'), content);
  };

  it("restores by the exact key into another job's own folders, and by a restore-keys prefix", async () => {
    const saving = job({ key: 'layers-abc-2026-12-19', path: '' });
    saving.inputs.path = `${saving.temp}/trivy/fanal`;
    fill(saving, 'analysed');
    await run('actions/cache/save', saving);
    expect(saving.logs).toContain('Cache saved with key: layers-abc-2026-12-19');

    const exact = job({ key: 'layers-abc-2026-12-19', path: '' });
    exact.inputs.path = `${exact.temp}/trivy/fanal`;
    expect(await run('actions/cache/restore', exact)).toEqual({
      'cache-hit': 'true',
      'cache-primary-key': 'layers-abc-2026-12-19',
      'cache-matched-key': 'layers-abc-2026-12-19',
    });
    expect(readFileSync(join(exact.temp, 'trivy/fanal/layer'), 'utf8')).toBe('analysed');

    const prefixed = job({ key: 'layers-abc-2026-12-20', 'restore-keys': 'layers-abc-2026-12-\n', path: '' });
    prefixed.inputs.path = `${prefixed.temp}/trivy/fanal`;
    expect(await run('actions/cache/restore', prefixed)).toMatchObject({
      'cache-hit': 'false',
      'cache-matched-key': 'layers-abc-2026-12-19',
    });
    expect(existsSync(join(prefixed.temp, 'trivy/fanal/layer'))).toBe(true);

    const otherPaths = job({ key: 'layers-abc-2026-12-19', path: '' });
    otherPaths.inputs.path = `${otherPaths.temp}/elsewhere`;
    expect((await run('actions/cache/restore', otherPaths))['cache-hit']).toBe('false');
  });

  it("lets a pull request read main's entries, and never main a pull request's", async () => {
    const pull = { ref: 'refs/pull/7/merge', baseRef: 'main' };
    const onMain = job({ key: 'lookups-main', path: 'lookups.json' });
    writeFileSync(join(onMain.workspace, 'lookups.json'), '{}');
    await run('actions/cache/save', onMain);
    const fromPull = job({ key: 'lookups-main', path: 'lookups.json' }, pull);
    expect((await run('actions/cache/restore', fromPull))['cache-hit']).toBe('true');

    const savedByPull = job({ key: 'lookups-pull', path: 'lookups.json' }, pull);
    writeFileSync(join(savedByPull.workspace, 'lookups.json'), '{}');
    await run('actions/cache/save', savedByPull);
    const fromMain = job({ key: 'lookups-pull', path: 'lookups.json' });
    expect((await run('actions/cache/restore', fromMain))['cache-hit']).toBe('false');
    const samePull = job({ key: 'lookups-pull', path: 'lookups.json' }, pull);
    expect((await run('actions/cache/restore', samePull))['cache-hit']).toBe('true');
  });

  it('warns and saves nothing for a key already saved, or a path that does not exist', async () => {
    const first = job({ key: 'twice', path: 'file' });
    writeFileSync(join(first.workspace, 'file'), 'one');
    await run('actions/cache/save', first);
    const second = job({ key: 'twice', path: 'file' });
    writeFileSync(join(second.workspace, 'file'), 'two');
    await run('actions/cache/save', second);
    expect(second.warnings).toEqual([
      'Unable to reserve cache with key twice, another job may be creating this cache.',
    ]);
    const missing = job({ key: 'missing', path: 'not-there' });
    await run('actions/cache/save', missing);
    expect(missing.warnings[0]).toMatch(/^Path Validation Error/);
  });

  it('fails on a pattern for a path, and on a miss when told to', async () => {
    await expect(run('actions/cache/restore', job({ key: 'k', path: '**/*.json' }))).rejects.toThrow('not a pattern');
    await expect(
      run('actions/cache/restore', job({ key: 'never', path: 'x', 'fail-on-cache-miss': 'true' })),
    ).rejects.toThrow('fail-on-cache-miss');
  });
});

describe('actions/upload-artifact and download-artifact', () => {
  it('holds one file as the artifact’s file of that name', async () => {
    const context = job({ name: 'moves', path: '', 'if-no-files-found': 'error' }, { runId: 21 });
    mkdirSync(join(context.temp, 'scan'));
    writeFileSync(join(context.temp, 'scan/moves.json'), '[]');
    context.inputs.path = `${context.temp}/scan/moves.json`;
    const out = await run('actions/upload-artifact', context);
    expect(out['artifact-digest']).toMatch(/^[0-9a-f]{64}$/);
    const files = github.artifact('owner/app', 21, 'moves') as ArtifactFile[];
    expect(files.map((file) => file.path)).toEqual(['moves.json']);
    expect(new TextDecoder().decode(files[0]?.bytes)).toBe('[]');
  });

  it('holds a folder by paths under it, hidden files left out unless asked for', async () => {
    const context = job({ name: 'folder', path: 'out' }, { runId: 22 });
    mkdirSync(join(context.workspace, 'out/sub/.cache'), { recursive: true });
    writeFileSync(join(context.workspace, 'out/a.txt'), 'a');
    writeFileSync(join(context.workspace, 'out/sub/b.txt'), 'b');
    writeFileSync(join(context.workspace, 'out/.env'), 'secret');
    writeFileSync(join(context.workspace, 'out/sub/.cache/c'), 'c');
    await run('actions/upload-artifact', context);
    expect(github.artifact('owner/app', 22, 'folder')?.map((file) => file.path)).toEqual(['a.txt', 'sub/b.txt']);
    const hidden = job({ name: 'hidden', path: 'out', 'include-hidden-files': 'true' }, { runId: 22 });
    hidden.inputs.path = join(context.workspace, 'out');
    await run('actions/upload-artifact', hidden);
    expect(github.artifact('owner/app', 22, 'hidden')).toHaveLength(4);
    const globbed = job({ name: 'globbed', path: '' }, { runId: 22 });
    globbed.inputs.path = `${context.workspace}/out/**/*.txt\n!${context.workspace}/out/sub`;
    await run('actions/upload-artifact', globbed);
    expect(github.artifact('owner/app', 22, 'globbed')?.map((file) => file.path)).toEqual(['a.txt']);
  });

  it('fails with no files when told to, warns by default, and refuses a name the run already has', async () => {
    await expect(
      run('actions/upload-artifact', job({ name: 'none', path: 'absent', 'if-no-files-found': 'error' })),
    ).rejects.toThrow('No files were found');
    const warned = job({ name: 'none', path: 'absent' });
    expect(await run('actions/upload-artifact', warned)).toEqual({});
    expect(warned.warnings[0]).toMatch(/^No files were found/);
    const again = job({ name: 'moves', path: 'f' }, { runId: 21 });
    writeFileSync(join(again.workspace, 'f'), 'x');
    await expect(run('actions/upload-artifact', again)).rejects.toThrow('already exists on the workflow run');
    again.inputs.overwrite = 'true';
    await run('actions/upload-artifact', again);
    expect(github.artifact('owner/app', 21, 'moves')?.map((file) => file.path)).toEqual(['f']);
  });

  it("writes an artifact of this run or another's into a folder, and fails for one that is not there", async () => {
    github.uploadArtifact(30, 'state', [{ path: 'state.sealed', bytes: new TextEncoder().encode('sealed') }]);
    const context = job({ name: 'state', path: '' }, { runId: 30 });
    context.inputs.path = `${context.temp}/state`;
    expect(await run('actions/download-artifact', context)).toEqual({ 'download-path': `${context.temp}/state` });
    expect(readFileSync(join(context.temp, 'state/state.sealed'), 'utf8')).toBe('sealed');
    const other = job({ name: 'state', 'run-id': '30', 'github-token': 't', repository: 'owner/app' }, { runId: 31 });
    await run('actions/download-artifact', other);
    expect(readFileSync(join(other.workspace, 'state.sealed'), 'utf8')).toBe('sealed');
    await expect(run('actions/download-artifact', job({ name: 'nothing' }, { runId: 30 }))).rejects.toThrow(
      'Artifact not found for name: nothing',
    );
    await expect(run('actions/download-artifact', job({}))).rejects.toThrow('by its name alone');
  });
});

describe('github/codeql-action/upload-sarif', () => {
  const sarif = (id: string) => JSON.stringify({ version: '2.1.0', runs: [{ automationDetails: { id } }] });

  it("sends a file for the run's commit and ref, or those it names", async () => {
    const context = job({ sarif_file: 'results.sarif' });
    writeFileSync(join(context.workspace, 'results.sarif'), sarif('vulnerabilities/01'));
    const out = await run('github/codeql-action/upload-sarif', context);
    expect(out).toEqual({ 'sarif-id': `upload-${github.sarifs.length}` });
    expect(github.sarifs.at(-1)).toEqual({
      repo: 'owner/app',
      upload: { commitSha: commits.c3, ref: 'refs/heads/main', sarif: JSON.parse(sarif('vulnerabilities/01')) },
    });
    const named = job({ sarif_file: 'results.sarif', sha: 'abc', ref: 'refs/heads/other', category: 'c' });
    writeFileSync(join(named.workspace, 'results.sarif'), sarif('x'));
    await run('github/codeql-action/upload-sarif', named);
    expect(github.sarifs.at(-1)?.upload).toMatchObject({ commitSha: 'abc', ref: 'refs/heads/other', category: 'c' });
  });

  it("combines a folder's files' runs into one upload", async () => {
    const context = job({ sarif_file: 'out' });
    mkdirSync(join(context.workspace, 'out'));
    writeFileSync(join(context.workspace, 'out/1.sarif'), sarif('one'));
    writeFileSync(join(context.workspace, 'out/2.sarif'), sarif('two'));
    writeFileSync(join(context.workspace, 'out/notes.txt'), 'x');
    await run('github/codeql-action/upload-sarif', context);
    expect((github.sarifs.at(-1)?.upload.sarif as { runs: unknown[] } | undefined)?.runs).toEqual([
      { automationDetails: { id: 'one' } },
      { automationDetails: { id: 'two' } },
    ]);
    await expect(run('github/codeql-action/upload-sarif', job({ sarif_file: 'none.sarif' }))).rejects.toThrow(
      'Path does not exist',
    );
  });

  it("gives the id by which the scan's own check reads what code scanning kept of that upload alone", async () => {
    const w = world();
    const real = globalThis.fetch;
    globalThis.fetch = (url, init) => w.fetch(String(url), init);
    try {
      const upload = async (runs: number) => {
        const context = job({ sarif_file: 'results.sarif' }, { github: w.gh, repo: FACTORY });
        const file = scanned([], '0.58.0', { ...LIMITS, runs });
        writeFileSync(join(context.workspace, 'results.sarif'), JSON.stringify(file));
        return (await run('github/codeql-action/upload-sarif', context))['sarif-id'] as string;
      };
      const api = realApi(w.gh.jobToken(FACTORY, { 'security-events': 'write' }, 1), 'https://api.github.com');
      const kept = async (id: string) => processed(api, FACTORY, id, async () => {});
      const whole = await upload(LIMITS.runs);
      await kept(whole);
      // The same commit's next upload lacks the last category: the whole one before it does not count for it.
      const part = await upload(LIMITS.runs - 1);
      await expect(kept(part)).rejects.toThrow(/in vulnerabilities\/20$/);
      await kept(whole);
    } finally {
      globalThis.fetch = real;
      w.close();
    }
  });
});

describe('actions/create-github-app-token', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  it("makes an installation token with the App's signed JWT, through the fakes", async () => {
    const asked: { method: string; url: string; body: unknown }[] = [];
    const now = Date.UTC(2026, 11, 19, 5, 0);
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const [header, payload, signature] = String(new Headers(init?.headers).get('authorization'))
        .replace('Bearer ', '')
        .split('.') as [string, string, string];
      const signed = verify(
        'sha256',
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature, 'base64url'),
      );
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
      if (!signed || claims.iss !== 'Iv23client' || claims.iat !== now / 1000 - 60 || claims.exp !== now / 1000 + 540) {
        return new Response('Bad credentials', { status: 401 });
      }
      asked.push({ method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.endsWith('/repos/owner/app/installation')) {
        return Response.json({ id: 99, app_slug: 'review-app' });
      }
      if (url.endsWith('/app/installations/99/access_tokens')) return Response.json({ token: 'ghs_made' });
      return new Response('Not Found', { status: 404 });
    };
    const context = job(
      { 'client-id': 'Iv23client', 'private-key': privateKey, 'permission-checks': 'write' },
      { fetch, clock: { now: () => now } },
    );
    expect(await run('actions/create-github-app-token', context)).toEqual({
      token: 'ghs_made',
      'installation-id': '99',
      'app-slug': 'review-app',
    });
    expect(asked).toEqual([
      { method: 'GET', url: 'https://api.github.com/repos/owner/app/installation', body: undefined },
      {
        method: 'POST',
        url: 'https://api.github.com/app/installations/99/access_tokens',
        body: { repositories: ['app'], permissions: { checks: 'write' } },
      },
    ]);
    expect(context.masks).toContain('ghs_made');
  });

  it('fails with no key, and with an answer that is not a success', async () => {
    await expect(run('actions/create-github-app-token', job({ 'client-id': 'Iv23client' }))).rejects.toThrow(
      'private-key',
    );
    const refused = job(
      { 'app-id': '1', 'private-key': privateKey },
      { fetch: async () => new Response('Not Found', { status: 404 }) },
    );
    await expect(run('actions/create-github-app-token', refused)).rejects.toThrow('404 Not Found');
  });

  it('declares every permission as an input of its own', () => {
    expect(ACTIONS['actions/create-github-app-token']?.inputs).toContain('permission-pull-requests');
  });
});

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Acts } from './acts.ts';

const REPO = 'the-roganator/cv-software-factory-scratch';
const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', ...headers } });

/** A double of the fake GitHub's API: a few answers by path, and every request kept. */
function api(answer: (url: URL, init: RequestInit) => Response | undefined) {
  const asked: { method: string; url: string; auth: string; body?: unknown }[] = [];
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    asked.push({
      method: init.method ?? 'GET',
      url: `${url.pathname}${url.search}`,
      auth: headers.get('authorization') ?? '',
      ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
    });
    return answer(url, init) ?? new Response('not found', { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, asked };
}

describe('the acts on main', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const git = (dir: string, ...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    }).trim();

  /** A bare repository with one commit on main, and a GitHub double that pushes to it and keeps the rulesets' state. */
  function world() {
    const root = mkdtempSync(join(tmpdir(), 'sim-acts-'));
    dirs.push(root);
    const bare = join(root, 'repo.git');
    const work = join(root, 'work');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    execFileSync('git', ['init', '-q', '-b', 'main', work]);
    writeFileSync(join(work, 'values.yaml'), 'image: ghcr.io/x/syft:v1.54.0\n');
    git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A');
    git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base');
    git(work, 'push', '-q', bare, 'main');
    const enforcement: string[] = [];
    const pushed: string[] = [];
    const { fetch } = api((url, init) => {
      if (url.pathname.endsWith('/rulesets') && (init.method ?? 'GET') === 'GET')
        return json([
          { id: 1, target: 'branch' },
          { id: 2, target: 'tag' },
        ]);
      if (/\/rulesets\/\d+$/.test(url.pathname) && init.method === 'PUT') {
        enforcement.push(`${url.pathname.split('/').at(-1)} ${JSON.parse(String(init.body)).enforcement}`);
        return json({});
      }
      return undefined;
    });
    const acts = new Acts({
      fetch,
      token: (login) => `${login}-token`,
      gitDir: () => bare,
      push: async (login, _repo, clone, refspec) => {
        pushed.push(`${login} ${refspec} with rulesets ${enforcement.at(-1)}`);
        git(clone, 'push', '-q', bare, refspec);
      },
    });
    return { acts, bare, enforcement, pushed, work };
  }

  it('moves an image on main as Martin, with the branch rulesets off for the push alone', async () => {
    const { acts, bare, enforcement, pushed } = world();
    const digest = `sha256:${'a'.repeat(64)}`;
    const head = await acts.moveOnMain(REPO, 'values.yaml', 'ghcr.io/x/syft', 'v1.54.0', `v1.57.1@${digest}`);
    expect(git(bare, 'show', 'main:values.yaml')).toBe(`image: ghcr.io/x/syft:v1.57.1@${digest}`);
    expect(git(bare, 'rev-parse', 'main')).toBe(head);
    expect(git(bare, 'log', '-1', '--format=%s%n%an', 'main')).toBe(
      'chore(scratch): move ghcr.io/x/syft to v1.57.1\nMartin Rogan',
    );
    expect(enforcement).toEqual(['1 disabled', '1 active']);
    expect(pushed).toEqual(['martin HEAD:refs/heads/main with rulesets 1 disabled']);
    await expect(acts.moveOnMain(REPO, 'values.yaml', 'ghcr.io/x/syft', 'v1', 'v2')).rejects.toThrow(
      /tag and a digest/,
    );
  });

  it('puts back what a merge moved, and puts the rulesets back on when the push fails', async () => {
    const { acts, bare, enforcement, work } = world();
    writeFileSync(join(work, 'values.yaml'), 'image: ghcr.io/x/syft:v1.57.1\n');
    git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'the move');
    git(work, 'push', '-q', bare, 'main');
    const merge = git(work, 'rev-parse', 'HEAD');
    await acts.revertOnMain(REPO, merge);
    expect(readFileSync(join(work, 'values.yaml'), 'utf8')).toContain('v1.57.1');
    expect(git(bare, 'show', 'main:values.yaml')).toBe('image: ghcr.io/x/syft:v1.54.0');
    expect(git(bare, 'log', '-1', '--format=%s%n%b', 'main')).toContain(`This reverts commit ${merge}.`);

    expect(enforcement).toEqual(['1 disabled', '1 active']);

    const toggled: string[] = [];
    const failing = new Acts({
      fetch: api((url, init) => {
        if (init.method === 'PUT') toggled.push(JSON.parse(String(init.body)).enforcement);
        return url.pathname.endsWith('/rulesets') ? json([{ id: 1, target: 'branch' }]) : json({});
      }).fetch,
      token: () => 't',
      gitDir: () => bare,
      push: async () => {
        throw new Error('refused');
      },
    });
    await expect(failing.commitOnMain(REPO, 'x', (clone) => writeFileSync(join(clone, 'new'), 'x'))).rejects.toThrow(
      /refused/,
    );
    expect(toggled).toEqual(['disabled', 'active']);
  });

  it('refuses an act on main that changes nothing', async () => {
    const { acts } = world();
    await expect(acts.commitOnMain(REPO, 'nothing', () => {})).rejects.toThrow(/nothing on .* main to change/);
  });

  it('needs the store for Martin’s controls', async () => {
    const { acts } = world();
    await expect(acts.setLevel('guarded')).rejects.toThrow(/needs the store/);
  });

  it('sets a repository variable as Martin, made where it is not set and changed where it is', async () => {
    const variables = new Map<string, string>([['SCRATCH_RED_ALWAYS', 'old']]);
    const { fetch, asked } = api((url, init) => {
      const method = init.method ?? 'GET';
      if (method === 'GET' && url.pathname.endsWith('/actions/variables'))
        return json({
          total_count: variables.size,
          variables: [...variables].map(([name, value]) => ({ name, value })),
        });
      const body = init.body ? JSON.parse(String(init.body)) : {};
      if (method === 'POST') variables.set(body.name, body.value);
      if (method === 'PATCH') variables.set(body.name, body.value);
      if (method === 'DELETE') variables.delete(url.pathname.split('/').at(-1) ?? '');
      return new Response(null, { status: method === 'POST' ? 201 : 204 });
    });
    const acts = new Acts({ fetch, token: (login) => `${login}-token`, gitDir: () => '', push: async () => {} });
    await acts.setVariable(REPO, 'SCRATCH_RED_UNTIL_CHECKS_RUN', '^chore\\(pin\\): move prometheus to');
    await acts.setVariable(REPO, 'SCRATCH_RED_ALWAYS', 'new');
    await acts.deleteVariable(REPO, 'SCRATCH_RED_ALWAYS');
    expect(Object.fromEntries(variables)).toEqual({
      SCRATCH_RED_UNTIL_CHECKS_RUN: '^chore\\(pin\\): move prometheus to',
    });
    expect(asked.filter((a) => a.method !== 'GET').map((a) => `${a.method} ${a.url} ${a.auth}`)).toEqual([
      `POST /repos/${REPO}/actions/variables Bearer martin-token`,
      `PATCH /repos/${REPO}/actions/variables/SCRATCH_RED_ALWAYS Bearer martin-token`,
      `DELETE /repos/${REPO}/actions/variables/SCRATCH_RED_ALWAYS Bearer martin-token`,
    ]);
  });
});

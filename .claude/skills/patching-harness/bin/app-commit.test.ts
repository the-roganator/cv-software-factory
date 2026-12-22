import { describe, expect, it } from 'vitest';
import { type Api, appCommit } from './app-commit.ts';

const REPO = 'the-roganator/cv-worlds-worst-website-scratch';
const PIN = {
  repo: REPO,
  branch: 'deploy/local',
  parent: 'p'.repeat(40),
  message: 'chore(deploy): run ppppppp on the local cluster',
  files: [{ path: 'deploy/overlays/local/image/kustomization.yaml', mode: '100644', content: 'digest: sha256:b\n' }],
  tree: 't'.repeat(40),
};

/** GitHub, as the App calls it: every call kept, each answered from `answers` by its method and path's end. */
function github(answers: Record<string, unknown> = {}) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const all: Record<string, unknown> = {
    'GET commits': { tree: { sha: 'base-tree' } },
    'POST trees': { sha: PIN.tree },
    'POST commits': { sha: 'c'.repeat(40), verification: { verified: true, reason: 'valid' } },
    'GET matching-refs': [{ ref: 'refs/heads/deploy/local' }],
    ...answers,
  };
  const api = (async (method: string, path: string, body?: unknown) => {
    calls.push({ method, path, ...(body === undefined ? {} : { body }) });
    const key = Object.keys(all).find((k) => k.split(' ')[0] === method && path.includes(`/git/${k.split(' ')[1]}`));
    return key ? all[key] : undefined;
  }) as Api;
  return { api, calls };
}

describe('a commit made as the App makes its own', () => {
  it('is made through the API on the parent’s tree, with no author named, and the branch moved to it', async () => {
    const { api, calls } = github();
    expect(await appCommit(api, PIN)).toBe('c'.repeat(40));
    expect(calls).toEqual([
      { method: 'GET', path: `/repos/${REPO}/git/commits/${PIN.parent}` },
      {
        method: 'POST',
        path: `/repos/${REPO}/git/trees`,
        body: { base_tree: 'base-tree', tree: [{ ...PIN.files[0], type: 'blob' }] },
      },
      // Whoever the token is, is its author: an author or a committer named here would leave it unsigned.
      {
        method: 'POST',
        path: `/repos/${REPO}/git/commits`,
        body: { message: PIN.message, tree: PIN.tree, parents: [PIN.parent] },
      },
      { method: 'GET', path: `/repos/${REPO}/git/matching-refs/heads/deploy/local` },
      {
        method: 'PATCH',
        path: `/repos/${REPO}/git/refs/heads/deploy/local`,
        body: { sha: 'c'.repeat(40), force: true },
      },
    ]);
  });

  it('makes the branch where there is none, and not for another that begins with its name', async () => {
    const { api, calls } = github({ 'GET matching-refs': [{ ref: 'refs/heads/deploy/local-2' }] });
    await appCommit(api, PIN);
    expect(calls.at(-1)).toEqual({
      method: 'POST',
      path: `/repos/${REPO}/git/refs`,
      body: { ref: 'refs/heads/deploy/local', sha: 'c'.repeat(40) },
    });
  });

  it('makes no commit of a tree that is not the clone’s', async () => {
    const { api, calls } = github({ 'POST trees': { sha: 'another' } });
    await expect(appCommit(api, PIN)).rejects.toThrow(/the tree GitHub made of deploy\/overlays\S+ is another, not t+/);
    expect(calls.map((call) => call.path.split('/git/')[1])).toEqual([`commits/${PIN.parent}`, 'trees']);
  });

  it('moves no branch to a commit GitHub did not sign', async () => {
    const unsigned = { sha: 'c'.repeat(40), verification: { verified: false, reason: 'unsigned' } };
    const { api, calls } = github({ 'POST commits': unsigned });
    await expect(appCommit(api, PIN)).rejects.toThrow(/GitHub did not sign c+: unsigned/);
    expect(calls.some((call) => call.path.includes('/git/refs') || call.path.includes('matching-refs'))).toBe(false);
  });
});

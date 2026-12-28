/**
 * What the fake GitHub reads of its bare repositories without running git, held to git's own answers: a ref's commit,
 * every ref under a prefix, a listing's commits read in one batch, and what is kept of commits named by sha. Each is
 * asked of a repository with loose and packed branches, a lightweight and an annotated tag, and a pull request's ref.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { GitRepo, git } from './git.ts';

let root: string;
let repo: GitRepo;
const shas: string[] = [];

/** git as the fake runs it, its output's text. */
const run = (...args: string[]) =>
  git(['--git-dir', repo.dir, ...args])
    .toString('utf-8')
    .trim();

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'sim-git-'));
  repo = new GitRepo(join(root, 'repo.git'), { now: () => Date.parse('2026-12-01T09:00:00Z') });
  git(['init', '--quiet', '--bare', '--initial-branch=main', repo.dir]);
  let parent: string | undefined;
  for (let i = 0; i < 5; i++) {
    const tree = repo.treeWith(parent && repo.commit(parent)?.tree, [{ path: `file-${i}`, content: `${i}\n` }]);
    const sha = repo.commitTree(tree, parent ? [parent] : [], `commit ${i}\n`, {
      name: 'Martin',
      email: 'm@example.com',
    });
    shas.push(sha);
    parent = sha;
  }
  const [a, b, c, d, e] = shas as [string, string, string, string, string];
  run('update-ref', 'refs/heads/main', e);
  run('update-ref', 'refs/heads/factory/pin/postgres', d);
  run('update-ref', 'refs/heads/old', a);
  run('update-ref', 'refs/tags/v1', b);
  run('pack-refs', '--all');
  // Loose over packed: a branch moved after packing, and one made after.
  run('update-ref', 'refs/heads/old', c);
  run('update-ref', 'refs/pull/7/head', d);
  execFileSync('git', ['--git-dir', repo.dir, 'tag', '-a', '-m', 'annotated', 'v2', c], {
    env: { PATH: process.env.PATH ?? '', HOME: root, GIT_COMMITTER_NAME: 'M', GIT_COMMITTER_EMAIL: 'm@example.com' },
  });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

/** `git for-each-ref <prefix>`, as the fake ran it before it read the files. */
function forEachRef(prefix: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of run('for-each-ref', '--format=%(objectname) %(refname)', prefix).split('\n')) {
    const [sha, name] = line.split(' ');
    if (sha && name) out.set(name, sha);
  }
  return out;
}

/** `git rev-parse --verify <ref>^{commit}`, as the fake ran it. */
function revParse(ref: string): string | undefined {
  try {
    return run('rev-parse', '--verify', '--quiet', `${ref}^{commit}`) || undefined;
  } catch {
    return undefined;
  }
}

it('lists the refs under a prefix, or one ref, as for-each-ref lists them, in its order', () => {
  for (const prefix of ['refs/', 'refs/heads/', 'refs/heads/factory', 'refs/tags/', 'refs/heads/main', 'refs/nothing/'])
    expect([...repo.refs(prefix)], prefix).toEqual([...forEachRef(prefix)]);
});

it('reads a ref’s commit as rev-parse reads it, a tag peeled, a ref that is not there none', () => {
  const asked = [
    'refs/heads/main',
    'refs/heads/old',
    'refs/heads/factory/pin/postgres',
    'refs/pull/7/head',
    'refs/tags/v1',
    'refs/tags/v2',
    'refs/heads/nothing',
    'main',
    'v2',
    ...shas,
    'f'.repeat(40),
  ];
  for (const ref of asked) expect(repo.resolve(ref), ref).toBe(revParse(ref));
});

it('reads an annotated tag’s commit as that commit, never by the tag’s own sha', () => {
  const tag = run('rev-parse', 'refs/tags/v2');
  expect(tag).not.toBe(shas[2]);
  expect(repo.commit(tag)).toEqual(repo.commit(shas[2] as string));
  expect(repo.commit(tag)?.sha).toBe(shas[2]);
  expect(repo.commit('f'.repeat(40))).toBeUndefined();
});

it('reads a listing’s commits, and keeps what it works out of commits named by sha alone', () => {
  const [a, , , , e] = shas as [string, string, string, string, string];
  expect(repo.log(e)).toEqual(run('rev-list', '--max-count=1000', e).split('\n'));
  expect(repo.between(a, e)).toEqual(run('rev-list', '--reverse', `${a}..${e}`).split('\n'));
  for (const sha of shas) expect(repo.commit(sha)?.message).toBe(`commit ${shas.indexOf(sha)}\n`);
  expect(repo.mergeBase(a, e)).toBe(a);
  expect(repo.isAncestor(e, a)).toBe(false);
  expect(repo.isAncestor(a, e)).toBe(true);
  // What is kept cannot be changed by whoever asked for it.
  expect(() => (repo.between(a, e) as string[]).push('x')).toThrow();
  // Asked by a ref's name, worked out again: the branch moves.
  expect(repo.log('refs/heads/old')[0]).toBe(shas[2]);
  run('update-ref', 'refs/heads/old', e);
  expect(repo.log('refs/heads/old')[0]).toBe(e);
});

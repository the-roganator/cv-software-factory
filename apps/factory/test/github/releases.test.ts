/**
 * The release watch with the real client and the real live actions, over a repository kept in memory: its commits, tags,
 * files, branches, pull requests and releases, as GitHub's API gives them.
 */
import { describe, expect, it } from 'vitest';
import { LiveActions } from '../../src/github/actions.ts';
import { released, versionOf } from '../../src/github/release-notes.ts';
import { releaseWatch, STILL_MS } from '../../src/github/releases.ts';
import { client, quiet, REPO, type Route, type Sent } from './fake.ts';

const MINUTE = 60_000;
const NOT_FOUND = { status: 404, body: { message: 'Not Found' } };
type Files = Record<string, string>;
interface Pull {
  number: number;
  state: string;
  title: string;
  body: string;
  merged_at: string | null;
  merge_commit_sha: string | null;
}

class Repository {
  readonly commits: { sha: string; message: string; files: Files }[] = [];
  readonly tags = new Map<string, string>();
  readonly branches = new Map<string, string>();
  readonly pulls: Pull[] = [];
  readonly releases: { tag_name: string; target_commitish: string; body: string }[] = [];
  readonly sent: Sent[] = [];
  /** Commits the App made on a branch, by their id. */
  readonly made = new Map<string, Files>();
  now = Date.parse('2026-12-01T09:00:00Z');
  failing: string | undefined;
  #ids = 0;

  constructor(version = '0.0.0') {
    this.push('chore: begin', { 'package.json': `{\n  "name": "a",\n  "version": "${version}"\n}\n` });
  }

  #id() {
    this.#ids += 1;
    return this.#ids.toString(16).padStart(40, '0');
  }

  get head() {
    return this.commits.at(-1) as (typeof this.commits)[number];
  }

  push(message: string, files: Files = {}) {
    this.commits.push({ sha: this.#id(), message, files: { ...this.commits.at(-1)?.files, ...files } });
    return this.head.sha;
  }

  /** Squash-merges the open release pull request, as the queue does. */
  merge() {
    const pull = this.pulls.find((p) => p.state === 'open') as Pull;
    const files = this.made.get(this.branches.get('factory/release') as string);
    pull.merge_commit_sha = this.push(`${pull.title} (#${pull.number})\n\n${pull.body}`, files);
    pull.merged_at = new Date(this.now).toISOString();
    pull.state = 'closed';
  }

  #filesAt(ref: string) {
    return this.commits.find((c) => c.sha === ref)?.files ?? {};
  }

  routes(): Route[] {
    const last = (path: string) => decodeURIComponent(path.split('/').at(-1) ?? '');
    const branchOf = (path: string) => path.split('/heads/')[1] as string;
    return [
      { method: 'GET', path: /\/git\/ref\/heads\/main$/, answer: () => ({ body: { object: { sha: this.head.sha } } }) },
      {
        method: 'GET',
        path: /\/git\/ref\/heads\//,
        answer: ({ path }) => (this.branches.has(branchOf(path)) ? { body: {} } : NOT_FOUND),
      },
      {
        method: 'GET',
        path: /\/git\/ref\/tags\//,
        answer: ({ path }) => {
          const sha = this.tags.get(last(path));
          return sha ? { body: { object: { sha } } } : NOT_FOUND;
        },
      },
      {
        method: 'GET',
        path: /\/contents\//,
        answer: ({ path }) => {
          const url = new URL(path, 'http://github');
          const text = this.#filesAt(url.searchParams.get('ref') ?? '')[last(url.pathname)];
          if (text === undefined) return NOT_FOUND;
          return { body: { encoding: 'base64', content: Buffer.from(text).toString('base64') } };
        },
      },
      {
        method: 'GET',
        path: /\/commits\?/,
        answer: ({ path }) => {
          const query = new URL(path, 'http://github').searchParams;
          const [page, size] = [Number(query.get('page')), Number(query.get('per_page'))];
          const listed = this.commits.toReversed().slice((page - 1) * size, page * size);
          return { body: listed.map(({ sha, message }) => ({ sha, commit: { message } })) };
        },
      },
      { method: 'GET', path: /\/pulls\?state=all/, answer: () => ({ body: this.pulls.toReversed() }) },
      {
        method: 'GET',
        path: /\/releases\/tags\//,
        answer: ({ path }) => (this.releases.some((r) => r.tag_name === last(path)) ? { body: {} } : NOT_FOUND),
      },
      {
        method: 'POST',
        path: /\/releases$/,
        answer: ({ body }) => {
          const release = body as (typeof this.releases)[number];
          this.releases.push(release);
          this.tags.set(release.tag_name, release.target_commitish);
          return { status: 201, body: {} };
        },
      },
      {
        method: 'POST',
        path: /\/git\/refs$/,
        answer: ({ body }) => {
          const { ref, sha } = body as { ref: string; sha: string };
          this.branches.set(branchOf(`/${ref}`), sha);
          return { status: 201, body: {} };
        },
      },
      {
        method: 'PATCH',
        path: /\/git\/refs\/heads\//,
        answer: ({ path, body }) => {
          this.branches.set(branchOf(path), (body as { sha: string }).sha);
          return { body: {} };
        },
      },
      {
        method: 'DELETE',
        path: /\/git\/refs\/heads\//,
        answer: ({ path }) => {
          this.branches.delete(branchOf(path));
          return { status: 204 };
        },
      },
      {
        method: 'POST',
        path: '/graphql',
        answer: ({ body }) => {
          if (this.failing) return { body: { errors: [{ message: this.failing }] } };
          const { input } = (
            body as {
              variables: {
                input: { expectedHeadOid: string; fileChanges: { additions: { path: string; contents: string }[] } };
              };
            }
          ).variables;
          const { additions } = input.fileChanges;
          const sha = this.#id();
          const written = additions.map((a) => [a.path, Buffer.from(a.contents, 'base64').toString('utf8')]);
          this.made.set(sha, { ...this.#filesAt(input.expectedHeadOid), ...Object.fromEntries(written) });
          return { body: { data: { createCommitOnBranch: { commit: { oid: sha } } } } };
        },
      },
      {
        method: 'POST',
        path: /\/pulls$/,
        answer: ({ body }) => {
          const { title, body: text } = body as { title: string; body: string };
          const number = 100 + this.pulls.length;
          this.pulls.push({ number, state: 'open', title, body: text, merged_at: null, merge_commit_sha: null });
          return { status: 201, body: { number, html_url: 'https://github.test', node_id: `PR_${number}` } };
        },
      },
      {
        method: 'PATCH',
        path: /\/pulls\/\d+$/,
        answer: ({ path, body }) => {
          Object.assign(this.pulls.find((p) => p.number === Number(last(path))) as Pull, body);
          return { body: {} };
        },
      },
    ];
  }

  /** A worker that has just started, and what it does in some minutes of passes. */
  worker() {
    const { github } = client(this.routes(), this.sent);
    const actions = new LiveActions(github, { guard: { check: async () => {} } as never });
    const pass = releaseWatch({ github, actions, log: quiet, now: () => this.now }, REPO);
    return {
      pass,
      minutes: async (count: number) => {
        for (let i = 0; i < count; i++) {
          await pass();
          this.now += MINUTE;
        }
      },
    };
  }

  /** How many times the release pull request's commit was made. */
  get commitsMade() {
    return this.made.size;
  }
}

const HOUR = STILL_MS / MINUTE;

describe('the release watch', () => {
  it('opens the release pull request once main has been still for an hour', async () => {
    const repo = new Repository();
    const { minutes } = repo.worker();
    repo.push('feat(shop): sell a thing (#1)');
    await minutes(HOUR);
    expect(repo.pulls).toEqual([]);
    await minutes(1);
    expect(repo.pulls).toMatchObject([{ state: 'open', title: 'chore(main): release 0.1.0' }]);
    const files = repo.made.get(repo.branches.get('factory/release') as string) as Files;
    expect(versionOf(files['package.json'] as string)).toBe('0.1.0');
    expect(files['CHANGELOG.md']).toContain(repo.pulls[0]?.body);
    // The branch its commit was made on is gone, and the release branch was never at main's head.
    expect([...repo.branches.keys()]).toEqual(['factory/release']);
  });

  it('counts the hour again each time main moves, and makes one commit for all that merged', async () => {
    const repo = new Repository();
    const { minutes } = repo.worker();
    for (const n of [1, 2, 3]) {
      repo.push(`fix: mend ${n} (#${n})`);
      await minutes(HOUR - 1);
    }
    expect(repo.commitsMade).toBe(0);
    await minutes(HOUR);
    expect(repo.commitsMade).toBe(1);
    expect(repo.pulls[0]?.body).toMatch(/mend 1[\s\S]*mend 2[\s\S]*mend 3/);
  });

  it('makes it again only for a change it does not list', async () => {
    const repo = new Repository();
    const { minutes } = repo.worker();
    repo.push('fix: mend (#1)');
    await minutes(HOUR * 5);
    repo.push('chore(deploy): run it (#2)');
    await minutes(HOUR * 5);
    // A worker that starts again finds its own pull request as it should be.
    await repo.worker().minutes(HOUR * 2);
    expect(repo.commitsMade).toBe(1);
    repo.push('feat: add (#3)');
    await minutes(HOUR + 1);
    expect(repo.commitsMade).toBe(2);
    expect(repo.pulls).toHaveLength(1);
    expect(repo.pulls[0]?.body).toMatch(/add [\s\S]*mend /);
  });

  it('asks nothing but whether main or the pull request moved, between', async () => {
    const repo = new Repository();
    const { minutes } = repo.worker();
    await minutes(HOUR * 2);
    repo.sent.length = 0;
    await minutes(10);
    expect(new Set(repo.sent.map((s) => `${s.method} ${s.path.split('?')[0]}`))).toEqual(
      new Set([`GET /repos/${REPO}/git/ref/heads/main`, `GET /repos/${REPO}/pulls`]),
    );
  });

  it('publishes a merged release at once, at its own commit, and once', async () => {
    const repo = new Repository();
    const { minutes, pass } = repo.worker();
    repo.push('fix: mend (#1)');
    await minutes(HOUR + 1);
    repo.merge();
    const merged = repo.head.sha;
    repo.push('chore: move on (#5)');
    await pass();
    await repo.worker().minutes(3);
    expect(repo.releases).toEqual([
      { tag_name: 'v0.1.0', target_commitish: merged, name: 'v0.1.0', body: repo.pulls[0]?.body },
    ]);
  });

  it('lists in the next release a change that merged after the last was made and before it merged', async () => {
    const repo = new Repository();
    const { minutes } = repo.worker();
    repo.push('feat: first (#1)');
    await minutes(HOUR + 1);
    repo.push('fix: late (#2)');
    repo.merge();
    await minutes(HOUR + 1);
    const next = repo.pulls.at(-1);
    expect(next).toMatchObject({ state: 'open', title: 'chore(main): release 0.1.1' });
    expect(next?.body).toContain('late');
    expect(next?.body).not.toContain('first');

    // And past a second release, whose commits it reads back to the one before the last.
    repo.merge();
    repo.push('fix: later (#3)');
    await minutes(HOUR + 1);
    expect(repo.pulls.at(-1)?.body).toContain('later');
    expect(repo.pulls.at(-1)?.body).not.toMatch(/late |first/);
    expect(released(repo.made.get(repo.branches.get('factory/release') as string)?.['CHANGELOG.md'])).toEqual([
      '0.1.2',
      '0.1.1',
      '0.1.0',
    ]);
  });

  it('reads every page of the commits', async () => {
    const repo = new Repository();
    repo.push('feat: oldest (#1)');
    for (let i = 0; i < 230; i++) repo.push('chore: tidy');
    await repo.worker().minutes(HOUR + 1);
    expect(repo.pulls[0]?.body).toContain('oldest');
  });

  it('leaves one Martin closed until main moves again', async () => {
    const repo = new Repository();
    const { minutes } = repo.worker();
    repo.push('fix: mend (#1)');
    await minutes(HOUR + 1);
    (repo.pulls[0] as Pull).state = 'closed';
    await minutes(HOUR * 3);
    expect(repo.pulls).toHaveLength(1);
    expect(repo.releases).toEqual([]);
    repo.push('chore: move (#2)');
    await minutes(HOUR + 1);
    expect(repo.pulls).toHaveLength(2);
  });

  it('tries one that failed again in an hour, not every minute', async () => {
    const repo = new Repository();
    const { minutes, pass } = repo.worker();
    repo.push('fix: mend (#1)');
    await minutes(HOUR);
    repo.failing = 'not now';
    await expect(pass()).rejects.toThrow('not now');
    repo.now += MINUTE;
    repo.failing = undefined;
    await minutes(HOUR - 1);
    expect(repo.pulls).toEqual([]);
    await minutes(1);
    expect(repo.pulls).toHaveLength(1);
  });

  it('proposes nothing where the last releases have no tag, rather than read every commit', async () => {
    const repo = new Repository('0.2.0');
    repo.push('fix: mend (#1)', { 'CHANGELOG.md': '# Changelog\n\n## 0.2.0 (2026-11-01)\n\n## 0.1.0 (2026-10-01)\n' });
    await expect(repo.worker().minutes(HOUR + 1)).rejects.toThrow('no tag of its last two releases');
    expect(repo.pulls).toEqual([]);
  });
});

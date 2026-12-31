/**
 * Releases, for each repository (docs/COMPONENTS/GITHUB-WORKER.md#releases). Each pass publishes the release a merged
 * release pull request asks for; then, once main has been still for an hour, it opens the release pull request, or
 * makes it again when main has a change it does not list. What a release says is `release-notes.ts`'s.
 *
 * It does not run in a dry run: a release there would never be published, and so would be proposed for ever.
 */
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Actions } from './actions.ts';
import { RELEASE_BRANCH, RELEASE_NEXT_BRANCH } from './branches.ts';
import type { GitHub } from './client.ts';
import { GitHubError } from './errors.ts';
import type { Watch } from './poller.ts';
import { type Commit, nextRelease, notesOf, released, versionOf, withVersion } from './release-notes.ts';

/** How long main is still before the release pull request is made: a merge, its build and its deploy all move it. */
export const STILL_MS = 60 * 60_000;

const CHANGELOG = 'CHANGELOG.md';
const MANIFEST = 'package.json';
const PAGE = 100;

const SHA = z.string().regex(/^[0-9a-f]{40}$/);
const REF = z.object({ object: z.object({ sha: SHA }) });
const COMMITS = z.array(z.object({ sha: SHA, commit: z.object({ message: z.string() }) }));
/** GitHub sends a file past 1 MB with no content and the encoding `none`: refused, never read as an empty file. */
const CONTENT = z.object({ encoding: z.literal('base64'), content: z.string() });
const PULLS = z.array(
  z.object({
    number: z.number().int().positive(),
    state: z.string(),
    title: z.string(),
    body: z.string().nullable(),
    merged_at: z.string().nullable(),
    merge_commit_sha: z.string().nullable(),
  }),
);

/** What `ask` answers, or undefined where GitHub has no such thing. */
async function found<T>(ask: Promise<T>): Promise<T | undefined> {
  try {
    return await ask;
  } catch (error) {
    if (error instanceof GitHubError && error.kind === 'not-found') return undefined;
    throw error;
  }
}

export interface ReleaseWatchOptions {
  github: GitHub;
  actions: Actions;
  log: Logger;
  now?: () => number;
}

export function releaseWatch({ github, actions, log, now = Date.now }: ReleaseWatchOptions, repo: string): Watch {
  const [owner] = repo.split('/');
  /** Main's head, when this worker first saw it there, and whether the release pull request has been judged at it. */
  let main = { head: '', since: 0, judged: false };
  /** The merged release pull request known to be published. */
  let published: number | undefined;

  const textAt = async (path: string, ref: string) => {
    const file = await found(github.read(repo, `/repos/${repo}/contents/${path}?ref=${ref}`, CONTENT));
    return file && Buffer.from(file.content, 'base64').toString('utf8');
  };

  const manifestAt = async (ref: string) => {
    const text = await textAt(MANIFEST, ref);
    if (text === undefined) throw new Error(`${repo} has no ${MANIFEST} at ${ref}`);
    return text;
  };

  /** Tags and publishes the release a merged pull request made, at its own commit, unless it is published already. */
  const publish = async (commit: string) => {
    const tag = `v${versionOf(await manifestAt(commit))}`;
    if (await found(github.read(repo, `/repos/${repo}/releases/tags/${tag}`, z.unknown()))) return;
    const body = notesOf((await textAt(CHANGELOG, commit)) ?? '', tag);
    await github.write(repo, 'POST', `/repos/${repo}/releases`, {
      tag_name: tag,
      target_commitish: commit,
      name: tag,
      body,
    });
    log.info({ repo, tag }, 'released');
  };

  /**
   * Main's commits from `head` back to the release before the last, newest first. Not to the last: a change can merge
   * after the release pull request was last made and before it merged, so it is under the last tag and listed nowhere.
   */
  const commitsTo = async (head: string, versions: readonly string[]): Promise<Commit[]> => {
    const [last, before] = versions;
    const tagged = async (version = '') =>
      (await found(github.read(repo, `/repos/${repo}/git/ref/tags/v${version}`, REF)))?.object.sha;
    // Until there have been two releases, every commit. The patching harness's copy has the last one's tag alone.
    const end = before && ((await tagged(before)) ?? (await tagged(last)));
    if (before && !end) throw new Error(`${repo} has no tag of its last two releases`);
    const commits: Commit[] = [];
    for (let page = 1; ; page++) {
      const path = `/repos/${repo}/commits?sha=${head}&per_page=${PAGE}&page=${page}`;
      const listed = await github.read(repo, path, COMMITS);
      for (const { sha, commit } of listed) {
        if (sha === end) return commits;
        commits.push({ sha, subject: commit.message.split('\n')[0] ?? '' });
      }
      if (listed.length < PAGE) return commits;
    }
  };

  const propose = async (head: string, open: z.infer<typeof PULLS>[number] | undefined) => {
    const manifest = await manifestAt(head);
    const changelog = await textAt(CHANGELOG, head);
    const commits = await commitsTo(head, released(changelog));
    const next = nextRelease({ repo, version: versionOf(manifest), changelog, commits, at: new Date(now()) });
    if (!next) return;
    const title = `chore(main): release ${next.version}`;
    if (open?.title === title && next.entries.every((entry) => open.body?.includes(entry))) return;

    // Made off to the side, so the release branch is never at main's head: GitHub would close its pull request.
    await actions.setBranch(repo, RELEASE_NEXT_BRANCH, head, { force: true });
    const encode = (text: string) => new TextEncoder().encode(text);
    const sha = await actions.commit(repo, {
      branch: RELEASE_NEXT_BRANCH,
      expectedHead: head,
      message: title,
      changes: {
        additions: [
          { path: CHANGELOG, contents: encode(next.changelog) },
          { path: MANIFEST, contents: encode(withVersion(manifest, next.version)) },
        ],
        deletions: [],
      },
    });
    await actions.setBranch(repo, RELEASE_BRANCH, sha, { force: true });
    await actions.deleteBranch(repo, RELEASE_NEXT_BRANCH);
    if (open) await actions.updatePullRequest(repo, open.number, { title, body: next.notes });
    const number =
      open?.number ??
      (await actions.openPullRequest(repo, { head: RELEASE_BRANCH, base: 'main', title, body: next.notes })).number;
    log.info({ repo, number, version: next.version }, 'made the release pull request');
  };

  return async () => {
    const { body: ref } = await github.poll(repo, `/repos/${repo}/git/ref/heads/main`, REF);
    const head = ref.object.sha;
    if (head !== main.head) main = { head, since: now(), judged: false };

    const from = `/repos/${repo}/pulls?state=all&base=main&head=${owner}:${RELEASE_BRANCH}&per_page=10`;
    const { body: pulls } = await github.poll(repo, from, PULLS);
    const merged = pulls.find((pull) => pull.merged_at);
    if (merged?.merge_commit_sha && merged.number !== published) {
      await publish(merged.merge_commit_sha);
      published = merged.number;
    }

    if (main.judged || now() - main.since < STILL_MS) return;
    // Counted afresh first, so one that fails is tried again in an hour, not every minute.
    main.since = now();
    await propose(
      head,
      pulls.find((pull) => pull.state === 'open'),
    );
    main.judged = true;
  };
}

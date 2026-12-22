/**
 * A commit made as the scratch App makes its own, through GitHub's API with the App's token and no author named: the
 * App is then its author and GitHub signs it, as it does the real App's deploy and pin commits. The copies' `main`
 * requires signed commits of everything a pull request brings, so a commit made in a clone and pushed with the App's
 * token, which nothing signs, can be judged by the gate and never merged ("Commits must have verified signatures").
 *
 * `api` is GitHub's, called as the App. Nothing here reads a clone: the caller gives the files and the tree they must
 * come to, so a commit that is not the one the clone holds is never put on the branch.
 */
export type Api = <T>(method: string, path: string, body?: unknown) => Promise<T>;

export interface AppCommit {
  repo: string;
  branch: string;
  /** The commit it is made on, which GitHub has. */
  parent: string;
  message: string;
  /** Each file it writes, whole, with its mode as git has it (`100644`). */
  files: { path: string; mode: string; content: string }[];
  /** The tree the clone's own commit of those files has: the App's must be the same. */
  tree: string;
}

/** Makes the commit and moves the branch to it, made if it is not there; returns the commit. */
export async function appCommit(api: Api, { repo, branch, parent, message, files, tree }: AppCommit): Promise<string> {
  const on = await api<{ tree: { sha: string } }>('GET', `/repos/${repo}/git/commits/${parent}`);
  const made = await api<{ sha: string }>('POST', `/repos/${repo}/git/trees`, {
    base_tree: on.tree.sha,
    tree: files.map(({ path, mode, content }) => ({ path, mode, type: 'blob', content })),
  });
  if (made.sha !== tree)
    throw new Error(`the tree GitHub made of ${files.map((file) => file.path).join(', ')} is ${made.sha}, not ${tree}`);
  // No author and no committer: the App's own, which GitHub signs.
  const commit = await api<{ sha: string; verification?: { verified: boolean; reason: string } }>(
    'POST',
    `/repos/${repo}/git/commits`,
    { message, tree, parents: [parent] },
  );
  if (!commit.verification?.verified)
    throw new Error(`GitHub did not sign ${commit.sha}: ${commit.verification?.reason ?? 'no verification'}`);
  const refs = await api<{ ref: string }[]>('GET', `/repos/${repo}/git/matching-refs/heads/${branch}`);
  if (refs.some(({ ref }) => ref === `refs/heads/${branch}`))
    await api('PATCH', `/repos/${repo}/git/refs/heads/${branch}`, { sha: commit.sha, force: true });
  else await api('POST', `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });
  return commit.sha;
}

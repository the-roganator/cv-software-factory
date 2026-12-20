/**
 * The fake GitHub's records as GitHub's REST API writes them: a user, a repository, an issue, a pull request, a commit,
 * a check run and the rest, each with the fields GitHub sends that a reader in the factory, its workflows or the
 * harness reads, and the ones beside them a client is likely to (URLs, node ids, counts), so one answer passes every
 * schema that reads the same path.
 *
 * Webhook payloads are made of the same pieces (`events.ts`), as GitHub's are.
 */
import type { Commit, GitRepo } from './git.ts';
import { iso } from './http.ts';
import type {
  Annotation,
  App,
  CheckRun,
  CheckSuite,
  Comment,
  Issue,
  IssueEvent,
  Label,
  Repository,
  Review,
  Status,
} from './state.ts';
import type { Account } from './tokens.ts';

export const API = 'https://api.github.com';
export const WEB = 'https://github.com';

export const nodeId = (prefix: string, id: number | string) =>
  `${prefix}_kwDO${Buffer.from(String(id)).toString('base64url')}`;

export function user(account: Account | null | undefined) {
  if (!account) return null;
  return {
    login: account.login,
    id: account.id,
    node_id: nodeId(account.type === 'Bot' ? 'BOT' : 'U', account.id),
    avatar_url: `https://avatars.githubusercontent.com/u/${account.id}?v=4`,
    gravatar_id: '',
    url: `${API}/users/${encodeURIComponent(account.login)}`,
    html_url:
      account.type === 'Bot' ? `${WEB}/apps/${account.login.replace(/\[bot\]$/, '')}` : `${WEB}/${account.login}`,
    type: account.type,
    user_view_type: 'public',
    site_admin: false,
  };
}

/** The organisation that owns both repositories. */
export const ownerOf = (repo: Repository): Account => ({
  login: repo.owner,
  id: 90_000_000 + (repo.owner.length % 997),
  type: 'Organization' as Account['type'],
});

export function repository(repo: Repository) {
  const url = `${API}/repos/${repo.fullName}`;
  return {
    id: repo.id,
    node_id: repo.nodeId,
    name: repo.name,
    full_name: repo.fullName,
    private: repo.private,
    owner: user(ownerOf(repo)),
    html_url: `${WEB}/${repo.fullName}`,
    description: null,
    fork: false,
    url,
    git_url: `git://github.com/${repo.fullName}.git`,
    ssh_url: `git@github.com:${repo.fullName}.git`,
    clone_url: `${WEB}/${repo.fullName}.git`,
    pulls_url: `${url}/pulls{/number}`,
    issues_url: `${url}/issues{/number}`,
    created_at: iso(repo.createdAt),
    updated_at: iso(repo.createdAt),
    pushed_at: iso(repo.createdAt),
    visibility: repo.private ? 'private' : 'public',
    default_branch: repo.defaultBranch,
    archived: false,
    disabled: false,
    has_issues: true,
    has_wiki: false,
    allow_squash_merge: true,
    allow_merge_commit: false,
    allow_rebase_merge: false,
    allow_auto_merge: true,
    delete_branch_on_merge: true,
    squash_merge_commit_title: 'PR_TITLE',
    squash_merge_commit_message: 'PR_BODY',
    ...repo.settings,
  };
}

/** A repository as a pull request's head and base, and a webhook's `repository`, name it: the same object. */
export const repoRef = repository;

export function label(l: Label) {
  return {
    id: l.id,
    node_id: l.nodeId,
    url: '',
    name: l.name,
    color: l.color,
    default: false,
    description: l.description,
  };
}

export function labelsOf(repo: Repository, names: string[]) {
  return names.map((name) => {
    const found = repo.labels.get(name);
    return label(found ?? { id: 0, nodeId: '', name, color: 'ededed', description: null });
  });
}

export function issue(repo: Repository, i: Issue) {
  const url = `${API}/repos/${repo.fullName}/issues/${i.number}`;
  return {
    url,
    repository_url: `${API}/repos/${repo.fullName}`,
    comments_url: `${url}/comments`,
    events_url: `${url}/events`,
    html_url: `${WEB}/${repo.fullName}/${i.pull ? 'pull' : 'issues'}/${i.number}`,
    id: i.id,
    node_id: i.nodeId,
    number: i.number,
    title: i.title,
    user: user(i.user),
    labels: labelsOf(repo, i.labels),
    state: i.state,
    state_reason: i.stateReason,
    locked: i.locked,
    assignee: user(i.assignees[0]),
    assignees: i.assignees.map(user),
    comments: repo.comments.filter((c) => c.issue === i.number).length,
    created_at: iso(i.createdAt),
    updated_at: iso(i.updatedAt),
    closed_at: i.closedAt === null ? null : iso(i.closedAt),
    closed_by: user(i.closedBy),
    author_association: association(i.user),
    body: i.body,
    ...(i.pull && {
      draft: i.pull.draft,
      pull_request: {
        url: `${API}/repos/${repo.fullName}/pulls/${i.number}`,
        html_url: `${WEB}/${repo.fullName}/pull/${i.number}`,
        diff_url: `${WEB}/${repo.fullName}/pull/${i.number}.diff`,
        patch_url: `${WEB}/${repo.fullName}/pull/${i.number}.patch`,
        merged_at: i.pull.mergedAt === null ? null : iso(i.pull.mergedAt),
      },
    }),
  };
}

export function association(account: Account): string {
  if (account.login === 'mrogan') return 'OWNER';
  if (account.type === 'Bot') return 'CONTRIBUTOR';
  return 'NONE';
}

/** Whether a pull request's head conflicts with its base, and so what GitHub says of merging it. */
export interface Mergeable {
  mergeable: boolean | null;
  state: 'clean' | 'dirty' | 'blocked' | 'unstable' | 'draft' | 'unknown' | 'behind' | 'has_hooks';
}

export function pull(
  repo: Repository,
  i: Issue,
  mergeable: Mergeable,
  counts: { commits: number; files: number; additions: number; deletions: number },
) {
  const p = i.pull;
  if (!p) throw new Error(`#${i.number} is an issue`);
  const url = `${API}/repos/${repo.fullName}/pulls/${i.number}`;
  const side = (ref: string, sha: string, full: string | null) => ({
    label: `${(full ?? repo.fullName).split('/')[0]}:${ref}`,
    ref,
    sha,
    user: user(ownerOf(repo)),
    repo: full === null ? null : repository(repo),
  });
  return {
    url,
    id: i.id,
    node_id: i.nodeId,
    html_url: `${WEB}/${repo.fullName}/pull/${i.number}`,
    diff_url: `${WEB}/${repo.fullName}/pull/${i.number}.diff`,
    patch_url: `${WEB}/${repo.fullName}/pull/${i.number}.patch`,
    issue_url: `${API}/repos/${repo.fullName}/issues/${i.number}`,
    commits_url: `${url}/commits`,
    review_comments_url: `${url}/comments`,
    comments_url: `${API}/repos/${repo.fullName}/issues/${i.number}/comments`,
    statuses_url: `${API}/repos/${repo.fullName}/statuses/${p.head.sha}`,
    number: i.number,
    state: i.state,
    locked: i.locked,
    title: i.title,
    user: user(i.user),
    body: i.body,
    labels: labelsOf(repo, i.labels),
    milestone: null,
    active_lock_reason: null,
    created_at: iso(i.createdAt),
    updated_at: iso(i.updatedAt),
    closed_at: i.closedAt === null ? null : iso(i.closedAt),
    merged_at: p.mergedAt === null ? null : iso(p.mergedAt),
    merge_commit_sha: p.mergeCommitSha ?? (i.state === 'open' ? p.mergeSha : null),
    assignee: user(i.assignees[0]),
    assignees: i.assignees.map(user),
    requested_reviewers: p.requestedReviewers.map(user),
    requested_teams: [],
    head: side(p.head.ref, p.head.sha, p.head.repo),
    base: side(p.base.ref, p.base.sha, repo.fullName),
    author_association: association(i.user),
    auto_merge: null,
    draft: p.draft,
    merged: p.mergedAt !== null,
    mergeable: i.state === 'open' ? mergeable.mergeable : null,
    rebaseable: i.state === 'open' ? mergeable.mergeable : null,
    mergeable_state: i.state === 'open' ? mergeable.state : 'unknown',
    merged_by: user(p.mergedBy),
    comments: repo.comments.filter((c) => c.issue === i.number).length,
    review_comments: repo.reviewComments.filter((c) => c.pull === i.number).length,
    maintainer_can_modify: p.maintainerCanModify,
    commits: counts.commits,
    additions: counts.additions,
    deletions: counts.deletions,
    changed_files: counts.files,
  };
}

export function comment(repo: Repository, c: Comment) {
  return {
    url: `${API}/repos/${repo.fullName}/issues/comments/${c.id}`,
    html_url: `${WEB}/${repo.fullName}/issues/${c.issue}#issuecomment-${c.id}`,
    issue_url: `${API}/repos/${repo.fullName}/issues/${c.issue}`,
    id: c.id,
    node_id: c.nodeId,
    user: user(c.user),
    created_at: iso(c.createdAt),
    updated_at: iso(c.updatedAt),
    author_association: association(c.user),
    body: c.body,
  };
}

export function review(repo: Repository, r: Review) {
  return {
    id: r.id,
    node_id: r.nodeId,
    user: user(r.user),
    body: r.body,
    state: r.state,
    html_url: `${WEB}/${repo.fullName}/pull/${r.pull}#pullrequestreview-${r.id}`,
    pull_request_url: `${API}/repos/${repo.fullName}/pulls/${r.pull}`,
    author_association: association(r.user),
    submitted_at: iso(r.submittedAt),
    commit_id: r.commitId,
  };
}

/** An issue event, as `/issues/{n}/events` lists it; the timeline adds its own kinds beside these. */
export function event(repo: Repository, e: IssueEvent) {
  return {
    id: e.id,
    node_id: e.nodeId,
    url: `${API}/repos/${repo.fullName}/issues/events/${e.id}`,
    actor: user(e.actor),
    event: e.event,
    commit_id: e.commitId ?? null,
    commit_url: e.commitId ? `${API}/repos/${repo.fullName}/commits/${e.commitId}` : null,
    created_at: iso(e.createdAt),
    performed_via_github_app: null,
    ...(e.label && { label: e.label }),
    ...(e.dismissedReview && { dismissed_review: e.dismissedReview }),
    ...(e.rename && { rename: e.rename }),
    ...(e.requestedReviewer && { requested_reviewer: user(e.requestedReviewer), review_requester: user(e.actor) }),
    ...(e.reason !== undefined && { reason: e.reason }),
  };
}

export function app(a: App) {
  return {
    id: a.id,
    slug: a.slug,
    node_id: nodeId('A', a.id),
    name: a.name,
    owner: { login: a.slug === 'github-actions' ? 'github' : 'the-roganator', id: 9919, type: 'Organization' },
    external_url: '',
    html_url: `${WEB}/apps/${a.slug}`,
    created_at: '2016-01-01T00:00:00Z',
    updated_at: '2016-01-01T00:00:00Z',
    permissions: {},
    events: [],
  };
}

export function checkSuite(repo: Repository, s: CheckSuite, runs: CheckRun[]) {
  const done = runs.length > 0 && runs.every((r) => r.status === 'completed');
  const conclusions = runs.map((r) => r.conclusion);
  const conclusion = !done
    ? null
    : (conclusions.find((c) => c === 'failure' || c === 'cancelled' || c === 'timed_out' || c === 'action_required') ??
      (conclusions.every((c) => c === 'skipped') ? 'skipped' : 'success'));
  return {
    id: s.id,
    node_id: s.nodeId,
    head_branch: s.headBranch,
    head_sha: s.headSha,
    status: done ? 'completed' : runs.some((r) => r.status === 'in_progress') ? 'in_progress' : 'queued',
    conclusion,
    url: `${API}/repos/${repo.fullName}/check-suites/${s.id}`,
    app: app(s.app),
    latest_check_runs_count: runs.length,
    check_runs_url: `${API}/repos/${repo.fullName}/check-suites/${s.id}/check-runs`,
    repository: repository(repo),
  };
}

export function checkRun(repo: Repository, c: CheckRun, suite: CheckSuite | undefined) {
  const runId = suite?.runId;
  const html =
    c.jobId !== undefined && runId !== undefined
      ? `${WEB}/${repo.fullName}/actions/runs/${runId}/job/${c.jobId}`
      : `${WEB}/${repo.fullName}/runs/${c.id}`;
  return {
    id: c.id,
    node_id: c.nodeId,
    head_sha: c.headSha,
    external_id: c.externalId ?? '',
    url: `${API}/repos/${repo.fullName}/check-runs/${c.id}`,
    html_url: html,
    details_url: c.detailsUrl ?? (c.jobId !== undefined ? html : null),
    status: c.status,
    conclusion: c.conclusion,
    started_at: iso(c.startedAt),
    completed_at: c.completedAt === null ? null : iso(c.completedAt),
    output: {
      title: c.output.title,
      summary: c.output.summary,
      text: c.output.text,
      annotations_count: c.output.annotations.length,
      annotations_url: `${API}/repos/${repo.fullName}/check-runs/${c.id}/annotations`,
    },
    name: c.name,
    check_suite: { id: c.suiteId },
    app: app(c.app),
    pull_requests: [],
  };
}

export function annotation(c: CheckRun, a: Annotation) {
  return {
    path: a.path,
    blob_href: '',
    start_line: a.start_line,
    start_column: a.start_column ?? null,
    end_line: a.end_line,
    end_column: a.end_column ?? null,
    annotation_level: a.annotation_level,
    title: a.title ?? null,
    message: a.message,
    raw_details: a.raw_details ?? null,
    check_run_id: c.id,
  };
}

export function status(repo: Repository, s: Status) {
  return {
    url: `${API}/repos/${repo.fullName}/statuses/${s.sha}`,
    avatar_url: null,
    id: s.id,
    node_id: s.nodeId,
    state: s.state,
    description: s.description,
    target_url: s.targetUrl,
    context: s.context,
    created_at: iso(s.createdAt),
    updated_at: iso(s.updatedAt),
    creator: user(s.creator),
  };
}

/**
 * Who GitHub names as a commit's author or committer: the account whose address the commit carries, as GitHub matches
 * one, or null when it knows none.
 */
export type Matcher = (person: { name: string; email: string }) => Account | null;

export function gitPerson(p: { name: string; email: string; date: number }) {
  return { name: p.name, email: p.email, date: iso(p.date) };
}

/** A commit's signature, as GitHub verifies it: the commits it makes itself it signs, and so are verified. */
export function verification(c: Commit, signedByGitHub: boolean) {
  const verified = signedByGitHub;
  return {
    verified,
    reason: verified ? 'valid' : c.signature ? 'unknown_key' : 'unsigned',
    signature: c.signature ?? null,
    payload: null,
    verified_at: verified ? iso(c.committer.date) : null,
  };
}

/** A commit as `/git/commits/{sha}` gives it. */
export function gitCommit(repo: Repository, c: Commit, signed: boolean) {
  return {
    sha: c.sha,
    node_id: nodeId('C', c.sha),
    url: `${API}/repos/${repo.fullName}/git/commits/${c.sha}`,
    html_url: `${WEB}/${repo.fullName}/commit/${c.sha}`,
    author: gitPerson(c.author),
    committer: gitPerson(c.committer),
    tree: { sha: c.tree, url: `${API}/repos/${repo.fullName}/git/trees/${c.tree}` },
    message: c.message.replace(/\n$/, ''),
    parents: c.parents.map((p) => ({
      sha: p,
      url: `${API}/repos/${repo.fullName}/git/commits/${p}`,
      html_url: `${WEB}/${repo.fullName}/commit/${p}`,
    })),
    verification: verification(c, signed),
  };
}

/** A commit as `/commits/{sha}`, compare and the commit lists give it: git's commit inside, GitHub's accounts beside. */
export function commit(repo: Repository, c: Commit, signed: boolean, match: Matcher) {
  return {
    sha: c.sha,
    node_id: nodeId('C', c.sha),
    url: `${API}/repos/${repo.fullName}/commits/${c.sha}`,
    html_url: `${WEB}/${repo.fullName}/commit/${c.sha}`,
    comments_url: `${API}/repos/${repo.fullName}/commits/${c.sha}/comments`,
    commit: {
      url: `${API}/repos/${repo.fullName}/git/commits/${c.sha}`,
      author: gitPerson(c.author),
      committer: gitPerson(c.committer),
      message: c.message.replace(/\n$/, ''),
      tree: { sha: c.tree, url: `${API}/repos/${repo.fullName}/git/trees/${c.tree}` },
      comment_count: 0,
      verification: verification(c, signed),
    },
    author: user(match(c.author)),
    committer: user(match(c.committer)),
    parents: c.parents.map((p) => ({
      sha: p,
      url: `${API}/repos/${repo.fullName}/commits/${p}`,
      html_url: `${WEB}/${repo.fullName}/commit/${p}`,
    })),
  };
}

export function file(repo: Repository, f: import('./git.ts').FileChange, ref: string) {
  return {
    sha: f.sha,
    filename: f.filename,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    changes: f.changes,
    blob_url: `${WEB}/${repo.fullName}/blob/${ref}/${f.filename}`,
    raw_url: `${WEB}/${repo.fullName}/raw/${ref}/${f.filename}`,
    contents_url: `${API}/repos/${repo.fullName}/contents/${f.filename}?ref=${ref}`,
    ...(f.patch !== undefined && { patch: f.patch }),
    ...(f.previous_filename !== undefined && { previous_filename: f.previous_filename }),
  };
}

export type { GitRepo };

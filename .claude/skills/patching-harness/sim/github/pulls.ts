/**
 * Issues and pull requests: one numbering, as GitHub's, with their comments, labels, reviews, review threads and the
 * events and timeline that record who did what and when.
 *
 * A pull request follows its branches. When its head moves it takes the new commit, says `synchronize`, dismisses an
 * approval as the `main` ruleset asks, and leaves the merge queue; when its head branch goes, it closes. GitHub's two
 * refs for it, `refs/pull/<n>/head` and `refs/pull/<n>/merge` (the head merged into the base as it is now, with the
 * base first, as a `pull_request` workflow checks it out), are kept here, and whether the merge is clean is whether
 * it can merge.
 */
import { ZERO } from './git.ts';
import type { FakeGitHub } from './github.ts';
import { MERGE_QUEUE_BOT } from './github.ts';
import { bodyOf, type Call, conditional, iso, json, noContent, notFound, paged, Refusal, type Route } from './http.ts';
import * as shapes from './shapes.ts';
import type { Comment, Issue, IssueEvent, Label, Repository, Review, ReviewComment } from './state.ts';
import { type Account, MARTIN } from './tokens.ts';

const PULL_ACTIONS = new Set(['opened', 'synchronize', 'reopened', 'edited', 'closed', 'labeled', 'unlabeled']);

export class Pulls {
  readonly #gh: FakeGitHub;

  constructor(gh: FakeGitHub) {
    this.#gh = gh;
  }

  // ─── Reading ───────────────────────────────────────────────────────────────────────────────────────────────────

  issue(repo: Repository, number: number | string): Issue {
    const found = repo.issues.get(Number(number));
    if (!found) throw notFound();
    return found;
  }

  pull(repo: Repository, number: number | string): Issue {
    const found = this.issue(repo, number);
    if (!found.pull) throw notFound();
    return found;
  }

  /** Open pull requests of the repository whose head is at a commit. */
  openAt(repo: Repository, sha: string): Issue[] {
    return [...repo.issues.values()].filter((i) => i.pull && i.state === 'open' && i.pull.head.sha === sha);
  }

  /** What GitHub says of merging a pull request: whether it conflicts, and its state for the rulesets. */
  mergeable(repo: Repository, issue: Issue): shapes.Mergeable {
    const p = issue.pull;
    if (!p || issue.state !== 'open') return { mergeable: null, state: 'unknown' };
    if (p.mergeSha === null) return { mergeable: false, state: 'dirty' };
    if (p.draft) return { mergeable: true, state: 'draft' };
    const blocked =
      (p.base.ref === repo.defaultBranch && this.#gh.checks.requiredAt(repo, p.head.sha).verdict !== 'pass') ||
      this.changesRequested(repo, issue).length > 0 ||
      [...repo.threads.values()].some((t) => t.pull === issue.number && !t.isResolved);
    return { mergeable: true, state: blocked ? 'blocked' : 'clean' };
  }

  /** Who asked for changes and has not since approved or been dismissed: each reviewer's latest review counts. */
  changesRequested(repo: Repository, issue: Issue): Account[] {
    const latest = new Map<number, Review>();
    for (const review of repo.reviews.filter((r) => r.pull === issue.number && r.state !== 'COMMENTED'))
      latest.set(review.user.id, review);
    return [...latest.values()].filter((r) => r.state === 'CHANGES_REQUESTED').map((r) => r.user);
  }

  /** What a pull request changes, from where its head left its base. */
  #counts(repo: Repository, issue: Issue) {
    const p = issue.pull;
    if (!p) return { commits: 0, files: 0, additions: 0, deletions: 0 };
    const base = repo.git.mergeBase(p.base.sha, p.head.sha);
    const files = base ? repo.git.diff(base, p.head.sha) : [];
    return {
      commits: repo.git.between(base, p.head.sha).length,
      files: files.length,
      additions: files.reduce((n, f) => n + f.additions, 0),
      deletions: files.reduce((n, f) => n + f.deletions, 0),
    };
  }

  /** A pull request in GitHub's REST shape. */
  shape(repo: Repository, issue: Issue) {
    return shapes.pull(repo, issue, this.mergeable(repo, issue), this.#counts(repo, issue));
  }

  /** The same, as a list names one: GitHub leaves out what it works out for a single pull request. */
  listShape(repo: Repository, issue: Issue) {
    const {
      merged: _merged,
      mergeable: _mergeable,
      rebaseable: _rebaseable,
      mergeable_state: _state,
      merged_by: _by,
      comments: _comments,
      review_comments: _reviews,
      maintainer_can_modify: _modify,
      commits: _commits,
      additions: _additions,
      deletions: _deletions,
      changed_files: _files,
      ...rest
    } = shapes.pull(
      repo,
      issue,
      { mergeable: null, state: 'unknown' },
      { commits: 0, files: 0, additions: 0, deletions: 0 },
    );
    return rest;
  }

  // ─── Changing ──────────────────────────────────────────────────────────────────────────────────────────────────

  #record(repo: Repository, issue: number, event: string, actor: Account | null, extra: Partial<IssueEvent> = {}) {
    const id = this.#gh.nextId();
    const record: IssueEvent = {
      id,
      nodeId: shapes.nodeId('IE', id),
      issue,
      event,
      actor,
      createdAt: this.#gh.now(),
      ...extra,
    };
    repo.events.push(record);
    return record;
  }

  /** A pull request event, in GitHub's payload shape, after the change it says. */
  #emitPull(repo: Repository, issue: Issue, action: string, sender: Account, extra: Record<string, unknown> = {}) {
    if (!PULL_ACTIONS.has(action) && action !== 'ready_for_review' && action !== 'converted_to_draft') return;
    this.#gh.emit(
      'pull_request',
      repo,
      { action, number: issue.number, pull_request: this.shape(repo, issue), ...extra },
      sender,
    );
  }

  /** Makes a label if the repository has none of that name. */
  label(repo: Repository, name: string, color = 'ededed', description: string | null = null): Label {
    const existing = repo.labels.get(name);
    if (existing) return existing;
    const id = this.#gh.nextId();
    const made: Label = { id, nodeId: shapes.nodeId('LA', id), name, color, description };
    repo.labels.set(name, made);
    return made;
  }

  #newIssue(repo: Repository, fields: { title: string; body: string | null; user: Account }): Issue {
    const id = this.#gh.nextId();
    const issue: Issue = {
      number: repo.nextNumber++,
      id,
      nodeId: shapes.nodeId('I', id),
      title: fields.title,
      body: fields.body,
      state: 'open',
      stateReason: null,
      user: fields.user,
      labels: [],
      assignees: [],
      createdAt: this.#gh.now(),
      updatedAt: this.#gh.now(),
      closedAt: null,
      closedBy: null,
      locked: false,
      pull: undefined,
    };
    repo.issues.set(issue.number, issue);
    return issue;
  }

  openIssue(
    repo: Repository,
    fields: { title: string; body?: string | null; labels?: string[] },
    user: Account,
  ): Issue {
    if (!fields.title)
      throw new Refusal(422, 'Validation Failed', [{ resource: 'Issue', code: 'missing_field', field: 'title' }]);
    const issue = this.#newIssue(repo, { title: fields.title, body: fields.body ?? null, user });
    if (fields.labels?.length) this.addLabels(repo, issue, fields.labels, user);
    return issue;
  }

  /**
   * Opens a pull request from a branch of the repository into another, as GitHub validates one: both branches there,
   * something between them, and no other open pull request between the same two.
   */
  openPull(
    repo: Repository,
    fields: { head: string; base: string; title: string; body?: string | null; draft?: boolean },
    user: Account,
  ): Issue {
    const head = fields.head.includes(':') ? fields.head.slice(fields.head.indexOf(':') + 1) : fields.head;
    const headSha = repo.git.resolve(`refs/heads/${head}`);
    const baseSha = repo.git.resolve(`refs/heads/${fields.base}`);
    const invalid = (field: string) =>
      new Refusal(422, 'Validation Failed', [{ resource: 'PullRequest', field, code: 'invalid' }]);
    if (!headSha) throw invalid('head');
    if (!baseSha) throw invalid('base');
    if (!fields.title)
      throw new Refusal(422, 'Validation Failed', [{ resource: 'PullRequest', code: 'missing_field', field: 'title' }]);
    const existing = [...repo.issues.values()].find(
      (i) => i.pull && i.state === 'open' && i.pull.head.ref === head && i.pull.base.ref === fields.base,
    );
    if (existing) {
      throw new Refusal(422, 'Validation Failed', [
        {
          resource: 'PullRequest',
          code: 'custom',
          message: `A pull request already exists for ${repo.owner}:${head}.`,
        },
      ]);
    }
    if (repo.git.isAncestor(headSha, baseSha)) {
      throw new Refusal(422, 'Validation Failed', [
        { resource: 'PullRequest', code: 'custom', message: `No commits between ${fields.base} and ${head}` },
      ]);
    }
    const issue = this.#newIssue(repo, { title: fields.title, body: fields.body ?? null, user });
    issue.pull = {
      head: { ref: head, sha: headSha, repo: repo.fullName },
      base: { ref: fields.base, sha: baseSha },
      draft: fields.draft ?? false,
      mergedAt: null,
      mergedBy: null,
      mergeCommitSha: null,
      mergeSha: null,
      maintainerCanModify: false,
      requestedReviewers: [],
    };
    this.refresh(repo, issue);
    this.#emitPull(repo, issue, 'opened', user);
    return issue;
  }

  /** `refs/pull/<n>/head`, and `refs/pull/<n>/merge` when the head merges cleanly into the base as it is now. */
  refresh(repo: Repository, issue: Issue): void {
    const p = issue.pull;
    if (!p) return;
    const base = repo.git.resolve(`refs/heads/${p.base.ref}`);
    if (base) p.base.sha = base;
    repo.git.updateRef(`refs/pull/${issue.number}/head`, p.head.sha);
    if (issue.state !== 'open') return;
    const merged = repo.git.mergeTree(p.base.sha, p.head.sha);
    if ('conflicts' in merged) {
      p.mergeSha = null;
      repo.git.deleteRef(`refs/pull/${issue.number}/merge`);
      return;
    }
    // GitHub's test merge is its own commit; it is never signed, and nothing reaches it but this ref.
    const sha = repo.git.commitTree(merged.tree, [p.base.sha, p.head.sha], `Merge ${p.head.sha} into ${p.base.sha}`, {
      name: 'GitHub',
      email: 'noreply@github.com',
    });
    p.mergeSha = sha;
    repo.git.updateRef(`refs/pull/${issue.number}/merge`, sha);
  }

  edit(
    repo: Repository,
    issue: Issue,
    change: {
      title?: string;
      body?: string | null;
      state?: 'open' | 'closed';
      state_reason?: string | null;
      base?: string;
    },
    actor: Account,
  ): void {
    const changes: Record<string, { from: unknown }> = {};
    if (change.title !== undefined && change.title !== issue.title) {
      this.#record(repo, issue.number, 'renamed', actor, { rename: { from: issue.title, to: change.title } });
      changes.title = { from: issue.title };
      issue.title = change.title;
    }
    if (change.body !== undefined && change.body !== issue.body) {
      changes.body = { from: issue.body };
      issue.body = change.body;
    }
    if (change.base !== undefined && issue.pull && change.base !== issue.pull.base.ref) {
      if (!repo.git.resolve(`refs/heads/${change.base}`)) {
        throw new Refusal(422, 'Validation Failed', [{ resource: 'PullRequest', field: 'base', code: 'invalid' }]);
      }
      changes.base = { from: { ref: issue.pull.base.ref } };
      this.#record(repo, issue.number, 'base_ref_changed', actor);
      issue.pull.base.ref = change.base;
      this.refresh(repo, issue);
    }
    if (Object.keys(changes).length) {
      issue.updatedAt = this.#gh.now();
      if (issue.pull) this.#emitPull(repo, issue, 'edited', actor, { changes });
    }
    if (change.state === 'closed' && issue.state === 'open') {
      const reason = change.state_reason === 'not_planned' ? 'not_planned' : 'completed';
      this.close(repo, issue, actor, reason);
    } else if (change.state === 'open' && issue.state === 'closed') this.reopen(repo, issue, actor);
  }

  close(repo: Repository, issue: Issue, actor: Account, reason: 'completed' | 'not_planned' = 'completed'): void {
    if (issue.state === 'closed') return;
    issue.state = 'closed';
    issue.stateReason = issue.pull ? null : reason;
    issue.closedAt = this.#gh.now();
    issue.closedBy = actor;
    issue.updatedAt = this.#gh.now();
    this.#record(repo, issue.number, 'closed', actor);
    if (issue.pull) {
      // Closed while queued: GitHub takes it out, naming its own bot.
      this.#gh.queue.remove(repo, issue.number, 'MANUAL', MERGE_QUEUE_BOT);
      repo.git.deleteRef(`refs/pull/${issue.number}/merge`);
      issue.pull.mergeSha = null;
      this.#emitPull(repo, issue, 'closed', actor);
    }
  }

  reopen(repo: Repository, issue: Issue, actor: Account): void {
    if (issue.state === 'open') return;
    if (issue.pull?.mergedAt)
      throw new Refusal(422, 'Validation Failed', [
        {
          resource: 'PullRequest',
          code: 'custom',
          field: 'state',
          message: 'state cannot be changed. The pull request has been merged.',
        },
      ]);
    if (issue.pull) {
      const head = repo.git.resolve(`refs/heads/${issue.pull.head.ref}`);
      if (!head) {
        throw new Refusal(422, 'Validation Failed', [
          {
            resource: 'PullRequest',
            code: 'custom',
            field: 'state',
            message: 'state cannot be changed. The head branch has been deleted.',
          },
        ]);
      }
      issue.pull.head.sha = head;
    }
    issue.state = 'open';
    issue.stateReason = 'reopened';
    issue.closedAt = null;
    issue.closedBy = null;
    issue.updatedAt = this.#gh.now();
    this.#record(repo, issue.number, 'reopened', actor);
    if (issue.pull) {
      this.refresh(repo, issue);
      this.#emitPull(repo, issue, 'reopened', actor);
    }
  }

  /** The merge queue's merge of a pull request, as the commit it put on the base. */
  merged(repo: Repository, issue: Issue, commit: string, by: Account): void {
    const p = issue.pull;
    if (!p) return;
    const now = this.#gh.now();
    p.mergedAt = now;
    p.mergedBy = by;
    p.mergeCommitSha = commit;
    issue.state = 'closed';
    issue.closedAt = now;
    issue.closedBy = by;
    issue.updatedAt = now;
    this.#record(repo, issue.number, 'merged', by, { commitId: commit });
    this.#record(repo, issue.number, 'closed', by, { commitId: commit });
    repo.git.deleteRef(`refs/pull/${issue.number}/merge`);
    this.#emitPull(repo, issue, 'closed', by);
    // The repository deletes a merged branch, as its settings ask.
    if (repo.git.resolve(`refs/heads/${p.head.ref}`) === p.head.sha && p.head.ref !== repo.defaultBranch) {
      this.#gh.moveRef(repo, `refs/heads/${p.head.ref}`, null, by);
      this.#record(repo, issue.number, 'head_ref_deleted', by);
    }
  }

  setDraft(repo: Repository, issue: Issue, draft: boolean, actor: Account): void {
    if (!issue.pull || issue.pull.draft === draft) return;
    issue.pull.draft = draft;
    issue.updatedAt = this.#gh.now();
    this.#record(repo, issue.number, draft ? 'convert_to_draft' : 'ready_for_review', actor);
    this.#emitPull(repo, issue, draft ? 'converted_to_draft' : 'ready_for_review', actor);
  }

  /**
   * The pull requests just opened through the API that GitHub's labels do not know yet. It has once answered 422 to the
   * label of one it had made a second before (28 December 2026, on the factory's copy). The fake does so every time, to
   * the first label asked for in the second a pull request is opened, so code that takes it for a refusal fails here.
   */
  readonly #unknown = new Set<Issue>();

  addLabels(repo: Repository, issue: Issue, names: string[], actor: Account): void {
    for (const name of names) {
      if (issue.labels.includes(name)) continue;
      const label = this.label(repo, name);
      issue.labels.push(name);
      issue.updatedAt = this.#gh.now();
      this.#record(repo, issue.number, 'labeled', actor, { label: { name, color: label.color } });
      if (issue.pull) this.#emitPull(repo, issue, 'labeled', actor, { label: shapes.label(label) });
    }
  }

  removeLabel(repo: Repository, issue: Issue, name: string, actor: Account): void {
    if (!issue.labels.includes(name)) throw new Refusal(404, 'Label does not exist');
    const label = this.label(repo, name);
    issue.labels = issue.labels.filter((l) => l !== name);
    issue.updatedAt = this.#gh.now();
    this.#record(repo, issue.number, 'unlabeled', actor, { label: { name, color: label.color } });
    if (issue.pull) this.#emitPull(repo, issue, 'unlabeled', actor, { label: shapes.label(label) });
  }

  comment(repo: Repository, issue: Issue, body: string, user: Account): Comment {
    if (!body)
      throw new Refusal(422, 'Validation Failed', [{ resource: 'IssueComment', code: 'missing_field', field: 'body' }]);
    const id = this.#gh.nextId();
    const made: Comment = {
      id,
      nodeId: shapes.nodeId('IC', id),
      issue: issue.number,
      user,
      body,
      createdAt: this.#gh.now(),
      updatedAt: this.#gh.now(),
    };
    repo.comments.push(made);
    issue.updatedAt = this.#gh.now();
    this.#gh.emit(
      'issue_comment',
      repo,
      { action: 'created', issue: shapes.issue(repo, issue), comment: shapes.comment(repo, made) },
      user,
    );
    return made;
  }

  /**
   * A review, as GitHub takes one: no approval or request for changes of one's own pull request, a comment on a line
   * of a file the pull request changes opening a thread.
   */
  review(
    repo: Repository,
    issue: Issue,
    fields: {
      event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
      body?: string;
      commitId?: string;
      comments?: { path: string; line?: number; side?: 'LEFT' | 'RIGHT'; body: string }[];
    },
    user: Account,
  ): Review {
    const p = issue.pull;
    if (!p) throw notFound();
    if (issue.state !== 'open')
      throw new Refusal(422, 'Unprocessable Entity', [{ message: 'Can not review a closed pull request' }]);
    if (fields.event !== 'COMMENT' && issue.user.id === user.id) {
      const verb = fields.event === 'APPROVE' ? 'approve' : 'request changes on';
      throw new Refusal(422, 'Unprocessable Entity', [`Review Can not ${verb} your own pull request`]);
    }
    if (fields.event === 'REQUEST_CHANGES' && !fields.body) {
      throw new Refusal(422, 'Unprocessable Entity', ['Review body is required when requesting changes']);
    }
    const commitId = fields.commitId ?? p.head.sha;
    const id = this.#gh.nextId();
    const state =
      fields.event === 'APPROVE' ? 'APPROVED' : fields.event === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'COMMENTED';
    const made: Review = {
      id,
      nodeId: shapes.nodeId('PRR', id),
      pull: issue.number,
      user,
      state,
      body: fields.body ?? '',
      commitId,
      submittedAt: this.#gh.now(),
    };
    repo.reviews.push(made);
    const base = repo.git.mergeBase(p.base.sha, commitId);
    const changed = new Set(base ? repo.git.diff(base, commitId).map((f) => f.filename) : []);
    for (const c of fields.comments ?? []) {
      if (!changed.has(c.path)) {
        throw new Refusal(422, 'Unprocessable Entity', [`Path could not be resolved: ${c.path}`]);
      }
      const threadId = shapes.nodeId('PRRT', this.#gh.nextId());
      repo.threads.set(threadId, {
        id: threadId,
        pull: issue.number,
        path: c.path,
        line: c.line ?? null,
        originalLine: c.line ?? null,
        isResolved: false,
        resolvedBy: null,
      });
      const commentId = this.#gh.nextId();
      const comment: ReviewComment = {
        id: commentId,
        nodeId: shapes.nodeId('PRRC', commentId),
        pull: issue.number,
        reviewId: id,
        thread: threadId,
        path: c.path,
        line: c.line ?? null,
        originalLine: c.line ?? null,
        side: c.side ?? 'RIGHT',
        body: c.body,
        user,
        commitId,
        createdAt: this.#gh.now(),
        inReplyTo: null,
      };
      repo.reviewComments.push(comment);
    }
    issue.updatedAt = this.#gh.now();
    this.#gh.emit(
      'pull_request_review',
      repo,
      { action: 'submitted', review: this.#reviewPayload(repo, made), pull_request: this.shape(repo, issue) },
      user,
    );
    return made;
  }

  #reviewPayload(repo: Repository, review: Review) {
    return { ...shapes.review(repo, review), state: review.state.toLowerCase() };
  }

  dismiss(repo: Repository, issue: Issue, review: Review, message: string | null, actor: Account): void {
    if (review.state !== 'APPROVED' && review.state !== 'CHANGES_REQUESTED') {
      throw new Refusal(422, 'Unprocessable Entity', ['Can not dismiss a commented pull request review']);
    }
    const was = review.state;
    review.state = 'DISMISSED';
    this.#record(repo, issue.number, 'review_dismissed', actor, {
      dismissedReview: { state: was.toLowerCase(), review_id: review.id, dismissal_message: message },
    });
    this.#gh.emit(
      'pull_request_review',
      repo,
      { action: 'dismissed', review: this.#reviewPayload(repo, review), pull_request: this.shape(repo, issue) },
      actor,
    );
  }

  /** A reply on a review thread: a review comment in the same thread, under a review of its own. */
  reply(repo: Repository, threadId: string, body: string, user: Account): ReviewComment {
    const thread = repo.threads.get(threadId);
    if (!thread) throw notFound();
    const first = repo.reviewComments.find((c) => c.thread === threadId);
    const id = this.#gh.nextId();
    const comment: ReviewComment = {
      id,
      nodeId: shapes.nodeId('PRRC', id),
      pull: thread.pull,
      reviewId: first?.reviewId ?? 0,
      thread: threadId,
      path: thread.path,
      line: thread.line,
      originalLine: thread.originalLine,
      side: 'RIGHT',
      body,
      user,
      commitId: first?.commitId ?? '',
      createdAt: this.#gh.now(),
      inReplyTo: first?.id ?? null,
    };
    repo.reviewComments.push(comment);
    return comment;
  }

  /**
   * What follows a branch's move for the pull requests on it: each open one from it takes the new head (or closes,
   * when it is gone); each open one into it has its test merge made again.
   */
  branchMoved(repo: Repository, branch: string, before: string, after: string, pusher: Account | undefined): void {
    const actor = pusher ?? MARTIN;
    for (const issue of [...repo.issues.values()]) {
      const p = issue.pull;
      if (!p || issue.state !== 'open') continue;
      if (p.head.ref === branch && p.head.repo === repo.fullName) {
        if (after === ZERO) {
          this.#record(repo, issue.number, 'head_ref_deleted', actor);
          this.close(repo, issue, actor);
          continue;
        }
        if (p.head.sha === after) continue;
        const old = p.head.sha;
        p.head.sha = after;
        issue.updatedAt = this.#gh.now();
        if (before !== ZERO && !repo.git.isAncestor(before, after)) {
          this.#record(repo, issue.number, 'head_ref_force_pushed', actor, { beforeSha: before, afterSha: after });
        }
        this.#gh.queue.remove(repo, issue.number, 'MANUAL', actor);
        if (p.base.ref === repo.defaultBranch && this.#dismissesStale(repo)) {
          for (const review of repo.reviews.filter((r) => r.pull === issue.number && r.state === 'APPROVED')) {
            this.dismiss(repo, issue, review, 'The pull request was updated, and the approval is stale.', actor);
          }
        }
        this.refresh(repo, issue);
        this.#emitPull(repo, issue, 'synchronize', actor, { before: old, after });
      } else if (p.base.ref === branch && after !== ZERO) {
        this.refresh(repo, issue);
      }
    }
  }

  #dismissesStale(repo: Repository): boolean {
    return repo.rulesets.some((r) =>
      r.rules.some(
        (rule) =>
          rule.type === 'pull_request' &&
          (rule.parameters as { dismiss_stale_reviews_on_push?: boolean })?.dismiss_stale_reviews_on_push,
      ),
    );
  }

  /** An issue's timeline, as `/issues/{n}/timeline` gives it: its events, comments and reviews, oldest first. */
  timeline(repo: Repository, issue: Issue) {
    const items: { at: number; id: number; item: Record<string, unknown> }[] = [];
    for (const e of repo.events.filter((e) => e.issue === issue.number)) {
      const item: Record<string, unknown> = shapes.event(repo, e);
      if (e.event === 'head_ref_force_pushed') Object.assign(item, { before: e.beforeSha, after: e.afterSha });
      items.push({ at: e.createdAt, id: e.id, item });
    }
    for (const c of repo.comments.filter((c) => c.issue === issue.number)) {
      items.push({
        at: c.createdAt,
        id: c.id,
        item: { event: 'commented', actor: shapes.user(c.user), ...shapes.comment(repo, c) },
      });
    }
    for (const r of repo.reviews.filter((r) => r.pull === issue.number)) {
      items.push({
        at: r.submittedAt,
        id: r.id,
        item: { event: 'reviewed', ...shapes.review(repo, r), state: r.state.toLowerCase() },
      });
    }
    return items.sort((a, b) => a.at - b.at || a.id - b.id).map((i) => i.item);
  }

  // ─── REST ──────────────────────────────────────────────────────────────────────────────────────────────────────

  routes(): Route[] {
    const gh = this.#gh;
    const repoOf = (call: Call) => gh.repo(call.repo as string);
    const read = (call: Call, permission: string) => {
      const repo = repoOf(call);
      gh.demand(call.caller, repo, permission, 'read');
      return repo;
    };
    const write = (call: Call, permission: string) => {
      const repo = repoOf(call);
      gh.demand(call.caller, repo, permission, 'write');
      return { repo, actor: gh.actorOf(call.caller) };
    };
    /** A write to an issue or a pull request: `issues` for an issue, `pull_requests` for a pull request, as GitHub asks. */
    const writeIssue = (call: Call) => {
      const repo = repoOf(call);
      const issue = this.issue(repo, call.params.issue_number as string);
      gh.demand(call.caller, repo, issue.pull ? 'pull_requests' : 'issues', 'write');
      return { repo, issue, actor: gh.actorOf(call.caller) };
    };
    /**
     * A read of one issue or pull request, or what is on it (comments, events, timeline): `issues` reads either, and
     * `pull_requests` a pull request, as GitHub lets a token with either read a pull request through the issues API.
     */
    const readIssue = (call: Call) => {
      const repo = repoOf(call);
      const issue = this.issue(repo, call.params.issue_number as string);
      try {
        gh.demand(call.caller, repo, 'issues', 'read');
      } catch (refusal) {
        if (!issue.pull) throw refusal;
        gh.demand(call.caller, repo, 'pull_requests', 'read');
      }
      return { repo, issue };
    };
    const direction = (call: Call, fallback: 'asc' | 'desc') =>
      (call.query.get('direction') ?? fallback) === 'asc' ? 1 : -1;
    const sortBy = <T>(items: T[], key: (t: T) => number, sign: number) =>
      [...items].sort((a, b) => sign * (key(a) - key(b)));

    return [
      // Pull requests.
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/pulls',
        about: 'list pull requests',
        handler: (call) => {
          const repo = read(call, 'pull_requests');
          const state = call.query.get('state') ?? 'open';
          const head = call.query.get('head');
          const base = call.query.get('base');
          let pulls = [...repo.issues.values()].filter((i) => i.pull);
          if (state !== 'all') pulls = pulls.filter((i) => i.state === state);
          if (head) {
            const [owner, ...rest] = head.split(':');
            const branch = rest.join(':');
            pulls = pulls.filter((i) =>
              rest.length ? owner === repo.owner && i.pull?.head.ref === branch : i.pull?.head.ref === head,
            );
          }
          if (base) pulls = pulls.filter((i) => i.pull?.base.ref === base);
          const sort = call.query.get('sort') ?? 'created';
          const sign = direction(call, sort === 'created' || !call.query.get('sort') ? 'desc' : 'asc');
          pulls = sortBy(pulls, (i) => (sort === 'updated' ? i.updatedAt : i.createdAt) * 1e6 + i.number, sign);
          return paged(
            call,
            pulls.map((i) => this.listShape(repo, i)),
          );
        },
      },
      {
        method: 'POST',
        path: '/repos/{owner}/{repo}/pulls',
        about: 'open a pull request',
        handler: (call) => {
          const { repo, actor } = write(call, 'pull_requests');
          const body = bodyOf(call);
          if (call.caller.kind === 'job') {
            throw new Refusal(403, 'GitHub Actions is not permitted to create or approve pull requests.');
          }
          const issue = this.openPull(
            repo,
            {
              head: String(body.head ?? ''),
              base: String(body.base ?? ''),
              title: String(body.title ?? ''),
              body: (body.body as string | undefined) ?? null,
              draft: body.draft === true,
            },
            actor,
          );
          this.#unknown.add(issue);
          return json(this.shape(repo, issue), 201);
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/pulls/{pull_number}',
        about: 'one pull request',
        handler: (call) => {
          const repo = read(call, 'pull_requests');
          return conditional(call, this.shape(repo, this.pull(repo, call.params.pull_number as string)));
        },
      },
      {
        method: 'PATCH',
        path: '/repos/{owner}/{repo}/pulls/{pull_number}',
        about: 'edit, close or reopen a pull request',
        handler: (call) => {
          const { repo, actor } = write(call, 'pull_requests');
          const issue = this.pull(repo, call.params.pull_number as string);
          const body = bodyOf(call);
          this.edit(
            repo,
            issue,
            {
              ...(typeof body.title === 'string' && { title: body.title }),
              ...(body.body !== undefined && { body: body.body as string | null }),
              ...((body.state === 'open' || body.state === 'closed') && { state: body.state }),
              ...(typeof body.base === 'string' && { base: body.base }),
            },
            actor,
          );
          return json(this.shape(repo, issue));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/pulls/{pull_number}/files',
        about: "a pull request's files",
        handler: (call) => {
          const repo = read(call, 'pull_requests');
          const p = this.pull(repo, call.params.pull_number as string).pull;
          if (!p) throw notFound();
          const base = repo.git.mergeBase(p.base.sha, p.head.sha);
          const files = base ? repo.git.diff(base, p.head.sha).slice(0, 3000) : [];
          return paged(
            call,
            files.map((f) => shapes.file(repo, f, p.head.sha)),
          );
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/pulls/{pull_number}/commits',
        about: "a pull request's commits",
        handler: (call) => {
          const repo = read(call, 'pull_requests');
          const p = this.pull(repo, call.params.pull_number as string).pull;
          if (!p) throw notFound();
          const base = repo.git.mergeBase(p.base.sha, p.head.sha);
          const commits = repo.git.between(base, p.head.sha).slice(0, 250);
          return paged(
            call,
            commits.map((sha) => shapes.commit(repo, gh.commitOf(repo, sha), gh.signed.has(sha), gh.match)),
          );
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/pulls/{pull_number}/reviews',
        about: "a pull request's reviews",
        handler: (call) => {
          const repo = read(call, 'pull_requests');
          const issue = this.pull(repo, call.params.pull_number as string);
          return paged(
            call,
            repo.reviews.filter((r) => r.pull === issue.number).map((r) => shapes.review(repo, r)),
          );
        },
      },
      {
        method: 'POST',
        path: '/repos/{owner}/{repo}/pulls/{pull_number}/reviews',
        about: 'review a pull request',
        handler: (call) => {
          const { repo, actor } = write(call, 'pull_requests');
          const issue = this.pull(repo, call.params.pull_number as string);
          const body = bodyOf(call);
          const event = (body.event as string | undefined) ?? 'COMMENT';
          if (call.caller.kind === 'job' && event === 'APPROVE') {
            throw new Refusal(422, 'Unprocessable Entity', [
              'GitHub Actions is not permitted to approve pull requests.',
            ]);
          }
          const made = this.review(
            repo,
            issue,
            {
              event: event as 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT',
              body: (body.body as string | undefined) ?? '',
              ...(typeof body.commit_id === 'string' && { commitId: body.commit_id }),
              comments:
                (body.comments as
                  | { path: string; line?: number; side?: 'LEFT' | 'RIGHT'; body: string }[]
                  | undefined) ?? [],
            },
            actor,
          );
          return json(shapes.review(repo, made));
        },
      },
      {
        method: 'PUT',
        path: '/repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}/dismissals',
        about: 'dismiss a review',
        handler: (call) => {
          const { repo, actor } = write(call, 'pull_requests');
          const issue = this.pull(repo, call.params.pull_number as string);
          const review = repo.reviews.find((r) => r.id === Number(call.params.review_id) && r.pull === issue.number);
          if (!review) throw notFound();
          this.dismiss(repo, issue, review, (bodyOf(call).message as string | undefined) ?? null, actor);
          return json(shapes.review(repo, review));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/pulls/{pull_number}/comments',
        about: "a pull request's review comments",
        handler: (call) => {
          const repo = read(call, 'pull_requests');
          const issue = this.pull(repo, call.params.pull_number as string);
          return paged(
            call,
            repo.reviewComments
              .filter((c) => c.pull === issue.number)
              .map((c) => ({
                id: c.id,
                node_id: c.nodeId,
                pull_request_review_id: c.reviewId,
                path: c.path,
                line: c.line,
                original_line: c.originalLine,
                side: c.side,
                body: c.body,
                user: shapes.user(c.user),
                commit_id: c.commitId,
                created_at: iso(c.createdAt),
                updated_at: iso(c.createdAt),
                in_reply_to_id: c.inReplyTo ?? undefined,
              })),
          );
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/commits/{commit_sha}/pulls',
        about: 'pull requests with a commit',
        handler: (call) => {
          const repo = read(call, 'pull_requests');
          const sha = call.params.commit_sha as string;
          const pulls = [...repo.issues.values()].filter((i) => {
            const p = i.pull;
            if (!p) return false;
            if (p.mergeCommitSha === sha || p.head.sha === sha) return true;
            return (
              i.state === 'open' &&
              repo.git.has(sha) &&
              repo.git.isAncestor(sha, p.head.sha) &&
              !repo.git.isAncestor(sha, p.base.sha)
            );
          });
          return paged(
            call,
            pulls.map((i) => this.listShape(repo, i)),
          );
        },
      },
      // Issues, and what pull requests share with them.
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/issues',
        about: 'list issues and pull requests',
        handler: (call) => {
          const repo = read(call, 'issues');
          const state = call.query.get('state') ?? 'open';
          let issues = [...repo.issues.values()];
          if (state !== 'all') issues = issues.filter((i) => i.state === state);
          const labels = call.query.get('labels');
          if (labels) {
            const wanted = labels
              .split(',')
              .map((l) => l.trim())
              .filter(Boolean);
            issues = issues.filter((i) => wanted.every((l) => i.labels.includes(l)));
          }
          const creator = call.query.get('creator');
          if (creator) issues = issues.filter((i) => i.user.login === creator);
          const since = call.query.get('since');
          if (since) issues = issues.filter((i) => i.updatedAt >= Date.parse(since));
          const sort = call.query.get('sort') ?? 'created';
          issues = sortBy(
            issues,
            (i) => (sort === 'updated' ? i.updatedAt : i.createdAt) * 1e6 + i.number,
            direction(call, 'desc'),
          );
          return paged(
            call,
            issues.map((i) => shapes.issue(repo, i)),
          );
        },
      },
      {
        method: 'POST',
        path: '/repos/{owner}/{repo}/issues',
        about: 'open an issue',
        handler: (call) => {
          const { repo, actor } = write(call, 'issues');
          const body = bodyOf(call);
          const issue = this.openIssue(
            repo,
            {
              title: String(body.title ?? ''),
              body: (body.body as string | undefined) ?? null,
              labels: (body.labels as string[] | undefined) ?? [],
            },
            actor,
          );
          return json(shapes.issue(repo, issue), 201);
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/issues/{issue_number}',
        about: 'one issue or pull request',
        handler: (call) => {
          const { repo, issue } = readIssue(call);
          return conditional(call, shapes.issue(repo, issue));
        },
      },
      {
        method: 'PATCH',
        path: '/repos/{owner}/{repo}/issues/{issue_number}',
        about: 'edit, close or reopen an issue',
        handler: (call) => {
          const { repo, issue, actor } = writeIssue(call);
          const body = bodyOf(call);
          this.edit(
            repo,
            issue,
            {
              ...(typeof body.title === 'string' && { title: body.title }),
              ...(body.body !== undefined && { body: body.body as string | null }),
              ...((body.state === 'open' || body.state === 'closed') && { state: body.state }),
              ...(body.state_reason !== undefined && { state_reason: body.state_reason as string | null }),
            },
            actor,
          );
          if (Array.isArray(body.labels)) {
            const wanted = (body.labels as (string | { name: string })[]).map((l) =>
              typeof l === 'string' ? l : l.name,
            );
            for (const name of issue.labels.filter((l) => !wanted.includes(l)))
              this.removeLabel(repo, issue, name, actor);
            this.addLabels(repo, issue, wanted, actor);
          }
          return json(shapes.issue(repo, issue));
        },
      },
      {
        method: 'POST',
        path: '/repos/{owner}/{repo}/issues/{issue_number}/labels',
        about: 'label an issue or pull request',
        handler: (call) => {
          const { repo, issue, actor } = writeIssue(call);
          if (this.#unknown.delete(issue) && this.#gh.now() - issue.createdAt < 1000)
            throw new Refusal(422, 'Validation Failed', [
              { message: `Could not resolve to a node with the global id of '${issue.nodeId}'.` },
            ]);
          const body = call.body;
          const names = (Array.isArray(body) ? body : ((bodyOf(call).labels as unknown[]) ?? [])).map((l) =>
            typeof l === 'string' ? l : String((l as { name?: unknown }).name),
          );
          this.addLabels(repo, issue, names, actor);
          return json(shapes.labelsOf(repo, issue.labels));
        },
      },
      {
        method: 'DELETE',
        path: '/repos/{owner}/{repo}/issues/{issue_number}/labels/{name}',
        about: 'take a label off',
        handler: (call) => {
          const { repo, issue, actor } = writeIssue(call);
          this.removeLabel(repo, issue, call.params.name as string, actor);
          return json(shapes.labelsOf(repo, issue.labels));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/issues/{issue_number}/comments',
        about: "an issue's comments",
        handler: (call) => {
          const { repo, issue } = readIssue(call);
          const since = call.query.get('since');
          const comments = repo.comments.filter(
            (c) => c.issue === issue.number && (!since || c.updatedAt >= Date.parse(since)),
          );
          return paged(
            call,
            comments.map((c) => shapes.comment(repo, c)),
          );
        },
      },
      {
        method: 'POST',
        path: '/repos/{owner}/{repo}/issues/{issue_number}/comments',
        about: 'comment on an issue or pull request',
        handler: (call) => {
          const { repo, issue, actor } = writeIssue(call);
          const made = this.comment(repo, issue, String(bodyOf(call).body ?? ''), actor);
          return json(shapes.comment(repo, made), 201);
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/issues/{issue_number}/events',
        about: "an issue's events",
        handler: (call) => {
          const { repo, issue } = readIssue(call);
          return paged(
            call,
            repo.events.filter((e) => e.issue === issue.number).map((e) => shapes.event(repo, e)),
          );
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/issues/{issue_number}/timeline',
        about: "an issue's timeline",
        handler: (call) => {
          const { repo, issue } = readIssue(call);
          return paged(call, this.timeline(repo, issue));
        },
      },
      // Labels.
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/labels',
        about: "the repository's labels",
        handler: (call) => {
          const repo = read(call, 'issues');
          return paged(call, [...repo.labels.values()].map(shapes.label));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/labels/{name}',
        about: 'one label',
        handler: (call) => {
          const repo = read(call, 'issues');
          const label = repo.labels.get(call.params.name as string);
          if (!label) throw notFound();
          return json(shapes.label(label));
        },
      },
      {
        method: 'POST',
        path: '/repos/{owner}/{repo}/labels',
        about: 'make a label',
        handler: (call) => {
          const { repo } = write(call, 'issues');
          const body = bodyOf(call);
          const name = String(body.name ?? '');
          if (repo.labels.has(name))
            throw new Refusal(422, 'Validation Failed', [{ resource: 'Label', code: 'already_exists', field: 'name' }]);
          return json(
            shapes.label(
              this.label(repo, name, String(body.color ?? 'ededed'), (body.description as string | undefined) ?? null),
            ),
            201,
          );
        },
      },
      {
        method: 'PATCH',
        path: '/repos/{owner}/{repo}/labels/{name}',
        about: 'change a label',
        handler: (call) => {
          const { repo } = write(call, 'issues');
          const label = repo.labels.get(call.params.name as string);
          if (!label) throw notFound();
          const body = bodyOf(call);
          if (typeof body.color === 'string') label.color = body.color;
          if (body.description !== undefined) label.description = body.description as string | null;
          return json(shapes.label(label));
        },
      },
      {
        method: 'DELETE',
        path: '/repos/{owner}/{repo}/labels/{name}',
        about: 'delete a label',
        handler: (call) => {
          const { repo } = write(call, 'issues');
          if (!repo.labels.delete(call.params.name as string)) throw notFound();
          for (const issue of repo.issues.values()) issue.labels = issue.labels.filter((l) => l !== call.params.name);
          return noContent();
        },
      },
    ];
  }
}

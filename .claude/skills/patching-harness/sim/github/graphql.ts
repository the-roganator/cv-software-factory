/**
 * GitHub's GraphQL API, as far as the factory, its workflows and the harness ask it: a repository's pull requests
 * (their merge queue entry, timeline, review threads, commits and their checks), the merge queue's entries, a commit's
 * blame; and the mutations the worker sends (`createCommitOnBranch`, the queue's, a pull request's draft state, review
 * threads) and the review a person adds.
 *
 * Each query is parsed (`graphql-parse.ts`) and walked over nodes made here from the same records REST answers from, so
 * the two never disagree. A field the nodes do not have fails the query, naming it. GraphQL answers a refusal with a
 * 200 and an `errors` list whose `type` says what kind (FORBIDDEN, NOT_FOUND, STALE_DATA, UNPROCESSABLE), as GitHub's.
 */
import type { Change } from './git.ts';
import type { FakeGitHub } from './github.ts';
import { execute, GraphQLFailure, type Node, parse } from './graphql-parse.ts';
import { error as errorResponse, iso, json, Refusal } from './http.ts';
import type { Issue, IssueEvent, Repository } from './state.ts';
import type { Account, Caller } from './tokens.ts';

/** A connection's page: `first` or `last` of the items, with their count. */
function connection<T>(items: T[], args: Record<string, unknown>, typename = 'Connection') {
  const first = typeof args.first === 'number' ? args.first : undefined;
  const last = typeof args.last === 'number' ? args.last : undefined;
  let nodes = items;
  if (first !== undefined) nodes = nodes.slice(0, first);
  if (last !== undefined) nodes = nodes.slice(Math.max(0, nodes.length - last));
  return {
    __typename: typename,
    totalCount: items.length,
    nodes,
    edges: nodes.map((node) => ({ __typename: 'Edge', node, cursor: '' })),
    pageInfo: {
      __typename: 'PageInfo',
      hasNextPage: nodes.length < items.length && first !== undefined,
      hasPreviousPage: false,
      endCursor: null,
      startCursor: null,
    },
  };
}

/** GraphQL's name for an account: an App's bot without the `[bot]` REST adds. */
const actor = (account: Account | null | undefined): Node | null =>
  account
    ? {
        __typename: account.type === 'Bot' ? 'Bot' : 'User',
        __implements: ['Actor'],
        login: account.login.replace(/\[bot\]$/, ''),
        databaseId: account.id,
        url: `https://github.com/${account.login}`,
      }
    : null;

/** The timeline's item type for each REST event, and the `itemTypes` value that asks for it. */
const TIMELINE: Record<string, string> = {
  added_to_merge_queue: 'AddedToMergeQueueEvent',
  removed_from_merge_queue: 'RemovedFromMergeQueueEvent',
  head_ref_force_pushed: 'HeadRefForcePushedEvent',
  head_ref_deleted: 'HeadRefDeletedEvent',
  labeled: 'LabeledEvent',
  unlabeled: 'UnlabeledEvent',
  closed: 'ClosedEvent',
  reopened: 'ReopenedEvent',
  merged: 'MergedEvent',
  renamed: 'RenamedTitleEvent',
  review_dismissed: 'ReviewDismissedEvent',
  base_ref_changed: 'BaseRefChangedEvent',
  ready_for_review: 'ReadyForReviewEvent',
  convert_to_draft: 'ConvertToDraftEvent',
};
const itemType = (typename: string) => typename.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase();

export class GraphQL {
  readonly #gh: FakeGitHub;

  constructor(gh: FakeGitHub) {
    this.#gh = gh;
  }

  /** Answers a POST to `/graphql` as GitHub does: data, or errors with a 200. */
  answer(caller: Caller, body: unknown): Response {
    if (caller.kind === 'anonymous') return errorResponse(401, 'This endpoint requires you to be authenticated.');
    const { query, variables } = (body ?? {}) as { query?: unknown; variables?: unknown };
    if (typeof query !== 'string')
      return errorResponse(400, 'A query attribute must be specified and must be a string.');
    try {
      const operation = parse(query);
      const root = operation.type === 'mutation' ? this.#mutations(caller) : this.#queries(caller);
      const data = execute(
        root,
        operation.selections,
        (variables as Record<string, unknown>) ?? {},
        operation.fragments,
      );
      return json({ data });
    } catch (thrown) {
      if (thrown instanceof GraphQLFailure)
        return json({ data: null, errors: [{ type: thrown.type, message: thrown.message }] });
      if (thrown instanceof Refusal) {
        const type =
          thrown.status === 403
            ? 'FORBIDDEN'
            : thrown.status === 404
              ? 'NOT_FOUND'
              : thrown.status === 409
                ? 'STALE_DATA'
                : 'UNPROCESSABLE';
        return json({ data: null, errors: [{ type, message: thrown.message }] });
      }
      throw thrown;
    }
  }

  /** The mutations the fake answers, by name. */
  mutationNames(): string[] {
    return Object.keys(this.#mutations({ kind: 'anonymous' })).filter((k) => k !== '__typename');
  }

  // ─── Nodes ─────────────────────────────────────────────────────────────────────────────────────────────────────

  #repository(caller: Caller, repo: Repository): Node {
    this.#gh.demand(caller, repo, 'metadata', 'read');
    return {
      __typename: 'Repository',
      id: repo.nodeId,
      databaseId: repo.id,
      name: repo.name,
      nameWithOwner: repo.fullName,
      owner: { __typename: 'Organization', login: repo.owner },
      url: `https://github.com/${repo.fullName}`,
      isPrivate: repo.private,
      defaultBranchRef: () => this.#ref(repo, repo.defaultBranch),
      ref: ({ qualifiedName }: Record<string, unknown>) =>
        this.#ref(repo, String(qualifiedName).replace(/^refs\/heads\//, '')),
      pullRequest: ({ number }: Record<string, unknown>) => {
        this.#gh.demand(caller, repo, 'pull_requests', 'read');
        const issue = repo.issues.get(Number(number));
        if (!issue?.pull)
          throw new GraphQLFailure(`Could not resolve to a PullRequest with the number of ${number}.`, 'NOT_FOUND');
        return this.#pull(repo, issue);
      },
      issue: ({ number }: Record<string, unknown>) => {
        const issue = repo.issues.get(Number(number));
        if (!issue)
          throw new GraphQLFailure(`Could not resolve to an Issue with the number of ${number}.`, 'NOT_FOUND');
        return this.#pull(repo, issue);
      },
      mergeQueue: ({ branch }: Record<string, unknown>) => {
        if ((branch ?? repo.defaultBranch) !== repo.defaultBranch || !this.#gh.queue.rule(repo)) return null;
        return {
          __typename: 'MergeQueue',
          id: `MQ_${repo.id}`,
          entries: (args: Record<string, unknown>) =>
            connection(
              repo.queue.map((e) => this.#entry(repo, e.pull)).filter(Boolean),
              args,
              'MergeQueueEntryConnection',
            ),
        };
      },
      object: ({ oid, expression }: Record<string, unknown>) => {
        const sha = oid ? String(oid) : repo.git.resolve(String(expression));
        if (!sha || !repo.git.commit(sha)) return null;
        return this.#commit(repo, sha);
      },
    };
  }

  #ref(repo: Repository, branch: string): Node | null {
    const sha = repo.git.resolve(`refs/heads/${branch}`);
    if (!sha) return null;
    return {
      __typename: 'Ref',
      name: branch,
      prefix: 'refs/heads/',
      id: `REF_${repo.id}_${branch}`,
      target: () => this.#commit(repo, sha),
    };
  }

  #commit(repo: Repository, sha: string): Node {
    const gh = this.#gh;
    const commit = gh.commitOf(repo, sha);
    const [headline = '', ...rest] = commit.message.replace(/\n$/, '').split('\n');
    return {
      __typename: 'Commit',
      __implements: ['GitObject'],
      id: `C_${sha}`,
      oid: sha,
      abbreviatedOid: sha.slice(0, 7),
      message: commit.message.replace(/\n$/, ''),
      messageHeadline: headline,
      messageBody: rest.join('\n').trim(),
      committedDate: iso(commit.committer.date),
      authoredDate: iso(commit.author.date),
      url: `https://github.com/${repo.fullName}/commit/${sha}`,
      author: {
        __typename: 'GitActor',
        name: commit.author.name,
        email: commit.author.email,
        user: actor(gh.match(commit.author)),
      },
      committer: {
        __typename: 'GitActor',
        name: commit.committer.name,
        email: commit.committer.email,
        user: actor(gh.match(commit.committer)),
      },
      parents: (args: Record<string, unknown>) =>
        connection(
          commit.parents.map((p) => ({ __typename: 'Commit', oid: p })),
          args,
        ),
      tree: { __typename: 'Tree', oid: commit.tree },
      signature: gh.signed.has(sha) ? { __typename: 'GpgSignature', isValid: true, state: 'VALID' } : null,
      statusCheckRollup: () => this.#rollup(repo, sha),
      checkSuites: (args: Record<string, unknown>) =>
        connection(
          repo.checkSuites
            .filter((s) => s.headSha === sha)
            .map((s) => ({
              __typename: 'CheckSuite',
              databaseId: s.id,
              app: { __typename: 'App', slug: s.app.slug, databaseId: s.app.id },
            })),
          args,
        ),
      associatedPullRequests: (args: Record<string, unknown>) =>
        connection(
          [...repo.issues.values()]
            .filter((i) => i.pull && (i.pull.mergeCommitSha === sha || i.pull.head.sha === sha))
            .map((i) => this.#pull(repo, i)),
          args,
          'PullRequestConnection',
        ),
      blame: ({ path }: Record<string, unknown>) => ({
        __typename: 'Blame',
        ranges: this.#blame(repo, sha, String(path)),
      }),
    };
  }

  /** `git blame` as GraphQL ranges it: each run of lines from one commit. */
  #blame(repo: Repository, sha: string, path: string) {
    let text: string;
    try {
      text = repo.git.text(['blame', '--porcelain', sha, '--', path]);
    } catch {
      throw new GraphQLFailure(`Could not resolve to a blob at ${path}.`, 'NOT_FOUND');
    }
    const ranges: { __typename: string; startingLine: number; endingLine: number; age: number; commit: Node }[] = [];
    for (const line of text.split('\n')) {
      const header = /^([0-9a-f]{40}) \d+ (\d+) (\d+)$/.exec(line);
      if (!header) continue;
      const start = Number(header[2]);
      const count = Number(header[3]);
      ranges.push({
        __typename: 'BlameRange',
        startingLine: start,
        endingLine: start + count - 1,
        age: 1,
        commit: this.#commit(repo, header[1] as string),
      });
    }
    return ranges;
  }

  #rollup(repo: Repository, sha: string): Node | null {
    const runs = repo.checkRuns.filter((c) => c.headSha === sha);
    const statuses = repo.statuses.filter((s) => s.sha === sha);
    if (!runs.length && !statuses.length) return null;
    const latest = new Map<string, (typeof runs)[number]>();
    for (const run of runs) latest.set(`${run.app.id} ${run.name}`, run);
    const latestStatus = new Map<string, (typeof statuses)[number]>();
    for (const status of statuses) latestStatus.set(status.context, status);
    const contexts = [
      ...[...latest.values()].map((c) => ({
        __typename: 'CheckRun',
        databaseId: c.id,
        name: c.name,
        status: c.status.toUpperCase(),
        conclusion: c.conclusion?.toUpperCase() ?? null,
        title: c.output.title,
        summary: c.output.summary,
        text: c.output.text,
        detailsUrl: c.detailsUrl,
        startedAt: iso(c.startedAt),
        completedAt: c.completedAt === null ? null : iso(c.completedAt),
        checkSuite: {
          __typename: 'CheckSuite',
          databaseId: c.suiteId,
          app: { __typename: 'App', slug: c.app.slug, databaseId: c.app.id },
        },
      })),
      ...[...latestStatus.values()].map((s) => ({
        __typename: 'StatusContext',
        context: s.context,
        state: s.state.toUpperCase(),
        description: s.description,
        targetUrl: s.targetUrl,
      })),
    ];
    const failed = contexts.some((c) =>
      'conclusion' in c
        ? ['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED'].includes(String(c.conclusion))
        : c.state === 'FAILURE' || c.state === 'ERROR',
    );
    const pending = contexts.some((c) => ('status' in c ? c.status !== 'COMPLETED' : c.state === 'PENDING'));
    return {
      __typename: 'StatusCheckRollup',
      state: failed ? 'FAILURE' : pending ? 'PENDING' : 'SUCCESS',
      contexts: (args: Record<string, unknown>) => connection(contexts, args, 'StatusCheckRollupContextConnection'),
    };
  }

  #entry(repo: Repository, number: number): Node | null {
    const entry = this.#gh.queue.entry(repo, number);
    if (!entry) return null;
    return {
      __typename: 'MergeQueueEntry',
      id: entry.id,
      position: this.#gh.queue.position(repo, number),
      state: entry.state,
      enqueuedAt: iso(entry.enqueuedAt),
      enqueuer: actor(entry.enqueuer),
      headCommit: entry.sha ? this.#commit(repo, entry.sha) : null,
      baseCommit: entry.baseSha ? this.#commit(repo, entry.baseSha) : null,
      solo: false,
      jump: false,
      pullRequest: () => this.#pull(repo, this.#gh.pulls.pull(repo, number)),
    };
  }

  #timelineItem(repo: Repository, e: IssueEvent): Node | null {
    const typename = TIMELINE[e.event];
    if (!typename) return null;
    const commit = (sha: string | null | undefined) => (sha && repo.git.commit(sha) ? this.#commit(repo, sha) : null);
    return {
      __typename: typename,
      id: e.nodeId,
      createdAt: iso(e.createdAt),
      actor: actor(e.actor),
      reason: e.reason ?? null,
      beforeCommit: commit(e.event === 'head_ref_force_pushed' ? e.beforeSha : e.beforeCommit),
      afterCommit: commit(e.afterSha),
      commit: commit(e.commitId),
      label: e.label ? { __typename: 'Label', name: e.label.name, color: e.label.color } : null,
      currentTitle: e.rename?.to ?? null,
      previousTitle: e.rename?.from ?? null,
      previousReviewState: e.dismissedReview?.state.toUpperCase() ?? null,
      enqueuer: actor(e.actor),
    };
  }

  #pull(repo: Repository, issue: Issue): Node {
    const gh = this.#gh;
    const p = issue.pull;
    const state = issue.state === 'open' ? 'OPEN' : p?.mergedAt ? 'MERGED' : 'CLOSED';
    const mergeable = p ? gh.pulls.mergeable(repo, issue) : undefined;
    return {
      __typename: p ? 'PullRequest' : 'Issue',
      id: issue.nodeId,
      databaseId: issue.id,
      number: issue.number,
      title: issue.title,
      body: issue.body ?? '',
      url: `https://github.com/${repo.fullName}/${p ? 'pull' : 'issues'}/${issue.number}`,
      state,
      createdAt: iso(issue.createdAt),
      updatedAt: iso(issue.updatedAt),
      closedAt: issue.closedAt === null ? null : iso(issue.closedAt),
      closed: issue.state === 'closed',
      author: actor(issue.user),
      labels: (args: Record<string, unknown>) =>
        connection(
          issue.labels.map((name) => ({ __typename: 'Label', name, color: repo.labels.get(name)?.color ?? 'ededed' })),
          args,
        ),
      comments: (args: Record<string, unknown>) =>
        connection(
          repo.comments.filter((c) => c.issue === issue.number).map((c) => this.#comment(c)),
          args,
        ),
      timelineItems: (args: Record<string, unknown>) => {
        const wanted = Array.isArray(args.itemTypes) ? new Set(args.itemTypes as string[]) : undefined;
        const since = typeof args.since === 'string' ? Date.parse(args.since) : undefined;
        const items: { at: number; id: number; node: Node }[] = [];
        for (const e of repo.events.filter((e) => e.issue === issue.number)) {
          const node = this.#timelineItem(repo, e);
          if (node) items.push({ at: e.createdAt, id: e.id, node });
        }
        for (const c of repo.comments.filter((c) => c.issue === issue.number))
          items.push({ at: c.createdAt, id: c.id, node: this.#comment(c) });
        for (const r of repo.reviews.filter((r) => r.pull === issue.number))
          items.push({
            at: r.submittedAt,
            id: r.id,
            node: {
              __typename: 'PullRequestReview',
              id: r.nodeId,
              createdAt: iso(r.submittedAt),
              submittedAt: iso(r.submittedAt),
              state: r.state,
              author: actor(r.user),
              body: r.body,
            },
          });
        const nodes = items
          .filter((i) => !wanted || wanted.has(itemType(i.node.__typename)))
          .filter((i) => since === undefined || i.at >= since)
          .sort((a, b) => a.at - b.at || a.id - b.id)
          .map((i) => i.node);
        return connection(nodes, args, 'PullRequestTimelineItemsConnection');
      },
      ...(p && {
        isDraft: p.draft,
        merged: p.mergedAt !== null,
        mergedAt: p.mergedAt === null ? null : iso(p.mergedAt),
        mergedBy: actor(p.mergedBy),
        mergeCommit: p.mergeCommitSha ? this.#commit(repo, p.mergeCommitSha) : null,
        headRefName: p.head.ref,
        headRefOid: p.head.sha,
        baseRefName: p.base.ref,
        baseRefOid: p.base.sha,
        headRepository: { __typename: 'Repository', nameWithOwner: p.head.repo, name: repo.name },
        isCrossRepository: false,
        isInMergeQueue: gh.queue.entry(repo, issue.number) !== undefined,
        mergeable:
          mergeable?.mergeable === true ? 'MERGEABLE' : mergeable?.mergeable === false ? 'CONFLICTING' : 'UNKNOWN',
        mergeStateStatus: (mergeable?.state ?? 'unknown').toUpperCase(),
        changedFiles: 0,
        mergeQueueEntry: () => this.#entry(repo, issue.number),
        commits: (args: Record<string, unknown>) => {
          const base = repo.git.mergeBase(p.base.sha, p.head.sha);
          const shas = repo.git.between(base, p.head.sha);
          return connection(
            shas.map((sha) => ({ __typename: 'PullRequestCommit', id: `PRC_${sha}`, commit: this.#commit(repo, sha) })),
            args,
            'PullRequestCommitConnection',
          );
        },
        reviews: (args: Record<string, unknown>) =>
          connection(
            repo.reviews
              .filter((r) => r.pull === issue.number)
              .map((r) => ({
                __typename: 'PullRequestReview',
                id: r.nodeId,
                databaseId: r.id,
                state: r.state,
                body: r.body,
                author: actor(r.user),
                submittedAt: iso(r.submittedAt),
                commit: this.#commit(repo, r.commitId),
              })),
            args,
          ),
        reviewThreads: (args: Record<string, unknown>) =>
          connection(
            [...repo.threads.values()]
              .filter((t) => t.pull === issue.number)
              .map((t) => ({
                __typename: 'PullRequestReviewThread',
                id: t.id,
                isResolved: t.isResolved,
                isOutdated: false,
                path: t.path,
                line: t.line,
                originalLine: t.originalLine,
                resolvedBy: actor(t.resolvedBy),
                comments: (a: Record<string, unknown>) =>
                  connection(
                    repo.reviewComments
                      .filter((c) => c.thread === t.id)
                      .map((c) => ({
                        __typename: 'PullRequestReviewComment',
                        id: c.nodeId,
                        databaseId: c.id,
                        body: c.body,
                        author: actor(c.user),
                        path: c.path,
                        createdAt: iso(c.createdAt),
                      })),
                    a,
                  ),
              })),
            args,
          ),
      }),
    };
  }

  #comment(c: { nodeId: string; id: number; body: string; user: Account; createdAt: number }): Node {
    return {
      __typename: 'IssueComment',
      id: c.nodeId,
      databaseId: c.id,
      body: c.body,
      author: actor(c.user),
      createdAt: iso(c.createdAt),
    };
  }

  /** A node id's pull request, in whichever repository has it. */
  #byNode(id: unknown): { repo: Repository; issue: Issue } {
    for (const repo of this.#gh.repos.values()) {
      for (const issue of repo.issues.values()) if (issue.nodeId === id) return { repo, issue };
    }
    throw new GraphQLFailure(`Could not resolve to a node with the global id of '${String(id)}'.`, 'NOT_FOUND');
  }

  #queries(caller: Caller): Node {
    const gh = this.#gh;
    return {
      __typename: 'Query',
      repository: ({ owner, name }: Record<string, unknown>) => {
        const repo = gh.repos.get(`${owner}/${name}`.toLowerCase());
        if (!repo)
          throw new GraphQLFailure(`Could not resolve to a Repository with the name '${owner}/${name}'.`, 'NOT_FOUND');
        return this.#repository(caller, repo);
      },
      node: ({ id }: Record<string, unknown>) => {
        const { repo, issue } = this.#byNode(id);
        gh.demand(caller, repo, 'metadata', 'read');
        return this.#pull(repo, issue);
      },
      viewer: () => actor(gh.actorOf(caller)),
      rateLimit: {
        __typename: 'RateLimit',
        limit: 5000,
        remaining: 5000,
        used: 0,
        cost: 1,
        resetAt: iso(gh.now() + 3_600_000),
      },
    };
  }

  // ─── Mutations ─────────────────────────────────────────────────────────────────────────────────────────────────

  #mutations(caller: Caller): Node {
    const gh = this.#gh;
    const input = (args: Record<string, unknown>) => (args.input ?? {}) as Record<string, unknown>;
    const pullFor = (id: unknown, permission: string) => {
      const found = this.#byNode(id);
      gh.demand(caller, found.repo, permission, 'write');
      return found;
    };
    return {
      __typename: 'Mutation',
      createCommitOnBranch: (args: Record<string, unknown>) => this.#createCommit(caller, input(args)),
      enqueuePullRequest: (args: Record<string, unknown>) => {
        const given = input(args);
        const { repo, issue } = pullFor(given.pullRequestId, 'contents');
        gh.queue.enqueue(repo, issue, given.expectedHeadOid as string | undefined, gh.actorOf(caller));
        return { __typename: 'EnqueuePullRequestPayload', mergeQueueEntry: this.#entry(repo, issue.number) };
      },
      dequeuePullRequest: (args: Record<string, unknown>) => {
        const { repo, issue } = pullFor(input(args).id, 'contents');
        const entry = this.#entry(repo, issue.number);
        if (!gh.queue.remove(repo, issue.number, 'MANUAL', gh.actorOf(caller))) {
          throw new GraphQLFailure('Pull request is not in the merge queue.', 'UNPROCESSABLE');
        }
        return { __typename: 'DequeuePullRequestPayload', mergeQueueEntry: entry };
      },
      markPullRequestReadyForReview: (args: Record<string, unknown>) => {
        const { repo, issue } = pullFor(input(args).pullRequestId, 'pull_requests');
        gh.pulls.setDraft(repo, issue, false, gh.actorOf(caller));
        return { __typename: 'MarkPullRequestReadyForReviewPayload', pullRequest: this.#pull(repo, issue) };
      },
      convertPullRequestToDraft: (args: Record<string, unknown>) => {
        const { repo, issue } = pullFor(input(args).pullRequestId, 'pull_requests');
        gh.pulls.setDraft(repo, issue, true, gh.actorOf(caller));
        return { __typename: 'ConvertPullRequestToDraftPayload', pullRequest: this.#pull(repo, issue) };
      },
      addPullRequestReviewThreadReply: (args: Record<string, unknown>) => {
        const given = input(args);
        const repo = this.#threadRepo(given.pullRequestReviewThreadId);
        gh.demand(caller, repo, 'pull_requests', 'write');
        const comment = gh.pulls.reply(
          repo,
          String(given.pullRequestReviewThreadId),
          String(given.body ?? ''),
          gh.actorOf(caller),
        );
        return {
          __typename: 'AddPullRequestReviewThreadReplyPayload',
          comment: { __typename: 'PullRequestReviewComment', id: comment.nodeId, body: comment.body },
        };
      },
      resolveReviewThread: (args: Record<string, unknown>) => {
        const id = String(input(args).threadId);
        const repo = this.#threadRepo(id);
        gh.demand(caller, repo, 'pull_requests', 'write');
        const thread = repo.threads.get(id);
        if (!thread)
          throw new GraphQLFailure(`Could not resolve to a node with the global id of '${id}'.`, 'NOT_FOUND');
        thread.isResolved = true;
        thread.resolvedBy = gh.actorOf(caller);
        return {
          __typename: 'ResolveReviewThreadPayload',
          thread: { __typename: 'PullRequestReviewThread', id, isResolved: true },
        };
      },
      addPullRequestReview: (args: Record<string, unknown>) => {
        const given = input(args);
        const { repo, issue } = pullFor(given.pullRequestId, 'pull_requests');
        const review = gh.pulls.review(
          repo,
          issue,
          {
            event: ((given.event as string | undefined) ?? 'COMMENT') as 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT',
            body: (given.body as string | undefined) ?? '',
            ...(typeof given.commitOID === 'string' && { commitId: given.commitOID }),
          },
          gh.actorOf(caller),
        );
        return {
          __typename: 'AddPullRequestReviewPayload',
          pullRequestReview: {
            __typename: 'PullRequestReview',
            id: review.nodeId,
            databaseId: review.id,
            state: review.state,
            url: `https://github.com/${repo.fullName}/pull/${issue.number}#pullrequestreview-${review.id}`,
          },
        };
      },
      deleteIssue: (args: Record<string, unknown>) => {
        const { repo, issue } = this.#byNode(input(args).issueId);
        gh.demand(caller, repo, 'administration', 'write');
        repo.issues.delete(issue.number);
        return { __typename: 'DeleteIssuePayload', clientMutationId: null, repository: this.#repository(caller, repo) };
      },
      addComment: (args: Record<string, unknown>) => {
        const given = input(args);
        const { repo, issue } = pullFor(given.subjectId, 'issues');
        const comment = gh.pulls.comment(repo, issue, String(given.body ?? ''), gh.actorOf(caller));
        return {
          __typename: 'AddCommentPayload',
          commentEdge: { __typename: 'IssueCommentEdge', node: this.#comment(comment) },
        };
      },
    };
  }

  #threadRepo(id: unknown): Repository {
    for (const repo of this.#gh.repos.values()) if (repo.threads.has(String(id))) return repo;
    throw new GraphQLFailure(`Could not resolve to a node with the global id of '${String(id)}'.`, 'NOT_FOUND');
  }

  /**
   * `createCommitOnBranch`: a commit of the file changes on the branch's head, only if the head is still the one
   * expected, signed by GitHub and authored by the caller; and the branch moved to it under every rule a write of the
   * caller's must pass (the App without `workflows`, the rulesets).
   */
  #createCommit(caller: Caller, input: Record<string, unknown>): Node {
    const gh = this.#gh;
    const branch = (input.branch ?? {}) as { repositoryNameWithOwner?: string; branchName?: string };
    const repo = gh.repos.get(String(branch.repositoryNameWithOwner ?? '').toLowerCase());
    if (!repo)
      throw new GraphQLFailure(
        `Could not resolve to a Repository with the name '${branch.repositoryNameWithOwner}'.`,
        'NOT_FOUND',
      );
    gh.demand(caller, repo, 'contents', 'write');
    const ref = `refs/heads/${branch.branchName ?? ''}`;
    const head = repo.git.resolve(ref);
    if (!head)
      throw new GraphQLFailure(`A ref named "${branch.branchName}" does not exist in ${repo.fullName}.`, 'NOT_FOUND');
    const expected = String(input.expectedHeadOid ?? '');
    if (expected !== head) {
      throw new GraphQLFailure(
        `Expected branch to point to "${expected}" but it did not. Pull and try again.`,
        'STALE_DATA',
      );
    }
    const message = (input.message ?? {}) as { headline?: string; body?: string };
    if (!message.headline) throw new GraphQLFailure('A commit message headline is required.', 'UNPROCESSABLE');
    const files = (input.fileChanges ?? {}) as {
      additions?: { path: string; contents: string }[];
      deletions?: { path: string }[];
    };
    const base = gh.commitOf(repo, head);
    const existing = new Map(repo.git.tree(base.tree, true).map((e) => [e.path, e.mode]));
    const changes: Change[] = [
      ...(files.additions ?? []).map((a) => ({
        path: a.path,
        content: Buffer.from(a.contents, 'base64'),
        mode: existing.get(a.path) === '100755' ? '100755' : '100644',
      })),
      ...(files.deletions ?? []).map((d) => {
        if (!existing.has(d.path))
          throw new GraphQLFailure(
            `A path was requested for deletion which does not exist as of commit oid \`${head}\``,
            'UNPROCESSABLE',
          );
        return { path: d.path, content: null };
      }),
    ];
    const text = message.body ? `${message.headline}\n\n${message.body}\n` : `${message.headline}\n`;
    const sha = gh.commitChanges(repo, head, changes, text, gh.actorOf(caller));
    gh.writeRef(repo, ref, sha, caller, { expected: head, via: 'graphql' });
    return {
      __typename: 'CreateCommitOnBranchPayload',
      commit: this.#commit(repo, sha),
      ref: { __typename: 'Ref', name: branch.branchName, target: () => this.#commit(repo, sha) },
    };
  }
}

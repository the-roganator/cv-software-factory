/**
 * The merge queue, as the `main` ruleset's `merge_queue` rule makes it: a pull request is added only when it could
 * merge (open, not a draft, at the head the caller expects, no conflict, its required checks passed, no changes asked
 * for, every thread resolved); each entry is built as GitHub builds it, a squash of the pull request onto `main` and
 * the entries ahead (`gh-readonly-queue/main/pr-<n>-<base>`), and said as a `merge_group` event; its required checks
 * on that commit decide. With `ALLGREEN`, the first entry merges when its checks pass, by moving `main` to its commit;
 * an entry whose checks fail, conflict, or say nothing within the ruleset's timeout leaves with GitHub's reason, and
 * the entries behind it are built again on what is now ahead of them.
 *
 * Every addition and removal is in the pull request's timeline (`added_to_merge_queue`, `removed_from_merge_queue`
 * with its reason, the commit it was queued on, and who: the queue's own bot for a removal it makes).
 */
import { ZERO } from './git.ts';
import type { FakeGitHub } from './github.ts';
import { MERGE_QUEUE_BOT } from './github.ts';
import { Refusal } from './http.ts';
import * as shapes from './shapes.ts';
import type { Issue, QueueEntry, Repository } from './state.ts';
import type { Account } from './tokens.ts';

/** The `merge_queue` rule's parameters, as `scripts/github-settings.ts` writes them. */
interface QueueRule {
  merge_method: string;
  grouping_strategy: string;
  max_entries_to_build: number;
  check_response_timeout_minutes: number;
}

export class MergeQueue {
  readonly #gh: FakeGitHub;
  #settling = false;

  constructor(gh: FakeGitHub) {
    this.#gh = gh;
  }

  /** The default branch's queue rule, or undefined when no ruleset gives it one. */
  rule(repo: Repository): QueueRule | undefined {
    for (const ruleset of repo.rulesets) {
      if (ruleset.enforcement !== 'active' || !ruleset.conditions.ref_name.include.includes('~DEFAULT_BRANCH'))
        continue;
      const rule = ruleset.rules.find((r) => r.type === 'merge_queue');
      if (rule) return rule.parameters as unknown as QueueRule;
    }
    return undefined;
  }

  entry(repo: Repository, number: number): QueueEntry | undefined {
    return repo.queue.find((e) => e.pull === number);
  }

  position(repo: Repository, number: number): number | null {
    const at = repo.queue.findIndex((e) => e.pull === number);
    return at < 0 ? null : at + 1;
  }

  #event(
    repo: Repository,
    number: number,
    event: string,
    actor: Account,
    extra: { reason?: string; beforeCommit?: string | null } = {},
  ) {
    const id = this.#gh.nextId();
    repo.events.push({
      id,
      nodeId: shapes.nodeId('ME', id),
      issue: number,
      event,
      actor,
      createdAt: this.#gh.now(),
      ...extra,
    });
  }

  /**
   * Adds a pull request, as `enqueuePullRequest` does, or throws GitHub's refusal. GraphQL answers each with its own
   * words and a type that is not FORBIDDEN, so the factory reads it as a conflict.
   */
  enqueue(repo: Repository, issue: Issue, expectedHead: string | undefined, actor: Account): QueueEntry {
    const p = issue.pull;
    const refuse = (message: string) => new Refusal(422, message);
    if (!p) throw new Refusal(404, 'Could not resolve to a PullRequest.');
    if (!this.rule(repo) || p.base.ref !== repo.defaultBranch)
      throw refuse('Merge queue is not enabled for this branch.');
    if (issue.state !== 'open') throw refuse('Pull request is closed.');
    if (p.draft) throw refuse('Pull request is in draft state.');
    if (this.entry(repo, issue.number)) throw refuse('Pull request is already in the merge queue.');
    if (expectedHead && expectedHead !== p.head.sha) {
      throw refuse(`Expected head oid ${expectedHead} does not match the pull request's head ${p.head.sha}.`);
    }
    if (p.mergeSha === null) throw refuse('Pull request has merge conflicts.');
    const required = this.#gh.checks.requiredAt(repo, p.head.sha);
    if (required.verdict !== 'pass') {
      const names = [...required.failed, ...required.pending];
      throw refuse(`Required status checks have not succeeded: ${names.map((n) => `"${n}"`).join(', ')}.`);
    }
    if (this.#gh.pulls.changesRequested(repo, issue).length)
      throw refuse('Changes have been requested on this pull request.');
    if ([...repo.threads.values()].some((t) => t.pull === issue.number && !t.isResolved)) {
      throw refuse('A conversation must be resolved before this pull request can be merged.');
    }
    const entry: QueueEntry = {
      id: shapes.nodeId('MQE', this.#gh.nextId()),
      pull: issue.number,
      headSha: p.head.sha,
      enqueuedAt: this.#gh.now(),
      enqueuer: actor,
      sha: null,
      ref: null,
      baseSha: null,
      builtAt: null,
      state: 'QUEUED',
    };
    repo.queue.push(entry);
    this.#event(repo, issue.number, 'added_to_merge_queue', actor);
    this.settle(repo);
    return entry;
  }

  /**
   * Takes a pull request out, with GitHub's reason (`MANUAL`, `FAILED_CHECKS`, `MERGE_CONFLICT`, `MERGED`) and who; the
   * entries behind it are built again. False when it was not queued.
   */
  remove(repo: Repository, number: number, reason: string, actor: Account): boolean {
    const at = repo.queue.findIndex((e) => e.pull === number);
    if (at < 0) return false;
    const [entry] = repo.queue.splice(at, 1) as [QueueEntry];
    this.#event(repo, number, 'removed_from_merge_queue', actor, { reason, beforeCommit: entry.sha });
    if (entry.ref && reason !== 'MERGED') this.#gh.moveRef(repo, entry.ref, null, MERGE_QUEUE_BOT);
    for (const behind of repo.queue.slice(at)) this.#unbuild(repo, behind);
    this.settle(repo);
    return true;
  }

  #unbuild(repo: Repository, entry: QueueEntry): void {
    if (entry.ref) this.#gh.moveRef(repo, entry.ref, null, MERGE_QUEUE_BOT);
    entry.sha = null;
    entry.ref = null;
    entry.baseSha = null;
    entry.builtAt = null;
    entry.state = 'QUEUED';
  }

  /** A check on a commit changed: the queue judges its entries again if the commit is one of theirs. */
  checksChanged(repo: Repository, sha: string): void {
    if (repo.queue.some((e) => e.sha === sha)) this.settle(repo);
  }

  settleAll(): void {
    for (const repo of this.#gh.repos.values()) this.settle(repo);
  }

  /**
   * Builds the entries that are not built, takes out those that failed, conflicted or timed out, and merges the first
   * while its checks have passed.
   */
  settle(repo: Repository): void {
    if (this.#settling) return;
    const rule = this.rule(repo);
    if (!rule) return;
    this.#settling = true;
    try {
      for (let changed = true; changed; ) {
        changed = false;
        // Build, in order, up to the rule's limit.
        let base = repo.git.resolve(`refs/heads/${repo.defaultBranch}`) ?? ZERO;
        for (const [i, entry] of repo.queue.entries()) {
          if (i >= rule.max_entries_to_build) break;
          if (entry.sha && entry.baseSha === base) {
            base = entry.sha;
            continue;
          }
          if (entry.sha) this.#unbuild(repo, entry);
          if (!this.#build(repo, entry, base)) {
            this.#settling = false;
            this.remove(repo, entry.pull, 'MERGE_CONFLICT', MERGE_QUEUE_BOT);
            this.#settling = true;
            changed = true;
            break;
          }
          base = entry.sha as string;
        }
        if (changed) continue;
        // Judge each built entry: a failure or a timeout takes it out.
        for (const entry of repo.queue) {
          if (!entry.sha) continue;
          const { verdict } = this.#gh.checks.requiredAt(repo, entry.sha);
          const timedOut =
            verdict === 'pending' &&
            this.#gh.now() - (entry.builtAt ?? 0) > rule.check_response_timeout_minutes * 60_000;
          if (verdict === 'fail' || timedOut) {
            this.#settling = false;
            this.remove(repo, entry.pull, 'FAILED_CHECKS', MERGE_QUEUE_BOT);
            this.#settling = true;
            changed = true;
            break;
          }
          entry.state = verdict === 'pass' ? 'MERGEABLE' : 'AWAITING_CHECKS';
        }
        if (changed) continue;
        // Merge the first while it has passed.
        const first = repo.queue[0];
        if (first?.sha && this.#gh.checks.requiredAt(repo, first.sha).verdict === 'pass') {
          this.#merge(repo, first);
          changed = true;
        }
      }
    } finally {
      this.#settling = false;
    }
  }

  /** The entry's commit: the pull request's change squashed onto `base`, and its branch; false on a conflict. */
  #build(repo: Repository, entry: QueueEntry, base: string): boolean {
    const issue = this.#gh.pulls.pull(repo, entry.pull);
    const merged = repo.git.mergeTree(base, entry.headSha);
    if ('conflicts' in merged) return false;
    const message = `${issue.title} (#${issue.number})${issue.body ? `\n\n${issue.body}` : ''}\n`;
    const sha = this.#gh.makeCommit(repo, merged.tree, [base], message, issue.user);
    const ref = `refs/heads/gh-readonly-queue/${repo.defaultBranch}/pr-${issue.number}-${base}`;
    entry.sha = sha;
    entry.ref = ref;
    entry.baseSha = base;
    entry.builtAt = this.#gh.now();
    entry.state = 'AWAITING_CHECKS';
    this.#gh.moveRef(repo, ref, sha, MERGE_QUEUE_BOT);
    const commit = this.#gh.commitOf(repo, sha);
    this.#gh.emit(
      'merge_group',
      repo,
      {
        action: 'checks_requested',
        merge_group: {
          head_sha: sha,
          head_ref: ref,
          base_sha: base,
          base_ref: `refs/heads/${repo.defaultBranch}`,
          head_commit: {
            id: sha,
            tree_id: commit.tree,
            message: commit.message.replace(/\n$/, ''),
            timestamp: shapes.gitPerson(commit.committer).date,
            author: { name: commit.author.name, email: commit.author.email },
            committer: { name: commit.committer.name, email: commit.committer.email },
          },
        },
      },
      MERGE_QUEUE_BOT,
    );
    return true;
  }

  /** Moves the default branch to the first entry's commit, and closes its pull request as merged. */
  #merge(repo: Repository, entry: QueueEntry): void {
    const sha = entry.sha as string;
    repo.queue.shift();
    this.#gh.moveRef(repo, `refs/heads/${repo.defaultBranch}`, sha, entry.enqueuer);
    if (entry.ref) this.#gh.moveRef(repo, entry.ref, null, MERGE_QUEUE_BOT);
    this.#event(repo, entry.pull, 'removed_from_merge_queue', MERGE_QUEUE_BOT, { reason: 'MERGED', beforeCommit: sha });
    this.#gh.pulls.merged(repo, this.#gh.pulls.pull(repo, entry.pull), sha, entry.enqueuer);
  }
}

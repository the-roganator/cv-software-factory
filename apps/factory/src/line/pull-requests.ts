/**
 * A work item's pull request in GitHub, from its push to its merge, through the GitHub worker: its gates and what the
 * merge queue did (`readGates`), whether it may merge (`facts`), and its adding to the queue (`enqueue`). What each read
 * means is `gates.ts`'s to say, and what the line does then `merging.ts`'s.
 */
import type { KeyObject } from 'node:crypto';
import type { PayloadOf } from '@software-factory/events';
import { cutAt, cutTo } from '@software-factory/events';
import { LINE_ROLE } from '@software-factory/store';
import type { Controls } from '../../../../policy/line.ts';
import { DRY_RUN_NUMBERS_FROM } from '../github/actions.ts';
import { finished, outcomeOf } from '../github/reads.ts';
import type { ActionResult } from '../github/server.ts';
import { GitHubWorkerError, issueGone } from '../github/worker-client.ts';
import { verifyRefusal } from '../signed-refusals.ts';
import { holdDraft } from './agents/agent.ts';
import type { LineContext } from './context.ts';
import { type Draft, gateEvents, gateRecord } from './gates.ts';
import { closeIssue } from './issues.ts';
import { closesOnAnswer, closesWhenCleared, type Next } from './machine.ts';
import type { MergeFacts } from './merging.ts';
import { fold, type LineEvent } from './state.ts';
import { closingComment } from './verify-words.ts';
import { messageOf } from './work-items.ts';

export interface PullRequestsOptions extends LineContext {
  /** How often the gates and merges are read. */
  gatesEveryMs: number;
  /** The GitHub worker's public key, to verify the review gate's refusal it signs; null records none. */
  refusalKey: KeyObject | null;
  /** Martin's autonomy level in force now. */
  merging: () => Pick<Controls, 'autonomy'>;
  /** Whether the line leaves a work item alone now: a step is in hand, or what a dry run left on it is not ended. */
  leftAlone: (workItem: string) => boolean;
}

/** What GitHub says of a pull request ready to merge: `MergeFacts` without Martin's controls, which are read each pass. */
type MergeRead = Omit<MergeFacts, 'autonomy' | 'now'>;

export class PullRequests {
  readonly #o: PullRequestsOptions;
  /** What GitHub said of each pull request ready to merge, read at most once in `gatesEveryMs`, by work item. */
  readonly #mergeRead = new Map<string, { at: number; number: number; facts: Promise<MergeRead | null> }>();

  constructor(options: PullRequestsOptions) {
    this.#o = options;
  }

  /**
   * Reads the pull request of every work item nobody is acting on, and appends what its gates and merge say that it
   * has not recorded. One with a step in hand, or a handback whose effects are not done, is left until they are: a
   * coder may have pushed its commit and not yet recorded the push, and gates read on that commit first would be
   * judged against the push before it. The lease alone does not say so: it may run out while GitHub is slow.
   */
  async readGates(): Promise<void> {
    const { github, repo, log } = this.#o;
    let required: string[] | undefined;
    for (const item of await this.#o.queue.free()) {
      if (item.effects || this.#o.leftAlone(item.workItem)) continue;
      try {
        const { raw } = await this.#o.workItems.raw(item.workItem);
        const state = fold(raw as LineEvent[]);
        // Once merged, the pull request has nothing more to say: the release carries the work item on.
        if (!state.pullRequest || state.merged) continue;
        const pr = await github.read('pullRequest', repo, { number: state.pullRequest.number });
        // Martin's answer closes it: the line's close does, its pull request with it, with his reason, so one closed is
        // the line's close, caught here after a crash. A merge is still recorded: the work item goes on from it.
        if (closesOnAnswer(state) && !pr.merged) continue;
        // A merged pull request's checks too, on its head, once GitHub names the merge commit: what they did since the
        // last read is recorded with the merge, which waits for that commit.
        const runs =
          pr.state === 'open' || pr.mergeCommit ? await github.read('checkRuns', repo, { sha: pr.head.sha }) : [];
        required ??= await github.read('requiredChecks', repo, { branch: 'main' });
        // A clearance that stands on the hold makes a close unmerged a verified one, and its issue closes completed.
        const cleared = state.hold ? state.cleared : undefined;
        // The line closes the pull request of a hold of its own itself: one closed under such a hold was its close,
        // caught here after a crash; any other is Martin's.
        const drafts = gateEvents(
          pr,
          runs,
          required,
          gateRecord(raw),
          cleared && {
            look: cleared,
            by: closesWhenCleared(state) ? 'factory' : 'martin',
          },
        );
        const verified = drafts.some((d) => d.type === 'work-item.closed' && d.payload.outcome === 'verified');
        if (cleared && verified && item.issue) {
          await closeIssue(
            github,
            repo,
            {
              number: item.issue,
              reason: 'completed',
              comment: closingComment(undefined, item.workItem, undefined, cleared),
            },
            item.workItem,
            log,
          );
        }
        // In the merge queue, the queue's word on it: taken out without a merge is recorded, and what the line does
        // then is `merging.ts`'s to say.
        if (!drafts.length && state.enqueued && pr.state === 'open') {
          const out = await this.#dequeued(item.workItem, state.enqueued);
          // Out of the queue, its head's checks are the line's to judge again: what they did while it was there is
          // recorded with its leaving, before anything adds it again.
          if (out) drafts.push(out, ...gateEvents(pr, runs, required, gateRecord([...raw, out])));
        }
        if (drafts.length) await this.#o.workItems.append(item.workItem, drafts);
      } catch (error) {
        log.warn({ workItem: item.workItem, err: error }, 'could not read a pull request’s gates');
      }
    }
  }

  /**
   * The merge queue's taking out of a pull request the line added to it, as an event, or undefined while it is still
   * in the queue or merged. Only a removal since the line added it counts: GitHub's timeline names who added it each
   * time, and the line's is its last addition, made no earlier than a minute before the line recorded it (the store's
   * clock and GitHub's are not one).
   */
  async #dequeued(workItem: string, enqueued: PayloadOf<'pull-request.enqueued'>): Promise<Draft | undefined> {
    const queue = await this.#o.github.read('mergeQueue', this.#o.repo, { number: enqueued.number });
    if (queue.state !== 'open' || queue.queued || !queue.removed || !queue.added) return undefined;
    // A removal for a push names the new head, not the one queued: the line's addition below ties it to this enqueue.
    if (queue.removed.reason?.toLowerCase() === 'merged') return undefined;
    const [recorded] = await this.#o.sql<{ ts: Date }[]>`
      select ts from events where work_item = ${workItem} and type = 'pull-request.enqueued' order by seq desc limit 1`;
    if (recorded && Date.parse(queue.added.at) < new Date(recorded.ts).getTime() - 60_000) return undefined;
    const failed = queue.checks
      .filter((run) => finished(run) && outcomeOf(run.conclusion) === 'failure')
      .map((run) => cutAt(run.name, 80))
      .slice(0, 40);
    const reason = cutAt((queue.removed.reason ?? 'unknown').toLowerCase(), 60);
    return {
      type: 'pull-request.dequeued',
      actor: 'actions',
      summary: `The merge queue took PR #${enqueued.number} out (${reason})${failed.length ? `: ${failed[0]} failed` : ''}`,
      payload: {
        number: enqueued.number,
        commit: enqueued.commit,
        reason,
        ...(queue.removed.by ? { by: cutAt(queue.removed.by, 39) } : {}),
        ...(queue.removed.commit ? { queueCommit: queue.removed.commit } : {}),
        failed,
      },
    };
  }

  /**
   * Adds a pull request to the merge queue at the head the review gate judged, through the GitHub worker, and records
   * it. GitHub takes it only at that head, so a push since is refused (409): nothing is recorded, and the next read
   * decides again. One GitHub cannot add (422, as for a conflict), or that the worker's guard or GitHub refuses (403,
   * which the worker signs and the line relays as it relays any), holds it for Martin, saying so; the line does not try
   * that head again.
   */
  async enqueue(workItem: string, next: Extract<Next, { do: 'enqueue' }>): Promise<boolean | undefined> {
    const { number, head, rule } = next;
    this.#mergeRead.delete(workItem);
    let enqueued: Pick<ActionResult<'enqueuePullRequest'>, 'position'>;
    try {
      enqueued = await this.#o.github.act(
        'enqueuePullRequest',
        this.#o.repo,
        { number, expectedHead: head },
        { workItem },
      );
    } catch (error) {
      if (!(error instanceof GitHubWorkerError) || ![403, 409, 422].includes(error.status)) throw error;
      if (error.status === 409) {
        this.#o.log.info({ workItem, number, err: error }, 'the pull request moved before it was queued: read again');
        return false;
      }
      // Already in the queue at that head: the line added it and stopped before recording it. Record it now.
      const already = error.status === 422 ? await this.#queuedAt(number, head) : null;
      // The queue could not be read: whether it is there is not known, so nothing is recorded and the next pass asks again.
      if (already === 'unread') return false;
      if (already) {
        enqueued = already;
      } else {
        const why = error.status === 422 ? 'GitHub could not add it' : 'it was refused';
        const reason = cutTo(
          `Pull request #${number} was not added to the merge queue, as ${why}: ${error.message}`,
          300,
        );
        await this.#o.workItems.append(workItem, [
          holdDraft('factory', {
            stage: 'review',
            kind: 'approval',
            cause: 'merge',
            reason,
            merge: { pullRequest: number, head, why: 'refused', rule, approving: false },
          }),
        ]);
        await this.#o.queue.moved(workItem);
        this.#o.log.warn({ workItem, number, err: error }, 'a pull request was not added to the merge queue: it waits');
        return;
      }
    }
    const dryRun = number >= DRY_RUN_NUMBERS_FROM;
    await this.#o.workItems.append(workItem, [
      {
        type: 'pull-request.enqueued',
        actor: 'factory',
        summary: `The factory added PR #${number} to the merge queue, as ${rule} passed it at ${head.slice(0, 7)}${dryRun ? ', in a dry run' : ''}`,
        payload: {
          number,
          commit: head,
          rule,
          ...(enqueued.position ? { position: enqueued.position } : {}),
          ...(dryRun ? { dryRun: true as const } : {}),
        },
      },
    ]);
    await this.#o.queue.moved(workItem);
    this.#o.log.info({ workItem, number, head, rule }, 'added a pull request to the merge queue');
    return;
  }

  /** A pull request's place in the merge queue, while it is there at that head; null when not; `unread` when unknown. */
  async #queuedAt(number: number, head: string): Promise<{ position: number | null } | 'unread' | null> {
    try {
      const queue = await this.#o.github.read('mergeQueue', this.#o.repo, { number });
      return queue.queued && queue.head === head ? { position: queue.queued.position } : null;
    } catch (error) {
      this.#o.log.warn({ number, err: error }, 'could not read the merge queue: asks again next pass');
      return 'unread';
    }
  }

  /**
   * What GitHub says now of a pull request ready to merge, with the controls in force: the review gate's verdict on its
   * head, from the review App's check alone, and whether it conflicts with main. Read at most once in `gatesEveryMs`,
   * as the gates are, and again after the line acts on it. The gate's refusal comes with the verdict only once it
   * verifies with the GitHub worker's key. Null when GitHub cannot be read: the change waits, and nothing is held for
   * want of a read.
   */
  async facts(workItem: string, number: number): Promise<MergeFacts | null> {
    const known = await this.#mergeReadOf(workItem, number);
    if (!known) return null;
    const { at, read } = known;
    const now = this.#o.now();
    // How long ago the gates passed, as the store said when it was read, and the time since by the line's own clock.
    const gatesPassedMsAgo = read.gatesPassedMsAgo === null ? null : read.gatesPassedMsAgo + (now.getTime() - at);
    // The controls as they are this pass, never as they were when GitHub was read: Martin's change applies at once.
    return { ...read, ...this.#o.merging(), gatesPassedMsAgo, now };
  }

  /**
   * How long ago, in milliseconds by the store's own clock, the store appended the line's latest record of its gates
   * passing on a commit of a work item, or null if it has none: neither the line's clock nor its memory times it.
   */
  async #gatesPassedAgo(workItem: string, commit: string): Promise<number | null> {
    const [row] = await this.#o.sql<{ ago: string }[]>`
      select (extract(epoch from clock_timestamp() - appended_at) * 1000)::bigint as ago from events
      where work_item = ${workItem} and type = 'gates.finished' and appended_by = ${LINE_ROLE}
        and payload->>'commit' = ${commit} and payload->>'conclusion' = 'passed'
      order by seq desc limit 1`;
    return row ? Number(row.ago) : null;
  }

  /**
   * What GitHub says, and for a pending verdict how long ago the store recorded the line's gates passing at its head,
   * cached for `gatesEveryMs` with when it was read: the part of `MergeFacts` that is not Martin's controls or the time.
   */
  async #mergeReadOf(workItem: string, number: number): Promise<{ at: number; read: MergeRead } | null> {
    const now = this.#o.now().getTime();
    const known = this.#mergeRead.get(workItem);
    if (known && known.number === number && now - known.at < this.#o.gatesEveryMs) {
      const read = await known.facts;
      return read && { at: known.at, read };
    }
    const { github, repo, log } = this.#o;
    const facts = (async (): Promise<MergeRead | null> => {
      const [verdict, mergeable] = await Promise.all([
        github.read('reviewVerdict', repo, { number }),
        github.read('mergeability', repo, { number }),
      ]);
      const pending = verdict.judged?.pending !== undefined;
      // A hold that only waits is no refusal: none is verified or recorded for it, whatever the worker sent.
      const refusal =
        verdict.refusal && !pending ? this.#gateRefusal(workItem, number, verdict.head, verdict.refusal) : undefined;
      // A pending verdict's wait is timed from the store's own time for the line's gates passing at this head.
      const gatesPassedMsAgo = pending ? await this.#gatesPassedAgo(workItem, verdict.head) : null;
      const check = verdict.check && {
        status: verdict.check.status,
        conclusion: verdict.check.conclusion,
        title: verdict.check.title,
        url: verdict.check.url,
        completedAt: verdict.check.completedAt,
      };
      return {
        head: verdict.head,
        check,
        judged: verdict.judged,
        problem: verdict.problem,
        ...(refusal ? { refusal } : {}),
        gatesPassedMsAgo,
        // What GitHub said of another head says nothing of this one.
        conflicts: mergeable.head === verdict.head ? mergeable.conflicts : null,
      };
    })().catch((error: unknown) => {
      log.warn({ workItem, err: error }, 'could not read whether a pull request may merge: it waits');
      this.#mergeRead.delete(workItem);
      return null;
    });
    this.#mergeRead.set(workItem, { at: now, number, facts });
    const read = await facts;
    return read && { at: now, read };
  }

  /**
   * The review gate's refusal of a pull request's head, as the GitHub worker signed it, ready to append, if it verifies
   * with the worker's key and is of that pull request at that head; otherwise logged, and undefined.
   */
  #gateRefusal(
    workItem: string,
    number: number,
    head: string,
    answer: unknown,
  ): PayloadOf<'action.refused'> | undefined {
    const key = this.#o.refusalKey;
    if (!key) {
      this.#o.log.warn(
        { workItem, number },
        'the review gate held a pull request, and with no key to verify it, it is not recorded',
      );
      return undefined;
    }
    const verified = verifyRefusal(key, answer);
    const of = verified.ok
      ? verified.refusal.payload.mechanism === 'review-gate' &&
        verified.refusal.repo === this.#o.repo &&
        verified.refusal.number === number &&
        verified.refusal.payload.subject?.kind === 'commit' &&
        verified.refusal.payload.subject.name === head
      : false;
    if (!verified.ok || !of) {
      this.#o.log.warn(
        { workItem, number, why: verified.ok ? 'it is not of this pull request at its head' : verified.why },
        'the review gate’s refusal does not verify: not recorded',
      );
      return undefined;
    }
    const { payload, record, signature } = verified.refusal;
    return { ...payload, record, signature };
  }

  /**
   * Closes a work item's pull request unmerged, with a comment, through the GitHub worker. Gives back why it is left
   * open when it is gone, or the worker's guard or GitHub refused it (`ISSUE_GONE`, the same answers as for an issue):
   * asking again would not help. Any other failure is thrown, for the next pass to try again.
   */
  async close(workItem: string, number: number, comment: string): Promise<string | undefined> {
    try {
      await this.#o.github.act('closePullRequest', this.#o.repo, { number, comment }, { workItem });
      return undefined;
    } catch (error) {
      if (!issueGone(error)) throw error;
      this.#o.log.warn({ workItem, number, err: error }, 'the pull request cannot be closed: left open');
      return messageOf(error);
    }
  }
}

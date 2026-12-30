/**
 * How a work item closes: its pull request and its issue in GitHub first, and then the record of it, but for a close of
 * Martin's own, which is recorded already. A failure part-way is thrown, so the next pass asks again, and asking GitHub
 * twice changes nothing.
 */
import type { PayloadOf } from '@software-factory/events';
import { cutTo } from '@software-factory/events';
import { DRY_RUN_NUMBERS_FROM } from '../github/actions.ts';
import type { LineContext } from './context.ts';
import { closeIssue, rejectedPullComment } from './issues.ts';
import type { Next } from './machine.ts';
import type { PullRequests } from './pull-requests.ts';
import type { QueueItem } from './queue.ts';
import type { WorkItemState } from './state.ts';
import { closingComment, closingPullComment, whatCleared, whatClearedOnLook } from './verify-words.ts';

export interface ClosingOptions extends LineContext {
  pullRequests: PullRequests;
  dryRun: boolean;
}

export class Closing {
  readonly #o: ClosingOptions;

  constructor(options: ClosingOptions) {
    this.#o = options;
  }

  /** Closes a work item as verified, and its issue as completed, saying what cleared it. */
  async verified(item: QueueItem, next: Extract<Next, { do: 'verified' }>, state: WorkItemState): Promise<void> {
    const { workItem } = item;
    // The issue first, with what cleared it: closing one already closed changes nothing, and says nothing again;
    // one that is gone, or that the App may not change, has nothing to close.
    const { rechecked } = next;
    const reason = rechecked ? whatClearedOnLook(rechecked) : whatCleared(next.verification, next.answer);
    if (item.issue) {
      await closeIssue(
        this.#o.github,
        this.#o.repo,
        {
          number: item.issue,
          reason: 'completed',
          comment: closingComment(next.verification, workItem, next.answer, rechecked),
        },
        workItem,
        this.#o.log,
      );
    }
    // A pull request for a defect that went another way is left for nobody to merge. Once it is closed, a crash
    // before the close below is caught as the gates are read: the pull request reads as closed unmerged, and the
    // clearance that stands closes the work item as verified.
    // One that is gone, or that the GitHub worker's guard or GitHub refused, is left as it is, as on Martin's Reject:
    // asking again would not help, and the work item closes all the same.
    if (rechecked && state.pullRequest && !state.merged) {
      const { number } = state.pullRequest;
      await this.#o.pullRequests.close(workItem, number, closingPullComment(rechecked, workItem));
    }
    const summary = rechecked
      ? CLEARED_ON_LOOK[rechecked.for]
      : next.verification?.dryRun
        ? 'Verified by the dry run’s word, and closed'
        : 'Verified, and closed';
    await this.#o.workItems.append(workItem, [
      {
        type: 'work-item.closed',
        actor: 'factory',
        summary,
        payload: { outcome: 'verified', reason: cutTo(reason, 200) },
      },
    ]);
  }

  /** Closes a work item with no change, as Martin answered. Gives back false, and records nothing, when it merged first. */
  async rejected(
    item: QueueItem,
    next: Extract<Next, { do: 'close' }>,
    state: WorkItemState,
  ): Promise<boolean | undefined> {
    const { workItem } = item;
    // Its pull request first, unless it merged: nothing of the work item is left open for nobody to merge, and the
    // pull request says why. A dry run's number is one GitHub never had, so a live line asks nothing of it.
    // A merge before the close, or while it was asked, is seen: nothing more is closed, and the gates' read records
    // the merge, which the work item goes on from. Any other failure is thrown before the work item closes, and
    // the next pass tries again: it is still Martin's answer to act on, which the gates' read leaves to this.
    const { pull, left, merged } = await this.#onGitHub(item, state, next.merged, next.reason);
    if (merged) return false;
    await this.#o.workItems.append(workItem, [
      {
        type: 'work-item.closed',
        actor: 'factory',
        summary: closedOnAnswer(next.merged, pull, left),
        payload: { outcome: 'no-change', reason: next.reason },
      },
    ]);
    return;
  }

  /**
   * What Martin's own close leaves open, closed as the line closes on his rejection (`#onGitHub`), with his reason.
   * His close is recorded already, so a merge GitHub made before it, which the admin service could not see, cannot stop
   * it: the work item stays closed, and the line says so, as nothing will release or verify that change.
   */
  async discarded(item: QueueItem, state: WorkItemState, reason: string): Promise<void> {
    const { workItem } = item;
    const said = reason.startsWith('Martin closed it') ? reason : `Martin closed it: ${reason}`;
    const { pull, merged } = await this.#onGitHub(item, state, false, said);
    if (merged) {
      this.#o.log.error(
        { workItem, pull },
        'Martin closed a work item whose pull request had merged: its change ships with nothing to verify it',
      );
    }
    this.#o.log.info({ workItem }, 'closed what Martin’s close of the work item left open');
  }

  /**
   * Closes on GitHub what a work item closing with no change leaves open: its pull request, unless it merged, with a
   * comment giving `reason`, and its issue, as not planned. Each is safe to ask again: closing one already closed or
   * merged changes nothing, and says nothing again. A dry run's number is one GitHub never had, so a live line asks
   * nothing of it. A pull request or issue that is gone, or that the GitHub worker's guard or GitHub refused (a refusal
   * the line records), is left as it is (`left` says why, for the pull request). The pull request is read after its
   * close, so a merge before it, or while it was asked, is seen (`merged`), and then the issue is left open. Any other
   * failure is thrown.
   */
  async #onGitHub(
    item: QueueItem,
    state: WorkItemState,
    mergedAlready: boolean,
    reason: string,
  ): Promise<{ pull: number | undefined; left: string | undefined; merged: boolean }> {
    const { workItem } = item;
    const real = (number: number) => this.#o.dryRun || number < DRY_RUN_NUMBERS_FROM;
    const pull =
      !mergedAlready && state.pullRequest && real(state.pullRequest.number) ? state.pullRequest.number : undefined;
    let left: string | undefined;
    if (pull !== undefined) {
      left = await this.#o.pullRequests.close(workItem, pull, rejectedPullComment(reason, workItem));
      if (left === undefined) {
        const pr = await this.#o.github.read('pullRequest', this.#o.repo, { number: pull });
        if (pr.merged) return { pull, left, merged: true };
      }
    }
    if (item.issue) {
      await closeIssue(
        this.#o.github,
        this.#o.repo,
        { number: item.issue, reason: 'not_planned' },
        workItem,
        this.#o.log,
      );
    }
    return { pull, left, merged: false };
  }
}

/** How a work item a look again cleared closes, by when the sense looked, as its event's summary says it. */
const CLEARED_ON_LOOK: Record<PayloadOf<'signal.rechecked'>['for'], string> = {
  release: 'Verified on a release that did not carry its fix, and closed',
  wait: 'Verified on a release that did not carry its fix, and closed',
  take: 'Verified as the line took it, on a release since its signal, and closed',
  fix: 'Verified beside another work item’s fix, and closed',
};

/** The summary of a work item closed on Martin's answer: what became of its pull request, and why if it is open. */
function closedOnAnswer(merged: boolean, pull: number | undefined, left: string | undefined): string {
  if (merged) return 'Closed after its merge, as Martin answered';
  if (pull === undefined) return 'Closed unmerged, as Martin answered';
  if (left === undefined) return `Closed with PR #${pull} unmerged, as Martin answered`;
  return cutTo(`Closed as Martin answered, but PR #${pull} could not be closed and is still open: ${left}`, 200);
}

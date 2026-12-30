/**
 * What dry runs left on the line, ended once by a line that runs live
 * (docs/COMPONENTS/ORCHESTRATOR.md#after-a-dry-run): GitHub never had a dry run's issue, pull request or merge, so there
 * is nothing to carry on from. `dryRunLeft` says what each work item needs.
 */
import { cutAt } from '@software-factory/events';
import { DRY_RUN_NUMBERS_FROM } from '../github/actions.ts';
import type { LineContext } from './context.ts';
import { closeIssue } from './issues.ts';
import { dryRunLeft } from './machine.ts';
import { ACTION_LEASE_SECONDS, type QueueItem } from './queue.ts';
import { fold } from './state.ts';

export interface DryRunsOptions extends LineContext {
  /** Whether this line runs a dry run itself, which leaves what others left. */
  dryRun: boolean;
  /** Whether the line has a step in hand on a work item now. */
  inHand: (workItem: string) => boolean;
  /** Lets go of a work item, at the stage its events now put it in. */
  letGo: (workItem: string) => Promise<void>;
}

export class DryRuns {
  readonly #o: DryRunsOptions;
  /** Whether what dry runs left has been ended: by a live line, once; a dry run leaves it. */
  #ended: boolean;
  /** The work items whose dry run's leftovers could not be ended on the last try, which wait for the next. */
  readonly #left = new Set<string>();

  constructor(options: DryRunsOptions) {
    this.#o = options;
    this.#ended = options.dryRun;
  }

  /** Whether there is nothing left to end. */
  get ended(): boolean {
    return this.#ended;
  }

  /** The work items the last try could not end, which the line leaves alone until one does. */
  get left(): ReadonlySet<string> {
    return this.#left;
  }

  /**
   * Ends what dry runs left on the line (`dryRunLeft`), as a live line starts. A work item it cannot end now, because
   * GitHub or the store failed or another worker holds it, is tried again on the next pass, and until then the line
   * reads no gates and starts nothing for it. The passes stop trying once nothing is left. A reopened work item waiting
   * to come back into Plan is left to that: taking it back forgets a dry run's issue, and opens a new one.
   */
  async end(): Promise<void> {
    const items = await this.#o.queue.all().catch((error: unknown) => {
      this.#o.log.warn({ err: error }, 'could not read what dry runs left');
      return undefined;
    });
    if (!items) return;
    this.#left.clear();
    for (const item of items) {
      if (item.waiting) continue;
      await this.#endOn(item).catch((error: unknown) => {
        this.#left.add(item.workItem);
        this.#o.log.warn({ workItem: item.workItem, err: error }, 'could not end what a dry run left');
      });
    }
    this.#ended = this.#left.size === 0;
  }

  async #endOn(item: QueueItem): Promise<void> {
    const { workItem } = item;
    const { events } = await this.#o.workItems.events(workItem);
    const left = dryRunLeft(events, item.issue);
    if (!left) return;
    if (left.end === 'reopen') {
      // As triage reopens a ticket whose signal came back: the line takes it back into Plan on this
      // pass (`#reopen` in `worker.ts`).
      const first = await this.#o.workItems.firstSignal(workItem);
      if (!first) {
        this.#o.log.warn({ workItem }, 'a ticket a dry run verified has no signal to reopen it on');
        return;
      }
      await this.#o.workItems.append(workItem, [
        {
          type: 'work-item.reopened',
          actor: 'factory',
          summary: 'Reopened: the dry run’s fix never shipped',
          payload: {
            sense: first.sense,
            check: cutAt(first.check, 80),
            route: first.route,
            version: left.against,
            reason: 'A dry run verified it, and its fix never shipped: the line, running live, takes it again',
            dryRun: true,
          },
        },
      ]);
      this.#o.log.info({ workItem }, 'reopened a ticket a dry run verified');
      return;
    }
    if (this.#o.inHand(workItem)) throw new Error('a step is in hand');
    // An improvement the dry run handed over has ended on the line: it is held all the same, so no other line ends it.
    const claimed = await this.#o.queue.claim(workItem, ACTION_LEASE_SECONDS, { ended: item.stage === 'ended' });
    if (!claimed) throw new Error('another worker holds it');
    const improvement = fold(events).request !== undefined;
    try {
      // Read again under the lease: another line may have ended it before this one held it.
      const still = dryRunLeft((await this.#o.workItems.events(workItem)).events, claimed.issue);
      if (still?.end !== 'close') return;
      const reason = {
        merge: `A dry run merged its ${improvement ? 'improvement' : 'fix'}, which never shipped: the line, running live, closed it`,
        'pull-request': 'Its pull request was a dry run’s, which GitHub never had: the line, running live, closed it',
        issue: 'Its issue was a dry run’s, which GitHub never had: the line, running live, closed it',
      }[still.why];
      // A dry run's issue is one GitHub never had, as its pull request is.
      if (claimed.issue && claimed.issue < DRY_RUN_NUMBERS_FROM) {
        // An issue that is gone, or that the App may not change, has nothing to close.
        await closeIssue(
          this.#o.github,
          this.#o.repo,
          {
            number: claimed.issue,
            reason: 'not_planned',
            comment: [
              `${reason}.`,
              '',
              improvement
                ? `The factory’s work item #${workItem} is closed with no change: Martin asks for it again if he still wants it.`
                : `The factory’s work item #${workItem} is closed with no change: the next signal of this defect opens a fresh ticket.`,
            ].join('\n'),
          },
          workItem,
          this.#o.log,
        );
      }
      await this.#o.workItems.append(workItem, [
        {
          type: 'work-item.closed',
          actor: 'factory',
          summary: 'Closed: the dry run’s work never reached GitHub',
          payload: { outcome: 'no-change', reason },
        },
      ]);
      this.#o.log.info({ workItem, why: still.why }, 'closed a work item a dry run left');
    } finally {
      await this.#o.letGo(workItem);
    }
  }
}

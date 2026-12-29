/**
 * Martin's close of a work item nothing holds for him, from the console or his command line (`factory line close`): a
 * discard, appended as his, whether the line has taken the work item or not. Why each close is refused, and what the
 * line does with one, is docs/COMPONENTS/ADMIN-SERVICE.md#closing-a-work-item.
 */
import { MARTIN_CLOSE_CHARS } from '@software-factory/events';
import { lastEnd, lockAppends } from '@software-factory/store';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import { openedByReport, openHold } from './holds.ts';
import { type AdminStore, adminEvent, Refused } from './store.ts';

/** The longest reason a close takes. */
export const CLOSE_REASON_CHARS = MARTIN_CLOSE_CHARS;

/** What the console sends: the reason, if he gives one. */
export const CLOSE = z.strictObject({ words: z.string().trim().min(1).max(CLOSE_REASON_CHARS).optional() });

/** Where the close was asked from, which a close with no reason says. */
export type ClosedFrom = 'console' | 'command line';

/**
 * Martin's close of the work item, as an event to append in the caller's transaction, or a refusal, having changed
 * nothing. Called after the lock every append takes, so a close, a hold or a merge appended meanwhile is seen.
 */
export async function decideClose(
  tx: TransactionSql,
  workItem: string,
  words: string | undefined,
  from: ClosedFrom,
): Promise<ReturnType<typeof adminEvent>> {
  const [state] = await tx<{ opened: boolean; kind: string | null; ended: string | null; queue: string | null }[]>`
    select exists(select 1 from events e where e.work_item = w.work_item and e.type = 'work-item.opened') as opened,
           (select e.payload->>'kind' from events e where e.work_item = w.work_item and e.type = 'work-item.opened'
            order by e.seq limit 1) as kind,
           ${lastEnd(tx, 'w.work_item')} as ended,
           (select e.type from events e where e.work_item = w.work_item
              and e.type in ('pull-request.enqueued', 'pull-request.dequeued', 'pull-request.pushed',
                             'pull-request.merged', 'work.returned', 'work-item.reopened')
            order by e.seq desc limit 1) as queue
    from (select ${workItem}::text as work_item) w`;
  if (!state?.opened) throw new Refused('work-item', 404, `#${workItem} is not a work item in this store.`);
  if (state.ended === 'work-item.closed') throw new Refused('work-item', 409, `#${workItem} is closed already.`);
  if (state.kind === 'red-team') {
    throw new Refused('attack', 409, `#${workItem} is an attack’s: it ends as its attack does.`);
  }
  // The queue may merge it before the line could close it, and his close, recorded first, could not then stop that.
  if (state.queue === 'pull-request.enqueued') {
    throw new Refused(
      'queued',
      409,
      `#${workItem}’s pull request is in the merge queue: take it out on GitHub first, or let it merge.`,
    );
  }
  const { open, merged } = await openHold(tx, workItem);
  if (open) {
    throw new Refused(
      'hold',
      409,
      `#${workItem} is held for you: close it from its card, which says what closing does there.`,
    );
  }
  if (merged) {
    throw new Refused(
      'merged',
      409,
      `#${workItem}’s change has merged: its release carries it, and Release and Verify end it.`,
    );
  }
  if (words !== undefined && (await openedByReport(tx, workItem))) {
    throw new Refused(
      'words',
      422,
      'A visitor’s report opened this, and a reason would be public: close it without one.',
    );
  }
  const reason = words ?? `Martin closed it from ${from === 'console' ? 'the console' : 'his command line'}`;
  return adminEvent(
    'work-item.closed',
    words ? `Closed by Martin: ${words}` : 'Closed by Martin',
    { outcome: 'discarded', reason },
    workItem,
  );
}

/** Closes the work item as Martin's, from the console, or refuses having changed nothing. */
export async function closeWorkItem(
  store: AdminStore,
  workItem: string,
  words: string | undefined,
): Promise<{ workItem: string; closed: true }> {
  await store.record(
    async (tx) => {
      await lockAppends(tx);
      return decideClose(tx, workItem, words, 'console');
    },
    (event) => [event],
  );
  return { workItem, closed: true };
}

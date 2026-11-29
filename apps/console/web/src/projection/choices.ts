/**
 * Just one's choices: the work items Martin chose that are still open, each with where it stands, and the open work he
 * may add, as the admin service takes one (`admin/line.ts`): a ticket, or an improvement he asked for, not yet closed.
 * One chosen leaves the list as it closes, before his next change drops it from the take.
 *
 * Whether the line has taken one is read as the controls' projection reads it (`controls.ts`): an agent of the line has
 * done something with it. The line takes a work item onto its own table a moment before, which no event records, so
 * for that moment one may still offer to be taken back, and the admin service, which reads the table, says it was
 * taken already.
 */
import type { Category, Stage } from '@software-factory/events';
import type { Take } from '@software-factory/policy/line';
import type { ItemState } from './items.ts';

/** A work item as Just one lists it. */
export interface Choice {
  workItem: string;
  title: string;
  category: Category;
  /** What it is: a ticket and its severity, or Martin's improvement. */
  what: string;
  /** Where it stands on the line, or null before it reaches it. */
  stage: Stage | null;
  /** Whether the line has taken it: from then on it is carried to its end, and cannot be taken back. */
  taken: boolean;
}

export interface Choices {
  /** Those chosen and still open, in the order he chose them; none unless Just one is in force. */
  chosen: Choice[];
  /** Every open work item he may add, newest first, those chosen among them. */
  open: Choice[];
}

/** The agents the line runs on a work item only once it has taken it, as `controls.ts` reads them. */
const LINE_ACTORS: ReadonlySet<string> = new Set(['planner', 'coder', 'reviewer', 'describer']);

/**
 * Whether the admin service would let Just one take it: a ticket, or an improvement Martin asked for, open. Samples are
 * offered as the console draws them everywhere else, though the admin service takes none.
 */
const openWork = (item: ItemState) =>
  !item.attack && item.closedAt === undefined && (item.ticket !== undefined || item.request !== undefined);

function choice(item: ItemState): Choice {
  return {
    workItem: item.number,
    title: item.title,
    category: item.category,
    what: item.request ? 'Improvement Martin asked for' : `Ticket · ${item.ticket?.severity ?? 'unrated'}`,
    stage: item.stage,
    taken: item.events.some((event) => LINE_ACTORS.has(event.actor)),
  };
}

/** Just one's choices, from every work item folded and the take in force. */
export function choicesOf(items: readonly ItemState[], take: Take): Choices {
  const open = items.filter(openWork);
  const by = new Map(open.map((item) => [item.number, item]));
  const chosen =
    take.kind === 'just-one'
      ? take.workItems.flatMap((workItem) => {
          const item = by.get(workItem);
          return item ? [choice(item)] : [];
        })
      : [];
  return { chosen, open: [...open].sort((a, b) => b.openedAt - a.openedAt).map(choice) };
}

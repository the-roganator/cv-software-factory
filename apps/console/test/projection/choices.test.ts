import type { Take } from '@software-factory/policy/line';
import { describe, expect, it } from 'vitest';
import { choicesOf } from '../../web/src/projection/choices.ts';
import { foldItems } from '../../web/src/projection/items.ts';
import { work } from './support.ts';

const start = Date.parse('2026-10-03T09:00:00Z');

/** A ticket opened a number of minutes from the start, which the line's planner then took, if asked. */
const ticket = (number: string, minute: number, { taken = false, closed = false } = {}) => {
  let item = work(number, start + minute * 60_000)
    .open()
    .add(1, 'ticket.opened', 'triage', { title: `Ticket ${number}`, severity: 'broken' } as never);
  if (taken) item = item.add(2, 'model.called', 'planner', {} as never);
  if (closed) item = item.add(3, 'work-item.closed', 'triage', { outcome: 'no-change', reason: 'Gone' } as never);
  return item.events;
};

const justOne = (...workItems: string[]): Take => ({ kind: 'just-one', workItems });

describe('Just one’s choices', () => {
  const items = foldItems([
    ...ticket('1001', 0, { taken: true }),
    ...ticket('1002', 10),
    ...ticket('1003', 20, { closed: true }),
    ...ticket('1004', 30),
  ]);

  it('lists those chosen and still open, in the order chosen, with whether the line has taken each', () => {
    const { chosen } = choicesOf(items, justOne('1002', '1003', '1001'));
    expect(chosen.map((c) => [c.workItem, c.taken])).toEqual([
      ['1002', false],
      ['1001', true],
    ]);
  });

  it('offers every open work item, newest first, and lists none chosen under another take', () => {
    const { chosen, open } = choicesOf(items, { kind: 'every' });
    expect(chosen).toEqual([]);
    expect(open.map((c) => c.workItem)).toEqual(['1004', '1002', '1001']);
    expect(open[0]?.what).toBe('Ticket · broken');
  });
});

/**
 * What the line reads of its work items in the store, and how it appends to them: each one's events, the public views
 * an agent or GitHub may be given, when it closed, and the release the app runs.
 */
import type { Evidence, PayloadOf, RawEvent, SignalSource, SymptomClass } from '@software-factory/events';
import { upcast } from '@software-factory/events';
import { askedByMartin, byMartin, type EventWriter, fromMartin, LINE_ROLE, lastEnd } from '@software-factory/store';
import type { Sql } from 'postgres';
import { need, StepFailed } from './agents/agent.ts';
import type { Request, Signal } from './agents/evidence.ts';
import { asEvent, type Draft } from './gates.ts';
import { countRecorded } from './metrics.ts';
import type { LineEvent, WorkItemState } from './state.ts';
import type { FirstSignal } from './verify.ts';

export interface WorkItemsOptions {
  sql: Sql;
  events: Pick<EventWriter, 'append'>;
  now: () => Date;
}

/** A real release's promotion, as a look reads it: the latest is what the stable Service runs. */
export interface Promotion {
  release: string;
  version: string;
  /** The app's commit the release runs, as its promotion names it: none before release.promoted version 2. */
  commit?: string | null | undefined;
  previous: string;
  watched: boolean;
  at: Date;
  seq: string;
}

export class WorkItems {
  readonly #o: WorkItemsOptions;

  constructor(options: WorkItemsOptions) {
    this.#o = options;
  }

  /**
   * A work item's events, upcast, and the last of them by its place in the store: Martin's answers only from his roles,
   * and the planner's specs only as the line recorded them (or from before the store recorded who appended each), so
   * no other worker can put a spec in front of Martin's approval, or the coder. Never the record of a session's pull
   * request (`sessions.ts`), which is no news of the work item: one appended while a step's handback is kept must not
   * make that handback out of date, or the step would run again.
   */
  async raw(workItem: string): Promise<{ raw: { type: string; payload: unknown }[]; last: number }> {
    const { sql } = this.#o;
    const rows = await sql<RawEvent[]>`
      select e.seq, e.type, e.version, e.payload from events e
      where e.work_item = ${workItem} and ${fromMartin(sql, 'e')}
        and (e.type <> 'spec.written' or e.appended_by is null or e.appended_by = ${LINE_ROLE})
        and e.type <> 'session.changed'
      order by e.seq`;
    const raw = rows.flatMap((row) => {
      const read = upcast({ ...row, seq: Number(row.seq) });
      return read.ok ? [{ type: read.event.type, payload: read.event.payload }] : [];
    });
    return { raw, last: Number(rows.at(-1)?.seq ?? 0) };
  }

  /** The same events, as `fold` and `decide` take them. */
  async events(workItem: string): Promise<{ events: LineEvent[]; last: number }> {
    const { raw, last } = await this.raw(workItem);
    return { events: raw as LineEvent[], last };
  }

  /** Appends events to a work item, and counts them once the store has them. */
  async append(workItem: string, drafts: Draft[]): Promise<void> {
    if (!drafts.length) return;
    const ts = this.#o.now().toISOString();
    await this.#o.events.append(drafts.map((draft) => asEvent(workItem, draft, ts)));
    countRecorded(drafts);
  }

  /** The ticket's first signal: its sense, check, route and evidence, never a report's words. */
  async firstSignal(workItem: string): Promise<FirstSignal | undefined> {
    type Row = {
      sense: SignalSource;
      check: string;
      route: string | null;
      symptom: SymptomClass | null;
      evidence: Evidence[] | null;
    };
    const [row] = await this.#o.sql<Row[]>`
      select payload->>'sense' as sense, payload->>'check' as check, payload->>'route' as route,
             payload->>'symptom' as symptom, payload->'evidence' as evidence
      from events where work_item = ${workItem} and type = 'signal.received'
      order by seq limit 1`;
    return (
      row && {
        sense: row.sense,
        check: row.check,
        route: row.route ?? '*',
        ...(row.symptom ? { symptom: row.symptom } : {}),
        evidence: row.evidence ?? [],
      }
    );
  }

  /** The ticket as its public view has it: what anyone may read, and so what may reach GitHub or an agent. */
  async publicTicket(workItem: string, state: WorkItemState): Promise<PayloadOf<'ticket.opened'>> {
    const [row] = await this.#o.sql<{ public: { payload: PayloadOf<'ticket.opened'> } }[]>`
      select public from events where work_item = ${workItem} and type = 'ticket.opened' order by seq limit 1`;
    return row?.public.payload ?? need(state.ticket, 'a ticket');
  }

  /**
   * Martin's request for an improvement, as the public views of its opening and his request have it: what anyone may
   * read, and so what may reach GitHub or an agent. Only from his roles, as the queue took it.
   */
  async publicRequest(workItem: string): Promise<Request> {
    const { sql } = this.#o;
    const [row] = await sql<{ title: string; words: string }[]>`
      select o.public->'payload'->>'title' as title, r.public->'payload'->>'words' as words
      from events r join events o on o.work_item = r.work_item and o.type = 'work-item.opened'
      where r.work_item = ${workItem} and r.type = 'improvement.requested' and ${byMartin(sql, 'r')}
        and o.payload->>'kind' = 'improvement' and ${byMartin(sql, 'o')}
      order by r.seq limit 1`;
    if (!row) throw new StepFailed('The work item has no request of Martin’s');
    return row;
  }

  /** What each sense saw, from their public views. A visitor's report is left out whole, not only its text. */
  async signals(workItem: string): Promise<Signal[]> {
    const rows = await this.#o.sql<{ public: { payload: PayloadOf<'signal.received'> } }[]>`
      select public from events where work_item = ${workItem} and type = 'signal.received' order by seq`;
    return rows
      .map((row) => row.public.payload)
      .filter((payload) => payload.sense !== 'report' && !payload.report)
      .map(({ report: _report, ...signal }) => signal);
  }

  /**
   * When Martin gave one of his answers to the work item's holds, by its place among them from 0, as the line reads
   * them: only from his roles.
   */
  async answeredAt(workItem: string, answer: number): Promise<Date | undefined> {
    const { sql } = this.#o;
    const [row] = await sql<{ ts: Date }[]>`
      select e.ts from events e
      where e.work_item = ${workItem} and e.type = 'hold.answered' and ${fromMartin(sql, 'e')}
      order by e.seq offset ${answer} limit 1`;
    return row ? new Date(row.ts) : undefined;
  }

  /** For each work item, when it last closed, or null while it is open, or reopened since. */
  async closedAt(workItems: readonly string[]): Promise<Record<string, { closedAt: string } | null>> {
    const sql = this.#o.sql;
    const rows = await sql<{ work_item: string; type: string; ts: Date }[]>`
      select distinct on (work_item) work_item, type, ts from events
      where work_item = any(${workItems as string[]}) and type in ('work-item.closed', 'work-item.reopened')
      order by work_item, seq desc`;
    const closed: Record<string, { closedAt: string } | null> = Object.fromEntries(workItems.map((w) => [w, null]));
    for (const row of rows) {
      if (row.type === 'work-item.closed') closed[row.work_item] = { closedAt: new Date(row.ts).toISOString() };
    }
    // An improvement handed over to its flag stays open, for the flag pass, while its row on the line has ended: its
    // change is released, so a wait on it is over then. Not a reopened ticket's ended row, which comes back.
    const handedOver = await sql<{ work_item: string; moved_at: Date }[]>`
      select l.work_item, l.moved_at from line l
      where l.work_item = any(${workItems as string[]}) and l.stage = 'ended'
        and ${lastEnd(sql, 'l.work_item')} is distinct from 'work-item.reopened'
        and ${askedByMartin(sql, 'l.work_item')}`;
    for (const row of handedOver) closed[row.work_item] ??= { closedAt: new Date(row.moved_at).toISOString() };
    return closed;
  }

  /** The latest real promotion, on any work item or the line, at or after `from` if given: what the stable Service runs. */
  async latestPromotion(from?: string): Promise<Promotion | undefined> {
    const [latest] = await this.#o.sql<(Omit<Promotion, 'at'> & { at: Date })[]>`
      select payload->>'version' as version, payload->>'release' as release, payload->>'previous' as previous,
             payload->>'commit' as commit,
             (payload->>'watched')::boolean is not false as watched, ts as at, seq from events
      where type = 'release.promoted' and (payload->>'dryRun')::boolean is not true
        ${from === undefined ? this.#o.sql`` : this.#o.sql`and seq >= ${from}`}
      order by seq desc limit 1`;
    return latest && { ...latest, at: new Date(latest.at) };
  }
}

/** An error's own message, for an event: its causes are for the log, where they can name the cluster's addresses. */
export const messageOf = (error: unknown) => (error as Error)?.message ?? String(error);

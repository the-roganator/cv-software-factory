/**
 * What the line knows of a work item beside its events (`Facts`), read as `decide` needs it: its spend, the release the
 * stable Service runs, the work it waits on, the specs in flight that overlap its own, and what GitHub says of its
 * merge.
 */
import { scopesOverlap, WORDS_LEAVE_HELD } from '@software-factory/events';
import type { LineContext } from './context.ts';
import { atMerge, atTake, type Facts } from './machine.ts';
import { workItemSpend } from './model-calls.ts';
import type { PullRequests } from './pull-requests.ts';
import type { QueueItem } from './queue.ts';
import { fold, type LineEvent } from './state.ts';
import type { Promotion } from './work-items.ts';

export interface FactsOptions extends LineContext {
  pullRequests: PullRequests;
  /** How long after a promotion a look again at it is still due. */
  verifyWaitMs: number;
  /** The most one work item may spend on models now, or null for no cap. */
  workItemLimitUsd: () => number | null;
  /** The work items the line acts on under Just one now, or null for every one. */
  only: () => readonly string[] | null;
}

/** A work item in flight, as a spec after Plan is checked against it. */
interface InFlight {
  workItem: string;
  scope: string[] | undefined;
  waitsOn: string[];
}

export class FactsReader {
  readonly #o: FactsOptions;
  /** The latest real promotion, read once a pass; undefined until it is read. */
  #promotion: Promise<Promotion | undefined> | undefined;
  /** The work items in flight, with their specs' scopes and what each waits on, read once a pass, or after a wait. */
  #flight: Promise<InFlight[]> | undefined;

  constructor(options: FactsOptions) {
    this.#o = options;
  }

  /** Starts a pass: what was read once for the last one is read again. */
  newPass(): void {
    this.#promotion = undefined;
    this.#flight = undefined;
  }

  /** Has the work in flight read again in this pass: a work item has just started to wait. */
  waitStarted(): void {
    this.#flight = undefined;
  }

  /**
   * What the line knows of a work item beside its events: its row in the queue, its spend against the cap, and for a
   * held or waiting one, or one at the point after Plan where its spec is checked, what the rest of the line says.
   */
  async of(item: QueueItem, events: readonly LineEvent[]): Promise<Facts> {
    const facts: Facts = { ...item };
    const limitUsd = this.#o.workItemLimitUsd();
    if (limitUsd !== null) facts.spend = { spentUsd: await workItemSpend(this.#o.sql, item.workItem), limitUsd };
    const s = fold(events);
    if (s.closed) return facts;
    const waits = !s.hold && s.waiting !== undefined && !s.waiting.ended;
    // A ticket just taken, before its issue or the planner: not once a step has failed or handed back work.
    const taken = !s.spec && atTake(s) && item.issue === null && item.failures === 0 && item.effects === null;
    if ((s.hold && !WORDS_LEAVE_HELD.includes(s.hold.cause)) || waits || taken) {
      this.#promotion ??= this.#o.workItems.latestPromotion().catch((error: unknown) => {
        // A read that failed is read again, not kept for the pass.
        this.#promotion = undefined;
        throw error;
      });
      const promotion = await this.#promotion;
      if (promotion && taken) {
        facts.stable = { release: promotion.release, version: promotion.version, due: true };
      } else if (promotion) {
        const [started] = await this.#o.sql<{ ts: Date }[]>`
          select ts from events where work_item = ${item.workItem} and type = ${s.hold ? 'hold.started' : 'wait.started'}
          order by seq desc limit 1`;
        const from = Math.max(promotion.at.getTime(), started ? new Date(started.ts).getTime() : 0);
        const due = this.#o.now().getTime() - from < this.#o.verifyWaitMs;
        facts.stable = { release: promotion.release, version: promotion.version, due };
      }
    }
    if (waits) facts.waitedOn = await this.#o.workItems.closedAt(s.waiting?.on ?? []);
    // Once, before the coder's first round: not after a coder's step has failed, or handed back work not yet done.
    const started = item.failures > 0 || item.effects !== null;
    const atCheck = !s.hold && !s.merged && s.spec && !s.waiting && !s.pullRequest && !s.rebuild && !started;
    if (atCheck && s.spec) facts.overlaps = await this.#overlaps(item.workItem, s.spec.scope);
    if (s.pullRequest && !s.merged && !s.enqueued && atMerge(s, events, facts)) {
      facts.merge = await this.#o.pullRequests.facts(item.workItem, s.pullRequest.number);
    }
    return facts;
  }

  /**
   * The work items in flight whose latest specs share files with this scope, each with the entries of it they share:
   * every other on the line that has not ended or closed and has a spec, in any pass, but those that wait on this one,
   * directly or through others. Under Just one, only the others chosen: the rest stand still, and waiting on one would
   * never end.
   */
  async #overlaps(workItem: string, scope: readonly string[]): Promise<{ workItem: string; files: string[] }[]> {
    this.#flight ??= this.#readFlight();
    const only = this.#o.only();
    const acted = (other: string) => only === null || only.includes(other);
    const flight = (await this.#flight).filter((f) => acted(f.workItem));
    const waitsOn = new Map(flight.map((f) => [f.workItem, f.waitsOn.filter(acted)]));
    const reaches = (from: string, seen = new Set<string>()): boolean => {
      if (from === workItem) return true;
      if (seen.has(from)) return false;
      seen.add(from);
      return (waitsOn.get(from) ?? []).some((next) => reaches(next, seen));
    };
    return flight.flatMap((other) => {
      if (other.workItem === workItem || !other.scope || reaches(other.workItem)) return [];
      const files = scopesOverlap(scope, other.scope);
      return files.length ? [{ workItem: other.workItem, files }] : [];
    });
  }

  async #readFlight(): Promise<InFlight[]> {
    const rows = (await this.#o.queue.all()).filter((row) => row.stage !== 'ended' && !row.waiting);
    const folded = await Promise.all(
      rows.map(async (row) => ({
        workItem: row.workItem,
        s: fold((await this.#o.workItems.events(row.workItem)).events),
      })),
    );
    return folded.flatMap(({ workItem, s }) =>
      s.closed
        ? []
        : [{ workItem, scope: s.lastSpec?.scope, waitsOn: s.waiting && !s.waiting.ended ? s.waiting.on : [] }],
    );
  }
}

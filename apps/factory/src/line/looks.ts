/**
 * Verify's looks at the version the stable Service runs, by the sense that saw a ticket's defect
 * (docs/COMPONENTS/RELEASE-AND-VERIFY.md#verify): at a release that carried the fix (`verify`), and again at a held,
 * waiting or just taken work item, or at an open ticket beside a verified fix (`recheck`). `verify.ts` judges; this
 * reads what a look needs, and appends what it found.
 *
 * A look changes nothing outside the store, but that a ticket found clear beside a fix is closed. One that could not
 * tell is made again later, and when is kept here in memory: a line started again looks at once.
 */
import { trace } from '@opentelemetry/api';
import type { PayloadOf } from '@software-factory/events';
import { cutAt, cutTo, ROUTE_SENSES } from '@software-factory/events';
import { lastEnd } from '@software-factory/store';
import type { PictureIndex } from '../pictures/index.ts';
import { ATTRIBUTES as A, inSpan } from '../spans.ts';
import { holdDraft } from './agents/agent.ts';
import type { Closing } from './closing.ts';
import type { LineContext } from './context.ts';
import { atTake, lookDue } from './machine.ts';
import { type Own, pagesFor } from './pictures.ts';
import type { QueueItem } from './queue.ts';
import { fold, type WorkItemState } from './state.ts';
import { type FirstSignal, type Look, look, type Target, type VerifyClients } from './verify.ts';
import { messageOf, type Promotion } from './work-items.ts';

export interface LooksOptions extends LineContext {
  closing: Closing;
  /** Where Verify looks. */
  clients: VerifyClients;
  /** The index of the pictures taken while each canary ran, or null to compare none. */
  pictures: Pick<PictureIndex, 'of' | 'lookOf'> | null;
  dryRun: boolean;
  /** How long until a look that could not tell is made again, and how long a sense may go on not telling. */
  verifyEveryMs: number;
  verifyWaitMs: number;
  /** The work items the line acts on under Just one now, or null for every one. */
  only: () => readonly string[] | null;
}

export class Looks {
  readonly #o: LooksOptions;
  /** When each work item whose last look, at Verify or again, could not tell may be looked at again. */
  readonly #lookAgainAt = new Map<string, number>();
  /** The open tickets the sense is looking at again beside a verified fix, which no other look or step may take up. */
  readonly #beside = new Set<string>();

  constructor(options: LooksOptions) {
    this.#o = options;
  }

  /** Whether a work item may be looked at now: not before a look that could not tell is due again. */
  due(workItem: string): boolean {
    return (this.#lookAgainAt.get(workItem) ?? Number.NEGATIVE_INFINITY) <= this.#o.now().getTime();
  }

  /** Puts a work item's next look off, after one that failed. */
  later(workItem: string): void {
    this.#lookAgainAt.set(workItem, this.#o.now().getTime() + this.#o.verifyEveryMs);
  }

  /** Forgets when a work item may be looked at again, once it closed. */
  forget(workItem: string): void {
    this.#lookAgainAt.delete(workItem);
  }

  /** The open tickets being looked at beside a verified fix, which no other look or step may take up. */
  get beside(): ReadonlySet<string> {
    return this.#beside;
  }

  /**
   * One look at Verify, by the sense of the ticket's first signal, at the version the stable Service runs. What it
   * found is appended, unless the line stopped meanwhile: a look is read-only, and the next start looks again.
   */
  async verify(workItem: string, promoted: PayloadOf<'release.promoted'>, signal: AbortSignal): Promise<void> {
    const target = await this.#target(workItem, promoted);
    const now = this.#o.now();
    const first = await this.#o.workItems.firstSignal(workItem);
    let found: Look;
    try {
      found = await look(first, target, { ...this.#o.clients, now, dryRun: this.#o.dryRun, signal });
    } catch (error) {
      found = { kind: 'wait', why: `the sense could not be asked: ${messageOf(error)}` };
    }
    trace.getActiveSpan()?.setAttribute(A.outcome, found.kind === 'finished' ? found.verification.outcome : found.kind);
    if (signal.aborted) return;
    // A release promoted while the sense looked: what it saw was of a version no longer stable. Look again at once.
    if (found.kind === 'finished' && !target.dryRun) {
      const stable = await this.#target(workItem, promoted);
      if (stable.version !== target.version) {
        this.#o.log.info({ workItem, looked: target.version, stable: stable.version }, 'a release came between');
        return;
      }
    }
    // Read only when something is appended: a look that cannot tell yet comes round every few minutes. A hold
    // carries the screenshots alone, so only a verification names the other work items the release carried.
    const shown = (named = false) => this.#pictures(workItem, promoted, first, named);
    switch (found.kind) {
      case 'wait': {
        const waitMs = this.#o.verifyWaitMs;
        const hours = waitMs / 3_600_000;
        if (now.getTime() - target.at.getTime() < waitMs) {
          this.#lookAgainAt.set(workItem, now.getTime() + this.#o.verifyEveryMs);
          this.#o.log.info({ workItem, version: target.version, why: found.why }, 'Verify cannot tell yet');
          return;
        }
        // A sense that still cannot tell long after the release may never: Martin judges, told why.
        const reason = cutTo(`Verify could not tell in ${hours} hours after the release: ${found.why}`, 300);
        await this.#o.workItems.append(workItem, [
          {
            ...holdDraft('factory', { stage: 'verify', kind: 'held', cause: 'verify', reason }),
            artifacts: (await shown()).artifacts,
          },
        ]);
        await this.#o.queue.moved(workItem);
        return;
      }
      case 'hold':
        // Martin judges with the pictures before him: every page on the version before and on the fix's.
        await this.#o.workItems.append(workItem, [
          {
            ...holdDraft('factory', {
              stage: 'verify',
              kind: 'approval',
              cause: 'verify',
              reason: cutTo(found.reason, 300),
            }),
            artifacts: (await shown()).artifacts,
          },
        ]);
        await this.#o.queue.moved(workItem);
        return;
      case 'finished': {
        const { pages, artifacts } = await shown(true);
        const v = { ...found.verification, pages };
        const said = v.dryRun ? 'by the dry run’s word' : `by the ${v.sense ?? 'sense'}`;
        await this.#o.workItems.append(workItem, [
          {
            type: 'verification.finished',
            actor: v.sense && v.sense !== 'report' && !v.dryRun ? v.sense : 'factory',
            summary: `${v.outcome === 'cleared' ? 'Cleared' : 'Persists'} on ${v.version?.slice(0, 7)}, ${said}`,
            payload: v,
            artifacts,
          },
        ]);
        this.#lookAgainAt.delete(workItem);
        await this.#o.queue.moved(workItem);
        this.#o.log.info({ workItem, outcome: v.outcome, sense: v.sense, version: v.version }, 'verified a release');
        if (v.outcome === 'cleared' && !v.dryRun) await this.#besideFix(workItem, first, signal);
        return;
      }
    }
  }

  /**
   * The release to verify a work item's fix on: the latest promoted since the one that carried it, which the stable
   * Service runs and which carries the fix too, or the dry run's own.
   */
  async #target(workItem: string, promoted: PayloadOf<'release.promoted'>): Promise<Target> {
    const { sql } = this.#o;
    const [own] = await sql<{ seq: string; ts: Date }[]>`
      select seq, ts from events
      where work_item = ${workItem} and type = 'release.promoted' and payload->>'release' = ${promoted.release}
      order by seq desc limit 1`;
    if (!own) throw new Error(`Work item ${workItem} has no promotion of ${promoted.release}`);
    if (promoted.dryRun) {
      return { against: promoted.previous, dryRun: true, version: promoted.version, at: new Date(own.ts) };
    }
    const latest = await this.#o.workItems.latestPromotion(own.seq);
    return this.#stableTarget(
      latest ?? { ...promoted, at: new Date(own.ts), seq: own.seq },
      // The version before the fix: what the release that carried it replaced.
      promoted.previous,
    );
  }

  /**
   * A real release as a sense looks at it, with the canary's analysis of its last step, on whichever work item (or
   * the line) has it: a release found live has none. `against` is the version the look compares with.
   */
  async #stableTarget(promotion: Promotion, against: string): Promise<Target> {
    const { release, watched } = promotion;
    const [step] = watched
      ? await this.#o.sql<{ measures: PayloadOf<'canary.stepped'>['analysis']['measures'] }[]>`
          select payload->'analysis'->'measures' as measures from events
          where type = 'canary.stepped' and payload->>'release' = ${release}
          order by seq desc limit 1`
      : [];
    return {
      against,
      dryRun: false,
      version: promotion.version,
      at: promotion.at,
      ...(watched ? { analysis: { release, against: promotion.previous, measures: step?.measures ?? [] } } : {}),
    };
  }

  /**
   * One look again at a work item's signal, by the sense of the ticket's first signal, at the version the stable
   * Service runs, which did not carry its fix (`look`, as at Verify, with no pictures). What it found is appended,
   * unless the line stopped meanwhile or a release came between. A look that cannot tell is tried again later; at the
   * end of a wait, after the policy's wait from the wait's end, it is recorded as unsure, and the work item goes on to
   * Build. As the line takes a ticket, it is recorded as unsure at once, and the ticket goes on to Plan. Beside another's verified fix (`fix`),
   * only what cleared or persists is recorded: a ticket the sense could not tell of is looked at again as it is taken.
   */
  async recheck(
    workItem: string,
    occasion: PayloadOf<'signal.rechecked'>['for'],
    state: WorkItemState,
    signal: AbortSignal,
  ): Promise<void> {
    const now = this.#o.now();
    const first = await this.#o.workItems.firstSignal(workItem);
    const sense = ROUTE_SENSES.find((one) => one === first?.sense);
    const base = {
      for: occasion,
      ...(sense ? { sense } : {}),
      check: cutAt(first?.check ?? 'the ticket’s signal', 120),
    };
    const promotion = await this.#o.workItems.latestPromotion();
    if (!promotion) {
      if (occasion !== 'wait') return;
      const why = 'no release of the app has been recorded';
      return this.#rechecked(workItem, { ...base, outcome: 'unsure', carried: [], why });
    }
    const target = await this.#stableTarget(promotion, promotion.previous);
    let found: Look;
    try {
      found = await look(first, target, { ...this.#o.clients, now, dryRun: this.#o.dryRun, signal });
    } catch (error) {
      found = { kind: 'wait', why: `the sense could not be asked: ${messageOf(error)}` };
    }
    trace.getActiveSpan()?.setAttribute(A.outcome, found.kind === 'finished' ? found.verification.outcome : found.kind);
    if (signal.aborted) return;
    // A release promoted while the sense looked: what it saw was of a version no longer stable. Look again.
    if (found.kind === 'finished' && (await this.#o.workItems.latestPromotion())?.release !== promotion.release) {
      this.#o.log.info({ workItem, looked: promotion.version }, 'a release came between');
      return;
    }
    if (occasion === 'fix' && found.kind !== 'finished') return;
    const looked = {
      release: promotion.release,
      version: promotion.version,
      against: promotion.previous,
      ...(await this.#carriedSince(workItem, promotion)),
    };
    switch (found.kind) {
      case 'finished': {
        const { outcome, evidence } = found.verification;
        if (outcome === 'cleared' || outcome === 'persists') {
          return this.#rechecked(workItem, { ...base, ...looked, outcome, ...(evidence ? { evidence } : {}) });
        }
        return;
      }
      case 'hold':
        return this.#rechecked(workItem, { ...base, ...looked, outcome: 'unsure', why: cutTo(found.reason, 200) });
      case 'wait': {
        // A wait goes on for no longer than the policy's after the work it waited on ended; a hold's look stops there.
        // A ticket just taken waits for no sense: it goes on to Plan at once.
        const ended = occasion === 'wait' ? await this.#waitEnded(state) : undefined;
        if (occasion !== 'take' && (ended === undefined || now.getTime() - ended < this.#o.verifyWaitMs)) {
          this.#lookAgainAt.set(workItem, now.getTime() + this.#o.verifyEveryMs);
          this.#o.log.info({ workItem, version: target.version, why: found.why }, 'a look again cannot tell yet');
          return;
        }
        const hours = this.#o.verifyWaitMs / 3_600_000;
        const said =
          occasion === 'take'
            ? cutTo(`the sense could not tell: ${found.why}`, 200)
            : cutTo(`the sense could not tell in ${hours} hours: ${found.why}`, 200);
        return this.#rechecked(workItem, { ...base, ...looked, outcome: 'unsure', why: said });
      }
    }
  }

  /**
   * As Verify clears a fix, the sense looks again at each open ticket of the same sense and symptom that the line has
   * not taken, whose signal was last seen on a version before the one it verified: a fix may clear more than its own
   * ticket, as one change can fix one defect on several pages. One that cleared closes as verified, naming the fixes
   * the releases since carried; one still seen waits to be taken, and is not looked at again for that release.
   */
  async #besideFix(workItem: string, first: FirstSignal | undefined, signal: AbortSignal): Promise<void> {
    // Just one leaves every other work item as it is.
    if (this.#o.only() !== null || !first?.symptom || first.sense === 'report' || first.sense === 'planner') return;
    const promotion = await this.#o.workItems.latestPromotion();
    if (!promotion) return;
    const { sql } = this.#o;
    const rows = await sql<{ work_item: string }[]>`
      select t.work_item from events t
      cross join lateral (
        select s.payload from events s
        where s.work_item = t.work_item and s.type = 'signal.received' order by s.seq limit 1
      ) opener
      where t.type = 'ticket.opened' and not t.sample and t.work_item <> ${workItem}
        and opener.payload->>'sense' = ${first.sense} and opener.payload->>'symptom' = ${first.symptom}
        and ${lastEnd(sql, 't.work_item')} is distinct from 'work-item.closed'
        and not exists (select 1 from line l where l.work_item = t.work_item)
      order by t.seq limit ${BESIDE_A_FIX * 5}`;
    const stable = { release: promotion.release, version: promotion.version, due: true };
    let looked = 0;
    for (const { work_item: other } of rows) {
      if (signal.aborted || looked >= BESIDE_A_FIX) return;
      const before = fold((await this.#o.workItems.events(other)).events);
      if (!atTake(before) || !lookDue(before, stable)) continue;
      looked += 1;
      this.#beside.add(other);
      try {
        await inSpan('recheck', { [A.workItem]: other }, () => this.recheck(other, 'fix', before, signal));
        const after = fold((await this.#o.workItems.events(other)).events);
        // Taken meanwhile, the line closes it on the clearance as it comes to it.
        if (!after.cleared || after.closed || (await this.#o.queue.get(other))) continue;
        const cleared = { do: 'verified', verification: undefined, rechecked: after.cleared } as const;
        await this.#o.closing.verified(untaken(other), cleared, after);
        this.#lookAgainAt.delete(other);
        this.#o.log.info({ workItem, also: other }, 'a ticket beside a verified fix cleared too');
      } catch (error) {
        this.#o.log.warn({ workItem, other, err: error }, 'could not look again at a ticket beside a verified fix');
      } finally {
        this.#beside.delete(other);
      }
    }
  }

  /** Appends a look again, and lets the work item move on from it. */
  async #rechecked(workItem: string, payload: PayloadOf<'signal.rechecked'>): Promise<void> {
    await this.#o.workItems.append(workItem, [
      {
        type: 'signal.rechecked',
        actor: payload.sense && payload.sense !== 'report' ? payload.sense : 'factory',
        summary: recheckedLine(payload),
        payload,
      },
    ]);
    this.#lookAgainAt.delete(workItem);
    await this.#o.queue.moved(workItem);
    this.#o.log.info(
      { workItem, for: payload.for, outcome: payload.outcome, version: payload.version },
      'looked again at a signal',
    );
  }

  /** The work items a release carried, as its start recorded them, but this one, oldest first. */
  async #carriedBy(release: string, workItem: string): Promise<string[]> {
    const rows = await this.#o.sql<{ work_item: string }[]>`
      select distinct work_item, work_item::bigint as number from events
      where type = 'release.started' and payload->>'release' = ${release} and work_item is not null
        and work_item <> ${workItem}
      order by number limit 20`;
    return rows.map((row) => row.work_item);
  }

  /**
   * What a look again at `promotion` credits: the work items, but this one, carried by every real release promoted
   * since the version the ticket's signal was last seen on became the stable one, up to and with that one, oldest
   * first, each with the pull request it merged, and that version. The signal is the sense's that looks, the ticket's
   * first (`firstSignal`): another sense's, joined to the ticket since, says nothing of what that one saw. It goes
   * by the versions, not by when triage
   * recorded the signal, which may be late: after a promotion, on the version before it. A version the line never
   * saw promoted counts from the first release that replaced it, or, with none, from the first signal on it. Its own release, if it had one, carried its fix: not another's.
   */
  async #carriedSince(
    workItem: string,
    promotion: Promotion,
  ): Promise<Pick<PayloadOf<'signal.rechecked'>, 'carried' | 'since' | 'merged'>> {
    const { sql } = this.#o;
    const [seen] = await sql<{ version: string; from: string }[]>`
      with last as (
        select payload->>'version' as version, payload->>'sense' as sense from events
        where work_item = ${workItem} and type = 'signal.received'
          and payload->>'sense' = (
            select payload->>'sense' from events
            where work_item = ${workItem} and type = 'signal.received' order by seq limit 1)
        order by seq desc limit 1
      )
      select last.version, coalesce(
        (select max(p.seq) from events p
         where p.type = 'release.promoted' and (p.payload->>'dryRun')::boolean is not true and p.seq <= ${promotion.seq}
           and (starts_with(p.payload->>'version', last.version) or starts_with(last.version, p.payload->>'version'))),
        (select min(p.seq) - 1 from events p
         where p.type = 'release.promoted' and (p.payload->>'dryRun')::boolean is not true and p.seq <= ${promotion.seq}
           and (starts_with(p.payload->>'previous', last.version) or starts_with(last.version, p.payload->>'previous'))),
        (select min(e.seq) from events e
         where e.work_item = ${workItem} and e.type = 'signal.received' and e.payload->>'version' = last.version
           and e.payload->>'sense' = last.sense)
      )::text as from
      from last`;
    const rows = await sql<{ work_item: string; pull_request: number | null }[]>`
      with releases as (
        select distinct payload->>'release' as release from events
        where type = 'release.promoted' and (payload->>'dryRun')::boolean is not true
          and seq > ${seen?.from ?? '0'} and seq <= ${promotion.seq}
      ), carried as (
        select distinct s.work_item from events s join releases r on s.payload->>'release' = r.release
        where s.type = 'release.started' and s.work_item is not null and s.work_item <> ${workItem}
      )
      select c.work_item, (
        select (m.payload->>'number')::int from events m
        where m.work_item = c.work_item and m.type = 'pull-request.merged' order by m.seq desc limit 1
      ) as pull_request
      from carried c order by c.work_item::bigint limit 20`;
    const merged = rows.flatMap((row) =>
      row.pull_request === null ? [] : [{ workItem: row.work_item, pullRequest: row.pull_request }],
    );
    return {
      carried: rows.map((row) => row.work_item),
      ...(seen ? { since: seen.version } : {}),
      ...(merged.length ? { merged } : {}),
    };
  }

  /** When the last of the work items a work item waited on closed, or undefined while one is open. */
  async #waitEnded(state: WorkItemState): Promise<number | undefined> {
    const closed = await this.#o.workItems.closedAt(state.waiting?.on ?? []);
    const times = Object.values(closed).map((c) => (c ? Date.parse(c.closedAt) : Number.NaN));
    return times.length && times.every((t) => !Number.isNaN(t)) ? Math.max(...times) : undefined;
  }

  /**
   * The pages pictured while the release that carried the fix ran as a canary beside the version before, with the
   * ticket's own marked, and, when `named`, each other work item's the release carried named (`pictures.ts`). A dry
   * run's release never ran, and has none.
   */
  async #pictures(
    workItem: string,
    promoted: PayloadOf<'release.promoted'>,
    first: FirstSignal | undefined,
    named: boolean,
  ) {
    const { pictures } = this.#o;
    if (!pictures || promoted.dryRun) return { pages: [], artifacts: [] };
    // The ticket's own page: where its sense last boxed its check, with the elements it boxed, and its route.
    const ownOf = async (signal: FirstSignal | undefined): Promise<Own> => {
      const look = signal && (await pictures.lookOf(signal.sense, signal.check, signal.route));
      return {
        route: signal?.route ?? '*',
        ...(look && { path: look.path, selectors: look.elements.map((e) => e.selector) }),
      };
    };
    try {
      const taken = await pictures.of(promoted.version, promoted.previous);
      if (!taken.length) return { pages: [], artifacts: [] };
      const others = named ? await this.#othersOwn(promoted.release, workItem, ownOf) : [];
      const shown = pagesFor(taken, await ownOf(first), others);
      if (first && !shown.pages.some((p) => p.intended)) {
        this.#o.log.info({ release: promoted.release, route: first.route }, 'no page pictured is the ticket’s own');
      }
      return shown;
    } catch (error) {
      this.#o.log.warn({ release: promoted.release, err: error }, 'the release’s pictures could not be read');
      return { pages: [], artifacts: [] };
    }
  }

  /**
   * The other work items a release carried, each with its own page, to name on the pages a verification compares.
   * Only a label: one that cannot be read leaves every page unnamed, and the ticket's own pages as they are.
   */
  async #othersOwn(release: string, workItem: string, ownOf: (signal: FirstSignal | undefined) => Promise<Own>) {
    try {
      return await Promise.all(
        (await this.#carriedBy(release, workItem)).map(async (other) => ({
          workItem: other,
          own: await ownOf(await this.#o.workItems.firstSignal(other)),
        })),
      );
    } catch (error) {
      this.#o.log.warn({ release, err: error }, 'the other work items the release carried could not be read');
      return [];
    }
  }
}

/** The most open tickets the sense looks at again beside one verified fix, of five times as many it reads. */
const BESIDE_A_FIX = 10;

/** A ticket the line has not taken, as closing it reads it: no row, so no issue, step or pull request. */
const untaken = (workItem: string): QueueItem => ({
  workItem,
  stage: 'plan',
  steps: 0,
  failures: 0,
  failure: null,
  issue: null,
  session: null,
  effects: null,
});

/** A look again, in a line, as its event's summary says it. */
function recheckedLine(r: PayloadOf<'signal.rechecked'>): string {
  const on = r.version ? ` on ${r.version.slice(0, 7)}` : '';
  const by = r.sense ? `, by the ${r.sense}` : '';
  if (r.for === 'take') {
    if (r.outcome === 'cleared') return `Gone${on} as the line took it${by}`;
    if (r.outcome === 'persists') return `Still seen${on} as the line took it${by}: on to Plan`;
    return `As the line took it, the sense could not tell${on}: on to Plan`;
  }
  if (r.for === 'fix') {
    return r.outcome === 'cleared'
      ? `Cleared${on} beside a verified fix${by}`
      : `Still seen${on} beside a verified fix${by}`;
  }
  if (r.for === 'wait') {
    if (r.outcome === 'cleared') return `Its wait over, cleared${on}${by}`;
    if (r.outcome === 'persists') return `Its wait over, still seen${on}${by}: on to Build`;
    return `Its wait over, the sense could not tell${on}: on to Build`;
  }
  if (r.outcome === 'cleared') return `Cleared${on} on a release that did not carry its fix${by}`;
  if (r.outcome === 'persists') return `Still seen${on}${by}`;
  return `The sense could not tell${on}`;
}

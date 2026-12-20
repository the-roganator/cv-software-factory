/**
 * What a run reads of the line under an app's test, from the store: which ticket the scan's send made or joined (the one
 * the line is told to take), what the line has done with it since (its hold, its end, its adds to the merge queue, and
 * any step it started for another work item), and how a ticket that must close with no change ended (W3b). The harness
 * reads the scratch cluster's store with `psql`, the simulation its own Postgres: both through a `Store`, which answers
 * a query as rows of text, `psql -At` style, so one set of queries reads both.
 */
import { sendOfScan, type TicketFacts } from '../bin/decide.ts';
import type { Scan, State } from './state.ts';

/** A query of the store, as rows of text: `''` for null, ISO 8601 for a time. */
export type Store = (query: string) => string[][] | Promise<string[][]>;

/** A name as it goes into a query, between single quotes. */
const quoted = (text: string) => text.replace(/'/g, "''");

/**
 * The work item a scan's send made or joined for a dependency, under the harness's rules, or undefined while there is
 * none yet. `fresh` is false once the run has waited long enough (four minutes): the open ticket for the dependency is
 * then taken as it stands. `say` is told what was found, in the harness's words.
 */
export async function ticketOfScan(o: {
  store: Store;
  dependency: string;
  scan: Scan;
  /** The names of the test's moves, for the target the scan gives the dependency (an image's). */
  moves: string[];
  fresh: boolean;
  say?: (line: string) => void;
}): Promise<string | undefined> {
  const name = quoted(o.dependency);
  const scanned = o.scan.createdAt;
  const say = o.say ?? (() => {});
  const ticket = async (fresh: boolean) =>
    (
      await o.store(
        `select o.work_item from events o where o.type = 'work-item.opened' and o.payload->'dependency'->>'name' = '${name}' and not exists (select 1 from events c where c.work_item = o.work_item and c.type = 'work-item.closed')${fresh ? ` and exists (select 1 from events g where g.work_item = o.work_item and g.type = 'signal.received' and g.ts >= '${scanned}')` : ''} order by o.seq desc limit 1`,
      )
    )[0]?.[0] || undefined;
  if (!o.fresh) return ticket(false);
  // The target of the test's own move in the scan the run stands on, where its document gives one (an image's): the
  // first scan after the reset may list a lesser move of the same name, which the sense sends too, and a ticket taken
  // on that send has the line plan for the wrong target.
  const stands = (o.scan.moves ?? []).find((m) => o.moves.includes(m.name))?.to;
  if (sendOfScan(undefined, stands) !== undefined) {
    const rows = await o.store(
      `select work_item, signal->'move'->>'to' from inbox where sense = 'dependency' and signal->'move'->>'name' = '${name}' and received_at >= '${scanned}' and triaged_at is not null and work_item is not null order by received_at desc`,
    );
    const row = rows.find(([, to]) => sendOfScan(to, stands));
    const open = row?.[0] && row[0] === (await ticket(false)) ? row[0] : undefined;
    if (open) say(`triage put the signal for ${o.dependency} to ${row?.[1]}, this scan's target, on #${open}`);
    return open;
  }
  // A lockfile's move, which both scans list alike: one with a dependency signal since the scan started, or the one
  // the inbox says triage counted the send on (a send that says what the ticket holds appends no event).
  const since = await ticket(true);
  if (since) return since;
  const row = (
    await o.store(
      `select work_item, outcome from inbox where sense = 'dependency' and signal->'move'->>'name' = '${name}' and received_at >= '${scanned}' and triaged_at is not null and work_item is not null order by received_at desc limit 1`,
    )
  )[0];
  const open = row?.[0] && row[0] === (await ticket(false)) ? row[0] : undefined;
  if (open) say(`triage put this scan's signal for ${o.dependency} on #${open} (${row?.[1]})`);
  return open;
}

/** How long the line may go with no event on its work item, and no step running, before it is stuck. */
export const STALLED_S = 600;

/**
 * What the store says of the work item the line was given since it was taken: its hold for Martin (not the wait for
 * its deploy), its end, steps started for any other work item, its events, and its adds to and removals from the
 * merge queue. `stalled` is asked only when nothing has happened on it for `STALLED_S` seconds and it is neither held
 * nor closed: why the line is stuck, or undefined while a step still runs.
 */
export async function lineFacts(o: {
  store: Store;
  workItem: string;
  startedAt: string;
  now: number;
  stalled?: (idleS: number) => string | undefined | Promise<string | undefined>;
}): Promise<NonNullable<State['line']>> {
  const events = await o.store(
    `select type, coalesce(payload->>'reason', payload->>'outcome', ''), coalesce(payload->>'cause', ''), coalesce(payload->>'commit', ''), coalesce((payload->'failed')::text, '') from events where work_item = '${o.workItem}' and ts >= '${o.startedAt}' order by seq`,
  );
  const types = events.map(([type]) => type ?? '');
  const enqueued = events.filter(([type]) => type === 'pull-request.enqueued').map(([, , , commit]) => commit ?? '');
  const dequeued = events
    .filter(([type]) => type === 'pull-request.dequeued')
    .map(([, reason, , commit, failed]) => ({ reason: reason ?? '', commit: commit ?? '', failed: failed ?? '' }));
  const lastHold = types.lastIndexOf('hold.started');
  // A merged fix waits at Release for its deploy pull request (cause `deploy`), which the line queues itself: a wait,
  // not a hold for Martin.
  const waitsForDeploy = lastHold >= 0 && events[lastHold]?.[2] === 'deploy';
  let held =
    lastHold >= 0 && !waitsForDeploy && !types.slice(lastHold).includes('hold.answered')
      ? events[lastHold]?.[1] || 'no reason given'
      : undefined;
  const closed = events.find(([type]) => type === 'work-item.closed')?.[1];
  const strays = (
    await o.store(
      `select distinct work_item from events where ts >= '${o.startedAt}' and work_item is not null and work_item <> '${o.workItem}' and type in ('model.called', 'spec.written', 'pull-request.pushed', 'gates.started', 'issue.opened')`,
    )
  ).map(([n]) => `#${n}`);
  // From the take, for a ticket days old (8a): the latest of its events since.
  const [last] = await o.store(
    `select coalesce(max(ts), '${o.startedAt}'::timestamptz) from events where work_item = '${o.workItem}' and ts >= '${o.startedAt}'`,
  );
  const idleS = Math.round((o.now - Date.parse(last?.[0] || o.startedAt)) / 1000);
  const stalled =
    !held && !waitsForDeploy && !closed && idleS > STALLED_S && o.stalled ? await o.stalled(idleS) : undefined;
  if (types.includes('hold.answered')) held = `a hold was answered: ${held ?? ''}`;
  return { held, closed, stalled, strays, events: types, enqueued, dequeued };
}

/**
 * How a ticket that must close with no change ended, from when it was taken: its events, its end, its hold, the line's
 * failed steps, and its issue as GitHub has it (`issue` reads one by number).
 */
export async function ticketFacts(
  store: Store,
  issue: (
    number: number,
  ) => Promise<{ state: string; state_reason?: string | null; closed_by?: { login?: string } | null }>,
  then: TicketFacts,
): Promise<void> {
  const events = await store(
    `select type, coalesce(payload->>'outcome', ''), coalesce(payload->>'reason', ''), coalesce(payload->>'cause', ''), coalesce(payload->>'number', '') from events where work_item = '${then.workItem}' and ts >= '${then.takenAt}' order by seq`,
  );
  then.events = events.map(([type]) => type ?? '');
  const end = events.find(([type]) => type === 'work-item.closed');
  if (end) then.closed = { outcome: end[1] ?? '', reason: end[2] ?? '' };
  const lastHold = then.events.lastIndexOf('hold.started');
  then.held =
    lastHold >= 0 && !then.events.slice(lastHold).includes('hold.answered')
      ? events[lastHold]?.[2] || 'no reason given'
      : undefined;
  if (then.events.includes('hold.answered')) then.held = `a hold was answered: ${then.held ?? ''}`;
  then.failures = Number(
    (await store(`select coalesce(max(failures), 0) from line where work_item = '${then.workItem}'`))[0]?.[0] ?? 0,
  );
  // Its issue, the one the line opened for it (or holds from before), as GitHub has it.
  const number = Number(
    events.find(([type]) => type === 'issue.opened')?.[4] ||
      (await store(`select coalesce(max(issue), 0) from line where work_item = '${then.workItem}'`))[0]?.[0] ||
      0,
  );
  if (number) {
    const read = await issue(number);
    then.issue = {
      number,
      state: read.state,
      ...(read.state_reason ? { reason: read.state_reason } : {}),
      ...(read.closed_by?.login ? { by: read.closed_by.login } : {}),
    };
  }
}

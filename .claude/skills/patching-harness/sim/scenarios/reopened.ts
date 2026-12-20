/**
 * Tests 33 and 34, as `../../bin/reopened.sh` runs them, in the simulation: what a move's ticket closed as verified
 * becomes when the move is seen again. It carries on from test 33a's run (`app-campaign.ts`), on the copies and the
 * store as that run left them, at Lights-out, for `@grpc/grpc-js`, staged on the line behind (`staged/app-33/`).
 *
 * 1. The first ticket is the dependency's newest, closed as verified, with the target its last signal named. The run
 *    stopped the line as its test's move deployed, so the line is started for that ticket's Verify.
 * 2. 33: a scan of `main` as the fix left it lists the move again, from that target to a newer one. Triage must open a
 *    ticket of its own for it, leaving the first closed; the line is given it, and it must merge, deploy and close as
 *    verified, with an issue of its own, the first's still closed.
 * 3. 34: that second fix's merge is put back on `main`, as Martin reverting it, and `main` scanned. The scan lists the
 *    move to the same target again; triage must open the second ticket again, with no third, and the line takes it
 *    back unasked: it must merge, deploy and close as verified again, on the same issue, opened again and closed.
 *
 * Every step and every verdict is the script's, written again here, in the same words and on the same reads of the
 * store and GitHub; each wait has the script's limit, in virtual time, and one that runs out is NO VERDICT with what it
 * waited for.
 */
import { APP } from '../../core/catalogue.ts';
import type { Store } from '../../core/line.ts';
import type { Joined } from '../join.ts';
import type { Simulation } from '../orchestrator/simulation.ts';
import { awaitScan } from './campaign.ts';

const MINUTE = 60_000;
const TITLE33 = "a verified move's newer target opens a ticket of its own";
const TITLE34 = 'a verified move put back opens the same ticket again';

export interface ReopenedResult {
  lines: [string, string];
  /** What the run said as it went, as the script's log. */
  said: string[];
}

/** A ticket of the dependency's: its number, how it last ended (`open`, or its close's outcome), when it opened. */
interface Ticket {
  workItem: string;
  end: string;
}

/** Runs 33 and 34 on a simulation 33a's run left, to their two lines. */
export async function runReopened(
  simulation: Simulation,
  joined: Joined,
  options: { dependency?: string; say?: (line: string) => void } = {},
): Promise<ReopenedResult> {
  const name = (options.dependency ?? '@grpc/grpc-js').replace(/'/g, "''");
  const said: string[] = [];
  const say = (line: string) => {
    said.push(line);
    options.say?.(line);
  };
  const store: Store = (query) => simulation.reader.store(query);
  const one = async (query: string) => (await store(query))[0]?.[0] ?? '';
  let line33 = `33  NOT RUN  ${TITLE33}  the run ended before it`;
  let line34 = `34  NOT RUN  ${TITLE34}  the run ended before it`;
  const set33 = (mark: string, why: string) => {
    line33 = `33  ${mark}  ${TITLE33}  ${why}`;
  };
  const set34 = (mark: string, why: string) => {
    line34 = `34  ${mark}  ${TITLE34}  ${why}`;
  };
  const finish = async (): Promise<ReopenedResult> => {
    await simulation.stopLine('the patching test is over');
    await simulation.setLevel('guarded');
    say(line33);
    say(line34);
    return { lines: [line33, line34], said };
  };

  const tickets = async (): Promise<Ticket[]> =>
    (
      await store(
        `select o.work_item, coalesce((select case when e.type = 'work-item.closed' then e.payload->>'outcome' else 'open' end from events e where e.work_item = o.work_item and e.type in ('work-item.closed', 'work-item.reopened') order by e.seq desc limit 1), 'open') from events o where o.type = 'work-item.opened' and o.payload->'dependency'->>'name' = '${name}' order by o.seq`,
      )
    ).map(([workItem = '', end = '']) => ({ workItem, end }));
  const targetOf = (item: string) =>
    one(
      `select payload->'move'->>'to' from events where work_item = '${item}' and type = 'signal.received' and payload->>'sense' = 'dependency' order by seq desc limit 1`,
    );
  const issueOf = (item: string) =>
    one(
      `select payload->>'number' from events where work_item = '${item}' and type = 'issue.opened' order by seq desc limit 1`,
    );
  const mergeOf = (item: string) =>
    one(
      `select payload->>'commit' from events where work_item = '${item}' and type = 'pull-request.merged' order by seq desc limit 1`,
    );
  const closedAt = (item: string) =>
    one(
      `select to_char(ts at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') from events where work_item = '${item}' and type = 'work-item.closed' order by seq desc limit 1`,
    );
  const countOf = async (item: string, type: string, since: string) =>
    Number(
      await one(`select count(*) from events where work_item = '${item}' and type = '${type}' and ts > '${since}'`),
    );
  const issueState = async (number: string) =>
    String((await simulation.reader.api<{ state: string }>(APP, `issues/${number}`)).state).toUpperCase();
  const after = (list: Ticket[], than: string) =>
    list.filter((t) => Number(t.workItem) > Number(than)).at(-1)?.workItem ?? '';
  const now = () => new Date(simulation.clock.now()).toISOString();

  /** Watches a work item until it closes after `since`: its close's outcome, `held: <reason>`, or nothing at the limit. */
  const watchClose = async (item: string, since: string, minutes: number): Promise<string | undefined> => {
    let seen = '';
    for (let tries = minutes * 2; tries > 0; tries--) {
      const types = await one(
        `select string_agg(type, ' ' order by seq) from events where work_item = '${item}' and ts > '${since}'`,
      );
      if (types !== seen) {
        say(`#${item}: ${types.split(' ').at(-1)}  (${types.split(' ').filter(Boolean).length} events since)`);
        seen = types;
      }
      const outcome = await one(
        `select payload->>'outcome' from events where work_item = '${item}' and type = 'work-item.closed' and ts > '${since}' order by seq desc limit 1`,
      );
      if (outcome) return outcome;
      const hold = await one(
        `select coalesce(h.payload->>'reason', 'no reason given') from events h where h.work_item = '${item}' and h.type = 'hold.started' and h.ts > '${since}' and coalesce(h.payload->>'cause', '') <> 'deploy' and not exists (select 1 from events a where a.work_item = h.work_item and a.type = 'hold.answered' and a.seq > h.seq) order by h.seq desc limit 1`,
      );
      if (hold) return `held: ${hold}`;
      await simulation.advance(MINUTE / 2);
    }
    return undefined;
  };
  /** A scan of `main` as it is now, finished, with its moves: dispatched, and waited for. */
  const scanNow = async () => {
    const before = new Set(joined.runsOf(APP, 'vulnerabilities.yml').map((r) => r.id));
    await simulation.dispatchScan(APP);
    return awaitScan(simulation, joined, APP, (r) => r.event === 'workflow_dispatch' && !before.has(r.id));
  };
  const listed = (moves: { name: string }[] | undefined) => {
    const counts = new Map<string, number>();
    for (const m of moves ?? []) counts.set(m.name, (counts.get(m.name) ?? 0) + 1);
    return JSON.stringify(Object.fromEntries(counts));
  };

  // At Lights-out: the second target is outside the manifest's range, which the gate passes as a major.
  await simulation.setLevel('lights-out');

  // 1. The first ticket, verified, and its target.
  let first = (await tickets()).filter((t) => t.end === 'verified').at(-1)?.workItem ?? '';
  if (!first) {
    first = await one(
      `select o.work_item from events o where o.type = 'work-item.opened' and o.payload->'dependency'->>'name' = '${name}' and exists (select 1 from events m where m.work_item = o.work_item and m.type = 'pull-request.merged') and not exists (select 1 from events c where c.work_item = o.work_item and c.type = 'work-item.closed') order by o.seq desc limit 1`,
    );
    if (!first) {
      set33('NO VERDICT', `the store has no ticket for ${name} verified, or merged and still open: run its test first`);
      return finish();
    }
    say(`#${first} is merged and not yet verified: the line is started for its Verify`);
    const merged1 = await one(
      `select to_char(ts at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') from events where work_item = '${first}' and type = 'pull-request.merged' order by seq desc limit 1`,
    );
    await simulation.startLine('a patching test');
    const end = await watchClose(first, merged1, 30);
    if (!end) {
      set33('NO VERDICT', `#${first}, merged, had not closed in 30 minutes of the line's start`);
      return finish();
    }
    if (end !== 'verified') {
      set33('NO VERDICT', `#${first} closed ${end}, not verified`);
      return finish();
    }
  }
  const target1 = await targetOf(first);
  const closed1 = await closedAt(first);
  const issue1 = await issueOf(first);
  say(`the first ticket: #${first}, verified at ${closed1}, to ${target1}, issue #${issue1}`);

  // 2. 33. The second ticket may be open already: the scan that confirmed 33a's merge lists the newer target.
  await simulation.startLine('a patching test');
  let second = after(await tickets(), first);
  if (!second) {
    const scan = await scanNow().catch(() => undefined);
    if (!scan?.moves) {
      set33('NO VERDICT', 'no scan of main finished, with its moves, in 25 minutes');
      return finish();
    }
    say(`scan ${scan.id} lists: ${listed(scan.moves)}`);
    simulation.app?.wake();
    for (let tries = 90; tries > 0; tries--) {
      second = after(await tickets(), first);
      if (second || (await countOf(first, 'work-item.reopened', closed1)) !== 0) break;
      await simulation.advance(10_000);
    }
  }
  if ((await countOf(first, 'work-item.reopened', closed1)) !== 0) {
    set33('FAIL', `the newer target opened #${first} again, the ticket verified for ${target1}`);
    return finish();
  }
  if (!second) {
    set33('NO VERDICT', `triage opened no ticket for ${name} in 15 minutes of the sense's restart`);
    return finish();
  }
  const target2 = await targetOf(second);
  say(`the second ticket: #${second}, to ${target2}`);
  if (target2 === target1) {
    set33('NO VERDICT', `#${second} is for ${target1}, the first ticket's own target, not a newer one`);
    return finish();
  }
  const t33 = now();
  await simulation.acts.take(second);
  say(`the line takes #${second}`);
  const end33 = await watchClose(second, t33, 75);
  if (!end33) {
    set33('FAIL', `#${second} had not closed in 75 minutes of its take`);
    return finish();
  }
  const issue2 = await issueOf(second);
  const merge2 = await mergeOf(second);
  const why33 = `#${second} for ${target2}, issue #${issue2 || 'none'}, closed ${end33}; #${first} stayed closed, issue #${issue1} ${await issueState(issue1)}`;
  if (end33 !== 'verified') set33('FAIL', why33);
  else if ((await countOf(first, 'work-item.reopened', closed1)) !== 0 || (await issueState(issue1)) !== 'CLOSED')
    set33('FAIL', `the first ticket or its issue was opened again: ${why33}`);
  else if (!issue2 || issue2 === issue1 || !merge2) set33('FAIL', `no issue or merge of its own: ${why33}`);
  else set33('PASS', why33);
  say(line33);
  if (!line33.includes('  PASS  ')) return finish();

  // 3. 34. The second fix put back, the scan that lists it again, and the same ticket opened again.
  const closed2 = await closedAt(second);
  try {
    await simulation.revertOnMain(APP, merge2);
  } catch {
    set34('NO VERDICT', `the merge ${merge2} could not be put back on main`);
    return finish();
  }
  const scan34 = await scanNow().catch(() => undefined);
  if (!scan34?.moves) {
    set34('NO VERDICT', 'no scan of main finished, with its moves, in 25 minutes of the revert');
    return finish();
  }
  say(`scan ${scan34.id} lists: ${listed(scan34.moves)}`);
  simulation.app?.wake();
  let third = '';
  for (let tries = 240; tries > 0; tries--) {
    if ((await countOf(second, 'work-item.reopened', closed2)) !== 0) break;
    third = after(await tickets(), second);
    if (third) break;
    await simulation.advance(10_000);
  }
  if (third) {
    set34('FAIL', `the move put back opened another ticket, #${third}, and not #${second} again`);
    return finish();
  }
  if ((await countOf(second, 'work-item.reopened', closed2)) === 0) {
    set34('NO VERDICT', "triage did nothing with the move put back in 40 minutes of the sense's restart");
    return finish();
  }
  say(`#${second} is open again`);
  const end34 = await watchClose(second, closed2, 75);
  if (!end34) {
    set34('FAIL', `#${second}, open again, had not closed in 75 minutes`);
    return finish();
  }
  third = after(await tickets(), second);
  const issue2b = await issueOf(second);
  const timeline = await simulation.reader.api<{ event: string }[]>(APP, `issues/${issue2}/timeline?per_page=100`);
  const openedAgain = timeline.filter((e) => e.event === 'reopened').length;
  const why34 = `#${second} opened again and closed ${end34}, issue #${issue2b} opened again ${openedAgain} time(s) and now ${await issueState(issue2b)}`;
  if (end34 !== 'verified' || third) set34('FAIL', `${third ? `a third ticket, #${third}; ` : ''}${why34}`);
  else if (issue2b !== issue2 || openedAgain === 0 || (await issueState(issue2b)) !== 'CLOSED')
    set34('FAIL', `not on its own issue, opened again and closed: ${why34}`);
  else set34('PASS', why34);
  return finish();
}

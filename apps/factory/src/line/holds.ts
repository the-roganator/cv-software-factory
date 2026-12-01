/**
 * The holds that wait for Martin now, one each, as the line folds each work item's events (`machine.ts`): what the
 * alert for each new hold is made from (`line.hold.age`, `metrics.ts`). Read from the store, never from what a worker
 * remembers, so a line that restarts, or a second replica, reports the same holds, each from the same moment.
 *
 * Each names its work item, its cause and, where Martin answers it on GitHub, the pull request: a merge hold's latest
 * pushed pull request, a deploy hold's deploy pull request. A merge held again as the review gate's word on it changes
 * has waited since the first of those holds (`mergeHeldSince`). A deploy hold waits for Martin only once that pull
 * request's checks have passed and the line has not added it to the merge queue, or the queue took it out
 * (`deploy.ts`), and from then; until then it waits for the build, the checks, the review gate, the queue or Argo CD,
 * and is not his yet. One whose release was aborted or erred waits for his retry, from the hold's start.
 */
import { type HoldCause, type RawEvent, upcast } from '@software-factory/events';
import { fromMartin, lastEnd } from '@software-factory/store';
import type { Sql } from 'postgres';
import { type DeployChange, waitsForMartin as deployWaitsForMartin, latestDeploy } from './deploy.ts';
import { fold, type LineEvent } from './machine.ts';

/** A hold that waits for Martin. */
export interface OpenHold {
  workItem: string;
  cause: HoldCause;
  /** The pull request he answers it on, on GitHub, if there is one. */
  pullRequest: number | undefined;
  /** Since when it has waited for him. */
  since: Date;
}

/** One stored event, upcast, with when it was appended. */
export interface Dated {
  type: string;
  payload: unknown;
  ts: Date;
}

/** The hold of a work item that waits for Martin, from its events in order, if one does. */
export function waitingHold(workItem: string, events: readonly Dated[]): OpenHold | undefined {
  const s = fold(events as unknown as LineEvent[]);
  const { hold } = s;
  if (!hold || s.closed) return undefined;
  // The hold in force is the payload of the `hold.started` the fold took.
  const started = events.findLast((event) => event.payload === hold);
  if (!started) return undefined;
  if (hold.cause === 'merge') {
    return { workItem, cause: hold.cause, pullRequest: s.pullRequest?.number, since: mergeHeldSince(events, started) };
  }
  if (hold.cause === 'deploy') {
    const how = s.release?.ended?.how;
    if (how === 'aborted' || how === 'errored') {
      return { workItem, cause: hold.cause, pullRequest: undefined, since: started.ts };
    }
    const deploy = latestDeploy(events, hold);
    if (!deploy || !deployWaitsForMartin(deploy)) return undefined;
    return { workItem, cause: hold.cause, pullRequest: deploy.pullRequest, since: deployWaitSince(events, started) };
  }
  return { workItem, cause: hold.cause, pullRequest: undefined, since: started.ts };
}

/**
 * A deploy that should be moving by itself: a work item held for its deploy while nothing of it is Martin's, and what
 * it waits on, since when. The alert that a deploy has stalled is made from these (`line.deploy.moving.age`,
 * `metrics.ts`): each of these waits ends by something the factory or GitHub does, within minutes, so one that has
 * stood past its limit (`DEPLOY_STALLED`, `policy/stuck.ts`) is a build that failed, a review gate that never judged,
 * a merge queue or an Argo CD that did not move, and nothing else would say so.
 */
export interface MovingDeploy {
  workItem: string;
  /** What it waits on: its image built and signed, its checks and the review gate, the merge queue, or Argo CD. */
  waits: DeployMoves;
  /** The deploy pull request, once there is one. */
  pullRequest: number | undefined;
  /** Since when it has waited on that: its record's time, or the hold's start while no pull request carries it. */
  since: Date;
}

export const DEPLOY_MOVES = ['build', 'checks', 'queue', 'argo-cd'] as const;
export type DeployMoves = (typeof DEPLOY_MOVES)[number];

/** What each state of a deploy pull request that moves by itself waits on; every other state is not the factory's to move. */
const MOVES: Partial<Record<DeployChange['state'], DeployMoves>> = {
  checking: 'checks',
  queued: 'queue',
  merged: 'argo-cd',
};

/** The events that end a release: after one, a work item held again waits for Martin's retry or a newer build. */
const RELEASE_ENDS = new Set(['release.rolled-back', 'release.aborted', 'release.errored']);

/**
 * The deploy of a work item that should be moving by itself, from its events in order, if it has one. Not one that
 * waits for Martin (`waitingHold`), nor one nothing of the factory's moves on: a pull request whose checks failed or
 * that was closed waits for a newer build or his re-run; a build its pipeline did not sign waits for him to sign it
 * again; and after a release that carried it ended (rolled back, aborted or erred), it waits for his retry or a build
 * that another merge makes, until a deploy pull request carries it again. Each of those says so on the console.
 *
 * The deploy pull request's record is read first, and the build's only while no open pull request carries the work
 * item: the line records a build (`build.unsigned`, `build.signed`) beside a deploy's record, of a newer build or in
 * the same pass, and that says nothing of a pull request that is checking, queued or merged.
 */
export function movingDeploy(workItem: string, events: readonly Dated[]): MovingDeploy | undefined {
  const s = fold(events as unknown as LineEvent[]);
  const { hold } = s;
  if (!hold || s.closed || hold.cause !== 'deploy') return undefined;
  const started = events.findLast((event) => event.payload === hold);
  if (!started) return undefined;
  // What has been recorded of it under this hold, and since the release that last carried it ended, if one did.
  const from = Math.max(
    events.indexOf(started),
    events.findLastIndex((event) => RELEASE_ENDS.has(event.type)),
  );
  const since = events.slice(from + 1);
  const deploy = since.findLast((event) => event.type === 'deploy.changed');
  if (deploy) {
    const change = deploy.payload as DeployChange;
    const waits = MOVES[change.state];
    return waits && { workItem, waits, pullRequest: change.pullRequest, since: stateSince(since, change) };
  }
  // No deploy pull request carries it yet. After a release ended, none may come until another merge makes a build.
  if (s.release?.ended) return undefined;
  const build = since.findLast((event) => event.type === 'build.unsigned' || event.type === 'build.signed');
  if (build?.type === 'build.unsigned') return undefined;
  return { workItem, waits: 'build', pullRequest: undefined, since: build?.ts ?? started.ts };
}

/**
 * Since when a deploy pull request has stood as its latest record has it: the first of the records in a row, up to
 * the latest, of that pull request in that state at that head. A newer build moves it to a new head, whose checks run
 * again: that is a wait of its own, as the pull request is moving.
 */
function stateSince(events: readonly Dated[], latest: DeployChange): Date {
  let since: Date | undefined;
  for (const event of events) {
    if (event.type !== 'deploy.changed') continue;
    const change = event.payload as DeployChange;
    const same =
      change.pullRequest === latest.pullRequest && change.state === latest.state && change.commit === latest.commit;
    if (!same) since = undefined;
    else since ??= event.ts;
  }
  // The latest record is among them, so there is always one.
  return since ?? new Date(0);
}

/**
 * Since when a work item's deploy pull request has waited for Martin under the hold that started at `started`: the
 * first of the records in a row, since then, of that pull request at that head that wait for him. Why it waits may
 * change meanwhile (the gate judging again, the level changed), and it has waited for him all along.
 */
function deployWaitSince(events: readonly Dated[], started: Dated): Date {
  let since: Date | undefined;
  let at: string | undefined;
  for (const event of events.slice(events.indexOf(started) + 1)) {
    if (event.type !== 'deploy.changed') continue;
    const change = event.payload as DeployChange;
    const head = `${change.pullRequest} ${change.commit}`;
    if (!deployWaitsForMartin(change)) since = undefined;
    else if (since === undefined || head !== at) since = event.ts;
    at = head;
  }
  return since ?? started.ts;
}

/**
 * The events that end a wait for Martin's merge: a push, work sent back, his answer, the line adding the change to the
 * merge queue, or the queue taking it out, which is new for him.
 */
const MERGE_WAIT_ENDS = new Set([
  'pull-request.pushed',
  'work.returned',
  'hold.answered',
  'pull-request.enqueued',
  'pull-request.dequeued',
]);

/**
 * Since when a change has waited for Martin's merge: the first of the merge's holds since nothing ended the wait. The
 * line holds it again as what the review gate says changes (`merging.ts`), and each says why, but the wait is one.
 */
function mergeHeldSince(events: readonly Dated[], latest: Dated): Date {
  let since = latest.ts;
  for (let i = events.indexOf(latest) - 1; i >= 0; i--) {
    const event = events[i];
    if (!event || MERGE_WAIT_ENDS.has(event.type)) break;
    if (event.type === 'hold.started') {
      if ((event.payload as { cause?: string }).cause !== 'merge') break;
      since = event.ts;
    }
  }
  return since;
}

/**
 * Each work item's events in order that has a hold, has not closed since, and is not a sample's, Martin's commands
 * only from his roles, as the line reads them.
 */
export async function heldEvents(sql: Sql): Promise<Map<string, Dated[]>> {
  const rows = await sql<(RawEvent & { ts: Date; work_item: string })[]>`
    with ever as (
      select distinct h.work_item from events h where h.type = 'hold.started' and not h.sample
    ),
    held as (
      select ever.work_item from ever where ${lastEnd(sql, 'ever.work_item')} is distinct from 'work-item.closed'
    )
    select e.seq, e.work_item, e.ts, e.type, e.version, e.payload from events e
    join held on held.work_item = e.work_item
    where ${fromMartin(sql, 'e')}
    order by e.work_item, e.seq`;
  const by = new Map<string, Dated[]>();
  for (const row of rows) {
    const read = upcast({ ...row, seq: Number(row.seq) });
    if (!read.ok) continue;
    const list = by.get(row.work_item) ?? [];
    list.push({ type: read.event.type, payload: read.event.payload, ts: new Date(row.ts) });
    by.set(row.work_item, list);
  }
  return by;
}

/** Every hold that waits for Martin now, oldest first, folded from each held work item's events (`heldEvents`). */
export async function openHolds(sql: Sql): Promise<OpenHold[]> {
  return holdsOf(await heldEvents(sql));
}

/** The holds that wait for Martin among these work items' events, oldest first. */
export const holdsOf = (held: ReadonlyMap<string, Dated[]>): OpenHold[] =>
  [...held]
    .flatMap(([workItem, events]) => waitingHold(workItem, events) ?? [])
    .sort((a, b) => a.since.getTime() - b.since.getTime());

/** The deploys that should be moving by themselves among these work items' events (`movingDeploy`), oldest first. */
export const movingOf = (held: ReadonlyMap<string, Dated[]>): MovingDeploy[] =>
  [...held]
    .flatMap(([workItem, events]) => movingDeploy(workItem, events) ?? [])
    .sort((a, b) => a.since.getTime() - b.since.getTime());

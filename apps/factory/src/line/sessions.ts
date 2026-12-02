/**
 * The pull requests Martin's Claude Code sessions open for a work item, recorded as they open. He starts a session
 * from a work item's sheet in the console, and what it makes is a pull request of his own, whose description names the
 * work item and ends with the session's address. Once a minute, beside the release watch and so while the line is
 * stopped too, the line reads them through the GitHub worker (`sessionPulls`, `github/sessions.ts`), and records each
 * on the work item it names (`session.changed`), so the sheet links the pull request and leads him back into the
 * session.
 *
 * - **Which work item.** The one the description names by its number, taken or not, with an issue or without: only
 *   one the store has and that is open, and never an attack's or a sample's. A number that is no such work item ties
 *   nothing.
 * - **Once.** A work item's record of a pull request is its latest `session.changed` for it, as the line's role
 *   appended it. The line appends only what differs from it, so the decision is the store's, and a line that starts
 *   again appends nothing twice.
 * - **As GitHub says.** A pull request recorded open that the worker no longer lists is read by its number, and
 *   recorded as merged or closed only when GitHub says so. One still open is left as it is, whatever its description
 *   says now, and a description that loses the session's address takes none away from the record.
 * - **Until the work item closes.** The store takes no event on a closed work item, so a pull request still open
 *   then stays recorded open, and the console says it was open as the work item closed.
 * - **Nothing else.** The tie credits and links. The pull request is Martin's: the line builds, gates and merges
 *   nothing of it, and it is never the work item's own (`pull-request.pushed`), so no release carries the work item
 *   for it. Once its change is released, the work item's own sense looks again, as after any release (`verify.ts`).
 */
import type { PayloadOf } from '@software-factory/events';
import { PAYLOADS } from '@software-factory/events/schemas';
import { LINE_ROLE, lastEnd } from '@software-factory/store';
import type { Logger } from 'pino';
import type { Sql } from 'postgres';
import type { PullRequestState } from '../github/reads.ts';
import type { SessionPull } from '../github/sessions.ts';
import type { Draft } from './gates.ts';
import type { GitHubPort } from './worker.ts';

export type SessionChange = PayloadOf<'session.changed'>;

/** A work item's latest record of one session's pull request. */
export interface RecordedSession extends SessionChange {
  workItem: string;
}

const same = (a: SessionChange, b: SessionChange) =>
  a.pullRequest === b.pullRequest && a.state === b.state && a.session === b.session;

/**
 * What to record of the sessions' open pull requests: each on the work item it names, where the record differs. And
 * which recorded pull requests to read by number: those recorded open that are no longer listed.
 */
export function sessionsNext(
  pulls: readonly SessionPull[],
  /** The work items named that are open. */
  open: ReadonlySet<string>,
  recorded: readonly RecordedSession[],
): { changes: RecordedSession[]; gone: RecordedSession[] } {
  const last = new Map(recorded.map((record) => [`${record.workItem}#${record.pullRequest}`, record]));
  const changes: RecordedSession[] = [];
  for (const { number, workItem, session } of pulls) {
    if (workItem === undefined || !open.has(workItem)) continue;
    const before = last.get(`${workItem}#${number}`);
    // A description that has lost the session's address since takes none away: the way back stays as recorded.
    const address = session ?? before?.session;
    const now: SessionChange = {
      pullRequest: number,
      state: 'open',
      ...(address === undefined ? {} : { session: address }),
    };
    if (!before || !same(before, now)) changes.push({ workItem, ...now });
  }
  const listed = new Set(pulls.map((pull) => pull.number));
  const gone = recorded.filter((record) => record.state === 'open' && !listed.has(record.pullRequest));
  return { changes, gone };
}

/** How a pull request read by its number ended, if it has: one still open says nothing new. */
export const settled = (pull: Pick<PullRequestState, 'state' | 'merged'>): 'merged' | 'closed' | undefined =>
  pull.merged ? 'merged' : pull.state === 'closed' ? 'closed' : undefined;

const WORDS: Record<SessionChange['state'], string> = {
  open: 'is open',
  merged: 'merged',
  closed: 'was closed unmerged',
};

/** The event for a record: its summary is public, and says nothing of the session's address. */
export const sessionDraft = ({ workItem: _workItem, ...payload }: RecordedSession): Draft => ({
  type: 'session.changed',
  actor: 'factory',
  summary: `Martin’s pull request #${payload.pullRequest}, from a Claude Code session, ${WORDS[payload.state]}`,
  payload,
});

export interface SessionsOptions {
  /** As the line's role (`factory_line`). */
  sql: Sql;
  github: Pick<GitHubPort, 'read'>;
  /** The app's repository, as `owner/name`. */
  repo: string;
  log: Pick<Logger, 'info' | 'warn'>;
  append: (workItem: string, drafts: Draft[]) => Promise<void>;
}

/** Each work item among those named that is open: not a sample's, and not an attack's. */
async function openAmong(sql: Sql, pulls: readonly SessionPull[]): Promise<Set<string>> {
  const named = [...new Set(pulls.flatMap((pull) => pull.workItem ?? []))];
  if (!named.length) return new Set();
  const rows = await sql<{ work_item: string }[]>`
    select o.work_item from events o
    where o.type = 'work-item.opened' and o.work_item = any(${named}) and not o.sample
      and o.payload->>'kind' <> 'red-team'
      and ${lastEnd(sql, 'o.work_item')} is distinct from 'work-item.closed'`;
  return new Set(rows.map((row) => row.work_item));
}

/** Each open work item's latest record of each session's pull request, as the line's role appended it. */
async function recordedSessions(sql: Sql): Promise<RecordedSession[]> {
  const rows = await sql<{ work_item: string; payload: unknown }[]>`
    select distinct on (e.work_item, e.payload->>'pullRequest') e.work_item, e.payload from events e
    where e.type = 'session.changed' and e.appended_by = ${LINE_ROLE} and e.work_item is not null
      and ${lastEnd(sql, 'e.work_item')} is distinct from 'work-item.closed'
    order by e.work_item, e.payload->>'pullRequest', e.seq desc`;
  return rows.map((row) => ({ workItem: row.work_item, ...PAYLOADS['session.changed'].parse(row.payload) }));
}

/** One pass: records what changed of the sessions' pull requests. A work item whose append fails is left to the next. */
export async function recordSessions({ sql, github, repo, log, append }: SessionsOptions): Promise<void> {
  const pulls = await github.read('sessionPulls', repo, {});
  const recorded = await recordedSessions(sql);
  if (!pulls.length && !recorded.some((record) => record.state === 'open')) return;
  const { changes, gone } = sessionsNext(pulls, await openAmong(sql, pulls), recorded);
  for (const record of gone) {
    // One that cannot be read now is left to the next pass, and holds back nothing else.
    const pull = await github.read('pullRequest', repo, { number: record.pullRequest }).catch((error: unknown) => {
      log.warn(
        { pullRequest: record.pullRequest, err: error },
        'could not read a pull request of a Claude Code session',
      );
      return undefined;
    });
    const end = pull && settled(pull);
    if (end) changes.push({ ...record, state: end });
  }
  for (const change of changes) {
    await append(change.workItem, [sessionDraft(change)]).then(
      () =>
        log.info(
          { workItem: change.workItem, pullRequest: change.pullRequest, state: change.state },
          'recorded a pull request of a Claude Code session',
        ),
      (error: unknown) =>
        log.warn(
          { workItem: change.workItem, pullRequest: change.pullRequest, err: error },
          'could not record a pull request of a Claude Code session',
        ),
    );
  }
}

/**
 * The line's record of the pull requests Martin's Claude Code sessions open: each on the work item it names, once,
 * and again only as it changes; while the line is stopped too; and never as the work item's own pull request.
 */
import { describe, expect, it } from 'vitest';
import { startLine } from '../../../../packages/store/test/line.ts';
import type { SessionPull } from '../../src/github/sessions.ts';
import { type RecordedSession, sessionsNext, settled } from '../../src/line/sessions.ts';
import {
  AGENTS,
  clock,
  database,
  event,
  events,
  line,
  payloads,
  stage,
  summaries,
  ticket,
  types,
  withLineStore,
} from './harness.ts';

const SESSION = 'https://claude.ai/code/session_01Q76SzxfESmPvXpZi9mfXQZ';

const pull = (number: number, over: Partial<SessionPull> = {}): SessionPull => ({ number, ...over });

describe('what to record of the sessions’ pull requests', () => {
  it('records one on the open work item it names, and none that names no such work item, or none at all', () => {
    const { changes, gone } = sessionsNext(
      [pull(130, { workItem: '1042', session: SESSION }), pull(131, { workItem: '9999' }), pull(132)],
      new Set(['1042', '1043']),
      [],
    );
    expect(changes).toEqual([{ workItem: '1042', pullRequest: 130, state: 'open', session: SESSION }]);
    expect(gone).toEqual([]);
  });

  it('records nothing that the last record already says, and a link that arrived since', () => {
    const recorded: RecordedSession[] = [{ workItem: '1042', pullRequest: 130, state: 'open' }];
    const named = new Set(['1042']);
    expect(sessionsNext([pull(130, { workItem: '1042' })], named, recorded).changes).toEqual([]);
    expect(sessionsNext([pull(130, { workItem: '1042', session: SESSION })], named, recorded).changes).toEqual([
      { workItem: '1042', pullRequest: 130, state: 'open', session: SESSION },
    ]);
  });

  it('keeps the way back when a description loses the session’s link', () => {
    const recorded: RecordedSession[] = [{ workItem: '1042', pullRequest: 130, state: 'open', session: SESSION }];
    expect(sessionsNext([pull(130, { workItem: '1042' })], new Set(['1042']), recorded).changes).toEqual([]);
  });

  it('asks after one recorded open that is no longer listed, and leaves one that names another work item now', () => {
    const recorded: RecordedSession[] = [
      { workItem: '1042', pullRequest: 130, state: 'open', session: SESSION },
      { workItem: '1042', pullRequest: 131, state: 'open' },
      { workItem: '1042', pullRequest: 120, state: 'closed' },
    ];
    const { changes, gone } = sessionsNext([pull(131, { workItem: '1043' })], new Set(['1042', '1043']), recorded);
    expect(gone).toEqual([recorded[0]]);
    expect(changes).toEqual([{ workItem: '1043', pullRequest: 131, state: 'open' }]);
  });

  it('records one opened again as open', () => {
    const recorded: RecordedSession[] = [{ workItem: '1042', pullRequest: 130, state: 'closed' }];
    expect(sessionsNext([pull(130, { workItem: '1042' })], new Set(['1042']), recorded).changes).toEqual([
      { workItem: '1042', pullRequest: 130, state: 'open' },
    ]);
  });

  it('says how one read by its number ended, only as GitHub says', () => {
    expect(settled({ state: 'closed', merged: true })).toBe('merged');
    expect(settled({ state: 'closed', merged: false })).toBe('closed');
    expect(settled({ state: 'open', merged: false })).toBeUndefined();
  });
});

withLineStore({ started: false });

const sessions = (workItem: string) => payloads(workItem, 'session.changed');

describe('the line and a session’s pull request', () => {
  it('records it on a ticket the line has not taken, while the line is stopped, once', async () => {
    const workItem = await ticket();
    const { pass, github, steps } = line(AGENTS, events, { sessionsEveryMs: 0 });
    github.sessionPulls = [pull(130, { workItem, session: SESSION })];
    await pass();
    await pass();
    expect(await sessions(workItem)).toEqual([{ pullRequest: 130, state: 'open', session: SESSION }]);
    expect(await summaries(workItem, 'session.changed')).toEqual([
      'Martin’s pull request #130, from a Claude Code session, is open',
    ]);
    // It is not the work item's own pull request, and the line does nothing for it.
    expect(await types(workItem)).not.toContain('pull-request.pushed');
    expect(await stage(workItem)).toBeUndefined();
    expect(steps.requests).toEqual([]);
    expect(github.acts).toEqual([]);
  });

  it('withholds the session’s link from the public view', async () => {
    const workItem = await ticket();
    const { pass, github } = line(AGENTS, events, { sessionsEveryMs: 0 });
    github.sessionPulls = [pull(130, { workItem, session: SESSION })];
    await pass();
    const [row] = await database.admin<{ public: { summary: string; payload: unknown } }[]>`
      select public from events where work_item = ${workItem} and type = 'session.changed'`;
    expect(row?.public.payload).toEqual({ pullRequest: 130, state: 'open' });
    expect(JSON.stringify(row?.public)).not.toContain('claude.ai');
  });

  it('records it merged or closed as GitHub says, once it is no longer open, and keeps the way back', async () => {
    const [merged, closed] = [await ticket(), await ticket('broken', '/cart')];
    const { pass, github } = line(AGENTS, events, { sessionsEveryMs: 0 });
    github.sessionPulls = [
      pull(130, { workItem: merged, session: SESSION }),
      pull(131, { workItem: closed, session: SESSION }),
    ];
    await pass();
    const read = (number: number, wasMerged: boolean) =>
      github.pulls.set(number, {
        number,
        state: 'closed',
        merged: wasMerged,
        mergeCommit: wasMerged ? 'c'.repeat(40) : null,
        mergedBy: wasMerged ? 'mrogan' : null,
        head: { ref: 'claude/keen-ptolemy-uup4lf', sha: 'a'.repeat(40) },
        base: { ref: 'main', sha: 'b'.repeat(40) },
        draft: false,
        nodeId: `PR_${number}`,
      });
    read(130, true);
    read(131, false);
    github.sessionPulls = [];
    await pass();
    await pass();
    expect(await sessions(merged)).toEqual([
      { pullRequest: 130, state: 'open', session: SESSION },
      { pullRequest: 130, state: 'merged', session: SESSION },
    ]);
    expect(await sessions(closed)).toEqual([
      { pullRequest: 131, state: 'open', session: SESSION },
      { pullRequest: 131, state: 'closed', session: SESSION },
    ]);
    // A merge of Martin's own is not the line's: the work item is no further on.
    expect(await types(merged)).not.toContain('pull-request.merged');
  });

  it('ties nothing to a number that is no open work item', async () => {
    const workItem = await ticket();
    await events.append([event(workItem, 'work-item.closed', { outcome: 'no-change', reason: 'Not needed' })]);
    const other = await ticket('broken', '/cart');
    const { pass, github } = line(AGENTS, events, { sessionsEveryMs: 0 });
    github.sessionPulls = [pull(130, { workItem }), pull(131, { workItem: '999999' }), pull(132)];
    await pass();
    expect(await sessions(workItem)).toEqual([]);
    expect(await sessions(other)).toEqual([]);
  });

  it('records a new pull request though one that has gone cannot be read', async () => {
    const [gone, opened] = [await ticket(), await ticket('broken', '/cart')];
    const { pass, github } = line(AGENTS, events, { sessionsEveryMs: 0 });
    github.sessionPulls = [pull(130, { workItem: gone })];
    await pass();
    // #130 is no longer listed, and the fake has no such pull request to read by its number.
    github.sessionPulls = [pull(131, { workItem: opened })];
    await pass();
    expect(await sessions(opened)).toEqual([{ pullRequest: 131, state: 'open' }]);
    expect(await sessions(gone)).toEqual([{ pullRequest: 130, state: 'open' }]);
  });

  it('leaves a step’s kept handback as it was: a session’s record is no news of the work item', async () => {
    await startLine(database.admin);
    const workItem = await ticket();
    const { pass, steps, github } = line(AGENTS, events, { sessionsEveryMs: 0 });
    await pass(); // the planner
    github.failing.set('applyPatch', 1);
    await pass(); // the coder hands back, and GitHub fails
    expect(steps.requests.map((r) => r.agent)).toEqual(['planner', 'coder']);
    github.sessionPulls = [pull(130, { workItem, session: SESSION })];
    clock.now += 60_000;
    await pass(); // the session's pull request recorded, and the effects again, not the coder
    expect(await sessions(workItem)).toEqual([{ pullRequest: 130, state: 'open', session: SESSION }]);
    expect(steps.requests.map((r) => r.agent)).toEqual(['planner', 'coder']);
    expect(await types(workItem)).toContain('pull-request.pushed');
  });

  it('leaves a read that fails to the next pass', async () => {
    const workItem = await ticket();
    const { pass, github } = line(AGENTS, events, { sessionsEveryMs: 0 });
    github.sessionPulls = [pull(130, { workItem })];
    github.failingReads.set('sessionPulls', 1);
    await pass();
    expect(await sessions(workItem)).toEqual([]);
    await pass();
    expect(await sessions(workItem)).toEqual([{ pullRequest: 130, state: 'open' }]);
  });
});

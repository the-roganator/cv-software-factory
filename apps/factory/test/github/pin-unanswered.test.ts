/**
 * A pin move's head that GitHub Actions never starts on, or that the gate could not read its move for, is written again
 * after `UNANSWERED_MS`, as one whose check failed is, up to `RUN_TRIES` runs, and the pull request is then told once.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { checksRunOf } from '../../src/github/actions.ts';
import { SCAN_SETTLES } from '../../src/github/pin-branch.ts';
import { readPinScope } from '../../src/github/pins.ts';
import { PullStates } from '../../src/github/pull-states.ts';
import { RUN_TRIES } from '../../src/github/queue-comments.ts';
import { UNANSWERED_MS } from '../../src/github/queue-waits.ts';
import { type Options, REQUIRED, worker } from './pin-worker-harness.ts';
import { day, FACTORY, FakeRepo, FILES, factoryMoves, pinBranchOf } from './pins-harness.ts';

const closing: (() => void)[] = [];
afterEach(() => {
  for (const close of closing.splice(0)) close();
});
const BRANCH = pinBranchOf('example-dashboards');

async function opened(options: (first: () => string) => Options, queue = false) {
  const repo = new FakeRepo(FILES);
  const scanned = repo.main;
  let first = '';
  const pulls = new PullStates({ sources: () => [] });
  const w = await worker(repo, readPinScope('example-dashboards'), () => day(scanned, factoryMoves()), closing, {
    pulls,
    queue,
    ...options(() => first),
  });
  await w.watchOnly();
  first = repo.refs.get(BRANCH) as string;
  const number = repo.pulls.find((p) => p.head === BRANCH)?.number as number;
  return { repo, w, first, number, pulls, head: () => repo.refs.get(BRANCH) as string };
}

describe('a head nothing answers at', () => {
  it.each<[string, (first: () => string) => Options]>([
    ['no check at all', (first) => ({ absent: (head) => (head === first() ? REQUIRED : []) })],
    ['only the gate’s', (first) => ({ absent: (head) => (head === first() ? ['platform'] : []) })],
    ['every check but the gate’s', (first) => ({ absent: (head) => (head === first() ? ['review'] : []) })],
    ['a gate that could not read', (first) => ({ pending: (head) => (head === first() ? 'unread' : undefined) })],
  ])('is written again an hour on, and queued once all answer: %s', async (_, options) => {
    const { w, first, number, head } = await opened(options);
    await w.queueOnly();
    w.wait(UNANSWERED_MS - 1_000);
    await w.queueOnly();
    expect([head(), w.enqueued]).toEqual([first, []]);
    w.wait(1_000);
    await w.queueOnly();
    expect(head()).not.toBe(first);
    await w.queueOnly();
    expect(w.enqueued).toEqual([{ number, head: head() }]);
  });

  it('is told once after RUN_TRIES runs, as spent, which Martin hears of', async () => {
    const { repo, w, number, pulls, head } = await opened(() => ({ absent: () => REQUIRED }));
    for (let i = 0; i < RUN_TRIES + 3; i++) {
      w.wait(UNANSWERED_MS);
      await w.queueOnly();
    }
    expect(checksRunOf(repo.messages.get(head()) as string)).toBe(RUN_TRIES);
    expect(pulls.said(FACTORY, number, head())).toMatchObject({ hold: 'checks-spent' });
    expect(w.sent.filter((s) => s.method === 'POST' && s.path.endsWith('/comments'))).toHaveLength(1);
  });

  it('is waited for an hour from when the gate last ended there, on a head days old', async () => {
    let judged = '';
    const { repo, w, first, head } = await opened(() => ({ pending: () => 'unread', judgedAt: () => judged }));
    w.wait(3 * 24 * UNANSWERED_MS);
    judged = repo.at;
    await w.queueOnly();
    expect(head()).toBe(first);
    w.wait(UNANSWERED_MS);
    await w.queueOnly();
    expect(head()).not.toBe(first);
  });

  it('is made again on main’s head a day on, out of its runs for the gate’s silence alone, once main has moved', async () => {
    const { repo, w, head } = await opened(() => ({ pending: () => 'unread' }));
    for (let i = 0; i < RUN_TRIES + 1; i++) {
      w.wait(UNANSWERED_MS);
      await w.queueOnly();
    }
    const spent = head();
    const main = repo.push({ 'README.md': 'moved\n' });
    w.wait(24 * UNANSWERED_MS);
    await w.watchOnly();
    expect(head()).not.toBe(spent);
    expect(repo.made.get(head())?.parents).toEqual([main]);
  });

  it('is left as it is where the gate held it or waits for a newer scan, another check still runs, it conflicts, or it is in the queue', async () => {
    const held = await opened(() => ({ absent: () => ['platform'], rule: () => 'held' }));
    const stale = await opened(() => ({ pending: () => `judged 40 hours ago: ${SCAN_SETTLES}` }));
    const runs = await opened(() => ({ absent: () => ['platform'], conclusion: () => null }));
    const conflicts = await opened(() => ({ absent: () => REQUIRED }));
    const pull = conflicts.repo.pulls.find((p) => p.number === conflicts.number);
    if (pull) pull.mergeable = false;
    conflicts.repo.conflicts = () => true;
    let silent = false;
    const queued = await opened(() => ({ pending: () => (silent ? 'unread' : undefined) }), true);
    await queued.w.queueOnly();
    silent = true;
    expect(queued.repo.queued(queued.number)).toBeTruthy();
    for (const each of [held, stale, runs, conflicts, queued]) {
      each.w.wait(2 * UNANSWERED_MS);
      await each.w.queueOnly();
      expect(each.head()).toBe(each.first);
    }
  });
});

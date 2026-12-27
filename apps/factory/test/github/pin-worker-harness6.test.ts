/**
 * What the fake repository keeps across a worker that starts again, as GitHub does: the clock, the merge queue, who
 * took a label off, and when a pull request closed. The rules over any history of the worker stand on it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { APP_LOGIN } from '../../src/github/actions.ts';
import { PASS_MS, readPinScope } from '../../src/github/pins.ts';
import { PullStates } from '../../src/github/pull-states.ts';
import { MARTIN, type Options, worker } from './pin-worker-harness6.ts';
import { day, FACTORY, FakeRepo, FILES, factoryMoves, pinBranchOf } from './pins-harness.ts';

const closing: (() => void)[] = [];
afterEach(() => {
  for (const close of closing.splice(0)) close();
});

const FILE = 'deploy/base/telemetry/dashboards.yaml';
const BRANCH = pinBranchOf('example-dashboards');

/** A worker over a repository, its first pass made; `start` starts another in its place. */
async function begun(options: Options = {}) {
  const repo = new FakeRepo(FILES);
  const scanned = repo.main;
  const start = async () => {
    const pulls = new PullStates({ sources: () => [] });
    const only = readPinScope('example-dashboards');
    const w = await worker(repo, only, () => day(scanned, factoryMoves()), closing, { queue: true, ...options, pulls });
    return { ...w, said: () => pulls.said(FACTORY, pull().number, repo.refs.get(BRANCH) ?? '') };
  };
  const pull = () => {
    const found = repo.pulls.find((p) => p.head === BRANCH);
    if (!found) throw new Error('the pin watch opened nothing');
    return found;
  };
  const w = await start();
  await w.pass();
  return { repo, start, w, pull: pull(), head: repo.refs.get(BRANCH) as string };
}

describe('a worker started again finds in the repository', () => {
  it.each([false, true])('the clock, and a queued pull request queued (its own enqueue: %s)', async (realEnqueue) => {
    const { repo, start, w, pull, head } = await begun({ realEnqueue });
    expect(w.enqueued).toEqual([{ number: pull.number, head }]);
    const before = repo.now;
    const next = await start();
    expect(repo.now).toBe(before);
    await next.pass();
    expect(repo.now).toBe(before + PASS_MS);
    expect(repo.queued(pull.number)).toMatchObject({ head, by: APP_LOGIN });
    expect(next.enqueued).toEqual([]);
    expect(next.said()).toMatchObject({ queued: true });
  });

  it('a pull request Martin took out of the queue, and one the queue took out itself', async () => {
    const { repo, start, pull, head } = await begun();
    repo.dequeue(pull.number, 'FAILED_CHECKS');
    const again = await start();
    await again.pass();
    expect(again.enqueued).toEqual([{ number: pull.number, head }]);
    repo.dequeue(pull.number, 'MANUAL');
    const next = await start();
    await next.pass();
    expect(next.enqueued).toEqual([]);
    expect(next.said()).toMatchObject({ hold: 'dequeued' });
  });

  it('the label Martin took off', async () => {
    // Stopped until he has, so the first worker queues nothing.
    const line = { stopped: true };
    const { repo, start, pull } = await begun({ level: () => ({ autonomy: 'guarded', ...line }) });
    repo.label(pull.number, 'unlabeled', 'pin', MARTIN);
    expect(repo.events.get(pull.number)).toMatchObject([
      { event: 'labeled', created_at: '2026-11-12T08:00:00Z' },
      { event: 'unlabeled', actor: { id: MARTIN }, created_at: '2026-11-12T08:00:00Z' },
    ]);
    line.stopped = false;
    const next = await start();
    await next.pass();
    expect(next.enqueued).toEqual([]);
    expect(next.said()).toMatchObject({ hold: 'label' });
  });
});

describe('the merge queue', () => {
  it('merges a pull request’s changes onto main, and deletes its branch', async () => {
    const { repo, pull, head } = await begun();
    const wrote = repo.file(head, FILE);
    repo.push({ 'README.md': 'moved\n' });
    const sha = repo.merge(pull.number);
    expect(sha).toBe(repo.main);
    expect([repo.file('main', FILE), repo.file('main', 'README.md')]).toEqual([wrote, 'moved\n']);
    expect(repo.refs.has(BRANCH)).toBe(false);
    expect(pull).toMatchObject({ state: 'closed', merge_commit_sha: sha });
    expect(repo.times.get(pull.number)).toEqual({ closed_at: pull.merged_at, merged_at: pull.merged_at });
  });

  it('takes out one that conflicts with main', async () => {
    const { repo, pull } = await begun();
    const main = repo.push({ [FILE]: 'spec: {}\n' });
    expect(repo.merge(pull.number)).toBeUndefined();
    expect(repo.main).toBe(main);
    expect([pull.state, repo.queued(pull.number)]).toEqual(['open', undefined]);
  });

  it('drops one whose branch moved, and takes it again at its new head alone', async () => {
    const { repo, w, pull, head } = await begun();
    const pushed = repo.commitOn(BRANCH, { 'README.md': 'pushed\n' });
    repo.refs.set(BRANCH, pushed);
    expect(repo.queued(pull.number)).toBeUndefined();
    expect(repo.enqueue(pull.number, head)).toBe(false);
    // The watch writes its own commit again over the push; the drop was of the head before, so it is queued.
    await w.pass();
    const own = repo.refs.get(BRANCH) as string;
    expect(own).not.toBe(pushed);
    expect(repo.queued(pull.number)).toMatchObject({ head: own });
  });

  it('drops one that closes, and says when it closed', async () => {
    const { repo, pull } = await begun();
    repo.tick(PASS_MS);
    const at = repo.at;
    repo.close(pull.number);
    expect(repo.queued(pull.number)).toBeUndefined();
    expect(repo.times.get(pull.number)).toEqual({ closed_at: at });
  });
});

describe('a request that fails', () => {
  const writes = (sent: { method: string; path: string }[]) => sent.filter((each) => each.method === 'PATCH').length;

  it.each([false, true])(
    'is one of the worker’s, however often it is sent, and is lost where GitHub acts (%s)',
    async (lost) => {
      const { repo, w, pull } = await begun();
      let sent = 0;
      // Each request of a pass in turn, until the one that puts its title back.
      for (let after = 0; !w.failing.failed?.startsWith('PATCH'); after++) {
        pull.title = 'renamed';
        sent = w.sent.length;
        Object.assign(w.failing, { after, lost, failed: undefined });
        await expect(w.watchOnly()).rejects.toThrow('502');
      }
      expect(writes(w.sent.slice(sent))).toBe(4);
      expect(repo.pulls[0]?.title === 'renamed').toBe(!lost);
      w.failing.after = undefined;
      await w.watchOnly();
      expect(repo.pulls[0]?.title).not.toBe('renamed');
    },
  );
});

import { describe, expect, it } from 'vitest';
import type { Api } from './app-commit.ts';
import { started } from './pull-started.ts';

const PULL = { repo: 'the-roganator/cv-worlds-worst-website-scratch', number: 778, head: '9004de2'.padEnd(40, '0') };
const OTHERS = [{ app: { slug: 'the-roganator-review-gate' } }, { app: { slug: 'the-roganator-scratch-factory' } }];
const ACTIONS = [...OTHERS, { app: { slug: 'github-actions' } }];

/** GitHub, whose Actions takes the pull request once `takes` says so, and a clock that only sleeping moves. */
function github(takes: (asked: number, reopened: boolean) => boolean) {
  const writes: string[] = [];
  const said: string[] = [];
  let asked = 0;
  let at = 0;
  const api = (async (method: string, path: string, body?: { state?: string }) => {
    if (method === 'GET') {
      expect(path).toBe(`/repos/${PULL.repo}/commits/${PULL.head}/check-suites?per_page=100`);
      return { check_suites: takes(++asked, writes.includes('open')) ? ACTIONS : OTHERS };
    }
    expect(`${method} ${path}`).toBe(`PATCH /repos/${PULL.repo}/pulls/778`);
    writes.push(body?.state ?? '');
    return {};
  }) as Api;
  const clock = {
    now: () => at,
    sleep: async (ms: number) => {
      at += ms;
    },
  };
  return { api, clock, writes, said, say: (words: string) => said.push(words), minutes: () => at / 60_000 };
}

describe('a pull request Actions must take', () => {
  it('is left alone when Actions has a check suite at its head, at once or a turn later', async () => {
    for (const turn of [1, 3]) {
      const hub = github((asked) => asked >= turn);
      await started(hub.api, PULL, hub.say, hub.clock);
      expect(hub.writes).toEqual([]);
      expect(hub.said).toEqual([]);
    }
  });

  it('is closed and opened again, once, when Actions started nothing in three minutes', async () => {
    const hub = github((_, reopened) => reopened);
    await started(hub.api, PULL, hub.say, hub.clock);
    expect(hub.writes).toEqual(['closed', 'open']);
    expect(hub.said).toEqual(['Actions started nothing for #778 in 3 minutes: closing it and opening it again, once']);
    expect(hub.minutes()).toBe(3);
  });

  it('throws a read that fails as it is, and writes nothing', async () => {
    const hub = github(() => {
      throw new Error('GET check-suites: 502');
    });
    await expect(started(hub.api, PULL, hub.say, hub.clock)).rejects.toThrow('GET check-suites: 502');
    expect(hub.writes).toEqual([]);
  });

  it('gives up, saying what it waited for, when Actions takes it neither time', async () => {
    const hub = github(() => false);
    await expect(started(hub.api, PULL, hub.say, hub.clock)).rejects.toThrow(
      "#778's workflows started, opened again within 3 minutes: Actions has no check suite at 9004de2",
    );
    expect(hub.writes).toEqual(['closed', 'open']);
    expect(hub.minutes()).toBe(6);
  });
});

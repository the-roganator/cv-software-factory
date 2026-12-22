import { describe, expect, it } from 'vitest';
import { type Asked, until } from './until.ts';

/** A clock that only sleeping moves. */
function clock() {
  let at = 0;
  const slept: number[] = [];
  return {
    slept,
    now: () => at,
    sleep: async (ms: number) => {
      slept.push(ms);
      at += ms;
    },
  };
}

describe('a bounded wait', () => {
  it('ends at once on an answer that is a string, as a merge’s commit is', async () => {
    const time = clock();
    const merge = 'a'.repeat(40);
    expect(await until(45, '#7 merged', async () => ({ done: merge }), time)).toBe(merge);
    expect(time.slept).toEqual([]);
  });

  it('asks again until it is done, a turn apart', async () => {
    const time = clock();
    const answers: Asked<boolean>[] = [{ wait: 'it is OPEN' }, { wait: 'it is OPEN' }, { done: true }];
    expect(await until(20, 'the gate', async () => answers.shift() as Asked<boolean>, time)).toBe(true);
    expect(time.slept).toEqual([15_000, 15_000]);
  });

  it('gives up at its limit, saying what it waited for and the last reason', async () => {
    const time = clock();
    let asked = 0;
    const ask = async (): Promise<Asked<string>> => ({ wait: `it is OPEN, asked ${++asked} times` });
    await expect(until(1, '#7 merged', ask, time)).rejects.toThrow(
      '#7 merged within 1 minutes: it is OPEN, asked 4 times',
    );
    expect(time.slept).toEqual([15_000, 15_000, 15_000, 15_000]);
  });
});

import { describe, expect, it } from 'vitest';
import { type Asked, onceKnown, until } from './until.ts';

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

describe('a request about a pull request GitHub made a moment ago', () => {
  const answer = (status: number, message: string) => new Response(JSON.stringify({ message }), { status });
  const notYet = () => answer(422, "Could not resolve to a node with the global id of 'PR_1'.");

  it('is asked again until GitHub knows it', async () => {
    const time = clock();
    const answers = [notYet(), notYet(), answer(200, 'labelled')];
    expect((await onceKnown(async () => answers.shift() as Response, time.sleep)).status).toBe(200);
    expect(time.slept).toEqual([1000, 2000]);
  });

  it('gives GitHub’s answer after four, and any other refusal at once, its words unread', async () => {
    const time = clock();
    expect(await (await onceKnown(async () => notYet(), time.sleep)).text()).toContain('global id');
    expect(time.slept).toEqual([1000, 2000, 4000]);
    const refused = await onceKnown(async () => answer(422, 'Validation Failed'), time.sleep);
    expect(await refused.text()).toContain('Validation Failed');
    expect(time.slept).toHaveLength(3);
  });
});

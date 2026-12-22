/**
 * A bounded wait: `ask` is asked every `everyMs` until it is done, for at most `minutes`, and the wait throws at the end
 * with what it waited for and the last reason it was given. An answer is told from a reason by its shape, never by its
 * type: a wait for a commit is done with a string.
 */
export type Asked<T> = { done: T } | { wait: string };

export interface Clock {
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
}

const REAL: Clock = { now: Date.now, sleep: (ms) => new Promise((done) => setTimeout(done, ms)) };

export async function until<T>(
  minutes: number,
  what: string,
  ask: () => Promise<Asked<T>>,
  { now, sleep }: Clock = REAL,
  everyMs = 15_000,
): Promise<T> {
  const end = now() + minutes * 60_000;
  let why = 'never asked';
  while (now() < end) {
    const answer = await ask();
    if ('done' in answer) return answer.done;
    why = answer.wait;
    await sleep(everyMs);
  }
  throw new Error(`${what} within ${minutes} minutes: ${why}`);
}

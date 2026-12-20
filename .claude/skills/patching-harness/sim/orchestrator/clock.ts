/**
 * The simulation's one clock (ports.ts's `SimClock`): virtual time, which stands still until the event loop moves it.
 * Nothing in the simulation sleeps for real; a day of the line's passes is a few thousand jumps of this clock.
 *
 * Code the simulation runs in its own process (the GitHub worker, the line) reads `Date.now()` itself, so `fakeDate`
 * puts the clock behind the global `Date` as well, as vitest's `vi.useFakeTimers({ toFake: ['Date'] })` does: `Date`
 * alone, never the timers, so a timeout the code sets (a fetch's, Postgres's) still runs in real time, and a real
 * process's work takes no virtual time beyond what the loop gives it.
 */
import type { SimClock } from '../ports.ts';

/** The real `Date`, whatever `fakeDate` has put in its place. */
const RealDate = globalThis.Date;

export class VirtualClock implements SimClock {
  #now: number;

  constructor(start: number | string | Date) {
    const at = typeof start === 'number' ? start : new RealDate(start).getTime();
    if (!Number.isFinite(at)) throw new Error(`The clock cannot start at ${String(start)}.`);
    this.#now = at;
  }

  now(): number {
    return this.#now;
  }

  /** The time as ISO 8601, as GitHub and the store write it. */
  iso(): string {
    return new RealDate(this.#now).toISOString();
  }

  /** Moves the clock on by `ms`, never back. */
  advance(ms: number): void {
    if (!(ms >= 0)) throw new Error(`The clock moves forward only, not by ${ms} ms.`);
    this.#now += ms;
  }

  /** Moves the clock to `at`, which is now or later. */
  advanceTo(at: number): void {
    if (at < this.#now)
      throw new Error(`The clock moves forward only: ${new RealDate(at).toISOString()} is before ${this.iso()}.`);
    this.#now = at;
  }
}

let faked: SimClock | undefined;

/**
 * Puts `clock` behind the global `Date` until the returned function is called: `Date.now()`, `new Date()` and `Date()`
 * read it, and every other use of `Date` (a date given, `Date.parse`, `instanceof Date`) is the real one's. One clock at
 * a time: a second call while one is in place is refused, as two simulations in one process would share a `Date`.
 */
export function fakeDate(clock: SimClock): () => void {
  if (faked) throw new Error('Date is already faked by another clock.');
  faked = clock;
  const fake = new Proxy(RealDate, {
    construct(target, args, newTarget) {
      return Reflect.construct(target, args.length ? args : [clock.now()], newTarget);
    },
    apply() {
      return new RealDate(clock.now()).toString();
    },
    get(target, property, receiver) {
      if (property === 'now') return () => clock.now();
      return Reflect.get(target, property, receiver);
    },
  });
  globalThis.Date = fake;
  return () => {
    if (globalThis.Date === fake) globalThis.Date = RealDate;
    faked = undefined;
  };
}

/** The real time, for what must not be virtual: how long a run took, a deadline on real work. */
export const realNow = (): number => RealDate.now();

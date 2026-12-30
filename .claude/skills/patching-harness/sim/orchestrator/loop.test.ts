import { afterEach, describe, expect, it } from 'vitest';
import { fakeDate, realNow, VirtualClock } from './clock.ts';
import { nextCron } from './cron.ts';
import { EventLoop, LoopError } from './loop.ts';

const T0 = Date.parse('2026-12-19T00:00:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe('the virtual clock', () => {
  it('moves forward only', () => {
    const clock = new VirtualClock('2026-12-19T00:00:00Z');
    clock.advance(5000);
    expect(clock.now()).toBe(T0 + 5000);
    clock.advanceTo(T0 + 9000);
    expect(clock.iso()).toBe('2026-12-19T00:00:09.000Z');
    expect(() => clock.advanceTo(T0)).toThrow(/forward only/);
    expect(() => clock.advance(-1)).toThrow(/forward only/);
  });

  describe('behind Date', () => {
    let restore: (() => void) | undefined;
    afterEach(() => {
      restore?.();
      restore = undefined;
    });

    it('answers Date.now(), new Date() and Date(), and leaves a date given alone', () => {
      const clock = new VirtualClock(T0);
      restore = fakeDate(clock);
      expect(Date.now()).toBe(T0);
      clock.advance(HOUR);
      expect(new Date().toISOString()).toBe('2026-12-19T01:00:00.000Z');
      expect(Date()).toBe(new Date(T0 + HOUR).toString());
      expect(new Date('2020-01-01T00:00:00Z').getTime()).toBe(Date.parse('2020-01-01T00:00:00Z'));
      expect(new Date() instanceof Date).toBe(true);
      expect(Date.UTC(2026, 0, 1)).toBe(Date.parse('2026-01-01T00:00:00Z'));
      expect(Math.abs(realNow() - T0)).toBeGreaterThan(HOUR);
    });

    it('is put back, and refuses a second clock while one is in place', () => {
      const clock = new VirtualClock(T0);
      restore = fakeDate(clock);
      expect(() => fakeDate(new VirtualClock(0))).toThrow(/already faked/);
      restore();
      restore = undefined;
      expect(Math.abs(Date.now() - realNow())).toBeLessThan(1000);
    });

    it('never fakes the timers', async () => {
      restore = fakeDate(new VirtualClock(T0));
      const started = realNow();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(realNow() - started).toBeGreaterThanOrEqual(15);
    });
  });
});

describe('cron', () => {
  it('finds the next time a daily line names, strictly after', () => {
    expect(new Date(nextCron('17 5 * * *', T0)).toISOString()).toBe('2026-12-19T05:17:00.000Z');
    expect(new Date(nextCron('17 5 * * *', Date.parse('2026-12-19T05:17:00Z'))).toISOString()).toBe(
      '2026-12-20T05:17:00.000Z',
    );
  });

  it('reads lists, ranges, steps and days of the week', () => {
    expect(new Date(nextCron('*/15 * * * *', T0 + 1)).toISOString()).toBe('2026-12-19T00:15:00.000Z');
    expect(new Date(nextCron('0 9-17/4 * * *', T0)).toISOString()).toBe('2026-12-19T09:00:00.000Z');
    // 19 December 2026 is a Saturday: the next Monday is the 21st.
    expect(new Date(nextCron('30 6 * * mon', T0)).toISOString()).toBe('2026-12-21T06:30:00.000Z');
    expect(new Date(nextCron('0 0 1 1 *', T0)).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(new Date(nextCron('0 0 * * 7', T0)).toISOString()).toBe('2026-12-20T00:00:00.000Z');
  });

  it('refuses a line it cannot read', () => {
    expect(() => nextCron('0 5 * *', T0)).toThrow(/five fields/);
    expect(() => nextCron('61 5 * * *', T0)).toThrow(/outside/);
  });
});

describe('the event loop', () => {
  const loopAt = () => new EventLoop(new VirtualClock(T0));

  it('runs acts in time order, the clock at each, equal times in the order they were put in', async () => {
    const loop = loopAt();
    const ran: string[] = [];
    const note = (name: string) => () => void ran.push(`${name}@${(loop.clock.now() - T0) / MINUTE}`);
    loop.after(10 * MINUTE, 'c', note('c'));
    loop.after(5 * MINUTE, 'a', note('a'));
    loop.after(5 * MINUTE, 'b', note('b'));
    const result = await loop.run(() => false, HOUR);
    expect(ran).toEqual(['a@5', 'b@5', 'c@10']);
    expect(result).toEqual({ reached: false, at: T0 + 10 * MINUTE, steps: 3 });
  });

  it('repeats an act from when it was due, and stops at the limit', async () => {
    const loop = loopAt();
    const at: number[] = [];
    loop.every(HOUR, 'the pin watch', () => void at.push((loop.clock.now() - T0) / HOUR));
    const result = await loop.run(() => false, 3 * HOUR + MINUTE);
    expect(at).toEqual([0, 1, 2, 3]);
    expect(result.at).toBe(T0 + 3 * HOUR + MINUTE);
    expect(loop.next()?.at).toBe(T0 + 4 * HOUR);
  });

  it('runs a cron line at each time it names', async () => {
    const loop = loopAt();
    const at: string[] = [];
    loop.cron('17 5 * * *', 'the daily scan', () => void at.push(loop.clock.iso()));
    await loop.advance(2 * 24 * HOUR);
    expect(at).toEqual(['2026-12-19T05:17:00.000Z', '2026-12-20T05:17:00.000Z']);
  });

  it('stops as soon as `until` holds', async () => {
    const loop = loopAt();
    let polls = 0;
    loop.every(MINUTE, 'poll', () => void polls++);
    const result = await loop.run(() => polls === 5, HOUR);
    expect(result).toMatchObject({ reached: true, at: T0 + 4 * MINUTE, steps: 5 });
  });

  it('cancels an act, and every repeat of one', async () => {
    const loop = loopAt();
    let a = 0;
    let b = 0;
    loop.after(MINUTE, 'a', () => void a++).cancel();
    const repeat = loop.every(MINUTE, 'b', () => {
      b++;
      if (b === 3) repeat.cancel();
    });
    await loop.advance(HOUR);
    expect([a, b]).toEqual([0, 3]);
  });

  it('moves the clock on only once the work in flight has ended', async () => {
    const loop = loopAt();
    const seen: number[] = [];
    loop.after(MINUTE, 'a push', () => {
      void loop.track(
        'a workflow run',
        new Promise<void>((resolve) =>
          setTimeout(() => {
            seen.push(loop.clock.now());
            // Work started by work is waited for too.
            void loop.track(
              'the run it triggered',
              new Promise<void>((done) =>
                setTimeout(() => {
                  seen.push(loop.clock.now());
                  done();
                }, 10),
              ),
            );
            resolve();
          }, 10),
        ),
      );
    });
    loop.after(2 * MINUTE, 'later', () => void seen.push(-loop.clock.now()));
    await loop.advance(HOUR);
    expect(seen).toEqual([T0 + MINUTE, T0 + MINUTE, -(T0 + 2 * MINUTE)]);
  });

  it('moves the clock on past work that sleeps, and runs what comes due meanwhile', async () => {
    const loop = loopAt();
    const seen: string[] = [];
    loop.after(MINUTE, 'a push', () => {
      void loop.track(
        'a run with a stubbed job of nine minutes',
        (async () => {
          seen.push(`job starts ${(loop.clock.now() - T0) / MINUTE}`);
          await loop.sleep(9 * MINUTE, 'the stubbed job');
          seen.push(`job ends ${(loop.clock.now() - T0) / MINUTE}`);
        })(),
      );
    });
    loop.every(
      4 * MINUTE,
      'the worker',
      () => void seen.push(`worker ${(loop.clock.now() - T0) / MINUTE}`),
      T0 + 4 * MINUTE,
    );
    await loop.advance(12 * MINUTE);
    expect(seen).toEqual(['job starts 1', 'worker 4', 'worker 8', 'job ends 10', 'worker 12']);
  });

  it('waits for real work beside work asleep before it moves the clock', async () => {
    const loop = loopAt();
    const seen: string[] = [];
    loop.after(MINUTE, 'two runs', () => {
      void loop.track('asleep', loop.sleep(5 * MINUTE, 'a stubbed job'));
      void loop.track(
        'real',
        new Promise<void>((resolve) =>
          setTimeout(() => {
            seen.push(`real work ends ${(loop.clock.now() - T0) / MINUTE}`);
            resolve();
          }, 30),
        ),
      );
    });
    loop.after(2 * MINUTE, 'later', () => void seen.push(`later ${(loop.clock.now() - T0) / MINUTE}`));
    await loop.advance(HOUR);
    expect(seen).toEqual(['real work ends 1', 'later 2']);
  });

  it('holds the clock for a run doing real work alone, however many jobs sleep in other runs', async () => {
    const loop = loopAt();
    const seen: string[] = [];
    loop.after(MINUTE, 'three runs', () => {
      // A push's runs with two stubbed jobs asleep, a pull request's with one, and a gate's run doing real work alone.
      void loop.trackRun('a push', () =>
        Promise.all([loop.sleep(5 * MINUTE, 'a stubbed job'), loop.sleep(5 * MINUTE, 'another')]),
      );
      void loop.trackRun('a pull request', () => loop.sleep(5 * MINUTE, 'a stubbed job'));
      void loop.trackRun(
        'the gate',
        () =>
          new Promise<void>((resolve) =>
            setTimeout(() => {
              seen.push(`the gate ends ${(loop.clock.now() - T0) / MINUTE}`);
              resolve();
            }, 30),
          ),
      );
    });
    loop.every(
      MINUTE,
      'the worker',
      () => void seen.push(`worker ${(loop.clock.now() - T0) / MINUTE}`),
      T0 + 2 * MINUTE,
    );
    await loop.advance(3 * MINUTE);
    expect(seen).toEqual(['the gate ends 1', 'worker 2', 'worker 3']);
  });

  it('moves the clock while a run’s real job runs beside its own stubbed job asleep, the two not forked', async () => {
    const loop = loopAt();
    const seen: string[] = [];
    let done = false;
    loop.after(MINUTE, 'a pull request', () => {
      void loop.trackRun('its runs', async () => {
        const real = new Promise<void>((resolve) =>
          setTimeout(() => {
            done = true;
            resolve();
          }, 200),
        );
        await Promise.all([loop.sleep(5 * MINUTE, 'a stubbed job'), real]);
      });
    });
    loop.every(MINUTE, 'the worker', () => void seen.push(`worker ${done ? 'after' : 'during'}`), T0 + 2 * MINUTE);
    await loop.advance(2 * MINUTE);
    expect(seen).toEqual(['worker during']);
  });

  /** A run as the runner makes one: two jobs forked side by side, one stubbed and asleep, one doing `realMs` of real work. */
  const runWithTwoJobs = (loop: EventLoop, seen: string[], realMs: number) =>
    loop.trackRun('a pull request', () =>
      loop.wait(
        Promise.all([
          loop.fork(() => loop.sleep(9 * MINUTE, 'the stubbed job')),
          loop.fork(
            () =>
              new Promise<void>((resolve) =>
                setTimeout(() => {
                  seen.push(`the real job ends ${(loop.clock.now() - T0) / MINUTE}`);
                  resolve();
                }, realMs),
              ),
          ),
        ]),
      ),
    );

  it('holds the clock while a forked real job runs beside a stubbed job of the same run asleep', async () => {
    const loop = loopAt();
    const seen: string[] = [];
    loop.after(MINUTE, 'a push', () => void runWithTwoJobs(loop, seen, 50));
    loop.every(
      MINUTE,
      'the worker',
      () => void seen.push(`worker ${(loop.clock.now() - T0) / MINUTE}`),
      T0 + 2 * MINUTE,
    );
    await loop.advance(3 * MINUTE);
    expect(seen).toEqual(['the real job ends 1', 'worker 2', 'worker 3']);
  });

  it('gives the same timeline however long the real work beside a sleep takes', async () => {
    const timeline = async (realMs: number) => {
      const loop = loopAt();
      const seen: string[] = [];
      loop.after(MINUTE, 'a push', () => {
        void runWithTwoJobs(loop, seen, realMs).then(() => seen.push(`run ends ${(loop.clock.now() - T0) / MINUTE}`));
      });
      loop.every(4 * MINUTE, 'the worker', () => void seen.push(`worker ${(loop.clock.now() - T0) / MINUTE}`));
      await loop.advance(12 * MINUTE);
      return seen;
    };
    const quick = await timeline(1);
    expect(quick).toEqual(['worker 0', 'the real job ends 1', 'worker 4', 'worker 8', 'run ends 10', 'worker 12']);
    expect(await timeline(150)).toEqual(quick);
  });

  it('moves the clock past a run waiting its turn behind one asleep', async () => {
    const loop = loopAt();
    const seen: string[] = [];
    loop.after(MINUTE, 'two runs in one concurrency group', () => {
      const first = loop.trackRun('the first', () => loop.sleep(5 * MINUTE, 'its stubbed job'));
      void loop.trackRun('the second, waiting its turn', async () => {
        await loop.wait(first);
        seen.push(`the second starts ${(loop.clock.now() - T0) / MINUTE}`);
      });
    });
    await loop.advance(HOUR);
    expect(seen).toEqual(['the second starts 6']);
  });

  it('stops on an act that throws, or work that fails, naming it', async () => {
    const loop = loopAt();
    loop.after(MINUTE, 'a broken act', () => {
      throw new Error('no');
    });
    await expect(loop.advance(HOUR)).rejects.toThrow(LoopError);

    const other = loopAt();
    other.after(MINUTE, 'a push', () => void other.track('a run', Promise.reject(new Error('the runner broke'))));
    await expect(other.advance(HOUR)).rejects.toThrow(/"a run".*the runner broke/);
  });

  it('refuses a run that never ends', async () => {
    const loop = new EventLoop(new VirtualClock(T0), 1000);
    let acts = 0;
    const again = () => {
      acts++;
      loop.after(0, 'again', again);
    };
    loop.after(0, 'again', again);
    await expect(loop.run(() => false, HOUR)).rejects.toThrow(/ran 1000 acts without reaching its end/);
    expect(acts).toBe(1000);
  });
});

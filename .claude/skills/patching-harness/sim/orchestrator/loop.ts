/**
 * The simulation's discrete-event loop: everything that happens at a time (the GitHub worker's poll, the pin watch's
 * hourly pass, the daily scan's schedule, a stubbed check finishing, a deploy settling, a scenario's own act) is put in
 * here at its virtual time, and run in time order, the clock jumped to each. Nothing sleeps.
 *
 * Work a real process does (a workflow run, a pin step) takes real time and no virtual time: whatever starts it hands
 * the loop its promise (`track`), and the loop moves the clock on only once no work is awake. A workflow that takes
 * three real minutes therefore ends at the same virtual minute it began, as if GitHub's runners were instant; a check's
 * own time, where a test needs one, is a delay the stand-in puts in the loop (`sleep`), during which that work does
 * nothing real. Work counts as awake from when it is tracked or forked until it ends, but while it sleeps, or waits on
 * other work (`wait`): a run whose stubbed job sleeps beside a real job is awake until the real job ends, so the clock
 * never moves under real work, and a run lands at the same virtual minute however slow the machine is. Whoever runs
 * work side by side says so (`fork` for each piece, `wait` where it waits on them), as the runner does for a run's jobs.
 *
 * What an act starts by an event (`start`) begins once the act has ended, so an act never sees half of what it set
 * going, and whatever is said when the work in flight has ended (`onIdle`, the fake GitHub noticing a push a process
 * made) is said before the clock moves: each happens at the same virtual time, in the same order, run after run.
 *
 * Two things at one time run in the order they were put in. An act that throws is a fault of the simulation, not of
 * the code under test (a watch that fails is the poller's to log, as in the cluster): the loop stops and says which.
 */
import type { VirtualClock } from './clock.ts';
import { nextCron } from './cron.ts';

export type Act = () => void | Promise<void>;

/** Something the loop will run, and how to take it out again. */
export interface Scheduled {
  readonly name: string;
  /** The virtual time it runs at next. */
  readonly at: number;
  cancel(): void;
}

interface Entry {
  name: string;
  at: number;
  seq: number;
  act: Act;
  cancelled: boolean;
  /** For a repeating entry: when it runs after the one at `at`. */
  next?: (at: number) => number;
}

/** What a run of the loop came to. */
export interface RunResult {
  /** Whether `until` held: false when the limit came first, or nothing was left to run. */
  reached: boolean;
  /** The virtual time the run ended at. */
  at: number;
  /** How many acts ran. */
  steps: number;
}

export class LoopError extends Error {
  readonly act: string;
  readonly at: number;

  constructor(act: string, at: number, cause: unknown) {
    super(`the simulation's act ${JSON.stringify(act)} at ${new Date(at).toISOString()} failed: ${String(cause)}`, {
      cause,
    });
    this.name = 'LoopError';
    this.act = act;
    this.at = at;
  }
}

/**
 * The most acts one `run` takes before it is stopped as a loop that schedules itself at no distance: a day of the worker
 * at its 60 s poll is under 1,500, and a scenario runs days, not years.
 */
const MAX_STEPS = 200_000;

export class EventLoop {
  readonly clock: VirtualClock;
  readonly #queue: Entry[] = [];
  readonly #inFlight = new Map<number, { name: string; work: Promise<unknown> }>();
  readonly #failures: LoopError[] = [];
  #seq = 0;
  #work = 0;
  /**
   * How many pieces of work are awake: tracked or forked, and neither ended, asleep, nor waiting on other work. The
   * clock moves only at none; what wakes a look at the work in flight when that falls.
   */
  #awake = 0;
  #changed: () => void = () => {};
  /** Whether an act is running, and the work its events start once it has ended. */
  #acting = false;
  readonly #deferred: { name: string; work: () => Promise<unknown> }[] = [];
  readonly #onIdle: (() => void)[] = [];
  /** Acts run, in order, for a scenario's account of a run: the last thousand. */
  readonly ran: { at: number; name: string }[] = [];

  constructor(clock: VirtualClock) {
    this.clock = clock;
  }

  /** Runs `act` at virtual time `at`, or now if that has passed. */
  at(at: number, name: string, act: Act): Scheduled {
    return this.#put({ name, at: Math.max(at, this.clock.now()), seq: this.#seq++, act, cancelled: false });
  }

  /** Runs `act` `ms` from now. */
  after(ms: number, name: string, act: Act): Scheduled {
    return this.at(this.clock.now() + Math.max(0, ms), name, act);
  }

  /**
   * Runs `act` every `periodMs`, the first time at `first` (now by default), each time `periodMs` after the time the
   * last was due, however long its work took.
   */
  every(periodMs: number, name: string, act: Act, first = this.clock.now()): Scheduled {
    if (!(periodMs > 0)) throw new Error(`${name}: a period must be more than nothing.`);
    return this.#put({
      name,
      at: Math.max(first, this.clock.now()),
      seq: this.#seq++,
      act,
      cancelled: false,
      next: (at) => at + periodMs,
    });
  }

  /** Runs `act` each time a cron line comes round (`cron.ts`), in UTC. */
  cron(expression: string, name: string, act: Act): Scheduled {
    const first = nextCron(expression, this.clock.now());
    return this.#put({
      name,
      at: first,
      seq: this.#seq++,
      act,
      cancelled: false,
      next: (at) => nextCron(expression, at),
    });
  }

  /**
   * Work in flight, which the clock waits for: a workflow run a push started, a process the pin step runs. Its result is
   * handed back; its failure is the loop's to report, at the next run.
   */
  track<T>(name: string, work: Promise<T>): Promise<T> {
    const id = this.#work++;
    this.#awake++;
    const kept = work.then(
      () => {},
      (error: unknown) => {
        this.#failures.push(new LoopError(name, this.clock.now(), error));
      },
    );
    this.#inFlight.set(id, { name, work: kept });
    void kept.finally(() => {
      this.#inFlight.delete(id);
      this.#fall();
    });
    return work;
  }

  /**
   * Starts work an event asks for (a workflow run a push starts): at once, or, while an act runs, once the act has
   * ended, in the order its events came. Tracked either way.
   */
  start(name: string, work: () => Promise<unknown>): void {
    if (this.#acting) this.#deferred.push({ name, work });
    else void this.track(name, work());
  }

  /**
   * Runs `work` beside other work of the same piece (a run's job beside its others), awake until it ends but while it
   * sleeps or waits. Its result and failure are its caller's, who waits on it (`wait`).
   */
  async fork<T>(work: () => Promise<T>): Promise<T> {
    this.#awake++;
    try {
      return await work();
    } finally {
      this.#fall();
    }
  }

  /** Waits on other work (pieces `fork` started, a turn another run holds): not awake meanwhile. */
  async wait<T>(other: Promise<T>): Promise<T> {
    this.#fall();
    try {
      return await other;
    } finally {
      this.#awake++;
    }
  }

  /**
   * Calls `settle` each time the work in flight has ended, before the clock moves or the next act runs: what it says
   * (an event) may start more work, which the loop then waits for too.
   */
  onIdle(settle: () => void): () => void {
    this.#onIdle.push(settle);
    return () => {
      const at = this.#onIdle.indexOf(settle);
      if (at >= 0) this.#onIdle.splice(at, 1);
    };
  }

  /** One piece of work less awake: a look at the work in flight is due. */
  #fall(): void {
    this.#awake--;
    this.#changed();
  }

  /** The names of the work in flight. */
  get busy(): string[] {
    return [...this.#inFlight.values()].map((w) => w.name);
  }

  /**
   * Waits until no work is awake, work started by work included: every piece ended, asleep, or waiting on work that is.
   * What `onIdle` says then is said, and the loop waits again for whatever that starts.
   */
  async idle(): Promise<void> {
    for (;;) {
      // Let anything a settled promise starts be started, and tracked, before the look.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (this.#awake < 0)
        throw new Error(`the loop counts ${this.#awake} pieces of work awake: a wait or sleep unpaired`);
      if (this.#awake === 0) {
        if (!this.#onIdle.length) return;
        for (const settle of this.#onIdle) settle();
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (this.#awake === 0) return;
      }
      // Any piece ending, falling asleep or waiting is a reason to look again.
      await new Promise<void>((resolve) => {
        this.#changed = resolve;
      });
      this.#changed = () => {};
    }
  }

  /**
   * Work in flight waiting `ms` of virtual time, doing nothing real meanwhile (a stubbed job's run): the clock may move
   * on past it, and it ends when the loop reaches its time.
   */
  sleep(ms: number, name: string): Promise<void> {
    this.#fall();
    return new Promise<void>((resolve) => {
      this.after(ms, name, () => {
        this.#awake++;
        resolve();
      });
    });
  }

  /** What is due next, and when: undefined with nothing left. */
  next(): Scheduled | undefined {
    const entry = this.#queue.find((e) => !e.cancelled);
    return entry && this.#handle(entry);
  }

  /** Everything still to run, soonest first. */
  pending(): Scheduled[] {
    return this.#queue.filter((e) => !e.cancelled).map((e) => this.#handle(e));
  }

  /**
   * Runs the next act, if it is due by `limit`: waits for the work in flight, moves the clock to the act's time, runs
   * it, and waits for what it started. False when nothing is due by then.
   */
  async step(limit = Number.POSITIVE_INFINITY): Promise<boolean> {
    await this.idle();
    this.#throwFailure();
    const entry = this.#take(limit);
    if (!entry) return false;
    this.clock.advanceTo(entry.at);
    this.ran.push({ at: entry.at, name: entry.name });
    if (this.ran.length > 1000) this.ran.shift();
    this.#acting = true;
    try {
      await entry.act();
    } catch (error) {
      throw new LoopError(entry.name, entry.at, error);
    } finally {
      this.#acting = false;
    }
    for (const { name, work } of this.#deferred.splice(0)) void this.track(name, work());
    await this.idle();
    this.#throwFailure();
    return true;
  }

  /**
   * Runs acts in time order until `until` holds (asked before the first and after each), or `limitMs` of virtual time
   * has passed from now, when the clock is left at the limit. A run that ends with nothing left to run leaves the clock
   * where the last act was.
   */
  async run(until: () => boolean | Promise<boolean>, limitMs: number): Promise<RunResult> {
    const limit = this.clock.now() + limitMs;
    let steps = 0;
    await this.idle();
    this.#throwFailure();
    while (!(await until())) {
      if (steps >= MAX_STEPS)
        throw new Error(
          `the simulation ran ${MAX_STEPS} acts without reaching its end: the last were ${this.ran
            .slice(-5)
            .map((r) => r.name)
            .join(', ')}`,
        );
      if (!(await this.step(limit))) {
        if (this.next()) this.clock.advanceTo(limit);
        return { reached: false, at: this.clock.now(), steps };
      }
      steps++;
    }
    return { reached: true, at: this.clock.now(), steps };
  }

  /** Moves the clock on by `ms`, running everything due on the way. */
  async advance(ms: number): Promise<RunResult> {
    return this.run(() => false, ms);
  }

  #put(entry: Entry): Scheduled {
    // After every entry due at the same time or sooner: equal times run in the order they were put in.
    let i = this.#queue.length;
    while (i > 0) {
      const before = this.#queue[i - 1] as Entry;
      if (before.at < entry.at || (before.at === entry.at && before.seq < entry.seq)) break;
      i--;
    }
    this.#queue.splice(i, 0, entry);
    return this.#handle(entry);
  }

  #take(limit: number): Entry | undefined {
    for (;;) {
      const entry = this.#queue[0];
      if (!entry) return undefined;
      if (entry.cancelled) {
        this.#queue.shift();
        continue;
      }
      if (entry.at > limit) return undefined;
      this.#queue.shift();
      if (entry.next) {
        // The repeat is put in before the act runs, so an act can cancel its own entry for good.
        const again: Entry = { ...entry, at: entry.next(entry.at), seq: this.#seq++ };
        this.#put(again);
        this.#repeats.set(entry, again);
      }
      return entry;
    }
  }

  /** A repeating entry's later run, by its earlier, so a handle taken once cancels every run after it. */
  readonly #repeats = new WeakMap<Entry, Entry>();

  #latest(entry: Entry): Entry {
    let e = entry;
    for (let later = this.#repeats.get(e); later; later = this.#repeats.get(e)) e = later;
    return e;
  }

  #handle(entry: Entry): Scheduled {
    const latest = () => this.#latest(entry);
    return {
      name: entry.name,
      get at() {
        return latest().at;
      },
      cancel: () => {
        latest().cancelled = true;
      },
    };
  }

  #throwFailure(): void {
    const failure = this.#failures.shift();
    if (failure) throw failure;
  }
}

/**
 * The simulation's discrete-event loop: everything that happens at a time (the GitHub worker's poll, the pin watch's
 * hourly pass, the daily scan's schedule, a stubbed check finishing, a deploy settling, a scenario's own act) is put in
 * here at its virtual time, and run in time order, the clock jumped to each. Nothing sleeps.
 *
 * Work a real process does (a workflow run, a pin step) takes real time and no virtual time: whatever starts it hands
 * the loop its promise (`track`), and the loop moves the clock on only once every piece of work in flight has ended. A
 * workflow that takes three real minutes therefore ends at the same virtual minute it began, as if GitHub's runners
 * were instant; a check's own time, where a test needs one, is a delay the stand-in puts in the loop. Work that waits
 * on that delay (a stubbed job, `sleep`) does nothing real meanwhile: once every piece of work in flight is either
 * ended or so asleep, the clock moves on, as it would while GitHub's runners ran those jobs. A piece started by
 * `trackRun` is asleep only while a sleep of its own is: one doing real work alone (a gate's run) holds the clock
 * however many sleep in other pieces. Where a piece runs work side by side (a run's jobs, as the runner says with
 * `fork` and `wait`), it counts each strand of it awake until that strand sleeps, waits on others or ends, so a stubbed
 * job asleep beside a real job of the same run (a pull request's checks beside its lockfile scan) holds the clock too. A piece given as a promise (`track`), whose sleeps the loop cannot tell from
 * another's, is asleep while there are as many sleeps as such pieces.
 *
 * Two things at one time run in the order they were put in. An act that throws is a fault of the simulation, not of
 * the code under test (a watch that fails is the poller's to log, as in the cluster): the loop stops and says which.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { VirtualClock } from './clock.ts';
import { nextCron } from './cron.ts';

export type Act = () => void | Promise<void>;

/** Something the loop will run, and how to take it out again. */
export interface Scheduled {
  readonly name: string;
  /** The virtual time it runs at next. */
  readonly at: number;
  /** Whether it runs again after (`every`, `cron`), or once. */
  readonly repeats: boolean;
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
  /**
   * The pieces started by `trackRun`, by id, each with how many of its strands are awake: one as it starts, one more for
   * each `fork`, one fewer for each of its sleeps and waits. It is asleep at none.
   */
  readonly #own = new Map<number, number>();
  /** Which piece the work running now belongs to, for a sleep to count against it. */
  readonly #piece = new AsyncLocalStorage<number>();
  readonly #failures: LoopError[] = [];
  #seq = 0;
  #work = 0;
  /** Whether the last look found the loop idle, and nothing has been tracked, put to sleep or run since. */
  #quiet = false;
  /** How many `sleep`s are waiting for the clock, and what wakes a look at the work in flight when that changes. */
  #sleeping = 0;
  #changed: () => void = () => {};
  /** Acts run, in order, for a scenario's account of a run: the last thousand. */
  readonly ran: { at: number; name: string }[] = [];
  /** What is told each time the clock moves, and waited for before anything runs at the new time. */
  readonly #moves: ((at: number) => Promise<void>)[] = [];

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
    this.#quiet = false;
    const id = this.#work++;
    const kept = work.then(
      () => {},
      (error: unknown) => {
        this.#failures.push(new LoopError(name, this.clock.now(), error));
      },
    );
    this.#inFlight.set(id, { name, work: kept });
    void kept.finally(() => this.#inFlight.delete(id));
    return work;
  }

  /**
   * `track`, for work this starts itself (`start`), in a piece of its own: a sleep anywhere within it is the piece's
   * own, so the piece is asleep only while one of its own sleeps is, and holds the clock while it does real work alone.
   */
  trackRun<T>(name: string, start: () => Promise<T>): Promise<T> {
    const id = this.#work;
    this.#own.set(id, 1);
    const work = this.#piece.run(id, start);
    const tracked = this.track(name, work);
    void this.#inFlight.get(id)?.work.finally(() => this.#own.delete(id));
    return tracked;
  }

  /**
   * Tells `listener` the time each time the clock moves, before anything runs at it, and waits for it: what keeps a
   * clock of its own in step with this one (the store's, `store-clock.ts`). Returns what stops it.
   */
  onMove(listener: (at: number) => Promise<void>): () => void {
    this.#moves.push(listener);
    return () => {
      const at = this.#moves.indexOf(listener);
      if (at >= 0) this.#moves.splice(at, 1);
    };
  }

  /**
   * Moves the clock to `at`, now or later, running nothing, and tells each listener (`onMove`): what a run taken up
   * from another's (`scenarios/opening.ts`) does to stand where that one stopped.
   */
  moveTo(at: number): Promise<void> {
    return this.#moveTo(at);
  }

  async #moveTo(at: number): Promise<void> {
    if (at === this.clock.now()) return;
    this.clock.advanceTo(at);
    for (const listener of this.#moves) await listener(at);
  }

  /** The names of the work in flight. */
  get busy(): string[] {
    return [...this.#inFlight.values()].map((w) => w.name);
  }

  /**
   * Waits until nothing is in flight but work asleep, work started by work included: every piece either ended, or as
   * many asleep as there are pieces in flight (a piece's real work beside its own sleep then runs on as the clock
   * moves, as a runner's other jobs run while one waits).
   */
  async idle(): Promise<void> {
    // Nothing tracked, put to sleep or run since the last look found the loop idle: it still is, with no turn to wait.
    if (this.#quiet && this.#asleep()) return;
    for (;;) {
      // Let anything a settled promise starts be started, and tracked, before the look.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (this.#asleep()) {
        this.#quiet = true;
        return;
      }
      const changed = new Promise<void>((resolve) => {
        this.#changed = resolve;
      });
      // Any piece ending, or another falling asleep, is a reason to look again.
      await Promise.race([...[...this.#inFlight.values()].map((w) => w.work), changed]);
    }
  }

  /**
   * Whether nothing in flight is doing real work: no piece at all, or each piece of `trackRun`'s with a sleep of its own
   * waiting, and as many sleeps in all as pieces given as promises.
   */
  #asleep(): boolean {
    if (!this.#inFlight.size) return true;
    for (const [id] of this.#inFlight) if ((this.#own.get(id) ?? 0) > 0) return false;
    let given = 0;
    for (const [id] of this.#inFlight) if (!this.#own.has(id)) given++;
    return this.#sleeping >= given;
  }

  /**
   * Work in flight waiting `ms` of virtual time, doing nothing real meanwhile (a stubbed job's run): the clock may move
   * on past it, and it ends when the loop reaches its time. Within a piece of `trackRun`'s, the sleep is that piece's.
   */
  sleep(ms: number, name: string): Promise<void> {
    this.#quiet = false;
    const piece = this.#piece.getStore();
    const own = piece !== undefined && this.#own.has(piece) ? piece : undefined;
    this.#sleeping++;
    if (own !== undefined) this.#own.set(own, (this.#own.get(own) ?? 0) - 1);
    this.#changed();
    return new Promise<void>((resolve) => {
      this.after(ms, name, () => {
        this.#sleeping--;
        if (own !== undefined && this.#own.has(own)) this.#own.set(own, (this.#own.get(own) ?? 0) + 1);
        resolve();
      });
    });
  }

  /**
   * Runs `work` beside other work of the same piece of `trackRun`'s (a run's job beside its others): a strand of its
   * own, awake until it ends but while it sleeps or waits. Outside such a piece, `work` as it is.
   */
  async fork<T>(work: () => Promise<T>): Promise<T> {
    const piece = this.#strand(1);
    try {
      return await work();
    } finally {
      if (piece !== undefined) this.#strand(-1, piece);
    }
  }

  /** Waits on other work (strands `fork` started, a turn another run holds): the strand that waits is not awake meanwhile. */
  async wait<T>(other: Promise<T>): Promise<T> {
    const piece = this.#strand(-1);
    try {
      return await other;
    } finally {
      if (piece !== undefined) this.#strand(1, piece);
    }
  }

  /** One strand more or fewer awake in a piece of `trackRun`'s (the one running now by default), and which. */
  #strand(by: number, piece = this.#piece.getStore()): number | undefined {
    if (piece === undefined || !this.#own.has(piece)) return undefined;
    this.#own.set(piece, (this.#own.get(piece) ?? 0) + by);
    if (by < 0) {
      this.#quiet = false;
      this.#changed();
    }
    return piece;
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
   * Takes up where another loop of the same simulation stopped, whose entries were `beat` (its `pending()`, by name and
   * time, soonest first): each entry here, put in by the parts as they took up their own, is moved to the time its
   * namesake was to run, so a pass that runs every minute from the start keeps its minute and a build ends when it was
   * to, and they are put in that order, so two due at once run as they would have. Refused, and nothing moved, unless
   * the two have the same entries by name, each to run now or later.
   */
  resume(beat: readonly { name: string; at: number }[]): void {
    const live = this.#queue.filter((e) => !e.cancelled);
    const names = (list: readonly { name: string }[]) =>
      list
        .map((e) => e.name)
        .sort()
        .join('\n');
    if (names(live) !== names(beat))
      throw new Error(
        `the loop's entries are not the other's: here ${live.map((e) => e.name).join(', ')}; there ${beat.map((e) => e.name).join(', ')}`,
      );
    const moved: Entry[] = [];
    for (const { name, at } of beat) {
      if (at < this.clock.now())
        throw new Error(`${name} was to run at ${new Date(at).toISOString()}, before the loop's ${this.clock.iso()}`);
      moved.push(live.find((e) => e.name === name && !moved.includes(e)) as Entry);
    }
    this.#queue.length = 0;
    for (const [i, entry] of moved.entries()) {
      entry.at = (beat[i] as { at: number }).at;
      entry.seq = this.#seq++;
      this.#put(entry);
    }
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
    await this.#moveTo(entry.at);
    this.ran.push({ at: entry.at, name: entry.name });
    if (this.ran.length > 1000) this.ran.shift();
    this.#quiet = false;
    try {
      await entry.act();
    } catch (error) {
      throw new LoopError(entry.name, entry.at, error);
    }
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
        if (this.next()) await this.#moveTo(limit);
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
      repeats: entry.next !== undefined,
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

/**
 * The pin watch's and its queue's rules, held over any history: events fast-check puts in any order (`World.play`),
 * over one fake repository that remembers what GitHub does (`FakeRepo`) and the real watch, queue and actions. The
 * other tests beside this one hold the examples. What the rules expect is written here from the design
 * (docs/COMPONENTS/PATCHING.md, ADR 0027), never asked of the code.
 *
 * The seed is fixed, so a change is judged on the same histories each time. `HISTORIES=20000` tries that many of each,
 * on another seed. A failure prints its seed and path, and the shortest history that breaks the rule, which `play`
 * takes.
 */
import { setImmediate } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { Autonomy } from '@software-factory/events';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { lockedVersions } from '../../../runner/src/pins.ts';
import { type MadeGroup, TOOLCHAIN_FILES } from '../../src/github/made.ts';
import { PullStates } from '../../src/github/pull-states.ts';
import type { Moves, ReadMove, ReadWaiting } from '../../src/github/scanning.ts';
import { MARTIN, REQUIRED, worker } from './pin-worker-harness.ts';
import { day, FACTORY, type FakePull, FakeRepo, move, trivyCritical } from './pins-harness.ts';

const HISTORIES = Number(process.env.HISTORIES ?? 0);
const TIMEOUT = HISTORIES ? 0 : 60_000;
/** How often the merge queue takes a head out before the worker leaves it to Martin. */
const TRIES = 3;
const DAY = 24 * 60 * 60_000;
/** The days every release waits, less the two hours a daily scan's first sight of one is given. */
const WAIT = 7 * DAY - 2 * 60 * 60_000;

const chart = (name: string) => `spec:\n  chart: ${name}\n  targetRevision: 1.0.0\n`;
/**
 * Each place's file, and what it pins: a chart alone, two in one file, one whose moves are majors, one whose first
 * pin's are, and a package, whose other copy, on a line of its own, is no move's.
 */
const PLACES = {
  alpha: { file: 'deploy/alpha.yaml', text: `# alpha\n${chart('alpha')}# end\n`, pins: ['alpha'] },
  beta: {
    file: 'deploy/pair.yaml',
    text: `# pair\n${chart('beta')}---\n${chart('gamma')}# end\n`,
    pins: ['beta', 'gamma'],
  },
  delta: { file: 'deploy/delta.yaml', text: `# delta\n${chart('delta')}# end\n`, pins: ['delta'] },
  epsilon: {
    file: 'deploy/mixed.yaml',
    text: `# mixed\n${chart('epsilon')}---\n${chart('zeta')}# end\n`,
    pins: ['epsilon', 'zeta'],
  },
  lock: {
    file: 'pnpm-lock.yaml',
    text: '# lock\npackages:\n  lock@1.0.0: {}\n  lock@0.1.0: {}\n# end\n',
    pins: ['lock'],
  },
} as const;
type Place = keyof typeof PLACES;
const LOCK = PLACES.lock.file;
/** The package's mark, the same on every scan. */
const LOCK_MARK = '3f9a1c0b7e2d';

/** Where a text writes a pin's version: after a chart's name, or the package's own. */
const written = (name: string) =>
  name === 'lock' ? /(lock@)(\d+\.0\.0)/ : new RegExp(`(chart: ${name}\n  targetRevision: )(\\d+\\.0\\.0)`);
const versionIn = (text: string | undefined, name: string) => written(name).exec(text ?? '')?.[2] ?? '';
const withVersion = (text: string, name: string, version: string) => text.replace(written(name), `$1${version}`);

/** The pins whose every move crosses a major, as the scan says it: each pin's versions here are whole numbers. */
const MAJORS: ReadonlySet<string> = new Set(['delta', 'epsilon']);

const major = (version: string) => Number(version.split('.')[0]);

interface Moved {
  name: string;
  from: string;
  to: string;
}
const told = ({ name, from, to }: Moved) => `${name} ${from} to ${to}`;

/** One history as it plays: the repository, the worker over it, and what a rule must know of what came before. */
class World {
  readonly repo: FakeRepo;
  readonly broken: string[] = [];
  readonly #places: readonly Place[];
  readonly #closing: (() => void)[] = [];
  readonly #latest = new Map<string, number>();
  /** When each pin's newest release will have waited, where it was first seen too young. */
  readonly #due = new Map<string, number>();
  readonly #failing = new Set<string>();
  readonly #silent = new Set<string>();
  readonly #unread = new Set<string>();
  readonly #asked = new Set<number>();
  readonly #dequeued = new Set<string>();
  /** How often the queue itself took each head out. */
  readonly #removed = new Map<string, number>();
  readonly #closed = new Set<string>();
  /** The moves he holds by the label, each until a pull request that makes it merges. */
  readonly #holding = new Set<string>();
  readonly #reverted = new Map<string, number[]>();
  readonly #opened = new Set<number>();
  #day!: Moves;
  /** What the newest day a whole pass read moves each pin to. */
  #read: Map<string, string> | undefined;
  /** Each target of the package's that a whole pass has read with what the pin step made of it. */
  readonly #made = new Set<string | undefined>();
  #critical = false;
  #stopped = false;
  #autonomy: Autonomy = 'lights-out';
  #run = 1000;
  /**
   * The heads the worker may not know, and has not known since: there when it started again, or whose words it was
   * writing as a request failed, as it forgets a head before it writes other words. One it moved a branch to it knows,
   * whatever failed.
   */
  readonly #forgotten = new Set<string>();
  /** The lockfile's heads whose description names a later target, the commit of it not made. */
  readonly #reworded = new Set<string>();
  /** The passes that read a scan which said a pin waits, with no pull request open for that pin. */
  waited = 0;
  /** The pull requests opened for a release that had waited its days after a scan said it waits. */
  listed = 0;
  /** The pull requests whole passes left for the level at Guarded, each once a pass. */
  majors = 0;
  /** The pull requests the last pass left as they stand (`#left`). */
  standing: readonly number[] = [];
  #pulls!: PullStates;
  #worker!: Awaited<ReturnType<typeof worker>>;

  constructor(places: readonly Place[]) {
    this.#places = places;
    this.repo = new FakeRepo(Object.fromEntries(places.map((place) => [PLACES[place].file, PLACES[place].text])));
    this.repo.slow = true;
    for (const name of this.#names) this.#latest.set(name, 2);
    this.#scan();
  }

  get #names(): string[] {
    return this.#places.flatMap((place) => [...PLACES[place].pins]);
  }

  /** The place a pin is at. */
  #file(name: string): string {
    return Object.values(PLACES).find(({ pins }) => (pins as readonly string[]).includes(name))?.file as string;
  }

  /** What a pull request's branch, or a commit, moves from where it left main. */
  moved(head: string): Moved[] {
    const base = this.repo.made.get(head)?.parents[0] ?? '';
    return this.#names.flatMap((name) => {
      const [from, to] = [base, head].map((at) => versionIn(this.repo.file(at, this.#file(name)), name)) as [
        string,
        string,
      ];
      return from === to ? [] : [{ name, from, to }];
    });
  }

  headOf(pull: FakePull): string {
    return this.repo.refs.get(pull.head) ?? '';
  }

  get open(): FakePull[] {
    return this.repo.pulls.filter((pull) => pull.state === 'open');
  }

  /** The open pull request that moves a place's pins, one in the merge queue before another. */
  #at(place: string): FakePull | undefined {
    const pulls = this.open.filter((pull) => this.#fileOf(pull) === PLACES[place as Place].file);
    return pulls.find(({ number }) => this.repo.queued(number)) ?? pulls[0];
  }

  #fileOf(pull: FakePull): string | undefined {
    const [moved] = this.moved(this.headOf(pull));
    return moved && this.#file(moved.name);
  }

  /**
   * The scan's day: a move for each pin of main's that is behind, or its wait where the release has not waited its
   * days, and what the pin step made of the package's move.
   */
  #scan(made = true): void {
    const { repo } = this;
    const waiting: ReadWaiting[] = [];
    const moves = this.#names.flatMap((name): ReadMove[] => {
      const file = this.#file(name);
      const lines = repo.file('main', file)?.split('\n') ?? [];
      const [from, to] = [versionIn(lines.join('\n'), name), `${this.#latest.get(name)}.0.0`];
      if (from === to) return [];
      if (repo.now < (this.#due.get(name) ?? 0)) {
        waiting.push(this.#wait(name, lines, waiting.length + 1));
        return [];
      }
      if (name === 'lock')
        return [
          move({
            name: `a package in \`${LOCK}\``,
            pins: [{ file: LOCK, line: 0 }],
            from: '',
            to: '',
            lockfile: true,
            lane: 'worker',
            mark: LOCK_MARK,
            withheld: { package: 'lock', from, to: `version ${to}`, pins: [{ file: LOCK, line: 3 }] },
          }),
        ];
      const pin = { file, line: lines.findIndex((line) => line.endsWith(`chart: ${name}`)) + 2 };
      const major = MAJORS.has(name);
      const findings = major && this.#critical ? [trivyCritical(pin)] : [];
      return [
        move({
          name,
          pins: [pin],
          from,
          to: `chart ${name} ${to}${major ? ' (a major)' : ''}`,
          major,
          findings,
          lane: 'worker',
        }),
      ];
    });
    const read = day(repo.main, moves, ++this.#run);
    const groups = read.moves.flatMap(({ index, withheld }): MadeGroup[] => {
      if (!withheld || !made) return [];
      const to = `${this.#latest.get('lock')}.0.0`;
      const text = repo.file('main', LOCK) ?? '';
      const moved = withVersion(text, 'lock', to);
      const [before, after] = [text, moved].map((each) => lockedVersions(each, 'lock')) as [string[], string[]];
      return [
        {
          files: [...TOOLCHAIN_FILES],
          major: false,
          moves: [index],
          refused: [],
          changed: [{ path: LOCK, text: moved }],
          steps: [{ move: index, ecosystem: 'npm', name: 'lock', before, after }],
        },
      ];
    });
    this.#day = {
      ...read,
      waiting,
      made: { version: 1, repository: FACTORY, run: String(this.#run), commit: repo.main, groups },
    };
  }

  /**
   * A pin whose newest release has not waited, as the scan's state gives it (moves.ts's `waiting`, read-moves.ts): the
   * finding its release fixes, a Critical once there is one, the target and the day it comes due. A package's names its
   * file alone, and the package and target are withheld.
   */
  #wait(name: string, lines: readonly string[], index: number): ReadWaiting {
    const [from, to] = [versionIn(lines.join('\n'), name), `${this.#latest.get(name)}.0.0`];
    const lockfile = name === 'lock';
    const line = lockfile ? 3 : lines.findIndex((each) => each.endsWith(`chart: ${name}`)) + 2;
    const pins = [{ file: this.#file(name), line }];
    const severity = this.#critical ? 'CRITICAL' : 'HIGH';
    const none = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
    const until = new Date(this.#due.get(name) as number).toISOString().replace(/\.\d+Z$/, 'Z');
    const common = {
      index,
      lockfile,
      why: 'content' as const,
      until,
      deadline: until,
      clears: { ...none, [severity]: 1 },
      leaves: none,
      findings: [{ advisory: 'CVE-2026-0002', package: 'libexample', severity } as const],
    };
    if (lockfile)
      return {
        ...common,
        name: `a package in \`${LOCK}\``,
        pins: [{ file: LOCK, line: 0 }],
        from: '',
        mark: LOCK_MARK,
        withheld: { package: name, from, to: `version ${to}`, pins },
      };
    const major = MAJORS.has(name);
    return { ...common, name, pins, from, to: `chart ${name} ${to}${major ? ' (a major)' : ''}` };
  }

  /** The pins the scan's day says wait. */
  get #waiting(): Set<string> {
    return new Set(this.#day.waiting.map((each) => each.withheld?.package ?? each.name));
  }

  /** Whether the day's move of a pin waits on its file's branch for majors. */
  #onMajors(name: string): boolean {
    return this.#day.moves.some((each) => each.name === name && each.major && !each.findings.length);
  }

  /** Whether a head is a major to the gate: it crosses one, and clears no Critical. */
  #isMajor(head: string): boolean {
    return !this.#critical && this.moved(head).some(({ name }) => MAJORS.has(name));
  }

  /** What the scan's day moves each pin to. */
  get #targets(): Map<string, string> {
    const names = this.#day.moves.map((each) => each.withheld?.package ?? each.name);
    return new Map(names.map((name) => [name, `${this.#latest.get(name)}.0.0`]));
  }

  async start(): Promise<void> {
    // A lockfile's head is known again by its own files and its description, unless the words were changed over it.
    if (this.#pulls)
      for (const pull of this.open) if (this.#fileOf(pull) !== LOCK) this.#forgotten.add(this.headOf(pull));
    this.#pulls = new PullStates({ sources: () => [] });
    this.#worker = await worker(this.repo, '*', () => this.#day, this.#closing, {
      realEnqueue: true,
      pulls: this.#pulls,
      level: () => ({ autonomy: this.#autonomy, stopped: this.#stopped }),
      rule: (number) => {
        if (this.#asked.has(number)) return 'held';
        const pull = this.repo.pulls.find((each) => each.number === number);
        return pull && this.#isMajor(this.headOf(pull)) ? 'major' : 'move';
      },
      reviews: (number) => (this.#asked.has(number) ? [{ user: { id: MARTIN }, state: 'CHANGES_REQUESTED' }] : []),
      absent: (head) => (this.#silent.has(head) ? REQUIRED : []),
      pending: (head) => (this.#unread.has(head) ? 'unread' : undefined),
      conclusion: (head) => {
        const branch = [...this.repo.refs].find(([, sha]) => sha === head)?.[0] ?? '';
        return this.#failing.has(head) || this.#failing.has(branch) ? 'failure' : 'success';
      },
    });
  }

  end(): void {
    for (const close of this.#closing.splice(0)) close();
  }

  /** Why a pull request is not queued, as the worker tells the console. */
  hold(pull: FakePull) {
    return this.#pulls.read(FACTORY).pulls.find(({ number }) => number === pull.number)?.hold;
  }

  #breaks(rule: string, why: string): void {
    this.broken.push(`${rule}: ${why}`);
  }

  async #pass(after?: number, lost = false): Promise<void> {
    const w = this.#worker;
    Object.assign(w.failing, { after, lost, failed: undefined });
    const before = w.taken.length;
    const waits = [...this.#waiting].filter(
      (name) => !this.open.some((pull) => this.moved(this.headOf(pull)).some((each) => each.name === name)),
    );
    if (waits.length) this.waited++;
    let clean = true;
    for (const half of [w.watchOnly, w.queueOnly]) {
      const words = new Map(this.open.map((pull) => [this.headOf(pull), pull.body]));
      await half().catch((error: unknown) => {
        if (!w.failing.failed) throw error;
      });
      clean &&= !w.failing.failed;
      for (const pull of clean ? [] : this.open) {
        const head = this.headOf(pull);
        const old = this.moved(head).some(({ name, to }) => name === 'lock' && to !== this.#targets.get(name));
        if (old && words.has(head) && words.get(head) !== pull.body) this.#reworded.add(head);
        if (
          (words.get(this.headOf(pull)) ?? pull.body) !== pull.body ||
          w.failing.failed?.startsWith(`PATCH /repos/${FACTORY}/pulls/${pull.number} `)
        )
          this.#forgotten.add(this.headOf(pull));
      }
      if (half !== w.watchOnly || !clean) continue;
      for (const pull of this.open) if (!this.#unknowable(pull)) this.#forgotten.delete(this.headOf(pull));
      this.#read = this.#targets;
      if (!this.#unmade) this.#made.add(this.#read.get('lock'));
    }
    w.failing.after = undefined;
    for (const { id, head } of w.taken.slice(before)) this.#queued(Number(id.replace('PR_', '')), head);
    for (const pull of clean ? this.open : []) {
      // A head the gate or a check has not answered at within two hours is written again, or told of.
      const head = this.headOf(pull);
      const age = this.repo.now - Date.parse(this.repo.dates.get(head) ?? '');
      const waits = this.#silent.has(head) || this.#unread.has(head);
      if (
        waits &&
        age > 2 * 60 * 60_000 &&
        ['verdict', 'checks'].includes(this.hold(pull) ?? '') &&
        !this.repo.conflicts(pull.number)
      )
        this.#breaks('answers', `#${pull.number} still waits for an answer, ${age / 60_000} minutes on`);
    }
    for (const pull of this.repo.pulls) if (!this.#opened.has(pull.number)) this.#new(pull);
    this.standing = this.open.filter((pull) => this.#left(pull)).map(({ number }) => number);
    for (const pull of this.open) {
      // Left as it is: a target he put back is made again from a pin older than any it was put back to, as the mark of
      // a move (`madeMark`, pin-words.ts) names what it is from too.
      const again = this.moved(this.headOf(pull)).filter(({ name, from, to }) =>
        this.#reverted.get(`${name} ${to}`)?.some((back) => back <= major(from)),
      );
      if (again.length) this.#breaks('reverted', `#${pull.number} makes ${again.map(told)} again`);
      if (clean && this.#autonomy === 'guarded' && this.hold(pull) === 'level') this.majors++;
      if (clean && this.repo.queued(pull.number)) this.#still(pull);
      else if (clean && !this.hold(pull))
        this.#breaks(
          'says',
          `#${pull.number}, ${this.moved(this.headOf(pull)).map(told)}, is not queued and nothing says why`,
        );
      else if (clean && this.hold(pull) === 'unrecognised' && !this.standing.includes(pull.number))
        this.#breaks('knows', `#${pull.number} is at a head the worker wrote, and it does not know it`);
    }
  }

  /** Whether the pin step made nothing of the package's move this day. */
  get #unmade(): boolean {
    return !this.#day.made?.groups.length;
  }

  /** Whether a pass could write the day's moves at a file: main has it as the scan read it, and the step made its own. */
  #writable(file: string): boolean {
    const scanned = this.repo.file(this.#day.run.headSha, file) === this.repo.file('main', file);
    return scanned && !(file === LOCK && this.#unmade);
  }

  /**
   * Whether no pass this day can tell that a pull request's head is the watch's own, nor write another: it stands
   * without a later target or move the scan lists at its file, or moves a pin from another version than the scan does,
   * as one main was put back from, or the pin step has not made the lockfile's text it holds.
   */
  #unknowable(pull: FakePull): boolean {
    const file = this.#fileOf(pull) ?? '';
    if (this.#writable(file)) return false;
    const text = this.repo.file(this.headOf(pull), file);
    if (file === LOCK) return this.#day.made?.groups[0]?.changed[0]?.text !== text;
    const moved = this.moved(this.headOf(pull));
    const major = moved.some(({ name }) => this.#onMajors(name));
    const scanned = this.repo.file(this.#day.run.headSha, file);
    return [...this.#targets].some(
      ([name, to]) =>
        this.#file(name) === file &&
        this.#onMajors(name) === major &&
        (versionIn(text, name) !== to ||
          moved.some((each) => each.name === name && each.from !== versionIn(scanned, name))),
    );
  }

  /**
   * Left as it is: a request failed as the worker gave a pull request the words of a later target, so its head is no
   * longer what they say, and no pass this day can write the head they do; or the worker started again on a day whose
   * moves no longer give the head. It says it does not know the head (`unrecognised`), which a later scan ends: queued
   * under words it is not, it would merge what they do not name.
   */
  #left(pull: FakePull): boolean {
    return this.hold(pull) === 'unrecognised' && this.#forgotten.has(this.headOf(pull)) && this.#unknowable(pull);
  }

  /**
   * Whether an event is the merge queue's, for a pull request that stands by what is left as it is and is in the queue
   * here or in another world, not in both: this worker did not queue it, or did not write a head that failed again.
   */
  misses(event: string, other: World): boolean {
    const [verb = '', what = ''] = event.split(' ');
    const pull = ['merges', 'removes', 'dequeues'].includes(verb) ? this.#at(what) : undefined;
    if (!pull || !this.standing.includes(pull.number)) return false;
    const there = other.#at(what);
    return Boolean(this.repo.queued(pull.number)) !== Boolean(there && other.repo.queued(there.number));
  }

  /** Holds a pull request that stays queued to the day a whole pass has read, where that pass could write its moves. */
  #still(pull: FakePull): void {
    if (!this.#writable(this.#fileOf(pull) ?? '')) return;
    for (const each of this.moved(this.headOf(pull)))
      if (this.#targets.get(each.name) !== each.to)
        this.#breaks(
          'old',
          `#${pull.number} is still queued at ${told(each)}, and the day moves it to ${this.#targets.get(each.name)}`,
        );
  }

  /** Holds a pull request the worker opened to Martin's closes, and to what the scan says waits. */
  #new(pull: FakePull): void {
    this.#opened.add(pull.number);
    const moves = this.moved(this.headOf(pull));
    const early = moves.filter(({ name }) => this.#waiting.has(name));
    if (early.length) this.#breaks('waits', `#${pull.number} opens ${early.map(told)}, which the scan says waits`);
    else if (moves.some(({ name }) => this.#due.has(name))) this.listed++;
    const moved = moves.map(told).join();
    if (this.#closed.has(moved)) this.#breaks('closed', `#${pull.number} opens ${moved} again`);
  }

  /** Holds a head the worker queued to the rules of the queue. */
  #queued(number: number, head: string): void {
    const moved = this.moved(head);
    const holding = moved.filter(({ name }) => this.#holding.has(name));
    if (holding.length) this.#breaks('held', `#${number} was queued at ${holding.map(told)}`);
    if (this.#reworded.has(head)) this.#breaks('old', `#${number} was queued at a head its description does not name`);
    if (this.#asked.has(number)) this.#breaks('asked', `#${number} was queued`);
    if (this.#stopped) this.#breaks('stopped', `#${number} was queued`);
    if (this.#autonomy === 'guarded' && this.#isMajor(head))
      this.#breaks('level', `#${number} was queued at Guarded, and ${moved.map(told)} is a major`);
    if (this.#dequeued.has(head)) this.#breaks('dequeued', `#${number} was queued again at the head he took out`);
    // Of a pass that failed, the worker may have read the day or not.
    const days = [this.#targets, this.#read ?? this.#targets];
    for (const each of moved) {
      // Left as it is: an old head is queued where the scan's pin step has made nothing of the later target, and the
      // branch is kept for the scan that does. The gate takes the scan's day for 36 hours, so it may pass it.
      if (each.name === 'lock' && this.#unmade && !this.#made.has(this.#targets.get('lock'))) continue;
      if (!days.some((targets) => targets.get(each.name) === each.to))
        this.#breaks(
          'old',
          `#${number} was queued at ${told(each)}, and the day moves it to ${days[1]?.get(each.name)}`,
        );
    }
  }

  /**
   * Plays one event: one with nothing to act on does nothing. `x` is a place, but in `scan x` a pin.
   *
   * - `pass` is an hour's pass of the watch and the queue. In `pass, request 7 fails`, the request after seven others
   *   answers 502; where it `is lost`, GitHub did what it asked all the same.
   * - `scan` reads main a day later, and `week` a week later. `scan x` finds a newer release of `x`, `scan unmade` has
   *   nothing made by the pin step, and `scan critical` finds a Critical that a major clears.
   * - `young x` is a scan that first sees a fix of each pin of `x`, and lists no move to it until it has waited its
   *   days.
   * - `top x` and `end x` change the first or the last line of `x`'s file on main, `copy x` the package's other copy in
   *   the lockfile, and `guarded` and `lights-out` the level, which is Lights-out to begin with.
   */
  async play(event: string): Promise<void> {
    const { repo } = this;
    const [verb = '', what = ''] = event.split(' ');
    const pull = what in PLACES ? this.#at(what) : undefined;
    const failure = /^pass, request (\d+) (fails|is lost)$/.exec(event);
    if (failure) return this.#pass(Number(failure[1]), failure[2] === 'is lost');
    switch (verb) {
      case 'scan':
        repo.tick(DAY);
        if (this.#latest.has(what)) this.#latest.set(what, (this.#latest.get(what) as number) + 1);
        // The newer release is one that has waited.
        this.#due.delete(what);
        if (what === 'critical') this.#critical = true;
        return this.#scan(what !== 'unmade');
      case 'young':
        repo.tick(DAY);
        for (const name of PLACES[what as Place].pins) {
          this.#latest.set(name, (this.#latest.get(name) as number) + 1);
          this.#due.set(name, repo.now + WAIT);
        }
        return this.#scan();
      case 'week':
        repo.tick(7 * DAY);
        return this.#scan();
      case 'pass':
        return this.#pass();
      case 'restart':
        return this.start();
      case 'top':
      case 'end': {
        const { file } = PLACES[what as Place];
        const text = repo.file('main', file) as string;
        repo.push({ [file]: verb === 'top' ? `# more\n${text}` : `${text}# more\n` });
        return;
      }
      case 'copy': {
        const { file } = PLACES[what as Place];
        const text = repo.file('main', file) as string;
        const other = (_: string, minor: string) => `lock@0.${Number(minor) + 1}.0`;
        if (file === LOCK) repo.push({ [file]: text.replace(/lock@0\.(\d+)\.0/, other) });
        return;
      }
      case 'stops':
      case 'starts':
        this.#stopped = verb === 'stops';
        return;
      case 'guarded':
      case 'lights-out':
        this.#autonomy = verb;
        return;
      case 'reverts':
        return this.#revert(PLACES[what as Place].file);
    }
    if (!pull) return;
    // What comes to `x`'s pull request. `fails` fails a required check at its head, and `broken` at every head of it
    // from now on. `silent`: GitHub starts nothing at that head. `unread`: the gate cannot read what it judges that
    // head by. `merges` and `removes` are the merge queue's, the second for a check that failed there. The rest are
    // Martin's: `holds` takes the pull request's label off, and it out of the queue.
    const { number } = pull;
    const head = this.headOf(pull);
    if (verb === 'fails') this.#failing.add(head);
    if (verb === 'silent' && !repo.queued(number)) this.#silent.add(head);
    if (verb === 'unread' && !repo.queued(number)) this.#unread.add(head);
    if (verb === 'broken') this.#failing.add(pull.head);
    if (verb === 'asks') this.#asked.add(number);
    if (verb === 'closes') {
      this.#closed.add(this.moved(head).map(told).join());
      repo.close(number);
    }
    if (verb === 'holds') {
      for (const { name } of this.moved(head)) this.#holding.add(name);
      repo.label(number, 'unlabeled', 'pin', MARTIN);
    }
    if (!repo.queued(number)) return;
    if (verb === 'merges') {
      for (const { name } of this.moved(head)) this.#holding.delete(name);
      repo.merge(number);
    }
    if (verb === 'removes') {
      this.#removed.set(head, (this.#removed.get(head) ?? 0) + 1);
      repo.dequeue(number, 'FAILED_CHECKS');
    }
    if (verb === 'dequeues' || verb === 'holds') {
      this.#dequeued.add(head);
      repo.dequeue(number, 'MANUAL');
    }
  }

  /** Martin puts back what the last merge at a file moved. */
  #revert(file: string): void {
    const { repo } = this;
    const last = repo.pulls.findLast((pull) => {
      const moved = pull.merge_commit_sha ? this.moved(pull.merge_commit_sha) : [];
      return (
        moved.length > 0 &&
        moved.every(({ name, to }) => this.#file(name) === file && versionIn(repo.file('main', file), name) === to)
      );
    });
    if (!last) return;
    let text = repo.file('main', file) as string;
    for (const { name, from, to } of this.moved(last.merge_commit_sha as string)) {
      text = withVersion(text, name, from);
      this.#reverted.set(`${name} ${to}`, [...(this.#reverted.get(`${name} ${to}`) ?? []), major(from)]);
    }
    repo.push({ [file]: text });
  }

  /** Why a pull request is not queued, as `hold` says it, but for the words a restart may change. */
  #held(pull: FakePull) {
    const hold = this.hold(pull);
    const head = this.headOf(pull);
    const spent = (this.#removed.get(head) ?? 0) >= TRIES ? 'queue-spent' : undefined;
    const done = this.#dequeued.has(head) ? 'dequeued' : spent;
    // Left as it is: a worker done with a head, as Martin took it out of the queue or the queue did as often as it may,
    // reads it no more, and says what held it then. One started since says what holds it now. Both hold it.
    const since = [
      this.#asked.has(pull.number) && 'changes-requested',
      (this.#unread.has(head) || this.#silent.has(head)) && 'verdict',
      this.#isMajor(head) && 'level',
      // Read before how often the queue took it out, and after whether Martin did.
      spent && this.repo.conflicts(pull.number) && 'conflict',
    ];
    return done && hold && since.includes(hold) ? done : hold;
  }

  /**
   * Where it ends, but for commits' names: main, each open pull request as it stands, and each issue. Of those `left`,
   * not whether they are queued, nor why not; of those that ever were (`once`), not the comments, as one that was due
   * then is never made where a scan replaces the head first.
   */
  ends(left: readonly number[], once: ReadonlySet<number>) {
    const { repo } = this;
    return {
      main: this.#names.map((name) => versionIn(repo.file('main', this.#file(name)), name)),
      open: this.open.map((pull) => ({
        ...pull,
        comments: once.has(pull.number) ? undefined : pull.comments?.length,
        moves: this.moved(this.headOf(pull)).map(told),
        file: repo.file(pull.head, this.#fileOf(pull) ?? ''),
        ...(left.includes(pull.number) ? {} : { queued: Boolean(repo.queued(pull.number)), hold: this.#held(pull) }),
      })),
      settled: repo.pulls
        .filter((pull) => pull.state === 'closed')
        .map(({ number, merged_at }) => ({ number, merged: Boolean(merged_at) })),
      issues: repo.issues,
    };
  }
}

interface History {
  places: Place[];
  events: string[];
}

/** Plays a history whole. */
async function play({ places, events }: History): Promise<World> {
  const world = new World(places);
  try {
    await world.start();
    for (const event of events) {
      const before = world.broken.length;
      await world.play(event);
      for (let i = before; i < world.broken.length; i++) world.broken[i] += ` (at "${event}")`;
    }
    return world;
  } finally {
    world.end();
    // Node frees what a history held only between turns of its loop, and nothing else here takes one.
    await setImmediate();
  }
}

const RESTARTS = fc.constant('restart');
const FAILURES = fc
  .tuple(fc.nat(70), fc.boolean())
  .map(([after, lost]) => `pass, request ${after} ${lost ? 'is lost' : 'fails'}`);

/** The places a history is over. */
const EACH: Place[] = ['alpha', 'beta', 'delta', 'epsilon', 'lock'];

/**
 * Histories over one place or two, of ten events, with more besides, and a pass after most of them, as there is hourly,
 * half of them at Guarded from the start. The first event is none, which a history shrinks to.
 */
const histories = (more: fc.Arbitrary<string>[] = [], names = EACH): fc.Arbitrary<History> => {
  const at = (...verbs: string[]) => fc.tuple(fc.constantFrom(...verbs), fc.nat(1)).map((each) => each.join(' '));
  const event = fc.oneof(
    { withCrossShrink: true },
    { weight: 1, arbitrary: fc.constant('') },
    { weight: 2, arbitrary: fc.constant('pass') },
    { weight: 6, arbitrary: at('scan') },
    { weight: 6, arbitrary: fc.constantFrom('scan', 'scan gamma', 'scan unmade', 'scan critical') },
    { weight: 2, arbitrary: fc.constantFrom('starts', 'stops') },
    { weight: 2, arbitrary: fc.constantFrom('guarded', 'lights-out') },
    { weight: 6, arbitrary: at('merges') },
    { weight: 6, arbitrary: at('top', 'end', 'copy') },
    { weight: 6, arbitrary: at('fails', 'broken', 'removes', 'silent', 'unread') },
    { weight: 10, arbitrary: at('asks', 'dequeues', 'closes', 'reverts') },
    ...more.map((arbitrary) => ({ weight: 5, arbitrary })),
  );
  const step = fc.tuple(event, fc.nat(4)).map(([each, pass]) => (pass > 1 ? [each, 'pass'] : [each]));
  return fc
    .record({
      places: fc.uniqueArray(fc.constantFrom(...names), { minLength: 1, maxLength: 2 }),
      level: fc.constantFrom('', 'guarded'),
      events: fc.array(step, { minLength: 10, maxLength: 10 }),
    })
    .map(({ places, level, events }) => ({
      places,
      events: [level, ...events.flat()]
        .filter(Boolean)
        .map((each) =>
          each.replace(/^(\w+) ([01])$/, (_, verb, slot) => `${verb} ${places[Number(slot) % places.length]}`),
        ),
    }));
};

/**
 * What breaks where a history with restarts ends unlike the same one with none, after four more passes: enough for a
 * head's three runs. The two play side by side. What the merge queue does to a pull request that only one of them has
 * there, by what is left as it is, happens in neither, so the rest of the history is still compared.
 */
async function unlike({ places, events }: History): Promise<Found> {
  const [restarted, never] = [new World(places), new World(places)];
  const both = [restarted, never];
  const once = new Set<number>();
  try {
    await Promise.all(both.map((world) => world.start()));
    for (const event of [...events, 'pass', 'pass', 'pass', 'pass']) {
      if (event === 'restart') await restarted.start();
      else if (!restarted.misses(event, never)) await Promise.all(both.map((world) => world.play(event)));
      for (const number of restarted.standing) once.add(number);
    }
    const [ends, expected] = both.map((world) => world.ends(restarted.standing, once));
    const broken = isDeepStrictEqual(ends, expected)
      ? []
      : [`restart: ends as ${JSON.stringify(ends)}\n  and with none as ${JSON.stringify(expected)}`];
    return { broken, majors: never.majors };
  } finally {
    for (const world of both) world.end();
    await setImmediate();
  }
}

/** What is kept of a history once it has played. */
type Found = Pick<World, 'broken' | 'majors'>;
/** Each history is played once, whichever rule asks. */
const played = new Map<string, Promise<Found>>();
function found(history: History, how: (history: History) => Promise<Found>): Promise<Found> {
  const key = JSON.stringify([how === unlike, history]);
  const all =
    played.get(key) ??
    how(history)
      .then(({ broken, majors }) => ({ broken, majors }))
      .catch((error: unknown) => ({ broken: [`throws: ${error}`], majors: 0 }));
  // More than the fixed seed's are not kept: there is no end to them.
  if (!HISTORIES) played.set(key, all);
  return all;
}
const breaks = async (history: History, rule: string): Promise<string[]> =>
  (await found(history, rule === 'restart' ? unlike : play)).broken.filter((each) => each.startsWith(`${rule}: `));

/** Holds a rule over so many histories of a kind. */
const holds = (rule: string, kind: fc.Arbitrary<History>, runs: number) =>
  fc.assert(
    fc.asyncProperty(kind, async (history) => {
      expect(await breaks(history, rule)).toEqual([]);
    }),
    HISTORIES ? { numRuns: HISTORIES } : { numRuns: runs, seed: 7 },
  );

const ANY = histories([RESTARTS, FAILURES]);
const YOUNG = histories([RESTARTS, FAILURES, fc.constant('week'), fc.nat(1).map((slot) => `young ${slot}`)]);
const HOLDS = histories(
  [RESTARTS, FAILURES, ...['holds epsilon', 'merges epsilon', 'scan zeta', 'scan critical'].map(fc.constant)],
  ['epsilon'],
);

describe('the pin watch and its queue, over any history', () => {
  it.each([
    ['throws', 'a pass with no request failing throws nothing'],
    ['asked', 'a pull request Martin asked for changes on is never queued'],
    ['stopped', 'nothing is queued while the line is stopped'],
    ['level', 'no major that clears no Critical is queued at Guarded'],
    ['dequeued', 'a head Martin took out of the queue is not queued again'],
    ['closed', 'a pull request Martin closed is not opened again for the same moves'],
    ['reverted', 'a move Martin put back on main is not made again until its target changes'],
    ['answers', 'a head nothing answers at is written again, or said to be out of runs, within two hours'],
    ['old', 'a head is not queued, nor left queued, once a pass has read a later target for its pin'],
  ])('%s: %s', (rule) => holds(rule, ANY, 1000), TIMEOUT);

  it.skipIf(HISTORIES)(
    'level: the fixed seed reaches majors that wait at Guarded',
    async () => {
      const runs = 300;
      let reached = 0;
      for (const history of await fc.sample(ANY, { numRuns: runs, seed: 7 }))
        if ((await found(history, play)).majors) reached++;
      expect(reached).toBeGreaterThan(runs / 10);
    },
    TIMEOUT,
  );

  it(
    'held: a move Martin holds by its label is not queued until a pull request that makes it merges',
    () => holds('held', HOLDS, 100),
    TIMEOUT,
  );

  it(
    'waits: a move the scan says waits, and does not list, opens no pull request',
    async () => {
      // Shown by histories that reach it: a pass with nothing open for a pin that waits, and one after its days.
      let [waited, listed] = [0, 0];
      const plays = fc.asyncProperty(YOUNG, async (history) => {
        const world = await play(history);
        expect(world.broken.filter((each) => each.startsWith('waits: '))).toEqual([]);
        if (world.waited) waited++;
        if (world.listed) listed++;
      });
      const runs = 300;
      await fc.assert(plays, HISTORIES ? { numRuns: HISTORIES } : { numRuns: runs, seed: 7 });
      // Of the fixed seed's histories alone: a few of another seed's may reach neither.
      if (HISTORIES) return;
      expect(waited).toBeGreaterThan(runs / 10);
      expect(listed).toBeGreaterThan(runs / 50);
    },
    TIMEOUT,
  );

  it.each([
    ['says', 'every open pull request is queued or says why not'],
    ['knows', 'the worker knows each head it wrote, whatever failed or restarted, but for what is left as it is'],
  ])('%s: %s', (rule) => holds(rule, ANY, 1000), TIMEOUT);

  it('says: the same, with no restart and no request failing', () => holds('says', histories(), 300), TIMEOUT);

  it(
    'restart: a worker restarted ends where one never restarted does, but for what is left as it is',
    () => holds('restart', histories([RESTARTS]), 400),
    TIMEOUT,
  );
});

/** The faults the rules found, each by its shortest histories. `any` is each request of the pass in turn. */
describe('faults the rules found', () => {
  const mended: [string, string, Place, string][] = [
    [
      'a close holds once a line above the pin moves it',
      'closed',
      'alpha',
      'pass; closes alpha; top alpha; scan; pass',
    ],
    ['a close holds once the lockfile changes elsewhere', 'closed', 'lock', 'pass; closes lock; end lock; scan; pass'],
    [
      'a close holds once another copy of the package changes',
      'closed',
      'lock',
      'pass; closes lock; copy lock; scan; pass',
    ],
    [
      'a revert holds once another copy of the package changes',
      'reverted',
      'lock',
      'pass; merges lock; reverts lock; copy lock; scan; pass',
    ],
    [
      'a close holds once a Critical moves a major to the other branch',
      'closed',
      'delta',
      'pass; closes delta; scan critical; pass',
    ],
    [
      'a restarted worker knows its head where main moved the pin’s line on either side of a scan',
      'restart',
      'alpha',
      'pass; top alpha; scan; top alpha; restart',
    ],
    [
      'a hold by the label lasts while another move of its file merges',
      'held',
      'epsilon',
      'pass; holds epsilon; merges epsilon; scan critical; scan zeta; pass',
    ],
    [
      'a hold by the label lasts where the pass fails before it closes the pull request he held',
      'held',
      'epsilon',
      'pass; holds epsilon; scan critical; pass, request any fails',
    ],
    ['a revert holds so too', 'reverted', 'delta', 'pass; merges delta; reverts delta; scan critical; pass'],
    ['a restarted worker knows its head while a package’s move waits', 'restart', 'lock', 'pass; top lock; restart'],
    ['a restarted worker knows its head while a chart’s move waits', 'restart', 'alpha', 'pass; top alpha; restart'],
    [
      'a restarted worker knows its lockfile’s head where the scan made nothing',
      'restart',
      'lock',
      'stops; pass; scan unmade; restart; starts; pass',
    ],
    [
      'a restarted worker knows its lockfile’s head where the file changed on either side of a scan',
      'restart',
      'lock',
      'pass; top lock; scan; top lock; removes lock; restart; pass',
    ],
    [
      'a lockfile’s head is known where a read failed as it was written again, and the scan then made nothing',
      'knows',
      'lock',
      'pass; broken lock; pass; pass, request any fails; scan unmade; pass',
    ],
    [
      'an old lockfile’s head is not queued where its description names the moves of a commit that failed',
      'old',
      'lock',
      'pass; removes lock; scan lock; pass, request any fails; scan unmade; pass',
    ],
    [
      'a pull request a lost answer left unlabelled is labelled while its move waits',
      'knows',
      'lock',
      'pass, request any is lost; end lock; pass',
    ],
    [
      'a head is not left queued where the answer to its new description was lost',
      'old',
      'alpha',
      'pass; scan alpha; pass, request any is lost; pass',
    ],
    ...(['alpha', 'lock'] as const).map((place): [string, string, Place, string] => [
      'a head written again for a failed check is known where the answer to it was lost',
      'knows',
      place,
      `pass; top ${place}; fails ${place}; pass, request any is lost; pass`,
    ]),
    ...(['fails', 'is lost'] as const).flatMap((how): [string, string, Place, string][] => [
      [
        'a head not written again for a failed check is known where main then waits for a scan',
        'knows',
        'alpha',
        `pass; scan alpha; top alpha; removes alpha; fails alpha; pass, request any ${how}; pass`,
      ],
      [
        'a head made again once its file’s major merged is known',
        'knows',
        'epsilon',
        `pass; merges epsilon; pass, request any ${how}; top epsilon; pass`,
      ],
    ]),
    ...(['fails', 'is lost'] as const).map((how): [string, string, Place, string] => [
      'a lockfile’s head is known, and labelled, where a scan then makes nothing',
      'knows',
      'lock',
      `pass, request any ${how}; scan unmade; pass`,
    ]),
    ...['18 fails; pass, request 15', '18 fails; pass, request 16', '19 fails; pass, request 15'].map(
      (two): [string, string, Place, string] => [
        'a head is known where two passes in turn failed to write over it',
        'knows',
        'alpha',
        `pass; removes alpha; end alpha; scan; pass, request ${two} fails; top alpha; pass`,
      ],
    ),
    [
      'a restarted worker knows its head where its file’s major merged between a scan and it',
      'knows',
      'epsilon',
      'pass; merges epsilon; pass; top epsilon; removes epsilon; restart; pass',
    ],
    [
      'a restarted worker knows its head beside a major that merged, where main then changed the file',
      'restart',
      'epsilon',
      'pass; scan critical; merges epsilon; pass; restart; top epsilon',
    ],
    [
      'a head Martin took out is not written again for a failed check, nor queued',
      'restart',
      'alpha',
      'pass; dequeues alpha; pass; fails alpha; restart',
    ],
    ...['pass; guarded', 'guarded; pass; lights-out'].map((then): [string, string, Place, string] => [
      'a major Martin took out is held by a restarted worker too, whatever the level was or is',
      'restart',
      'delta',
      `pass; dequeues delta; ${then}; restart`,
    ]),
    ...['asks alpha', 'top alpha'].map((then): [string, string, Place, string] => [
      'a head the queue took out as often as it may is held by a restarted worker too, whatever holds it since',
      'restart',
      'alpha',
      `pass; removes alpha; pass; removes alpha; pass; removes alpha; pass; ${then}; restart`,
    ]),
  ];
  it.each(mended)('%s (%s)', async (_, rule, place, events) => {
    const each = events.includes('any')
      ? Array.from({ length: 40 }, (_, n) => events.replace('any', `${n}`))
      : [events];
    // A head it knows, on a pull request nothing is said of, is no better known.
    const rules = rule === 'knows' ? ['knows', 'says'] : [rule];
    const broken = await Promise.all(
      each.flatMap((one) => rules.map((of) => breaks({ places: [place], events: one.split('; ') }, of))),
    );
    expect(broken.flat()).toEqual([]);
  });

  it('a head Martin took out is not written again for a check that failed before the next pass', async () => {
    const events = ['pass', 'dequeues alpha', 'fails alpha', 'pass', 'pass'];
    const world = await play({ places: ['alpha'], events });
    expect(world.open.map((pull) => [world.repo.queued(pull.number), world.hold(pull)])).toEqual([
      [undefined, 'dequeued'],
    ]);
  });

  it('left as it is: a restarted worker does not know a head made from a version main was then put back from', async () => {
    const events = 'pass; merges alpha; scan alpha; pass; reverts alpha; scan; top alpha; restart; pass'.split('; ');
    expect(await breaks({ places: ['alpha'], events }, 'restart')).toEqual([]);
    const world = await play({ places: ['alpha'], events });
    expect([world.broken, world.open.map((pull) => world.hold(pull))]).toEqual([[], ['unrecognised']]);
    const next = await play({ places: ['alpha'], events: [...events, 'scan', 'pass'] });
    expect(next.open.map((pull) => [Boolean(next.repo.queued(pull.number)), next.hold(pull)])).toEqual([
      [true, undefined],
    ]);
  });

  it('left as it is: an old head forgotten for words that failed, where main then changed its file', async () => {
    const events = 'pass; removes alpha; scan alpha; pass, request 8 fails; top alpha; pass'.split('; ');
    const world = await play({ places: ['alpha'], events });
    expect([world.broken, world.open.map((pull) => world.hold(pull))]).toEqual([[], ['unrecognised']]);
    const next = await play({ places: ['alpha'], events: [...events, 'scan', 'pass'] });
    expect(next.open.map((pull) => [Boolean(next.repo.queued(pull.number)), next.hold(pull)])).toEqual([
      [true, undefined],
    ]);
  });

  // A chart's line names no chart: main's line at a pin's number may be another chart's, at the same version.
  const shifted = ['top beta', 'top beta', 'top beta', 'top beta'];
  it('a restarted worker knows its head where main moved another chart’s line onto its pin’s', async () => {
    const events = ['pass', 'top beta', 'merges beta', ...shifted.slice(1), 'restart', 'pass'];
    expect(await breaks({ places: ['beta'], events }, 'knows')).toEqual([]);
  });
  it('a pull request stays open, with no issue, where main moved another chart’s line onto its pin’s', async () => {
    const events = ['pass', 'merges beta', 'scan gamma', 'pass', ...shifted, 'pass'];
    const { open, repo } = await play({ places: ['beta'], events });
    expect([open.length, repo.issues.length]).toEqual([1, 0]);
  });
});

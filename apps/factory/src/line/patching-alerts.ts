/**
 * The moves Martin hears of, counted from the dependency sense's days (`patching.read`), for the alerts that reach his
 * phone. What each kind means, and why nothing else is told, is in docs/COMPONENTS/ALERTING.md#moves. A kind is counted
 * once for each move, `move-waits` for each of a day's `rows` too, and `move-stopped` for each pull request, issue or
 * pin and why (`stopped`). Nothing repeats on a timer; `addDay` says when one is counted again.
 *
 * A deadline is judged at the time each day arrives, for the moves of the day before, and at the clock's time for the
 * last day's, so a line that restarts and reads the store again counts what the line before it counted.
 *
 * He hears too when the scan stops (`staleScans`) and when the sense does (`senseStaleFor`). Each is a condition, not
 * a count, given as how long it has stood, so its rule tells him once.
 */
import { asksNothing, type PayloadOf } from '@software-factory/events';
import { SCAN_CLOCK_SKEW_MS, SCAN_MAX_AGE_HOURS } from '../../../../policy/vulnerabilities.ts';
import { rowKey } from '../patching/day.ts';
import { KEEP_DAY_HOURS } from '../patching/schedule.ts';

export const PATCHING_KINDS = ['move-fix', 'move-waits', 'move-stopped', 'move-due-soon', 'move-overdue'] as const;
export type PatchingKind = (typeof PATCHING_KINDS)[number];

/** The one role whose days are read (0050_patching.sql). */
export const PATCHING_ROLE = 'factory_patching';

type Day = PayloadOf<'patching.read'>;
type Move = Day['repositories'][number]['moves'][number];
type Pull = Day['repositories'][number]['pulls'][number];
type Waiting = Day['repositories'][number]['waiting'][number];

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * The lanes only Martin moves: his cluster's own command, what no pull request of the App's can write, and a line no
 * longer built, which nobody's pull request can move.
 */
const HIS: readonly Move['lane'][] = ['cluster', 'issue', 'none'];

/**
 * Why an open pull request stopped: its checks spent, or the queue's tries spent. Not a conflict with `main`: the pin
 * watch commits the move again on `main`'s head within the hour.
 */
const STOPPED_HOLDS: readonly NonNullable<Pull['hold']>[] = ['checks-spent', 'queue-spent'];

/** Why the App opened an issue for a move it tried: refused, a branch held, GitHub refusing, or history unread. */
const STOPPED_ISSUES: readonly NonNullable<Pull['issue']>[] = [
  'refused',
  'branch-held',
  'open-refused',
  'history-unread',
];

/**
 * Why a pull request or issue that carries a move was tried and stopped, as a key that is the same on every day it
 * stands: its repository, its number and why; nothing for one that waits for anything else, or has settled.
 */
function stopped(repository: string, pull: Pull): string | null {
  if (pull.state !== 'open') return null;
  const which = `${repository} #${pull.number ?? pull.moves.map((move) => move.name).join(' ')}`;
  if (pull.kind === 'issue') {
    // A refusal that asks nothing of him (`ASKS_NOTHING`) is no stop: a later day's scan makes the move, and its
    // deadline, if it has one, is what he hears of.
    if (pull.issue === 'refused' && asksNothing(pull.refusal)) return null;
    return pull.issue && STOPPED_ISSUES.includes(pull.issue)
      ? `${which} ${pull.issue}${pull.refusal ? ` ${pull.refusal}` : ''}`
      : null;
  }
  return pull.hold && STOPPED_HOLDS.includes(pull.hold) ? `${which} ${pull.hold}` : null;
}

/** A pin a finding with a deadline asks to move that no release is better than; never a routine update's. */
const noBetter = (repository: string, wait: Waiting) =>
  wait.why === 'no-better' && wait.deadline !== undefined ? `${repository} ${wait.name} no-better` : null;

/**
 * How long without a day before Martin hears that the sense has stopped: it reads each hour, and appends a day at least
 * every 12 hours (`KEEP_DAY_HOURS`), so two of those missed, and two hours' reads more.
 */
export const SENSE_MAX_AGE_HOURS = 2 * KEEP_DAY_HOURS + 2;

/**
 * Whether a day's move is a routine update, as moves.ts's `isRoutine` says of the scan's own: it clears nothing, has no
 * deadline (a move within its major that leaves findings for the major has theirs), and has a lane. A move with no lane
 * (`none`) is a line no longer built, which a finding found.
 */
const routine = (move: Move) =>
  Object.values(move.clears).every((count) => count === 0) && move.deadline === undefined && move.lane !== 'none';

/**
 * The counts so far, what each has counted, and the deadlines of the last day's moves, by move; for each repository
 * the days have named, when its newest scan judged its moves, or, while none has, when the first day arrived that said
 * so; and when the last day arrived, or null before the first.
 */
export interface PatchingTally {
  kinds: Record<PatchingKind, number>;
  counted: Record<PatchingKind, Set<string>>;
  deadlines: Map<string, number>;
  scans: Map<string, { judged: boolean; at: number }>;
  lastDay: number | null;
}

export const emptyPatchingTally = (): PatchingTally => ({
  kinds: Object.fromEntries(PATCHING_KINDS.map((kind) => [kind, 0])) as Record<PatchingKind, number>,
  counted: Object.fromEntries(PATCHING_KINDS.map((kind) => [kind, new Set<string>()])) as Record<
    PatchingKind,
    Set<string>
  >,
  deadlines: new Map(),
  scans: new Map(),
  lastDay: null,
});

/** Counts a kind for a key, once until the key ends (`ended`). */
function once(tally: PatchingTally, kind: PatchingKind, key: string) {
  if (tally.counted[kind].has(key)) return;
  tally.counted[kind].add(key);
  tally.kinds[kind] += 1;
}

/**
 * A move's key across days: its repository and what moves; for a lockfile's, its file and package (the store's day has
 * it), or its place among the repository's lockfile moves where the day gives none.
 */
const moveKey = (repository: string, move: Move, lockfiles: number) =>
  `${repository} ${
    move.lockfile ? `${move.pins[0]?.file ?? ''} ${move.package?.name ?? `lockfile ${lockfiles}`}` : move.name
  }`;

/** The kinds counted for a move, by its key (`moveKey`). */
const MOVE_KINDS = ['move-fix', 'move-waits', 'move-due-soon', 'move-overdue'] as const;

/**
 * Ends each key of a kind that a day no longer lists (`gone`), so what it names is counted again if it comes back, as
 * a pin's next fix does. The counts stand.
 */
function ended(tally: PatchingTally, kinds: readonly PatchingKind[], gone: (key: string) => boolean) {
  for (const kind of kinds) {
    for (const key of tally.counted[kind]) if (gone(key)) tally.counted[kind].delete(key);
  }
}

/**
 * When a repository's scan judged its day's moves, as the staleness clock and the keys' ends read it: null when its
 * run judged none, or says it did more than `SCAN_CLOCK_SKEW_MS` after the day arrived.
 */
function judgedAt(repository: Day['repositories'][number], at: number): number | null {
  const judged = repository.judged === null ? null : Date.parse(repository.judged);
  return judged !== null && judged - at <= SCAN_CLOCK_SKEW_MS ? judged : null;
}

/** Each deadline of the last day's moves judged at t: within a day, or past. */
export function judgeDeadlines(tally: PatchingTally, t: number): void {
  for (const [key, deadline] of tally.deadlines) {
    if (deadline <= t) {
      // Past it is past the day before it too: counted now if it was not, as a line running then would have.
      once(tally, 'move-due-soon', key);
      once(tally, 'move-overdue', key);
    } else if (deadline - t <= DAY) once(tally, 'move-due-soon', key);
  }
}

/**
 * Adds the sense's day, which arrived at `at`: the day before's deadlines judged then, and this day's moves. A
 * repository whose run judged no moves (it failed early, or named a time still to come) keeps the deadlines it had and
 * counts none: its moves did not go. Nor does a key end but on a day that can say what it names has gone: a
 * repository's on one its scan judged (`judgedAt`), a
 * `not-running` row's on one that compared the cluster. A row of something running never ends: its digest is in its
 * key, and a Job's pod comes and goes. Nor does a pin's `no-better`: a scan whose registry did not answer judges, and
 * lists no wait for the pin, and the day does not say which pins it could not read.
 */
export function addDay(tally: PatchingTally, day: Day, at: number): void {
  judgeDeadlines(tally, at);
  tally.lastDay = Math.max(tally.lastDay ?? at, at);
  const deadlines = new Map<string, number>();
  for (const repository of day.repositories) {
    // What was tried and stopped, whether or not the scan judged its moves today: its pull requests stand apart. A day
    // stored before the sense read them has neither its pull requests nor its waits.
    const { pulls = [], waiting = [] }: Partial<Pick<typeof repository, 'pulls' | 'waiting'>> = repository;
    // A routine update tried and stopped sends nothing, as a routine wait does: nothing is due. A pull request carries
    // a routine move alone when every move of the day it names is one; one it names that the day no longer lists, or a
    // lockfile's the day names by its file, counts as not routine, so a stop is said rather than missed.
    const routineNames = new Set(repository.moves.filter(routine).map((move) => move.name));
    const notRoutine = new Set(repository.moves.filter((move) => !routine(move)).map((move) => move.name));
    const routineAlone = (pull: Pull) =>
      pull.moves.every((move) => routineNames.has(move.name) && !notRoutine.has(move.name));
    for (const pull of pulls) {
      const key = stopped(repository.repository, pull);
      if (key && !routineAlone(pull)) once(tally, 'move-stopped', key);
    }
    for (const wait of waiting) {
      const key = noBetter(repository.repository, wait);
      if (key) once(tally, 'move-stopped', key);
    }
    const scan = tally.scans.get(repository.repository);
    const judged = judgedAt(repository, at);
    if (judged !== null) {
      if (!scan?.judged || judged > scan.at) tally.scans.set(repository.repository, { judged: true, at: judged });
    } else if (!scan) tally.scans.set(repository.repository, { judged: false, at });
    if (judged === null) {
      for (const [key, deadline] of tally.deadlines) {
        if (key.startsWith(`${repository.repository} `)) deadlines.set(key, deadline);
      }
      continue;
    }
    const listed = new Set<string>();
    let lockfiles = 0;
    for (const move of repository.moves) {
      const key = moveKey(repository.repository, move, move.lockfile ? ++lockfiles : lockfiles);
      listed.add(key);
      const first = !tally.counted['move-fix'].has(key);
      if (move.clears.critical + move.clears.high > 0) once(tally, 'move-fix', key);
      if (HIS.includes(move.lane) && !routine(move)) once(tally, 'move-waits', key);
      if (move.deadline === undefined) continue;
      const deadline = Date.parse(move.deadline);
      // A High or Critical first told within a day of the deadline, or past it, is not told as due soon too: its fix
      // says when it is due.
      if (first && tally.counted['move-fix'].has(key) && deadline - at <= DAY) {
        tally.counted['move-due-soon'].add(key);
      }
      deadlines.set(key, deadline);
    }
    ended(tally, MOVE_KINDS, (key) => key.startsWith(`${repository.repository} `) && !listed.has(key));
  }
  const rows = new Set(day.rows.map(rowKey));
  for (const key of rows) once(tally, 'move-waits', key);
  if (day.compared) ended(tally, ['move-waits'], (key) => key.startsWith('not-running ') && !rows.has(key));
  tally.deadlines = deadlines;
}

/**
 * How long, at t, something last seen at `at` has been older than `hours`, in seconds rounded up, as this line has
 * seen it: measured from that age, or from `since` (when this line began reading) if later, so a cluster that wakes
 * with an old day is measured from its waking, as the sense reads within minutes of starting; 0 while it is not that
 * old.
 */
function staleFor(at: number, hours: number, t: number, since: number): number {
  if (t - at <= hours * HOUR) return 0;
  return Math.max(0, Math.ceil((t - Math.max(at + hours * HOUR, since)) / 1000));
}

/**
 * Each repository the days have named, and how long its scan has been stale at t (`staleFor`): its newest judged its
 * moves more than `SCAN_MAX_AGE_HOURS` before, or none has in that long since the first day that named it.
 */
export function staleScans(tally: PatchingTally, t: number, since: number): { repository: string; staleFor: number }[] {
  return [...tally.scans].map(([repository, scan]) => ({
    repository,
    staleFor: staleFor(scan.at, SCAN_MAX_AGE_HOURS, t, since),
  }));
}

/**
 * How long the sense has been stale at t (`staleFor`): its last day arrived more than `SENSE_MAX_AGE_HOURS` before.
 * Null before any day, when there is nothing to measure from.
 */
export function senseStaleFor(tally: PatchingTally, t: number, since: number): number | null {
  return tally.lastDay === null ? null : staleFor(tally.lastDay, SENSE_MAX_AGE_HOURS, t, since);
}

/** A copy that a read can change and drop, so a read that fails leaves the tally as it was. */
export const copyPatchingTally = (tally: PatchingTally): PatchingTally => ({
  kinds: { ...tally.kinds },
  counted: Object.fromEntries(PATCHING_KINDS.map((kind) => [kind, new Set(tally.counted[kind])])) as Record<
    PatchingKind,
    Set<string>
  >,
  deadlines: new Map(tally.deadlines),
  scans: new Map(tally.scans),
  lastDay: tally.lastDay,
});

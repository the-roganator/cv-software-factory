/**
 * A day of the vulnerability scan as the scan seals it in its state (state.ts, ADR 0026), and as the GitHub worker,
 * the scan's `pins` job and the review gate's `move` job read it; `moves.json` is its public view, which none reads.
 * Its shape is checked by readers written out here, importing nothing but Node's own and the scan's (the scripts load
 * it with nothing installed): every object holds the keys the scan writes and no other, and what is read is made
 * again key by key, so nothing the readers did not check is passed on.
 */
import { createHmac } from 'node:crypto';
import { dayText, readTarget, targetText } from './fixes.ts';
import type { Kind } from './inventory.ts';
import {
  type Counts,
  type Judged,
  LANES,
  type Lane,
  MOVES_VERSION,
  type Move,
  type MovesFile,
  type Pin,
  type PublicMove,
  publicMove,
  publicWaiting,
  type ScannedImage,
  type Wait,
  type Waiting,
} from './moves.ts';
import { DIGEST } from './reference.ts';
import { fingerprint, SEVERITIES, type Severity } from './sarif.ts';
import type { State } from './state.ts';

/** The run a day's moves came from. */
export interface ScanRun {
  id: number;
  event: string;
  /** The run's conclusion: `success`, `failure`, `cancelled`… */
  conclusion: string | null;
  headSha: string;
  /** When it last finished, as GitHub gives it. */
  updatedAt: string;
  url: string;
}

/** One finding a move clears. */
export interface MoveFinding {
  advisory: string;
  /** Trivy's rating of the result, or Node's of its own advisory. */
  severity: Severity;
  /** Trivy's type of the result it was in (`pnpm`, `debian`…), or `node` for Node's own advisory (scan.ts). */
  type: string;
  package: string;
  installed: string;
  file: string;
  line: number;
  /** The versions the advisory says fix it, as the scan's message gives them; absent for `no fix yet`. */
  fixed?: string | undefined;
  /** What fixes it (fixes.ts's text), and the day that was first seen. */
  fix: string;
  firstSeen: string;
}

/** What `moves.json` withholds of a lockfile's move: its package, its version, its target and its pins. */
export interface Withheld {
  package: string;
  from: string;
  to: string;
  pins: Pin[];
}

/** A move as the state seals it: its public view, what that withholds, and its findings. */
export interface SealedMove extends PublicMove {
  /** A lockfile's move's package and versions; absent for any other, which its public view names whole. */
  withheld?: Withheld | undefined;
  findings: MoveFinding[];
}

/** A pin that waits as the state seals it, with the findings that wait with it: none for a routine update's. */
export interface SealedWaiting extends Waiting {
  withheld?: Withheld | undefined;
  findings: Pick<MoveFinding, 'advisory' | 'package' | 'severity'>[];
}

/** The day as the state seals it: its moves and its pins that wait, whole, and what `moves.json` says besides. */
export interface SealedDay extends Pick<MovesFile, 'judged' | 'totals' | 'scanned'> {
  moves: SealedMove[];
  waiting: SealedWaiting[];
}

export interface ReadMove extends SealedMove {
  /** Its place in the day, from 1. */
  index: number;
  /**
   * A lockfile's move's mark: a name for it that is the same on every read while its package and its files are, and
   * says nothing of the package to anyone without the state's key (`markOf`).
   */
  mark?: string | undefined;
}

/** A pin that waits as a reader acts on it: its place among those that wait, from 1, and a lockfile's mark. */
export interface ReadWaiting extends SealedWaiting, Pick<ReadMove, 'index' | 'mark'> {}

/** The day as a reader acts on it: the worker adds what the run made (github/scanning.ts's `Moves`). */
export interface Day {
  repository: string;
  run: ScanRun;
  /** The rest of the day; null only when the run failed before it kept a state, when its conclusion says why. */
  file: Omit<MovesFile, 'moves' | 'waiting'> | null;
  moves: ReadMove[];
  waiting: ReadWaiting[];
}

/** A place in the state, as a refusal names it (`day.moves.0.clears.HIGH`): the keys and indexes that lead to it. */
type Place = readonly (string | number)[];

/** A reader of one value: it gives the value as read, and calls `wrong` with each place that is not as it should be. */
export type Reader<T> = (value: unknown, at: Place, wrong: (at: Place) => void) => T;

/** A key the scan may leave out: read where it is there, and nothing where it is not. */
interface Maybe<T> {
  maybe: Reader<T>;
}
export const maybe = <T>(reader: Reader<T>): Maybe<T> => ({ maybe: reader });

/** A reader for every key of a type, and no other: the compiler holds this to the type both ways. */
type Fields<T> = {
  [K in keyof T]-?: Partial<Pick<T, K>> extends Pick<T, K> ? Maybe<Exclude<T[K], undefined>> : Reader<T[K]>;
};

export const check =
  <T>(fits: (value: unknown) => boolean): Reader<T> =>
  (value, at, wrong) => {
    if (!fits(value)) wrong(at);
    return value as T;
  };

/** Text: any, or only what a pattern matches, at most so long. */
export const text = (pattern?: RegExp, most?: number) =>
  check<string>(
    (value) =>
      typeof value === 'string' && (most === undefined || value.length <= most) && (!pattern || pattern.test(value)),
  );
/** A whole number from `least` up: never a fraction, and none past what a number holds exactly. */
export const whole = (least: number) => check<number>((value) => Number.isSafeInteger(value) && Number(value) >= least);
export const count = whole(0);
export const flag = check<boolean>((value) => typeof value === 'boolean');
/** One value, and no other. */
export const only = <const T extends string | number | boolean>(word: T) => check<T>((value) => value === word);
/** One of a list of words. */
export const oneOf = <T extends string>(words: readonly T[]) => check<T>((value) => words.includes(value as T));

/** A list, each of its entries read, of `least` entries or more. */
export const list =
  <T>(each: Reader<T>, least = 0): Reader<T[]> =>
  (value, at, wrong) => {
    if (!Array.isArray(value) || value.length < least) wrong(at);
    return Array.isArray(value) ? value.map((entry, index) => each(entry, [...at, index], wrong)) : [];
  };

/** An object of exactly a type's keys: each read by its reader, one it must write there, and no key besides. */
export const strict = <T extends object>(fields: Fields<T>): Reader<T> => {
  const readers = Object.entries(fields) as [string, Reader<unknown> | Maybe<unknown>][];
  return (value, at, wrong) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      wrong(at);
      return {} as T;
    }
    const given = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, reader] of readers) {
      const there = Object.hasOwn(given, key);
      if (typeof reader === 'function') out[key] = reader(there ? given[key] : undefined, [...at, key], wrong);
      else if (there) out[key] = reader.maybe(given[key], [...at, key], wrong);
    }
    if (Object.keys(given).some((key) => !Object.hasOwn(fields, key))) wrong(at);
    return out as T;
  };
};

/** A reader with a rule of its own on what it read, asked only of a value with nothing else wrong in it. */
export const held =
  <T>(reader: Reader<T>, rule: (read: T) => boolean): Reader<T> =>
  (value, at, wrong) => {
    let sound = true;
    const read = reader(value, at, (place) => {
      sound = false;
      wrong(place);
    });
    if (sound && !rule(read)) wrong(at);
    return read;
  };

const total = (counts: Counts) => SEVERITIES.reduce((sum, s) => sum + counts[s], 0);
const unique = (words: readonly string[]) => new Set(words).size === words.length;

/** A time, UTC to the second. */
export const DAY = held(text(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/), (day) => !Number.isNaN(Date.parse(day)));
/** Text with no control character in it: a line, never a second one. */
export const PLAIN = /^[^\p{Cc}]+$/u;
/** A path in the repository, as a pin names one: relative, and never up out of it. */
const PATH = held(text(PLAIN, 512), (path) => !path.startsWith('/') && !path.split('/').includes('..'));
/** A target as fixes.ts writes one. */
export const TARGET = held(text(), (target) => readTarget(target) !== undefined);
const COUNTS = strict<Counts>({ CRITICAL: count, HIGH: count, MEDIUM: count, LOW: count, UNKNOWN: count });
/** A pin of a move, or of one that waits: a line of a file, or 0 where the scan found none. */
const PINS = list(strict<Pin>({ file: text(), line: count }));

/** Every kind of item inventory.ts lists that is an image: the compiler holds this to its `Kind`, both ways. */
const KINDS = ['ours', 'third-party', 'chart', 'k3s', 'k3s-release', 'k3d', 'dockerfile', 'workflow'] as const;
const ALL_KINDS: Exclude<Kind, (typeof KINDS)[number] | 'lockfile'> extends never ? true : never = true;
void ALL_KINDS;

/** An image reference by the distribution grammar (`[domain/]path[:tag][@digest]`), its digest a sha256 alone. */
const LABEL = '[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?';
const DOMAIN = String.raw`(?:(?:localhost|${LABEL}(?:\.${LABEL})+)(?::\d+)?|${LABEL}:\d+)/`;
const COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const IMAGE_REFERENCE = new RegExp(
  String.raw`^(?:${DOMAIN})?${COMPONENT}(?:/${COMPONENT})*(?::[\w][\w.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$`,
);

/** One image the scan read; one pinned by its digest has it among those read, and no digest is there twice. */
const SCANNED = held(
  strict<ScannedImage>({
    kind: oneOf(KINDS),
    item: text(PLAIN, 1024),
    image: text(IMAGE_REFERENCE, 512),
    digests: held(list(text(DIGEST), 1), unique),
    pin: strict<Pin>({ file: PATH, line: whole(1) }),
  }),
  (entry) => {
    const pinned = entry.image.split('@')[1];
    return pinned === undefined || entry.digests.includes(pinned);
  },
);

const FINDING = strict<MoveFinding>({
  advisory: text(PLAIN),
  severity: oneOf(SEVERITIES),
  type: text(),
  package: text(),
  installed: text(),
  file: text(),
  line: count,
  fixed: maybe(text()),
  fix: TARGET,
  firstSeen: DAY,
});

/** A move: as many findings as it clears, and what its public view withholds where, and only where, it is a lockfile's. */
const MOVE = held(
  strict<SealedMove>({
    repository: text(),
    name: text(),
    pins: PINS,
    from: text(),
    to: text(),
    major: flag,
    clears: COUNTS,
    leaves: COUNTS,
    forMajor: maybe(COUNTS),
    deadline: maybe(DAY),
    newToday: count,
    lane: oneOf(LANES),
    lockfile: flag,
    bench: maybe(only(true)),
    withheld: maybe(strict<Withheld>({ package: text(), from: text(), to: text(), pins: PINS })),
    findings: list(FINDING),
  }),
  (move) => move.findings.length === total(move.clears) && move.lockfile === (move.withheld !== undefined),
);

/** One pin that waits, and what its fields must say together. */
const WAITING = held(
  strict<SealedWaiting>({
    name: text(),
    pins: PINS,
    from: text(),
    lockfile: flag,
    why: oneOf(['content', 'no-better'] as const),
    to: maybe(TARGET),
    until: maybe(DAY),
    clears: COUNTS,
    leaves: COUNTS,
    deadline: maybe(DAY),
    routine: maybe(only(true)),
    withheld: maybe(strict<Withheld>({ package: text(), from: text(), to: text(), pins: PINS })),
    findings: list(strict({ advisory: text(PLAIN), package: text(), severity: oneOf(SEVERITIES) })),
  }),
  (each) =>
    each.lockfile === (each.withheld !== undefined) &&
    // A wait for content names what it waits for (a lockfile's withheld) and until when; a refusal names neither.
    (each.why === 'content') === ((each.withheld ?? each).to !== undefined && each.until !== undefined) &&
    // As many findings as it counts; a routine update's asks for none, and waits for its content alone.
    each.findings.length === total(each.clears) + total(each.leaves) &&
    (each.routine ? each.why === 'content' && total(each.clears) === 0 : total(each.clears) > 0),
);

/** The day in the state: its counts are its lists'. */
export const SEALED_DAY = held(
  strict<SealedDay>({
    judged: DAY,
    totals: strict<MovesFile['totals']>({
      fixed: count,
      moves: count,
      noFix: count,
      excepted: count,
      overdue: count,
      dueWithinDay: count,
      newHighWithFix: count,
      newHighWithoutFix: count,
      open: COUNTS,
      routine: count,
      routineUnread: maybe(count),
      lanes: strict<Record<Lane, number>>({ line: count, worker: count, cluster: count, issue: count, none: count }),
    }),
    moves: list(MOVE),
    waiting: list(WAITING),
    scanned: held(list(SCANNED), (images) => unique(images.map((each) => JSON.stringify(each)))),
  }),
  (day) =>
    day.totals.moves === day.moves.length &&
    day.totals.fixed === day.moves.reduce((sum, move) => sum + total(move.clears), 0),
);

/** A lockfile's move's mark (`ReadMove.mark`): its repository, package and files, digested with the state's key. */
export function markOf(key: Buffer, repo: string, withheld: Withheld): string {
  const files = [...new Set(withheld.pins.map((pin) => pin.file))].sort();
  return createHmac('sha256', key)
    .update(JSON.stringify(['lockfile move', repo, withheld.package, files]))
    .digest('hex')
    .slice(0, 12);
}

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** What the public view of a lockfile's move or wait withholds, sealed beside it (`Withheld`, `markOf`). */
const withheldOf = ({ lockfile, name, from, to, pins }: Pick<Move, 'lockfile' | 'name' | 'from' | 'to' | 'pins'>) =>
  lockfile ? { withheld: { package: name, from, to: to ? targetText(to) : '', pins } } : {};

/**
 * The day as the scan seals it (deadlines.ts): each move and each pin that waits, whole, with the findings it is made
 * of, in one order on every run: by where they are pinned, then advisory and package.
 */
export function sealedDay(file: MovesFile, list: Move[], waits: Wait[], judged: Judged[]): SealedDay {
  const prints = judged.map((each) => fingerprint(each.finding));
  const of = (results: string[]) =>
    judged.filter((_, i) => results.includes(prints[i] as string)).map((j) => j.finding);
  const moves = list.map((move): SealedMove => {
    // The finding as the scan read it, but what only carries it (state.ts's `StateFinding`) and its own words. A move
    // clears only results with a fix (moves.ts's `moves`), so one with none is in no move.
    const findings = of(move.results).flatMap(
      ({ item, listed, label, publisher, title, description, url, score, path, move: _, fixed, fix, ...rest }) =>
        fix ? [{ ...rest, ...(fixed ? { fixed } : {}), fix: targetText(fix.target), firstSeen: dayText(fix.day) }] : [],
    );
    findings.sort(
      (a, b) =>
        order(a.file, b.file) || a.line - b.line || order(a.advisory, b.advisory) || order(a.package, b.package),
    );
    return { ...publicMove(move), ...withheldOf(move), findings };
  });
  const waiting = waits.map((wait) => ({
    ...publicWaiting(wait),
    ...withheldOf(wait),
    findings: of(wait.results).map(({ advisory, package: name, severity }) => ({ advisory, package: name, severity })),
  }));
  return { judged: file.judged, totals: file.totals, scanned: file.scanned, moves, waiting };
}

/** A state's day as its readers act on it: each move and pin that waits by its place, a lockfile's move marked. */
export function movesOf(run: ScanRun, state: State, key: Buffer): Day {
  const { repository } = state;
  const { moves, waiting, ...rest } = state.day;
  const placed = <T extends { withheld?: Withheld | undefined }>(each: T, i: number) =>
    Object.assign({ ...each, index: i + 1 }, each.withheld ? { mark: markOf(key, repository, each.withheld) } : {});
  return {
    repository,
    run,
    file: { version: MOVES_VERSION, repository, run: state.run, ...rest },
    moves: moves.map(placed),
    waiting: waiting.map(placed),
  };
}

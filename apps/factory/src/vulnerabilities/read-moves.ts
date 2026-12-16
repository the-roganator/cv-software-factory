/**
 * A day of the vulnerability scan as anyone who acts on it reads it: `moves.json`, the scan's public artifact, held to
 * the shape moves.ts writes (`readMovesFile`), and joined with the state the same run sealed (state.ts, ADR 0026) for
 * what the artifact withholds (`joined`): a lockfile move's package and versions, and each move's findings; and with
 * each move's days, the artifact's, or the table's by those findings where the scan wrote none.
 *
 * One reading for the three that act on a day's moves: the GitHub worker (github/scanning.ts, which fetches both from
 * the run), the scan's `pins` job (scripts/pins.ts) and the review gate's `move` job (scripts/moves.ts). So the worker
 * and the gate hold `moves.json` to one rule, and join it with the state by one function.
 *
 * The file's shape is checked by readers written out here, each a few lines, and the module imports nothing but
 * Node's own and the scan's: the two scripts load it with nothing installed (scripts/imports.test.ts). A file is read
 * whole or not at all: every object holds the keys moves.ts writes and no other, a key it may leave out is the only
 * kind that may be absent, and a version this does not know is refused. What is read is made again key by key, in the
 * order moves.ts writes them, so nothing the readers did not check is passed on.
 *
 * The two are the scan's by where they are, one run's, and each is held to the other: a finding in a move past the
 * list, or a count that differs from `moves.json`'s, fails the whole read, and nothing of it is returned. Only what
 * the state's shape holds is returned: an advisory's id, never its title or its text. A read that fails is a
 * `GitHubError` of kind `malformed`, which says what does not agree.
 */
import { createHmac } from 'node:crypto';
import { waitDays } from '../../../../policy/vulnerabilities.ts';
import { GitHubError } from '../github/errors.ts';
import type { Made } from '../github/made.ts';
import { type Fix, readTarget, type Target, targetText } from './fixes.ts';
import type { Kind } from './inventory.ts';
import {
  type Counts,
  furthest,
  isRoutine,
  LANES,
  type Lane,
  MOVES_VERSION,
  type MovesFile,
  type Pin,
  type PublicMove,
  type ScannedImage,
  type Waiting,
  type WaitingWhy,
} from './moves.ts';
import { DIGEST } from './reference.ts';
import { SEVERITIES, type Severity } from './sarif.ts';
import { readStateFix, type State, type StateRoutine, type StateWait } from './state.ts';

/** The file in the scan's artifact `moves`. */
export const MOVES_FILE = 'moves.json';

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

/** One finding a move clears, as the scan's state gives it. */
export interface MoveFinding {
  advisory: string;
  /**
   * Trivy's rating of the result, or Node's of its own advisory; the move's counts are by the higher of this and the
   * publisher's (deadlines.ts).
   */
  severity: Severity;
  /** Trivy's type of the result it was in (`pnpm`, `debian`…), or `node` for Node's own advisory (scan.ts). */
  type: string;
  package: string;
  installed: string;
  file: string;
  line: number;
  /**
   * The versions that fix the advisory, as the scan's message gives them (`fixed in …`), joined by `, `; absent for
   * `no fix yet`. The advisory's own, of the package: not the move's target, which for an image is the image's.
   */
  fixed?: string | undefined;
  /** What fixes it (fixes.ts's text), and the day that was first seen. */
  fix: string;
  firstSeen: string;
}

/** A move as `moves.json` gives it, with what the state holds. */
export interface ReadMove extends PublicMove {
  /** Its place in `moves.json`, from 1. */
  index: number;
  /**
   * What `moves.json` withholds of a lockfile's move, which it names only by its file: the package, its version, its
   * target and its pins, as the state gives them: from its findings, or for a routine move, which has none, from the
   * state's record of it. Absent for any other move, which the artifact names whole.
   */
  withheld?: { package: string; from: string; to: string; pins: { file: string; line: number }[] } | undefined;
  /**
   * A lockfile's move's mark: a name for it that is the same on every read while its package and its files are, and
   * says nothing of the package to anyone without the state's key (a digest keyed by it). What may be written where
   * the public reads, in place of the package: an issue is found again by it.
   */
  mark?: string | undefined;
  findings: MoveFinding[];
  /**
   * The days it waited before the scan listed it, on every move: `moves.json`'s word where the scan wrote it
   * (`PublicMove.days`), and for a scan that predates that, the table's by the ratings the state gives its findings
   * and whether it crosses a major (`waitDays`), the rule that scan listed it by. Whoever makes the move reads this.
   */
  days: number;
}

/**
 * A pin that waits as `moves.json` gives it (moves.ts's `Waiting`), with what the state holds. Its `findings`, and
 * for a wait for content its `to` and `until`, are the state's word, as are a routine update's `name`, `from`, `pins`
 * and `to`; any other field is the artifact's alone (`waitingOf`), to show and not to act on past what a move's is.
 */
export interface ReadWaiting extends Waiting {
  /** Its place in `moves.json`'s `waiting`, from 1. */
  index: number;
  /** The findings that wait with it, those its move would leave among them, as the state names them: none for a routine update's. */
  findings: Pick<MoveFinding, 'advisory' | 'package' | 'severity'>[];
}

export interface Moves {
  repository: string;
  run: ScanRun;
  /**
   * The day as `moves.json` gives it; null only when the run failed before it wrote one, when its conclusion says
   * why. A successful run with none fails the read.
   */
  file: Omit<MovesFile, 'moves' | 'waiting'> | null;
  moves: ReadMove[];
  /**
   * Each pin with somewhere to go and no move today, and why, with its findings from the state. Absent where the scan
   * does not say what waits (one from before it did): a reader then takes its moves as it did, and a pin no move
   * lists as moved, or a finding as fixed, on that scan's word alone. There, even empty, a pin it names is neither.
   */
  waiting?: ReadWaiting[] | undefined;
  /**
   * The moves the run made with the pin step (github/made.ts): in the factory for the pin watch to commit, in the app
   * for the time and the answers its line's pin step makes them again with. Absent where it made none, or for a run
   * before it did.
   */
  made?: Made | undefined;
}

/** A place in the file, as a refusal names it (`moves.0.clears.HIGH`): the keys and indexes that lead to it. */
type Place = readonly (string | number)[];

/**
 * A reader of one value of the file: it gives the value as moves.ts writes it, and calls `wrong` with each place that
 * is not. What it gives of a value it called wrong is never used: the file is read only when no place was.
 */
type Reader<T> = (value: unknown, at: Place, wrong: (at: Place) => void) => T;

/** A key moves.ts may leave out: read where it is there, and nothing where it is not. */
interface Maybe<T> {
  maybe: Reader<T>;
}
const maybe = <T>(reader: Reader<T>): Maybe<T> => ({ maybe: reader });

/**
 * A reader for every key of a type, and no other: one it must write, by its reader; one it may leave out, by `maybe`.
 * The compiler holds this to moves.ts's types both ways, so a key added there with no reader here does not compile.
 */
type Fields<T> = {
  [K in keyof T]-?: Partial<Pick<T, K>> extends Pick<T, K> ? Maybe<Exclude<T[K], undefined>> : Reader<T[K]>;
};

/** Text: any, or only what a pattern matches, at most so long. */
const text =
  (pattern?: RegExp, most?: number): Reader<string> =>
  (value, at, wrong) => {
    const fits =
      typeof value === 'string' && (most === undefined || value.length <= most) && (!pattern || pattern.test(value));
    if (!fits) wrong(at);
    return value as string;
  };

/** A whole number a count can be, from `least` up: never a fraction, and none past what a number holds exactly. */
const whole =
  (least: number): Reader<number> =>
  (value, at, wrong) => {
    if (!Number.isSafeInteger(value) || (value as number) < least) wrong(at);
    return value as number;
  };
const count = whole(0);

const flag: Reader<boolean> = (value, at, wrong) => {
  if (typeof value !== 'boolean') wrong(at);
  return value as boolean;
};

/** One value, and no other. */
const only =
  <const T extends string | number | boolean>(word: T): Reader<T> =>
  (value, at, wrong) => {
    if (value !== word) wrong(at);
    return word;
  };

/** One of a list of words. */
const oneOf =
  <T extends string>(words: readonly T[]): Reader<T> =>
  (value, at, wrong) => {
    if (!words.includes(value as T)) wrong(at);
    return value as T;
  };

/** A list, each of its entries read, of `least` entries or more. */
const list =
  <T>(each: Reader<T>, least = 0): Reader<T[]> =>
  (value, at, wrong) => {
    if (!Array.isArray(value)) {
      wrong(at);
      return [];
    }
    if (value.length < least) wrong(at);
    return value.map((entry, index) => each(entry, [...at, index], wrong));
  };

/** An object of exactly a type's keys: each read by its reader, one it must write there, and no key besides. */
const strict = <T extends object>(fields: Fields<T>): Reader<T> => {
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
const held =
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

const total = (counts: Record<Severity, number>) => SEVERITIES.reduce((sum, s) => sum + counts[s], 0);
const unique = (words: readonly string[]) => new Set(words).size === words.length;

/** A time, UTC to the second. */
const DAY = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const COUNTS = strict<Counts>({ CRITICAL: count, HIGH: count, MEDIUM: count, LOW: count, UNKNOWN: count });

/** Every kind of item inventory.ts lists that is an image: the compiler holds this to its `Kind`, both ways. */
const KINDS = [
  'ours',
  'third-party',
  'chart',
  'k3s',
  'k3s-release',
  'k3d',
  'dockerfile',
  'workflow',
] as const satisfies readonly Kind[];
const ALL_KINDS: Exclude<Kind, (typeof KINDS)[number] | 'lockfile'> extends never ? true : never = true;
void ALL_KINDS;

/**
 * An image reference by the distribution grammar (`[domain/]path[:tag][@digest]`), its digest a sha256 alone: what
 * the scan writes is an image GitHub's runner pulled, and anything else in its place is not one.
 */
const LABEL = '[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?';
/** A registry: a first part with a dot or a port, or `localhost`; anything else is the image's own path. */
const DOMAIN = String.raw`(?:(?:localhost|${LABEL}(?:\.${LABEL})+)(?::\d+)?|${LABEL}:\d+)/`;
const COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
export const IMAGE_REFERENCE = new RegExp(
  String.raw`^(?:${DOMAIN})?${COMPONENT}(?:/${COMPONENT})*(?::[\w][\w.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$`,
);

/** Text with no control character in it: a line, never a second one. */
const PLAIN = /^[^\p{Cc}]+$/u;
/** A path in the repository, as a pin names one: relative, and never up out of it. */
const PATH = held(text(PLAIN, 512), (path) => !path.startsWith('/') && !path.split('/').includes('..'));

/** One image the scan read, as moves.ts writes `ScannedImage`. */
const SCANNED = held(
  strict<ScannedImage>({
    kind: oneOf(KINDS),
    item: text(PLAIN, 1024),
    image: text(IMAGE_REFERENCE, 512),
    // No digest twice.
    digests: held(list(text(DIGEST), 1), unique),
    // An image's pin is a line of a file: the scan writes none at 0.
    pin: strict<Pin>({ file: PATH, line: whole(1) }),
  }),
  // An image pinned by its digest has it among those read.
  (entry) => {
    const pinned = entry.image.split('@')[1];
    return pinned === undefined || entry.digests.includes(pinned);
  },
);

/** A pin of a move, or of one that waits: a line of a file, or 0 where the scan found none. */
const PINS = list(strict<Pin>({ file: text(), line: count }));

/** One move, as moves.ts writes `PublicMove`. */
const MOVE = strict<PublicMove>({
  repository: text(),
  name: text(),
  pins: PINS,
  from: text(),
  to: text(),
  major: flag,
  clears: COUNTS,
  leaves: COUNTS,
  // Of what it leaves, what only a major clears: a file with no such move reads as it did.
  forMajor: maybe(COUNTS),
  deadline: maybe(text(DAY)),
  newToday: count,
  lane: oneOf(LANES),
  lockfile: flag,
  // A fix that waits for Martin's bench run: a file with no such move reads as it did.
  bench: maybe(only(true)),
  // The days it waited, none where the table gives its lane none: a file from a scan that wrote none reads as it did
  // (`joined` gives them).
  days: maybe(count),
});

/** Why a pin waits: the compiler holds this to moves.ts's `WaitingWhy`. */
const WHYS: Record<WaitingWhy, true> = { content: true, 'no-better': true };

/** One pin that waits, as moves.ts writes `Waiting`, and what its fields must say together. */
const WAITING = held(
  strict<Waiting>({
    name: text(),
    pins: PINS,
    from: text(),
    lockfile: only(false),
    why: oneOf(Object.keys(WHYS) as WaitingWhy[]),
    to: maybe(text()),
    until: maybe(text(DAY)),
    clears: COUNTS,
    // What its move would leave for a major: a file with none reads as it did.
    leaves: maybe(COUNTS),
    deadline: maybe(text(DAY)),
    routine: maybe(only(true)),
  }),
  (each) =>
    // A wait for content names what it waits for and until when; a refusal names neither.
    (each.why === 'content') === (each.to !== undefined && each.until !== undefined) &&
    // Its target is one the grammar reads.
    (each.to === undefined || readTarget(each.to) !== undefined) &&
    // A routine update's asks for no finding, and it waits for its content alone; any other is a wait of a finding.
    (each.routine ? each.why === 'content' && total(each.clears) === 0 : total(each.clears) > 0),
);

/** The moves in each lane: the compiler holds this to moves.ts's `Lane`. */
const LANE_COUNTS = strict<Record<Lane, number>>({
  line: count,
  worker: count,
  cluster: count,
  issue: count,
  none: count,
});

/** `moves.json`, as moves.ts writes `MovesFile`: a reader refuses a version it does not know. */
const FILE = strict<MovesFile>({
  version: only(MOVES_VERSION),
  repository: text(),
  judged: text(DAY),
  run: maybe(text(/^\d+$/)),
  totals: strict<MovesFile['totals']>({
    fixed: count,
    moves: count,
    // The day's other figures (`DayCounts`), as the Patching panel shows them.
    noFix: count,
    excepted: count,
    overdue: count,
    dueWithinDay: count,
    newHighWithFix: count,
    newHighWithoutFix: count,
    // Every open result by severity: a scan made before it counted them writes none, and its file reads as it did.
    open: maybe(COUNTS),
    // How many of the moves are routine: a scan that lists none of them writes no count, and its file reads as it did.
    routine: maybe(count),
    // The pins its routine listing could not read: a scan that made no routine listing writes none.
    routineUnread: maybe(count),
    lanes: LANE_COUNTS,
  }),
  moves: list(MOVE),
  // Each pin that waits, and why: a scan from before it said so writes none, and its file reads as it did.
  waiting: maybe(list(WAITING)),
  // No image twice.
  scanned: held(list(SCANNED), (images) => unique(images.map((each) => JSON.stringify(each)))),
});

/**
 * `moves.json` from what its JSON parses to, held to the shape moves.ts writes; or each place in it that is not that
 * shape, as a path to it (`totals.routine`, `waiting.0`), `(file)` for the file itself. A key no reader knows is said
 * at the object that holds it.
 */
export function readMovesFile(json: unknown): { file: MovesFile } | { wrong: string[] } {
  const wrong: string[] = [];
  const file = FILE(json, [], (at) => wrong.push(at.join('.') || '(file)'));
  return wrong.length ? { wrong } : { file };
}

/** A read the scan's own artifact does not agree with: nothing of it is returned. */
export const disagrees = (repo: string, why: string) =>
  new GitHubError('malformed', `The scan's moves in ${repo} cannot be read: ${why}.`);

/** A lockfile's move's mark (`ReadMove.mark`): its repository, package and files, digested with the state's key. */
export function markOf(key: Buffer, repo: string, withheld: NonNullable<ReadMove['withheld']>): string {
  const files = [...new Set(withheld.pins.map((pin) => pin.file))].sort();
  return createHmac('sha256', key)
    .update(JSON.stringify(['lockfile move', repo, withheld.package, files]))
    .digest('hex')
    .slice(0, 12);
}

/** A run's `moves.json` from its bytes, through the reader: a version or a shape it does not read fails. */
export function movesFileOf(repo: string, run: Pick<ScanRun, 'id'>, bytes: Buffer): MovesFile {
  let json: unknown;
  try {
    json = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw disagrees(repo, `run ${run.id}'s ${MOVES_FILE} is not JSON`);
  }
  const read = readMovesFile(json);
  if ('wrong' in read)
    throw disagrees(
      repo,
      `run ${run.id}'s ${MOVES_FILE} is not the shape this worker reads (${read.wrong.slice(0, 3).join(', ')})`,
    );
  return read.file;
}

/**
 * `moves.json`'s moves with their findings from the state, each checked against the other: every move has as many
 * findings as it clears, none names a move past the list, and the total is `moves.json`'s. A routine move clears
 * nothing and has no finding; the state's record of one (`routine`) is held to the move it names (`routineOf`), and a
 * routine move, a lockfile's or any other, must have one: none is read from the public artifact alone.
 */
export function joined(
  repo: string,
  run: ScanRun,
  file: MovesFile,
  state: State,
): { file: Omit<MovesFile, 'moves' | 'waiting'>; moves: ReadMove[]; waiting?: ReadWaiting[] } {
  if (file.repository !== repo) throw disagrees(repo, `run ${run.id}'s ${MOVES_FILE} is another repository's`);
  if (file.run !== String(run.id))
    throw disagrees(repo, `run ${run.id}'s ${MOVES_FILE} names ${file.run ? `run ${file.run}` : 'no run'}`);
  if (file.totals.moves !== file.moves.length)
    throw disagrees(repo, `${MOVES_FILE} counts ${file.totals.moves} moves and lists ${file.moves.length}`);
  const cleared = file.moves.reduce((sum, move) => sum + total(move.clears), 0);
  if (file.totals.fixed !== cleared)
    throw disagrees(
      repo,
      `${MOVES_FILE} counts ${file.totals.fixed} results with a fix and its moves clear ${cleared}`,
    );

  const findings: MoveFinding[][] = file.moves.map(() => []);
  const fixes: Fix[][] = file.moves.map(() => []);
  for (const [at, each] of state.findings.entries()) {
    // One with a fix and no move is excepted, or has none: it is in no move.
    if (each.move === undefined || !each.fix) continue;
    const list = findings[each.move - 1];
    if (!list) throw disagrees(repo, `the state's finding ${at + 1} names move ${each.move} of ${file.moves.length}`);
    list.push({
      advisory: each.advisory,
      severity: each.severity,
      type: each.type,
      package: each.package,
      installed: each.installed,
      file: each.file,
      line: each.line,
      ...(each.fixed && { fixed: each.fixed }),
      fix: each.fix.target,
      firstSeen: each.fix.day,
    });
    fixes[each.move - 1]?.push(readStateFix(each.fix));
  }

  const routine = routineOf(repo, file, state);
  const moves = file.moves.map((move, i): ReadMove => {
    const own = (findings[i] ?? []).sort(byPlace);
    if (own.length !== total(move.clears))
      throw disagrees(repo, `move ${i + 1} clears ${total(move.clears)} results and the state gives it ${own.length}`);
    const withheld = isRoutine(move)
      ? routineLockfileOf(repo, move, i, routine.get(i + 1))
      : lockfileOf(repo, move, i, own, fixes[i] ?? []);
    // The scan's word for its wait; a scan that wrote none listed it by this rule, over these findings.
    const days =
      move.days ??
      waitDays(
        own.map((each) => each.severity),
        move.major,
      );
    return { ...move, index: i + 1, ...withheld, findings: own, days };
  });
  const read = moves.reduce((sum, move) => sum + move.findings.length, 0);
  if (read !== file.totals.fixed)
    throw disagrees(
      repo,
      `${MOVES_FILE} counts ${file.totals.fixed} results with a fix and the state gives its moves ${read}`,
    );
  const waiting = waitingOf(repo, file, state);
  const { moves: _, waiting: __, ...rest } = file;
  return { file: rest, moves, ...(waiting ? { waiting } : {}) };
}

/**
 * `moves.json`'s pins that wait, each with its findings from the state, and each held to it as far as the state says:
 *
 * - its place: a finding names a place on the list, and none that is in a move; none is listed twice;
 * - how many results wait there: as many findings as it counts, those its move would clear and those it would leave
 *   for a major together, as a move's count is held;
 * - that it waits for its content (`why`), with what for and until when (`to`, `until`): a target one of its findings
 *   waits for in the state, and that target's day there (`StateFinding.waits`);
 * - a routine update's, which has no finding: a release the state recorded for that pin and gave no move, by its
 *   `name`, `from` and `pins`, with a `to` among the content that record waits for.
 *
 * The rest is the artifact's alone, as it is of a move that is no lockfile's and not routine: its `name`, `pins` and
 * `from` where findings wait; that it was refused as `no-better`, of which the state keeps nothing; how its count
 * divides (`clears` from `leaves`, and by severity); its `deadline`; and a routine update's `until`. A state that
 * names a place and a file with no list do not agree. Nothing where the file has no list: that scan does not say.
 */
function waitingOf(repo: string, file: MovesFile, state: State): ReadWaiting[] | undefined {
  const named = state.findings.find((each) => each.waiting !== undefined);
  if (!file.waiting) {
    if (named) throw disagrees(repo, `the state names a pin that waits and ${MOVES_FILE} lists none`);
    return undefined;
  }
  const findings: ReadWaiting['findings'][] = file.waiting.map(() => []);
  const waits: StateWait[][] = file.waiting.map(() => []);
  for (const [at, each] of state.findings.entries()) {
    if (each.waiting === undefined) continue;
    const list = findings[each.waiting - 1];
    if (!list || each.move !== undefined)
      throw disagrees(repo, `the state's finding ${at + 1} waits at place ${each.waiting} of ${file.waiting.length}`);
    list.push({ advisory: each.advisory, package: each.package, severity: each.severity });
    waits[each.waiting - 1]?.push(...(each.waits ?? []));
  }
  const seen = new Set<string>();
  return file.waiting.map((entry, i): ReadWaiting => {
    const where = `the pin that waits at place ${i + 1}`;
    const key = JSON.stringify([entry.name, entry.from, entry.why, entry.routine === true]);
    if (seen.has(key)) throw disagrees(repo, `${where} is listed twice`);
    seen.add(key);
    const own = findings[i] ?? [];
    const counted = total(entry.clears) + (entry.leaves ? total(entry.leaves) : 0);
    if (own.length !== counted)
      throw disagrees(repo, `${where} counts ${counted} results and the state gives it ${own.length}`);
    if (entry.routine) {
      const pins = JSON.stringify([...entry.pins].sort(byPin));
      const records = (state.routine ?? []).filter(
        (r) =>
          r.move === undefined &&
          r.name === entry.name &&
          r.from === entry.from &&
          JSON.stringify(r.pins.map(({ file, line }) => ({ file, line })).sort(byPin)) === pins,
      );
      if (!records.length)
        throw disagrees(repo, `${where}, a routine update's, is no release the state recorded as waiting`);
      if (!records.some((r) => (r.content ?? []).some((each) => sameTarget(each.target, entry.to))))
        throw disagrees(repo, `${where}, a routine update's, waits for content the state did not record for it`);
    } else if (entry.why === 'content') {
      const until = Date.parse(entry.until ?? '');
      if (!(waits[i] ?? []).some((each) => sameTarget(each.target, entry.to) && Date.parse(each.day) === until))
        throw disagrees(
          repo,
          `${where} waits for a target, or until a day, the state records for none of its findings`,
        );
    }
    return { ...entry, index: i + 1, findings: own };
  });
}

/** Whether a target the state wrote is the one `moves.json` names, each as the grammar writes it (fixes.ts). */
function sameTarget(kept: string, named: string | undefined): boolean {
  const target = readTarget(kept);
  return target !== undefined && named !== undefined && targetText(target) === named;
}

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byPin = (a: { file: string; line: number }, b: { file: string; line: number }) =>
  order(a.file, b.file) || a.line - b.line;
const filesOf = (pins: readonly { file: string }[]) => [...new Set(pins.map((pin) => pin.file))].sort().join('\n');

/**
 * The state's records of the day's routine moves, by the move each names, each held to `moves.json`. A record that
 * names no move is a release the scan saw and still waits on, or passed over: it is no move of the day, and is left
 * out. One that names a move names a move
 * of the list, once, that is routine (one with findings has them, and no record), to a target the grammar reads; a
 * move the artifact names whole is the same move there, by its name, what it pins, its target and its pins, and each
 * agrees with its record on whether it crosses a major; every routine move of the list has a record; and the
 * artifact's count of routine moves, where it gives one, is the list's.
 */
function routineOf(repo: string, file: MovesFile, state: State): Map<number, StateRoutine> {
  const listed = file.moves.filter((move) => isRoutine(move)).length;
  if (file.totals.routine !== undefined && file.totals.routine !== listed)
    throw disagrees(repo, `${MOVES_FILE} counts ${file.totals.routine} routine moves and lists ${listed}`);
  const out = new Map<number, StateRoutine>();
  for (const [at, each] of (state.routine ?? []).entries()) {
    if (each.move === undefined) continue;
    const where = `the state's routine move ${at + 1}`;
    const move = file.moves[each.move - 1];
    if (!move) throw disagrees(repo, `${where} names move ${each.move} of ${file.moves.length}`);
    if (out.has(each.move)) throw disagrees(repo, `${where} names move ${each.move}, which another names too`);
    if (!isRoutine(move)) throw disagrees(repo, `${where} names move ${each.move}, which is no routine move`);
    if (!readTarget(each.to)) throw disagrees(repo, `${where} has a target the grammar does not read`);
    // Whether it crosses a major is the scan's word, which the level acts on: the sealed record's, and the same.
    if ((each.major === true) !== move.major)
      throw disagrees(repo, `${where} and move ${each.move} of ${MOVES_FILE} do not agree on whether it is a major`);
    if (!move.lockfile) {
      const same =
        each.name === move.name &&
        each.from === move.from &&
        each.to === move.to &&
        JSON.stringify([...each.pins].sort(byPin)) === JSON.stringify([...move.pins].sort(byPin));
      if (!same) throw disagrees(repo, `${where} is not move ${each.move} as ${MOVES_FILE} names it`);
    }
    out.set(each.move, each);
  }
  // Every routine move is one the scan sealed: the public artifact alone moves no pin the worker writes unattended.
  for (const [i, move] of file.moves.entries())
    if (isRoutine(move) && !out.has(i + 1))
      throw disagrees(
        repo,
        `move ${i + 1}, ${move.lockfile ? "a lockfile's routine move" : 'a routine move'}, has no record in the state`,
      );
  return out;
}

/**
 * What `moves.json` withholds of a lockfile's routine move, from the state's record of it: its package, the version
 * it is at, its target and its pins, in the files the artifact names. Nothing for any other routine move.
 */
function routineLockfileOf(repo: string, move: PublicMove, i: number, record: StateRoutine | undefined) {
  if (!move.lockfile || !record) return {};
  if (!record.pins.length || filesOf(move.pins) !== filesOf(record.pins))
    throw disagrees(repo, `move ${i + 1}, a lockfile's routine move, is recorded outside the files it names`);
  const pins = record.pins.map((pin) => ({ file: pin.file, line: pin.line })).sort(byPin);
  return { withheld: { package: record.name, from: record.from, to: record.to, pins } };
}

/** A move's findings in one order on every read: by where they are pinned, then advisory and package. */
const byPlace = (a: MoveFinding, b: MoveFinding) =>
  order(a.file, b.file) || a.line - b.line || order(a.advisory, b.advisory) || order(a.package, b.package);

/**
 * What `moves.json` withholds of a lockfile's move, from its findings: one package at one version, as moves.ts groups
 * it, in the files the artifact names.
 */
function lockfileOf(repo: string, move: PublicMove, i: number, own: MoveFinding[], fixes: Fix[]) {
  if (!move.lockfile) return {};
  const packages = new Set(own.map((each) => each.package));
  const versions = new Set(own.map((each) => each.installed));
  const [name] = packages;
  const [from] = versions;
  if (packages.size !== 1 || versions.size !== 1 || name === undefined || from === undefined)
    throw disagrees(repo, `move ${i + 1}, a lockfile's, has findings of more than one package or version`);
  const to: Target | undefined = furthest(fixes.map((fix) => fix.target));
  const pins = [
    ...new Map(own.map((each) => [`${each.file}:${each.line}`, { file: each.file, line: each.line }])).values(),
  ];
  pins.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  // The artifact names the move's files: its findings must be in exactly those.
  const named = [...new Set(move.pins.map((pin) => pin.file))].sort().join('\n');
  const found = [...new Set(pins.map((pin) => pin.file))].sort().join('\n');
  if (named !== found) throw disagrees(repo, `move ${i + 1}, a lockfile's, has findings outside the files it names`);
  return { withheld: { package: name, from, to: to ? targetText(to) : '', pins } };
}

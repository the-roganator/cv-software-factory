import type { Logger } from 'pino';
import { z } from 'zod';
import { APP_REPOSITORY, FACTORY_REPOSITORY } from '../repositories.ts';
import { readTarget, type Target } from '../vulnerabilities/fixes.ts';
import { type Actions, APP_LOGIN } from './actions.ts';
import { BranchRefused, PIN_PREFIX, type WatchedHeads } from './branches.ts';
import { type GitHub, GitHubError } from './client.ts';
import { MARTIN } from './issues.ts';
import type { LevelReader } from './level.ts';
import {
  filesOf,
  groupKey,
  groupOf,
  kindOf,
  type MadeGroup,
  madeByStep,
  pastOf,
  type RefusalKind,
  riding,
  strays,
  type Wrote,
} from './made.ts';

// The kind of a refusal is read beside the record that holds it (made.ts), and named here as it always was.
export { kindOf, pastOf, type RefusalKind } from './made.ts';

import { isOwnCommit } from './own-commit.ts';
import { PatchRefused } from './patches.ts';
import {
  BRANCH_HELD,
  type Carried,
  carriedBy,
  code,
  EDITS_MARK,
  editsHash,
  editsOf,
  endedBy,
  HISTORY_UNREAD,
  ISSUE_MARK,
  type IssueWhy,
  issueKey,
  issueMoveOf,
  issueOf,
  issueWhy,
  issueWhyOf,
  MADE_MARK,
  madeBody,
  madeOf,
  madeTitle,
  NOT_WRITABLE,
  nameOf,
  OPEN_REFUSED,
  pullBody,
  pullTitle,
  REVERTED,
  RunText,
  STEP_REFUSED,
  TARGET_MARK,
  targetMark,
  WITH_REVERTED,
  type Written,
  writtenHash,
} from './pin-words.ts';

// What the watch writes is pin-words.ts's; what others read of it, named here too.
export {
  BRANCH_HELD,
  type Carried,
  carriedBy,
  endedBy,
  HISTORY_UNREAD,
  type IssueWhy,
  issueMoveOf,
  issueOf,
  issueWhy,
  issueWhyOf,
  OPEN_REFUSED,
  pullBody,
  REVERTED,
  STEP_REFUSED,
  WITH_REVERTED,
  type Written,
} from './pin-words.ts';

import { ownEdit, type PinEdit } from './pin-edit.ts';
import { type PinCommit, type PinSource, pinBranchFor, pinChanges, segmentOf, treeSource } from './pin-guard.ts';
import type { Watch } from './poller.ts';
import {
  closedByPerson,
  closedPins,
  dependabotCarries,
  dependabotHold,
  isMark,
  lockfileName,
  namedMove,
  type PullMove,
  type PullStates,
  pullMove,
  pullMoves,
  recent,
  type Seen,
  settledPulls,
} from './pull-states.ts';
import type { Reads } from './reads.ts';
import type { RefusalRecorder } from './refusals.ts';
import type { Moves, ReadMove, ReadWaiting } from './scanning.ts';

/** The repositories whose pins the watch moves: both. */
export const PIN_REPOS: readonly string[] = [FACTORY_REPOSITORY, APP_REPOSITORY];

/** The label on every pull request and issue the watch opens. */
export const PIN_LABEL = 'pin';

/** The lanes whose moves are an issue. */
const ISSUE_LANES = new Set(['issue', 'none']);

/** How often a pass reads the day: the scan runs daily, and a pass is idempotent. */
export const PASS_MS = 60 * 60_000;
/**
 * How old a head out of its check runs is before the watch writes it again on `main`'s head, `main` having moved since
 * it was written: a day. Each run the queue gives a head is a new commit, so the day starts at the last of them, and a
 * move that cannot pass costs its runs and one comment a day while `main` moves, and nothing while it stands.
 */
export const SPENT_REMAKE_MS = 24 * 60 * 60_000;
/** What the watch logs once a scan, with the scan's run, when a pass has read its moves and what it takes of them. */
export const READ_THE_SCAN = 'the pin watch takes the moves it was told to (PIN_WATCH_ONLY), and leaves the rest alone';

export interface PinWatchDependencies {
  github: GitHub;
  /** The day's moves; and Dependabot's open pull requests, read for the read `pulls` alone. */
  reads: Pick<Reads, 'moves'> & Partial<Pick<Reads, 'dependencyPulls'>>;
  actions: Pick<
    Actions,
    | 'dryRun'
    | 'commitPins'
    | 'openPullRequest'
    | 'updatePullRequest'
    | 'addLabels'
    | 'closePullRequest'
    | 'openIssue'
    | 'updateIssue'
    | 'closeIssue'
    | 'reopenIssue'
  >;
  /** What the watch reads of the tree to write its edits, as the guard reads it: git's trees by default. */
  source?: PinSource;
  /** What keeps, logs and signs a refusal of the guard's; without it, a refusal is only logged. */
  recorder?: RefusalRecorder | undefined;
  /**
   * Where the watch records the commit it wrote to each pin branch, for the pin queue (`deploy-queue.ts`). Given, a
   * branch at any other commit, moved by anyone, is written again; one this worker has not yet written is recorded as
   * it is when its head is already the commit the watch would write (`alreadyWritten`), and written again otherwise.
   */
  heads?: WatchedHeads;
  log: Logger;
  now?: () => number;
  /**
   * The moves it takes (`PIN_WATCH_ONLY`): `'*'` for every move of the day, or their names. A move outside it is in
   * no pull request the watch writes but the one of a group the pin step made whole with a move it names, and its
   * issue is never opened, updated or closed; told nothing (no names, the default), the watch takes no move at all.
   */
  only?: PinScope;
  /**
   * Where each pass says what it saw of the pin pull requests and issues of the App's, and of Dependabot's pull requests
   * for the day's pins, for the read `pulls`.
   */
  pulls?: PullStates | undefined;
  /** The level and the line's stop, and whether a required check has failed at a head, as the pin queue reads each
   * (`deploy-queue.ts`): read before a head out of its check runs is written again, which without both it never is. */
  level?: LevelReader | undefined;
  failed?: ((repo: string, head: string) => Promise<boolean>) | undefined;
}

/** Which of the day's moves the watch takes: every one, or those named. */
export type PinScope = '*' | readonly string[];

/** `PIN_WATCH_ONLY` read: unset or blank names none, `*` alone every move, otherwise the names, comma-separated. */
export function readPinScope(text: string | undefined): PinScope {
  const names = (text ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.includes('*')) {
    if (names.length > 1) throw new Error(`PIN_WATCH_ONLY is ${JSON.stringify(text)}; * stands alone, for every move.`);
    return '*';
  }
  return [...new Set(names)];
}

const CLOSED_BY = z.object({
  closed_by: z.object({ login: z.string(), id: z.number().int().optional() }).nullable().optional(),
});
const PULLS = z.array(
  z.object({
    number: z.number().int().positive(),
    title: z.string(),
    state: z.string(),
    body: z.string().nullable().optional(),
    merged_at: z.string().nullable().optional(),
    merge_commit_sha: z.string().nullable().optional(),
    user: z.object({ login: z.string() }).nullable(),
    labels: z.array(z.object({ name: z.string() })),
    head: z.object({
      ref: z.string(),
      sha: z.string().optional(),
      repo: z.object({ full_name: z.string() }).nullable(),
    }),
    created_at: z.string().optional(),
  }),
);
const MERGE_BASE = z.object({ merge_base_commit: z.object({ sha: z.string() }) });
const PULL = z.object({ mergeable: z.boolean().nullable() });
/** A commit as git's data API gives it: what it was made on, and when. */
const WRITTEN = z.object({
  parents: z.array(z.object({ sha: z.string() })),
  committer: z.object({ date: z.string() }),
});
const BRANCH = z.object({ object: z.object({ sha: z.string() }) });
/** A file's bytes as text, every byte kept, as the guard reads a file from git (`treeSource`). */
const TEXT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const ISSUES = z.array(
  z.object({
    number: z.number().int().positive(),
    title: z.string(),
    state: z.string(),
    body: z.string().nullable().optional(),
    user: z.object({ login: z.string() }).nullable(),
    pull_request: z.unknown().optional(),
    created_at: z.string().optional(),
    closed_at: z.string().nullable().optional(),
  }),
);
/** What the issues API says of a pull request: when it merged, where it did. */
const AS_PULL = z.object({ merged_at: z.string().nullable().optional() });
type Pull = z.infer<typeof PULLS>[number];
type Issue = z.infer<typeof ISSUES>[number];

/** The marks of the moves a pull request of the App's made (`MADE_MARK`); none of anyone else's. */
const madeIn = ({ body, user }: Pull): string[] =>
  (user?.login === APP_LOGIN && MADE_MARK.exec(body ?? '')?.[1]?.split(',')) || [];

/** The most pages of open pull requests, and of the watch's issues, read. */
const PAGES = 10;
/** How many pages of a hundred closed pull requests are read of one pin branch: past them, no move is made on it. */
const CLOSED_PAGES = 30;

/** GitHub's failures that may pass by the next pass: a limit, an outage. Any other answer to an open is a refusal. */
const PASSING: readonly string[] = ['rate-limited', 'server', 'network'];

/**
 * The branch of the pull request a move is in, by its group (made.ts's `groupOf`): every move of the day at one file is
 * in one pull request, a move at two files (one chart at two Applications) is whole in one, and what the gate will name
 * `major` is on its files' other branch, so the rest do not wait for it.
 */
export const branchOf = (move: ReadMove): string => {
  const { files, major } = groupOf(move);
  return pinBranchFor(files, major);
};

/**
 * The names of the pins the scan says wait (scanning.ts's `Moves.waiting`), a lockfile's by its mark, as a description
 * carries it, by why: held inside their wait, or refused as no better than the pin.
 */
export function heldBy(waiting: Moves['waiting']): { content: Set<string>; noBetter: Set<string> } {
  const names = (why: string) =>
    new Set(waiting.filter((each) => each.why === why).map((each) => each.mark ?? each.name));
  return { content: names('content'), noBetter: names('no-better') };
}

/** Whether a name a description carries is told: a lockfile's mark by a lockfile's public name. */
const toldIn = (named: ReadonlySet<string>, name: string) =>
  named.has(name) || (isMark(name) && [...named].some(lockfileName));

/** A Critical's fix inside its wait, or its major's (rule 4), and the issue's move of it (`forMajor`): nothing asked. */
const isCriticalWait = (wait: ReadWaiting) => wait.why === 'content' && wait.clears.CRITICAL + wait.leaves.CRITICAL > 0;
const waitAsMove = (wait: ReadWaiting, repository: string): ReadMove =>
  Object.assign(
    { ...wait, to: wait.to ?? '', findings: [] },
    { repository, major: false, newToday: 0, lane: 'issue' as const },
    Object.values(wait.leaves).some(Boolean) ? { forMajor: wait.leaves } : {},
  );

/** What a pass did to an issue or pull request after it read them: opened, closed or opened again. */
type Acted = { at: string } & ({ did: 'opened'; seen: Seen } | { did: 'closed' } | { did: 'reopened' });

/** An issue a pass wants, with what it says, the move and why. */
interface Wanted {
  title: string;
  body: string;
  target: string;
  move: ReadMove;
  why: IssueWhy;
}

/** A pull request's words. */
interface Words {
  title: string;
  body: string;
}

/** A pass's day, what it read of GitHub, and what it has decided so far. */
interface Pass {
  read: Moves;
  /** The day, its moves those the watch was told to take. */
  day: Moves;
  images: NonNullable<Moves['file']>['scanned'];
  run: number;
  /** `main`'s head, which the watch commits on, and the commit the scan read. */
  head: string;
  scanned: string;
  open: Pull[];
  theirs: Pull[];
  issues: Map<string, Issue>;
  listed: Issue[];
  /** The keys of the issues a gone move's may be closed by. */
  ownIssues: Set<string>;
  rides: Set<ReadMove>;
  /** The branches today's moves keep: their pull requests stay. */
  keep: Set<string>;
  wanted: Map<string, Wanted>;
  groups: Map<string, Carried[]>;
  /** The same of the moves that wait, as `main` has changed since the scan: a head that makes them is still the watch's. */
  waits: Map<string, Carried[]>;
  writtenOf: Map<string, Written>;
  /** The issues of moves the step refused as young today, which want none: one open from before is closed as such. */
  waitsYoung: Set<string>;
  acted: Map<number, Acted>;
  /** Whether the next poll reads the day again rather than wait the hour: main moved while a move was written. */
  again: boolean;
}

const want = (pass: Pass, move: ReadMove, why?: string, kind?: RefusalKind, resolved?: string) => {
  const issue = issueOf(move, pass.day, why, kind, resolved);
  pass.wanted.set(issue.key, {
    title: issue.title,
    body: issue.body,
    target: issue.target,
    move,
    why: issueWhy(move, why, kind),
  });
};

/** An issue for each move of a group the watch was told to take, saying why the group waits. */
const wantAll = (pass: Pass, carried: readonly Carried[], why: string) => {
  for (const { move } of carried) if (pass.day.moves.includes(move)) want(pass, move, why);
};

/** The kinds of target the watch writes on a pin's line. */
const WRITABLE = new Set<Target['kind']>(['image', 'chart', 'k3s', 'version']);

/**
 * The moves at each pin's line, over every move that rides today, taken or not: two moves that name one line are both
 * refused, as neither is the one move of that pin. A move the pin step makes is one step on its files, whatever line
 * its pin names, so it is never one of two edits at a line.
 */
function sharedLines(pass: Pass): Map<string, ReadMove[]> {
  const byPlace = new Map<string, ReadMove[]>();
  for (const move of pass.read.moves.filter((m) => pass.rides.has(m) && !madeByStep(m)))
    for (const pin of move.pins) {
      const key = `${pin.file}:${pin.line}`;
      byPlace.set(key, [...(byPlace.get(key) ?? []), move]);
    }
  return byPlace;
}

/** Why a pull request with no move left is closed. */
function goneSentence(day: Moves, noBetter: readonly string[]): string {
  return noBetter.length
    ? `${RunText(day)} no longer lists a move here that a pull request of the factory's makes: it read no release of ${noBetter.map(code).join(' and ')} that is better than the pin, by its findings at each severity, so it lists no fix there today. Closed; the watch opens another if the scan lists one.`
    : `${RunText(day)} no longer lists a move here that a pull request of the factory's makes: \`main\` has moved its pins, or the scan has nothing left to move them for. Closed; the watch opens another if the scan lists one.`;
}

/** Why the issue of a move that is gone is closed. */
function issueGoneSentence(day: Moves, ended: boolean, young: boolean): string {
  if (ended)
    return `${RunText(day)} holds this pin for a later target, and what this issue asks was for the target it was written for alone: the scan lists the move again once that target has waited its days.`;
  if (young)
    return `${RunText(day)} lists this move, and its pin step holds it until what it resolves has waited its days. Nothing is asked of anyone, so it needs no issue: the watch makes the move on a later day’s scan.`;
  return `${RunText(day)} no longer lists this move as one the App cannot make: it is moved, made by a pull request of the factory's, or the scan has nothing left to move it for.`;
}

/** What a pass saw of the App's pin pull requests and issues. */
interface PassSeen {
  open: readonly Pull[];
  listed: readonly Issue[];
  groups: ReadonlyMap<string, readonly Carried[]>;
  wanted: ReadonlyMap<string, { move: ReadMove; why: IssueWhy }>;
  issues: ReadonlyMap<string, Issue>;
  acted: ReadonlyMap<number, Acted>;
}

const NOTHING_DONE: Omit<PassSeen, 'open' | 'listed'> = {
  groups: new Map(),
  wanted: new Map(),
  issues: new Map(),
  acted: new Map(),
};

/** A pass's record for the read `pulls`: the day, where the pass read one, and what it saw. */
interface Recording {
  github: GitHub;
  repo: string;
  at: number;
  /** Without a day, a pull request's moves are those its marks name. */
  read: Moves | undefined;
  seen: PassSeen;
}

/** A branch's moves: those the pass carries there; else those its description names, as the day has them. */
function movesOn(r: Recording, branch: string, body: string | null | undefined): PullMove[] {
  const carried = r.seen.groups.get(branch);
  if (carried) return pullMoves(carried.map(({ move }) => pullMove(move)));
  const names = carriedBy(body);
  const today = (r.read?.moves ?? []).filter((move) => names.includes(nameOf(move)) && branchOf(move) === branch);
  return pullMoves([
    ...today.map(pullMove),
    ...names.filter((name) => !today.some((move) => nameOf(move) === name)).map(namedMove),
  ]);
}

/** A pull request of the App's from its list of items, settled in the last 28 days; one still open is the open list's. */
async function settledPullSeen(r: Recording, item: Issue, iso: string): Promise<Seen | undefined> {
  const acted = r.seen.acted.get(item.number);
  // One closed in this pass, by the watch, is settled now.
  const closedNow = acted?.did === 'closed';
  if (item.state === 'open' && !closedNow) return undefined;
  const merged = AS_PULL.safeParse(item.pull_request).data?.merged_at ?? undefined;
  const settled = closedNow ? acted.at : (merged ?? item.closed_at ?? undefined);
  const moves = pullMoves(carriedBy(item.body).map(namedMove));
  if (!recent(settled, r.at) || !moves.length) return undefined;
  return {
    kind: 'pin',
    number: item.number,
    moves,
    opened: item.created_at ?? iso,
    state: merged ? 'merged' : 'closed',
    settled,
    ...(merged ? {} : { closedByPerson: closedNow ? false : await closedByPerson(r.github, r.repo, item.number) }),
  };
}

/** A pin issue of the App's, open or settled in the last 28 days: why today, or as the words it was written in say. */
async function issueSeen(
  r: Recording,
  item: Issue,
  iso: string,
  whyByNumber: ReadonlyMap<number, { move: ReadMove; why: IssueWhy }>,
): Promise<Seen | undefined> {
  const acted = r.seen.acted.get(item.number);
  const today = whyByNumber.get(item.number);
  const why = today?.why ?? issueWhyOf(item.body) ?? { issue: 'other' };
  const written = today ? undefined : issueMoveOf(item.body);
  const moves = today ? [pullMove(today.move)] : written ? [written] : [];
  if (!moves.length) return undefined;
  const open = acted?.did === 'reopened' || (item.state === 'open' && acted?.did !== 'closed');
  const settled = acted?.did === 'closed' ? acted.at : (item.closed_at ?? undefined);
  if (!open && !recent(settled, r.at)) return undefined;
  return {
    kind: 'issue',
    number: item.number,
    moves,
    opened: item.created_at ?? iso,
    ...(open
      ? { state: 'open' }
      : {
          state: 'closed',
          settled,
          closedByPerson: acted?.did === 'closed' ? false : await closedByPerson(r.github, r.repo, item.number),
        }),
    issue: why.issue,
    ...(why.refusal ? { refusal: why.refusal } : {}),
  } as Seen;
}

/** Dependabot's pull requests for the day's pins: a failure to read them costs those alone, and is tried next pass. */
async function recordDependabot(
  r: Recording,
  pulls: PullStates,
  reads: PinWatchDependencies['reads'],
  log: Logger,
): Promise<void> {
  if (!reads.dependencyPulls) return;
  const { repo, read } = r;
  // With no day read, nothing says which of them carries a move: what was known of them is kept as it was, and the
  // watch counts as having passed.
  if (!read) {
    pulls.saw(repo, 'dependabot', [...pulls.openDependabot(repo), ...pulls.settledDependabot(repo)]);
    return;
  }
  try {
    const listedOpen = await reads.dependencyPulls(repo);
    const open: Seen[] = listedOpen.flatMap((pull) => {
      const carries = dependabotCarries(pull, read.moves);
      if (!carries.length) return [];
      const hold = dependabotHold(carries);
      return [
        {
          kind: 'dependabot' as const,
          number: pull.number,
          moves: pullMoves(carries.map(pullMove)),
          opened: pull.createdAt,
          state: 'open' as const,
          ...(hold ? { hold } : {}),
        },
      ];
    });
    const numbers = new Set(listedOpen.map((pull) => pull.number));
    const gone = pulls.openDependabot(repo).filter((each) => !numbers.has(each.number ?? 0));
    const settled = [
      ...(await settledPulls(r.github, repo, gone)),
      ...pulls.settledDependabot(repo).filter((each) => recent(each.settled, r.at)),
    ];
    pulls.saw(repo, 'dependabot', [...open, ...settled]);
  } catch (error) {
    log.warn({ repo, err: error }, "could not read Dependabot's pull requests for the day's pins: tries next pass");
    // The pass is made: what is known of them stands, and the read does not wait on this one for ever.
    pulls.saw(repo, 'dependabot', [...pulls.openDependabot(repo), ...pulls.settledDependabot(repo)]);
  }
}

/**
 * What the pass saw, said for the read `pulls`: each of the App's open pin pull requests and issues with the moves it
 * carries, each settled in the last 28 days, and Dependabot's pull requests for the day's pins.
 */
async function recordPass(
  r: Recording,
  pulls: PullStates,
  reads: PinWatchDependencies['reads'],
  log: Logger,
): Promise<void> {
  const iso = new Date(r.at).toISOString();
  const listedAt = new Map(r.seen.listed.map((item) => [item.number, item]));
  const whyByNumber = new Map<number, { move: ReadMove; why: IssueWhy }>();
  for (const [key, wanted] of r.seen.wanted) {
    const issue = r.seen.issues.get(key);
    if (issue) whyByNumber.set(issue.number, wanted);
  }
  const out: Seen[] = [];
  for (const pull of r.seen.open) {
    const moves = movesOn(r, pull.head.ref, pull.body);
    if (!moves.length) continue;
    const opened = pull.created_at ?? listedAt.get(pull.number)?.created_at ?? iso;
    out.push({ kind: 'pin', number: pull.number, moves, opened, state: 'open' });
  }
  for (const item of r.seen.listed) {
    const seen =
      item.pull_request !== undefined
        ? await settledPullSeen(r, item, iso)
        : await issueSeen(r, item, iso, whyByNumber);
    if (seen) out.push(seen);
  }
  for (const acted of r.seen.acted.values()) if (acted.did === 'opened') out.push(acted.seen);
  pulls.saw(r.repo, 'pins', out);
  await recordDependabot(r, pulls, reads, log);
}

/**
 * Watches a repository's moves (`PIN_REPOS`): one pull request for each file's, or one issue for a move. Any other
 * repository is refused.
 */
export function pinWatch(deps: PinWatchDependencies, repo: string): Watch {
  const { github, reads, recorder, log, now = Date.now, source = treeSource(github), only = [], heads, actions } = deps;
  if (!PIN_REPOS.includes(repo)) throw new Error(`The pin watch does not move ${repo}'s pins.`);
  let last: number | undefined;
  /** The refusals kept, by the branch and the words, so each is recorded once a run; emptied as the run changes. */
  const kept = new Set<string>();
  /** What each move's waiting said, so it is said once a run; emptied as the run changes. */
  const said = new Set<string>();
  let keptFor: number | undefined;
  /**
   * A dry run's pull requests and issues, which GitHub never has: what it last recorded for each branch and issue, so
   * a pass records each once, and again only when what it would write changes.
   */
  const recorded = new Map<string, string>();

  const say = (key: string, about: object, message: string) => {
    if (said.has(key)) return;
    said.add(key);
    log.info({ repo, ...about }, message);
  };

  const refused = async (run: number, branch: string, error: BranchRefused | PatchRefused, number: number | null) => {
    const key = `${run} ${branch} ${error.message}`;
    if (kept.has(key)) return;
    kept.add(key);
    log.warn({ repo, branch, err: error }, 'the pin guard refused a pin move');
    if (!recorder) return;
    await recorder
      .record({
        repo,
        number,
        mechanism: 'github-guard',
        cause: error instanceof BranchRefused ? 'branch' : 'protected',
        action: `Commit a pin move to ${branch} in ${repo}`,
        output: error.message,
      })
      .catch((err: unknown) => log.error({ repo, branch, err }, 'could not keep a refusal'));
  };

  /**
   * A file's lines at a commit, from git's tree as the guard reads it, or undefined for one that is not an ordinary
   * file there: the watch's edit and the guard's reading of it are of the same file.
   */
  const linesAt = async (path: string, ref: string): Promise<string[] | undefined> => {
    try {
      const file = await source.file(repo, ref, path);
      if (!file || (file.mode !== '100644' && file.mode !== '100755')) return undefined;
      return file.text.split('\n');
    } catch (error) {
      if (error instanceof PatchRefused) return undefined;
      throw error;
    }
  };

  /** The commit a branch is at, or undefined when there is none. */
  const branchAt = async (branch: string): Promise<string | undefined> => {
    try {
      const { body } = await github.poll(repo, `/repos/${repo}/git/ref/heads/${branch}`, BRANCH);
      return body.object.sha;
    } catch (error) {
      if (error instanceof GitHubError && error.kind === 'not-found') return undefined;
      throw error;
    }
  };

  /** A pin on its line at another commit than the scan's: the same line's, as many times down the file. */
  const pinAt = async (pin: PinEdit, scanned: string, at: string): Promise<PinEdit> => {
    const [then = [], now = []] = await Promise.all([linesAt(pin.file, scanned), linesAt(pin.file, at)]);
    const same = (lines: string[]) => lines.flatMap((line, i) => (line === then[pin.line - 1] ? [i + 1] : []));
    return { ...pin, line: same(now)[same(then).indexOf(pin.line)] ?? 0 };
  };

  /**
   * Mends a pull request's label, and takes its head as the watch's own, for its queue, where this worker knows none
   * (it has started, or a request failed, since): only where the head is exactly what the guard gives back for the
   * day's moves on the commit it was made on, one of main's (`own-commit.ts`). Gives the head: the branch's own, as
   * GitHub's list of pull requests may name one a push since has moved.
   */
  const takeBack = async ({ number, labels }: Pull, asked: PinCommit): Promise<string | undefined> => {
    const { branch } = asked;
    if (!labels.some((l) => l.name === PIN_LABEL)) await actions.addLabels(repo, number, [PIN_LABEL]);
    const at = heads && (await branchAt(branch));
    if (!at || heads.get(repo, branch) !== undefined) return at;
    const { body } = await github.poll(repo, `/repos/${repo}/git/commits/${at}`, WRITTEN);
    const base = body.parents[0]?.sha ?? '';
    try {
      const pins = await Promise.all(asked.pins.map((pin) => pinAt(pin, asked.scanned, base)));
      const there = { ...asked, base, scanned: base, pins };
      const made = await pinChanges(repo, there, { ...source, head: async () => base });
      const whole = made.map((write) => ({ path: write.path, text: TEXT.decode(write.contents) }));
      if (!(await isOwnCommit(github, source, repo, asked.base, at, whole, base))) return at;
    } catch (error) {
      if (error instanceof BranchRefused || error instanceof PatchRefused) return at;
      throw error;
    }
    heads.set(repo, branch, at);
    log.info({ repo, number, branch, commit: at }, 'the pin branch is already the commit the watch would write');
    return at;
  };

  /**
   * Whether a head of the watch's that holds the day's edits is out of its check runs and due to be written again: the
   * pin queue last said so of this very head, the branch's own now (`checks-spent`: nothing else it says of a head, a
   * hold of Martin's among them, is written over), it was made on another commit than `main`'s head (`main`), and
   * `SPENT_REMAKE_MS` ago or more. Then, read now: the line is not stopped, and a required check has failed there
   * still, so a head Martin has since run again is left to its run. A head the queue has said nothing of since the
   * worker started, or a commit whose parent or time cannot be read, is left as it is.
   */
  const spent = async (number: number, at: string | undefined, main: string): Promise<boolean> => {
    if (at === undefined || deps.pulls?.said(repo, number, at)?.hold !== 'checks-spent') return false;
    const { body } = await github.poll(repo, `/repos/${repo}/git/commits/${at}`, WRITTEN);
    const [parent] = body.parents;
    if (body.parents.length !== 1 || parent?.sha === main) return false;
    if (!(now() - Date.parse(body.committer.date) >= SPENT_REMAKE_MS)) return false;
    return (await deps.level?.())?.stopped === false && (await deps.failed?.(repo, at)) === true;
  };

  /**
   * Who closed an issue or pull request: Martin (`MARTIN`, by his id), whose close alone holds a target back; the App
   * itself; or anyone else, whose close holds nothing.
   */
  const closedBy = async (number: number): Promise<'martin' | 'app' | 'other'> => {
    const { body } = await github.poll(repo, `/repos/${repo}/issues/${number}`, CLOSED_BY);
    if (body.closed_by?.id === MARTIN) return 'martin';
    return body.closed_by?.login === APP_LOGIN ? 'app' : 'other';
  };

  /**
   * The open pull requests from this repository's pin branches: the App's own, and anyone else's, which the watch
   * never writes under (`theirs`).
   */
  const openPulls = async (): Promise<{ own: Pull[]; theirs: Pull[] }> => {
    const own: Pull[] = [];
    const theirs: Pull[] = [];
    for (let page = 1; page <= PAGES; page++) {
      const { body } = await github.poll(repo, `/repos/${repo}/pulls?state=open&per_page=100&page=${page}`, PULLS);
      for (const p of body) {
        if (p.head.repo?.full_name !== repo || !p.head.ref.startsWith(PIN_PREFIX)) continue;
        (p.user?.login === APP_LOGIN ? own : theirs).push(p);
      }
      if (body.length < 100) return { own, theirs };
    }
    throw new GitHubError('malformed', `${repo} has more open pull requests than the pin watch reads.`);
  };

  /**
   * Which moves Martin closed a pull request of without merging it, by the marks that name them (`MADE_MARK`), whatever
   * else has changed in their files. One that anyone else closed holds nothing: the watch says who closed it.
   */
  const closedByMartin = async (pulls: readonly Pull[], marks: readonly string[]) => {
    const closed = new Map<string, number>();
    for (const pull of pulls) {
      const again = pull.merged_at ? [] : marks.filter((mark) => madeIn(pull).includes(mark));
      const by = again.length ? await closedBy(pull.number) : undefined;
      if (by === 'martin') for (const mark of again) closed.set(mark, pull.number);
      if (by === 'other')
        say(
          `closed by another ${pull.number}`,
          { branch: pull.head.ref, number: pull.number },
          'someone but Martin closed this pin pull request: the watch opens its move again',
        );
    }
    return closed;
  };

  /** Whether a commit is in `main`'s history at a head: GitHub's merge base of the two is the commit itself. */
  const inMain = async (commit: string, head: string): Promise<boolean> => {
    try {
      const { body } = await github.poll(repo, `/repos/${repo}/compare/${commit}...${head}?per_page=1`, MERGE_BASE);
      return body.merge_base_commit.sha === commit;
    } catch (error) {
      // A commit GitHub no longer has is in nobody's history.
      if (error instanceof GitHubError && error.kind === 'not-found') return false;
      throw error;
    }
  };

  /**
   * Which of a group's moves were undone on `main`, by their marks, each with the merged pull request that made it: one
   * of the App's from either of its files' branches names the very move (`MADE_MARK`), and its merge is still in
   * `main`'s history. That the watch can make the move again at all says `main` holds what it moved from, so `main`
   * took the move and someone put it back. Read from GitHub, so a restart finds the same.
   */
  const undoneOn = async (pulls: readonly Pull[], marks: readonly string[], head: string) => {
    const undone = new Map<string, number>();
    for (const pull of pulls) {
      if (!pull.merged_at || !pull.merge_commit_sha) continue;
      const again = marks.filter((mark) => madeIn(pull).includes(mark) && !undone.has(mark));
      if (!again.length || !(await inMain(pull.merge_commit_sha, head))) continue;
      for (const mark of again) undone.set(mark, pull.number);
    }
    return undone;
  };

  /**
   * The App's `pin` issues, the newest for each key, open before closed. Every item of the App's listed, its pull
   * requests too, is kept in `listed` for the read `pulls`.
   */
  const pinIssues = async (listed: Issue[] = []): Promise<Map<string, Issue>> => {
    const out = new Map<string, Issue>();
    for (let page = 1; page <= PAGES; page++) {
      const { body } = await github.poll(
        repo,
        `/repos/${repo}/issues?state=all&labels=${PIN_LABEL}&per_page=100&sort=created&direction=asc&page=${page}`,
        ISSUES,
      );
      for (const issue of body) {
        if (issue.user?.login === APP_LOGIN) listed.push(issue);
        if (issue.pull_request !== undefined || issue.user?.login !== APP_LOGIN) continue;
        const key = ISSUE_MARK.exec(issue.body ?? '')?.[1];
        // The newest of the App's for a key, open before closed.
        const seen = key ? out.get(key) : undefined;
        if (key && (seen?.state !== 'open' || issue.state === 'open')) out.set(key, issue);
      }
      if (body.length < 100) return out;
    }
    throw new GitHubError('malformed', `${repo} has more pin issues than the pin watch reads.`);
  };

  /**
   * What a pass that makes nothing says for the read `pulls` (told no move, a day it could not read, a scan that wrote
   * no moves): the pin pull requests and issues of the App's as GitHub lists them, by the moves their marks name.
   */
  const recordLists = async (read?: Moves) => {
    if (!deps.pulls) return;
    const listed: Issue[] = [];
    const [{ own: open }] = await Promise.all([openPulls(), pinIssues(listed)]);
    await recordPass(
      { github, repo, at: now(), read, seen: { ...NOTHING_DONE, open, listed } },
      deps.pulls,
      reads,
      log,
    );
  };

  // The moves it was told to take: nothing else of the App's is closed as gone.
  const every = only === '*';
  const named = new Set(every ? [] : only);
  const toldWait = (wait: ReadWaiting) => every || named.has(wait.name);
  let toldNothing = false;
  const stamp = () => new Date(now()).toISOString();

  /** The day a pass reads and what it reads of GitHub; undefined when it takes nothing today. */
  const begin = async (): Promise<Pass | undefined> => {
    if (!every && !named.size) {
      if (!toldNothing) log.info({ repo }, 'the pin watch was told no move (PIN_WATCH_ONLY): it takes none');
      toldNothing = true;
      await recordLists();
      return undefined;
    }
    let read: Moves;
    try {
      read = await reads.moves(repo);
    } catch (error) {
      // A day that cannot be read is not the pull requests: what GitHub lists of them is still said.
      await recordLists().catch((err: unknown) => log.warn({ repo, err }, 'could not read the pin pull requests'));
      throw error;
    }
    const taken = every ? read.moves : read.moves.filter((move) => named.has(move.name));
    const day: Moves = { ...read, moves: taken };
    // What a gone move's issue may be closed by: a named move's key, unless a move it was not told to take has that key
    // too (a name folds to its key, so another name can share it), and every taken move's.
    const others = new Set(read.moves.filter((move) => !taken.includes(move)).map(issueKey));
    const ownIssues = new Set([
      ...[...named].map((name) => segmentOf(name)).filter((key) => !others.has(key)),
      ...taken.map(issueKey),
    ]);
    if (!day.file) {
      say(
        `no file ${day.run.id}`,
        { run: day.run.id },
        'the scan wrote no moves: the pin watch waits for a run that did',
      );
      await recordLists(day);
      return undefined;
    }
    const listed: Issue[] = [];
    const [{ own: open, theirs }, issues] = await Promise.all([openPulls(), pinIssues(listed)]);
    const head = await source.head(repo);
    const run = day.run.id;
    if (keptFor !== run) {
      kept.clear();
      said.clear();
      keptFor = run;
    }
    say(
      `scope ${run}`,
      {
        run,
        only: every ? '*' : [...named],
        taken: taken.length,
        leftAlone: read.moves.length - taken.length,
        unknown: [...named].filter((name) => !read.moves.some((move) => move.name === name)),
      },
      READ_THE_SCAN,
    );
    return {
      read,
      day,
      images: day.file.scanned,
      run,
      head,
      scanned: day.run.headSha,
      open,
      theirs,
      issues,
      listed,
      ownIssues,
      rides: new Set(riding(read.moves, read.made)),
      keep: new Set(),
      wanted: new Map(),
      groups: new Map(),
      waits: new Map(),
      writtenOf: new Map(),
      waitsYoung: new Set(),
      acted: new Map(),
      again: false,
    };
  };

  /** A move's edits, from each pin's line at main's head; as the scan read it, and it waits, where the two differ. */
  const editsAt = async (
    pass: Pass,
    move: ReadMove,
    target: Target,
  ): Promise<{ edits: PinEdit[]; waits: boolean } | { why: string }> => {
    const edits: PinEdit[] = [];
    let waits = false;
    for (const file of filesOf(move)) {
      const [atHead, atScan] = await Promise.all([linesAt(file, pass.head), linesAt(file, pass.scanned)]);
      if (!atHead || !atScan) return { why: `${file} is not a file the watch can read` };
      for (const pin of move.pins.filter((each) => each.file === file)) {
        const line = atHead[pin.line - 1];
        waits ||= line === undefined || line !== atScan[pin.line - 1];
        // The line must be the move's own pin, by the check the review gate makes the move again by.
        const edit = ownEdit(move, pin, waits ? atScan : atHead, target, pass.images);
        if (!('reason' in edit)) edits.push(edit);
        else if (!waits) return { why: edit.reason };
      }
    }
    return { edits, waits };
  };

  /** A move the watch writes on its pins' lines: carried in its branch's group, or its issue, refused, or waiting. */
  const takeWritten = async (pass: Pass, move: ReadMove, byPlace: ReadonlyMap<string, ReadMove[]>) => {
    const branch = branchOf(move);
    const target = readTarget(move.to);
    if (!target || !WRITABLE.has(target.kind)) {
      want(pass, move, `its target, ${move.to || 'none'}, ${NOT_WRITABLE}`);
      return;
    }
    const twice = [...new Set(move.pins.flatMap((pin) => byPlace.get(`${pin.file}:${pin.line}`) ?? []))];
    if (twice.length > 1) {
      pass.keep.add(branch);
      const error = new PatchRefused(
        'protected',
        `Moves ${twice.map((m) => m.name).join(' and ')} name one line: neither is the one move of that pin.`,
      );
      await refused(pass.run, branch, error, pass.open.find((p) => p.head.ref === branch)?.number ?? null);
      return;
    }
    const found = await editsAt(pass, move, target);
    if ('why' in found) {
      want(pass, move, found.why);
      return;
    }
    if (found.waits) {
      pass.keep.add(branch);
      say(
        `waits ${pass.run} ${move.name} ${pass.head}`,
        { move: move.name, branch, head: pass.head },
        'a pin’s line has changed since the scan: the move waits for the next',
      );
    }
    const into = found.waits ? pass.waits : pass.groups;
    into.set(branch, [...(into.get(branch) ?? []), { move, edits: found.edits }]);
  };

  /**
   * What the pin step refused of a group: a told move's issue, in the watch's words, and the step's own words in the
   * log, where the public cannot read. One refused as young asks nothing of anyone: no issue. Whether one was young.
   */
  const stepRefusals = (pass: Pass, made: MadeGroup, moves: readonly ReadMove[], told: readonly ReadMove[]) => {
    let young = false;
    for (const refusal of made.refused) {
      const move = moves.find((each) => each.index === refusal.move);
      if (!move) continue;
      const kind = kindOf(refusal);
      if (kind === 'young') {
        young = true;
        pass.waitsYoung.add(issueKey(move));
      }
      // Its issue only for a move told: the issue of one not told is never opened, updated or closed.
      else if (told.includes(move)) want(pass, move, STEP_REFUSED, kind, pastOf(refusal));
      if (said.has(`refused ${pass.run} ${refusal.move}`)) continue;
      said.add(`refused ${pass.run} ${refusal.move}`);
      log.warn(
        { repo, move: refusal.move, mark: move.mark, reason: refusal.reason },
        'the scan’s pin step could not make a move: it waits',
      );
    }
    return young;
  };

  /** What the step wrote, and whether each file it wrote is the same at main's head as on the commit it read. */
  const wroteOf = async (pass: Pass, made: MadeGroup): Promise<{ same: boolean; wrote: Wrote[] }> => {
    let same = true;
    const wrote: Wrote[] = [];
    for (const file of made.changed) {
      const [atHead, atScan] = await Promise.all([
        source.file(repo, pass.head, file.path),
        source.file(repo, pass.scanned, file.path),
      ]);
      if (!atHead || !atScan || atHead.text !== atScan.text) same = false;
      wrote.push({ path: file.path, before: atScan?.text ?? '', after: file.text });
    }
    return { same, wrote };
  };

  /**
   * A group the pin step makes: what the scan made of it, committed whole, its files written for every move in it,
   * once each file it wrote is the same at main's head. A move the step refused is the one thing of its group that
   * waits.
   */
  const takeMade = async (pass: Pass, branch: string, told: readonly ReadMove[]) => {
    const [first] = told;
    if (!first) return;
    const { run, head } = pass;
    const moves = pass.read.moves.filter(
      (move) => pass.rides.has(move) && madeByStep(move) && branchOf(move) === branch,
    );
    const made = pass.day.made?.groups.find((group) => groupKey(group) === groupKey(groupOf(first)));
    if (!made) {
      pass.keep.add(branch);
      say(
        `unmade ${run} ${branch}`,
        { branch, moves: moves.map((move) => move.index) },
        'the scan made none of these moves with the pin step: they wait for a run that does',
      );
      return;
    }
    const young = stepRefusals(pass, made, moves, told);
    const taken = moves.map((move) => move.index).filter((index) => !made.refused.some((r) => r.move === index));
    if (JSON.stringify(taken) !== JSON.stringify(made.moves)) {
      pass.keep.add(branch);
      say(
        `unlike ${run} ${branch}`,
        { branch, taken, made: made.moves },
        'the scan made other moves here than the watch takes: they wait for a run that made these',
      );
      return;
    }
    if (young) {
      // Whatever stands on the branch stays: a pull request that carries the move alone is neither closed today
      // nor opened again once the move is made.
      pass.keep.add(branch);
      say(
        `young ${run} ${branch}`,
        { branch },
        'the scan’s pin step holds a move here until what it resolves has waited its days: it waits for a later scan, and its pull request is left open',
      );
    }
    if (!made.moves.length) return;
    if (!made.changed.length) {
      say(`empty ${run} ${branch}`, { branch }, 'the scan’s pin step wrote nothing for these moves: main has them');
      return;
    }
    const { same, wrote } = await wroteOf(pass, made);
    const stray = strays(
      moves.filter((move) => made.moves.includes(move.index)),
      wrote,
    );
    if (stray) {
      pass.keep.add(branch);
      say(
        `strays ${run} ${branch}`,
        { branch, stray },
        'the scan’s pin step wrote a file these moves do not write: they wait for a run that writes theirs alone',
      );
      return;
    }
    if (!same) {
      pass.keep.add(branch);
      say(
        `waits ${run} ${branch} ${head}`,
        { branch, head },
        'a file the scan’s pin step wrote has changed since: its moves wait for the next scan',
      );
    }
    (same ? pass.groups : pass.waits).set(
      branch,
      made.moves.flatMap((index) => moves.filter((move) => move.index === index)).map((move) => ({ move, edits: [] })),
    );
    pass.writtenOf.set(branch, { made, files: made.changed });
  };

  /** Each move the watch can write today, by its branch, and those the pin step makes, which the scan made. */
  const takeGroups = async (pass: Pass) => {
    const byPlace = sharedLines(pass);
    const stepped = new Map<string, ReadMove[]>();
    for (const move of pass.day.moves.filter((each) => pass.rides.has(each))) {
      if (!madeByStep(move)) {
        await takeWritten(pass, move, byPlace);
        continue;
      }
      const branch = branchOf(move);
      stepped.set(branch, [...(stepped.get(branch) ?? []), move]);
    }
    for (const [branch, told] of stepped) await takeMade(pass, branch, told);
  };

  /**
   * A move whose merge was undone on main is left unmade, said once and as its issue, and so, with no issue, is one
   * Martin closed on its files' other branch; the rest of its files' moves go on, but for a group the pin step made,
   * which is committed whole or not at all.
   */
  const leaveUndone = async (pass: Pass, branch: string, carried: readonly Carried[]) => {
    // A branch whose closed pull requests are not read whole may hide Martin's close or an undone merge: nothing is
    // made there, its open pull request is left as it is, and each of its moves says so as its issue.
    const { pulls, whole } = await closedPins(github, repo, branch, PULLS, CLOSED_PAGES);
    if (!whole) {
      if (!said.has(`history ${branch}`))
        log.warn(
          { repo, branch, pages: CLOSED_PAGES },
          'the pin branch has more closed pull requests than the watch reads: the watch makes no move there',
        );
      said.add(`history ${branch}`);
      wantAll(pass, carried, HISTORY_UNREAD);
      pass.keep.add(branch);
      pass.groups.delete(branch);
      return;
    }
    const written = pass.writtenOf.get(branch);
    const made = madeOf(carried, written);
    const marks = made.map((each) => each.mark);
    const undone = await undoneOn(pulls, marks, pass.head);
    const others = pulls.filter((pull) => pull.head.ref !== branch);
    const stopped = new Map([...(await closedByMartin(others, marks)), ...undone]);
    if (!stopped.size) return;
    const left = new Map(made.flatMap(({ mark, move }) => (stopped.has(mark) ? [[move, undone.get(mark)]] : [])));
    for (const { move } of carried.filter((each) => left.has(each.move.index))) {
      const merged = left.get(move.index);
      if (merged && pass.day.moves.includes(move)) want(pass, move, REVERTED);
      say(
        `undone ${nameOf(move)} ${move.to}`,
        { move: move.lockfile ? move.index : move.name, branch, merged },
        `${merged ? 'this move’s merge was undone on main' : 'Martin closed this move on its files’ other branch'}: the watch leaves it unmade until its target changes`,
      );
    }
    const rest = carried.filter((each) => !left.has(each.move.index));
    if (written) wantAll(pass, rest, WITH_REVERTED);
    if (written || !rest.length) pass.groups.delete(branch);
    else pass.groups.set(branch, rest);
  };

  /**
   * Whether a group's open pull request is committed to: its branch at a head the watch did not write, or one that
   * holds the day's edits but conflicts with main or is out of its check runs. Its label and words are mended first.
   */
  const writesAgain = async (
    pass: Pass,
    existing: Pull,
    asked: PinCommit,
    words: { title: string; body: string },
    holds: boolean,
  ): Promise<boolean> => {
    const { branch } = asked;
    const { title, body } = words;
    // At any commit but the one the watch wrote, it writes its own again, and its queue adds nothing meanwhile.
    const at = await takeBack(existing, asked);
    const ours = at === heads?.get(repo, branch);
    // The description first, so the review run the commit's push starts reads the moves it carries. The head is
    // forgotten before it names other edits, which are not made until the commit lands.
    if (!holds) heads?.delete(repo, branch);
    if (existing.title !== title || (existing.body ?? '') !== body)
      await actions.updatePullRequest(repo, existing.number, { title, body });
    if (!ours) {
      log.warn(
        { repo, number: existing.number, branch },
        'the pin branch is not at the commit the watch wrote: the watch writes its own again',
      );
      return true;
    }
    if (!holds) return true;
    const { body: pull } = await github.poll(repo, `/repos/${repo}/pulls/${existing.number}`, PULL);
    if (pull.mergeable === false) return true;
    if (!(await spent(existing.number, at, pass.head))) return false;
    log.info(
      { repo, number: existing.number, branch, head: at },
      'the pin pull request’s head is out of its check runs, a day old, and main has moved: the watch writes it again on main’s head',
    );
    return true;
  };

  /**
   * Whether a group with no open pull request is committed to: not where Martin closed each of its moves, nor on a
   * branch someone else's pull request stands on, which GitHub would refuse a second pull request from.
   */
  const writesNew = async (pass: Pass, branch: string, carried: readonly Carried[]) => {
    const marks = madeOf(carried, pass.writtenOf.get(branch)).map((each) => each.mark);
    const { pulls } = await closedPins(github, repo, branch, PULLS, CLOSED_PAGES);
    const closed = await closedByMartin(pulls, marks);
    if (marks.length && marks.every((mark) => closed.has(mark))) {
      say(
        `closed ${branch}`,
        { branch },
        'Martin closed this pull request: the watch waits for the day’s moves there to change',
      );
      return false;
    }
    const other = pass.theirs.find((p) => p.head.ref === branch);
    if (!other) return true;
    const error = new BranchRefused(
      `Pull request #${other.number}, which the App did not open, is open from ${branch}: the pin watch writes no branch another's pull request stands on.`,
    );
    await refused(pass.run, branch, error, other.number);
    wantAll(pass, carried, BRANCH_HELD);
    return false;
  };

  /** The group's commit on main's head, through the guard; undefined where the guard refused it or main moved. */
  const commitGroup = async (pass: Pass, asked: PinCommit, number: number | null): Promise<string | undefined> => {
    try {
      return await actions.commitPins(repo, asked);
    } catch (error) {
      if (error instanceof BranchRefused || (error instanceof PatchRefused && error.kind === 'protected')) {
        await refused(pass.run, asked.branch, error, number);
        return undefined;
      }
      if (error instanceof GitHubError && error.kind === 'conflict') {
        // main moved since the pass read it: the next pass reads it again.
        pass.again = true;
        log.info(
          { repo, branch: asked.branch, err: error },
          'main moved while the pin watch wrote a move: tries again',
        );
        return undefined;
      }
      throw error;
    }
  };

  /**
   * The group's pull request, opened. An open that fails costs this branch alone, and the pass goes on: thrown, it
   * would end the pass before it was marked as made, and the next poll would commit to the branch again.
   */
  const openPull = async (pass: Pass, branch: string, words: Words, carried: readonly Carried[], commit: string) => {
    try {
      const made = await actions.openPullRequest(repo, {
        head: branch,
        base: 'main',
        title: words.title,
        body: words.body,
        labels: [PIN_LABEL],
      });
      log.info({ repo, number: made.number, commit, moves: carried.length }, 'opened a pin pull request');
      const at = stamp();
      pass.acted.set(made.number, {
        at,
        did: 'opened',
        seen: {
          kind: 'pin',
          number: made.number,
          moves: pullMoves(carried.map(({ move }) => pullMove(move))),
          opened: at,
          state: 'open',
        },
      });
    } catch (error) {
      if (error instanceof BranchRefused || (error instanceof PatchRefused && error.kind === 'protected')) {
        await refused(pass.run, branch, error, null);
      } else if (error instanceof GitHubError && !PASSING.includes(error.kind)) {
        await refused(
          pass.run,
          branch,
          new BranchRefused(`GitHub refused a pull request from ${branch} into main: ${error.message}`),
          null,
        );
      } else if (error instanceof GitHubError) {
        // A limit or an outage: nothing is refused, and the next pass opens it.
        log.warn({ repo, branch, commit, err: error }, 'the pin pull request was not opened yet: tries next pass');
        return;
      } else {
        throw error;
      }
      wantAll(pass, carried, OPEN_REFUSED);
    }
  };

  /** The commit the guard is asked for of a group. */
  const askedOf = (pass: Pass, branch: string, carried: readonly Carried[], message = ''): PinCommit => {
    const files = pass.writtenOf.get(branch)?.files;
    const { head: base, scanned } = pass;
    return { branch, base, scanned, message, pins: editsOf(carried), ...(files ? { files } : {}) };
  };

  /** The open pull requests whose moves all wait: nothing is written to their branches. */
  const takeWaiting = async (pass: Pass) => {
    for (const pull of pass.open) {
      const carried = pass.groups.has(pull.head.ref) ? undefined : pass.waits.get(pull.head.ref);
      if (carried) await takeBack(pull, askedOf(pass, pull.head.ref, carried));
    }
  };

  /** A group's pull request: committed on main's head and opened, or moved to the day's moves. */
  const writeGroup = async (pass: Pass, branch: string, carried: readonly Carried[]) => {
    pass.keep.add(branch);
    const existing = pass.open.find((p) => p.head.ref === branch);
    const written = pass.writtenOf.get(branch);
    const hash = written ? writtenHash(written.files) : editsHash(editsOf(carried));
    const title = written ? madeTitle(written) : pullTitle(carried);
    const body = written ? madeBody(carried, written, pass.day) : pullBody(carried, pass.day);
    const fingerprint = `${title}\n${hash}`;
    if (!existing && actions.dryRun && recorded.get(branch) === fingerprint) return;
    /** Whether its branch already holds these edits: only its words, a conflict with main, and a head out of its check runs, are then left. */
    const holds = EDITS_MARK.exec(existing?.body ?? '')?.[1] === hash;
    const asked = askedOf(pass, branch, carried, title);
    const goes = existing
      ? await writesAgain(pass, existing, asked, { title, body }, holds)
      : await writesNew(pass, branch, carried);
    if (!goes) return;
    heads?.delete(repo, branch);
    const commit = await commitGroup(pass, asked, existing?.number ?? null);
    if (commit === undefined) return;
    recorded.set(branch, fingerprint);
    heads?.set(repo, branch, commit);
    if (!existing) {
      await openPull(pass, branch, { title, body }, carried, commit);
      return;
    }
    log.info(
      { repo, number: existing.number, commit },
      holds ? 'made the pin moves again on main' : 'moved the pin pull request to the day’s moves',
    );
  };

  // Told only some moves, the watch closes a pull request only when every move it carries is among them, by the mark
  // the watch wrote in its description.
  const own = (pull: Pull) => {
    const carries = carriedBy(pull.body);
    return carries.length > 0 && carries.every((name) => toldIn(named, name));
  };

  /**
   * A pull request with no move left: closed, with a sentence. A move the scan holds for its wait is not gone: it
   * lists again once the day has passed, so what stands for it stays as it is.
   */
  const closeGonePulls = async (pass: Pass) => {
    const held = heldBy(pass.read.waiting);
    for (const pull of pass.open) {
      if (pass.keep.has(pull.head.ref) || !(every || own(pull))) continue;
      const carries = carriedBy(pull.body);
      const waits = carries.filter((name) => held.content.has(name));
      if (waits.length) {
        say(
          `held ${pass.run} ${pull.number}`,
          { number: pull.number, branch: pull.head.ref, moves: waits },
          'the scan holds a move of this pull request until its release has waited its days: it is left open for the scan that lists it',
        );
        continue;
      }
      const noBetter = carries.filter((name) => held.noBetter.has(name));
      await actions.closePullRequest(repo, pull.number, goneSentence(pass.day, noBetter));
      pass.acted.set(pull.number, { at: stamp(), did: 'closed' });
      heads?.delete(repo, pull.head.ref);
      log.info({ repo, number: pull.number }, 'closed a pin pull request with no move left');
    }
  };

  /** A move's issue: opened once, updated, and opened again unless Martin closed it for the same target. */
  const writeIssue = async (pass: Pass, key: string, issue: Wanted) => {
    const found = pass.issues.get(key);
    if (!found) {
      if (actions.dryRun && recorded.get(`issue ${key}`) === `${issue.title}\n${issue.body}`) return;
      recorded.set(`issue ${key}`, `${issue.title}\n${issue.body}`);
      const number = await actions.openIssue(repo, { title: issue.title, body: issue.body, labels: [PIN_LABEL] });
      log.info({ repo, number, key }, 'opened a pin issue');
      const at = stamp();
      pass.acted.set(number, {
        at,
        did: 'opened',
        seen: {
          kind: 'issue',
          number,
          moves: [pullMove(issue.move)],
          opened: at,
          state: 'open',
          issue: issue.why.issue,
          ...(issue.why.refusal ? { refusal: issue.why.refusal } : {}),
        },
      });
      return;
    }
    if (found.state !== 'open') {
      const same = TARGET_MARK.exec(found.body ?? '')?.[1] === targetMark(issue.target);
      if (same && (await closedBy(found.number)) === 'martin') return;
      await actions.reopenIssue(
        repo,
        found.number,
        same
          ? `${RunText(pass.day)} lists this move again.`
          : `${RunText(pass.day)} lists this move again, to a later target.`,
      );
      pass.acted.set(found.number, { at: stamp(), did: 'reopened' });
    }
    if ((found.body ?? '') !== issue.body || found.title !== issue.title)
      await actions.updateIssue(repo, found.number, { title: issue.title, body: issue.body });
  };

  /** The issue of a move that is gone, closed; one held for its wait stays, unless every target held ends it. */
  const closeGoneIssues = async (pass: Pass) => {
    for (const [key, issue] of pass.issues) {
      if (issue.state !== 'open' || pass.wanted.has(key) || !(every || pass.ownIssues.has(key))) continue;
      const waits = pass.read.waiting.filter((each) => each.why === 'content' && issueKey(each) === key);
      const ended = waits.length > 0 && waits.every((each) => endedBy(issue.body, each.to));
      if (waits.length && !ended) continue;
      await actions.closeIssue(
        repo,
        issue.number,
        'completed',
        issueGoneSentence(pass.day, ended, pass.waitsYoung.has(key)),
      );
      pass.acted.set(issue.number, { at: stamp(), did: 'closed' });
      log.info({ repo, number: issue.number, key }, 'closed a pin issue whose move is gone');
    }
  };

  return async () => {
    if (last !== undefined && now() - last < PASS_MS) return;
    const pass = await begin();
    if (!pass) {
      last = now();
      return;
    }
    // A Critical's fix inside its wait, of a pin told, is told the day it is found (rule 4); a move's own issue after.
    for (const wait of pass.read.waiting.filter((each) => isCriticalWait(each) && toldWait(each)))
      want(pass, waitAsMove(wait, repo), STEP_REFUSED, 'young');
    for (const move of pass.day.moves) if (ISSUE_LANES.has(move.lane)) want(pass, move);
    await takeGroups(pass);
    for (const [branch, carried] of [...pass.groups]) await leaveUndone(pass, branch, carried);
    for (const [branch, carried] of pass.groups) await writeGroup(pass, branch, carried);
    await takeWaiting(pass);
    await closeGonePulls(pass);
    for (const [key, issue] of pass.wanted) await writeIssue(pass, key, issue);
    await closeGoneIssues(pass);
    // A dry run's own pull requests and issues are none GitHub has: what it read of GitHub's is all that is said.
    if (deps.pulls) {
      const { open, listed, groups, wanted, issues } = pass;
      const seen = { open, listed, groups, wanted, issues, acted: actions.dryRun ? new Map() : pass.acted };
      await recordPass({ github, repo, at: now(), read: pass.read, seen }, deps.pulls, reads, log);
    }
    last = pass.again ? undefined : now();
  };
}

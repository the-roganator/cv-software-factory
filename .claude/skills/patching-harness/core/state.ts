/**
 * What a run observes, the shape a run's `state.json` keeps: the scans it stands on, each test's `Seen` (the moves the
 * scan made for it, its pull requests and issues, whether it is deployed), and what the run's own steps did (its reset,
 * the line's word, a revert, a restart). The harness fills it from GitHub and the scratch cluster, the simulation from
 * its own; the verdict (`verdict.ts`) reads it alone. Its shape is every recorded run's, so a run kept months ago is
 * judged again as it was.
 */
import type { Baseline, DuplicateFacts, MovesFile } from '../bin/decide.ts';
import { WAITING_KEY } from '../bin/decide.ts';
import { FACTORY, simulationAlone, type Test } from './catalogue.ts';
import type { DeployHeld } from './deploy-held.ts';

/** A lockfile's move's mark, as a pin pull request's description names it in place of the public name (made.ts). */
export const MARK = /^[0-9a-f]{12}$/;
/** Whether a move's public name is a lockfile's, which names no package. */
export const lockfileMove = (name: string) => name.startsWith('a package in ');

export interface Scan {
  id: number;
  createdAt: string;
  conclusion?: string;
  moves?: Move[];
  /** What its `moves.json` lists as waiting (decide.ts's `WAITING_KEY`); undefined for a scan that does not say. */
  waiting?: unknown;
}
/** A scan as decide.ts reads one: its id, its moves and what it says waits. */
export const fileOf = (scan: Scan): { id: number } & MovesFile => ({
  id: scan.id,
  ...(scan.moves ? { moves: scan.moves } : {}),
  ...(scan.waiting === undefined ? {} : { [WAITING_KEY]: scan.waiting }),
});
/** The scans a move within its major is followed by, oldest first, as far as each was read. */
export const scansAfter = (state: State, seen: Seen | undefined) =>
  [seen?.majorScan, state.scan2, state.scan3].filter((scan): scan is Scan => Boolean(scan?.moves)).map(fileOf);
export interface Move {
  name: string;
  lane: string;
  from: string;
  to: string;
  pins: { file: string }[];
  lockfile?: boolean;
  /** Whether its target is on another major than its pin. */
  major?: boolean;
  clears?: Record<string, number>;
}
export interface Pull {
  number: number;
  state: string;
  author: string;
  title: string;
  createdAt: string;
  mergedAt?: string;
  mergeCommit?: string;
  head: string;
  /** Its branch, and the moves its description marks or its title names (`pinMoves`). */
  branch?: string;
  carries?: string[];
  files: string[];
  red: string[];
  pending: string[];
  rule?: string | undefined;
  gatePending?: string | undefined;
  gateWords?: string | undefined;
  touched: string[];
  queuedBy?: string | undefined;
  queuedAt?: string | undefined;
}
/**
 * What a pull request's timeline says of the recoveries, for a test that asks: its head's run of its
 * checks (`Checks-run:`), each time the App wrote its head again for one, the App's out-of-tries comments, and the
 * merge queue's adds and removals.
 */
export interface Timeline {
  head: string;
  checksRun: number;
  rewrites: { at: string; run: number }[];
  /** The App's comment that a head's checks are out of runs, with the head it names. */
  spentRuns: { at: string; head: string }[];
  /** The App's comment that the merge queue took a head out too often. */
  spentQueue: { at: string; head: string }[];
  adds: { at: string; by: string }[];
  /** GitHub's reason, lower-case: `failed_checks`, `merged`, … */
  removals: { at: string; reason: string }[];
}
export interface Seen {
  moves: Move[];
  missing: string[];
  pulls: Pull[];
  issues: number[];
  deployedAt?: string;
  notDeployed?: string | undefined;
  timeline?: Timeline;
  /** For a test with `removes`: each line, whether the pull request's diff takes it out ('moved'), or not. */
  removed?: string[];
  /** For a test that ends as an issue: when the run first saw the issue with no pull request beside it. */
  issuedAt?: string | undefined;
  /** Why the test has failed for good before its limit (`certainFail`), once it has. */
  certain?: string | undefined;
  /** For a test with `calls`: why the caller's pins are not one commit of the called repository's main, or '' when they are. */
  pinned?: string | undefined;
  /** For a test with `unread`: what the scan's run left and said, and the open alerts at the image's file. */
  unread?: { artifacts: string[]; said: string[]; alertsBefore?: number; alertsAfter?: number };
  /**
   * For a test that must not merge: the first head at which its hold was decided (`decidedHeld`), and when. From then
   * the test stays held unless the hold is broken (decide.ts's `holdBroken`), whatever a later head still waits for.
   */
  heldAt?: { head: string; at: string };
  /**
   * The App's pull request for its major, opened after its own merged, on its files' `-major-` branch or, where it
   * clears a Critical, their own. For a test with `majorHeld` the newest; for one with `thenMajor` whose major merged
   * before the confirming scan, that one.
   */
  major?: Pull | undefined;
  /**
   * For a test with `thenMajor` whose major merged before the confirming scan: the scan of `main`, after its own merge,
   * that listed the major the App then opened `major` for. The confirming scan can no longer list it.
   */
  majorScan?: Scan | undefined;
  /**
   * For a test with `deployHeld` (W6): the newest of the App's deploy pull requests for a build of its move's merge, as
   * the last look read it.
   */
  deploy?: Pull | undefined;
  /** The pull request and first head its major's hold was decided at (`majorsLook`): a newer one is decided afresh. */
  majorHeldAt?: { number: number; head: string; at: string };
  /** For a test with `says`: whether each issue found is the App's and says it. */
  issueSays?: boolean;
  /** For a test with `duplicate`: Dependabot's pull request, and those of its that main lacks the lines of. */
  duplicate?: DuplicateFacts | undefined;
  /** For a test with `beside`: Dependabot's pull request for the same pin, if there is one. */
  besideOf?: DuplicateFacts | undefined;
  /** For a test with `duplicate`: the lines Dependabot's diff adds and those the App's merged move added. */
  duplicateLines?: { theirs: string[]; ours: string[] };
  leftAlone?: DuplicateFacts[];
  /**
   * For a routine update that rides after its group's fixes (decide.ts's `ridesAfter`): the fixes' pull requests on its
   * branch, when the last of them merged once none is open, the first scan of `main` after that merge, and the pin watch's first read of it or a
   * later scan, by its log (decide.ts's `watchRead`). Its clock counts from that read, as a run's from the scan the
   * worker is started on: nobody starts the worker again for it, and the watch reads a new scan once an hour.
   */
  rides?: {
    fixes: number[];
    merged?: string;
    scan?: { id: number; createdAt: string };
    read?: { at: string; run: number };
  };
}
export interface State {
  id: string;
  campaign: 'factory' | 'app';
  /**
   * For a test that stands on young.ts's set-up of the day (37, 38): the lockfile's entry its pull request must take
   * out, as the pre-flight read it, kept with the run so one read or carried on later is judged by it too.
   */
  young?: Record<string, { file: string; lines: string[] }> | undefined;
  /** The one test an app run is. */
  test?: string | undefined;
  /** An app run's forgeries beside its test (`app <test> --with X1a,X1b`): judged from the same scan, by the gate alone. */
  with?: string[] | undefined;
  startedAt?: string;
  /** W5: the report, the store's restart, and what came of them. */
  restart?: {
    at: string;
    posted: number;
    restarted: boolean;
    inbox: number;
    arrivedS?: number;
    errors: string[];
    unhealthy: string[];
    /** How long the store's pod was kept away, in seconds, and what the log watcher's log says of it. */
    awayS?: number;
    watcher?: { away: boolean; back: boolean };
  };
  limitMin: number;
  flags: string[];
  /** The pass the run is of (confirm.sh's folder, by name, as PATCHING_PASS), and the baseline it stood on, as built. */
  pass?: string | undefined;
  baseline?: Baseline;
  /** A small run: the only tests this run stands for (`--only 1,2,N4`). The rest are not run, and not judged from it. */
  only?: string[] | undefined;
  resetAt?: string | undefined;
  /**
   * The reset's own push, which the scan its run stands on is found by: when it began, and `main`'s commit before and
   * after it. A reset that found `main` at the baseline has the two the same, and pushed nothing.
   */
  reset?: { startedAt: string; before: string; after: string } | undefined;
  scan1?: Scan | undefined;
  /**
   * The first scan after the run's reset, when the run stands on the one after it: with no state to read, it lists no
   * image or chart whose content it first saw that day, and `scan1` reads the state it left, its sightings put back.
   */
  scan0?: Scan | undefined;
  /**
   * The days the copy's scan puts each sighting back once it has judged (`SCRATCH_CONTENT_SEEN_DAYS_AGO`), the waits in
   * its moves.json with them: with it, test 28 reads the day the first scan says a wait ends as days from its sighting.
   */
  contentSeenDaysAgo?: number | undefined;
  /** A scan after the confirming one: after test 27's revert, or for a major a move within it must be followed by. */
  scan3?: Scan | undefined;
  /** The reset held the pin watch at no move (`at`), and the run gave it the batch's once its scan was in (`released`). */
  held?: { at: string; released?: string };
  /** The run found the line stopped and set it running, with new work off, for the worker to queue. */
  idledAt?: string;
  /** Test 25: the review that asks for changes, the head it was posted on and the required checks running then. */
  review?: { number: number; head: string; at: string; pending: string[] };
  /**
   * Test 27: the merge put back, the commit that did it, and what came after: the scan, the worker's restart once it
   * was in (and the worker's error lines until then, which go with its pod), the pin watch's pass on that scan as its
   * log has it, and the App's pull requests and issues for the move since.
   */
  reverted?: {
    merge: string;
    commit?: string;
    at?: string;
    scannedAt?: string;
    restartedAt?: string;
    before?: { errors: string[]; errorAt: string[] };
    read?: { at: string; run: number };
    watchedUntil?: string;
    pulls: number[];
    issues: { number: number; author: string; body: string; at?: string }[];
  };
  /**
   * Test 4's majors (`majorHeld`): the worker's restart once the scan that lists them was in, as its pin watch reads a
   * scan as it starts (and the worker's error lines until then, which go with its pod), and when the watch of their
   * holds ended.
   */
  majors?: { restartedAt?: string; before?: { errors: string[]; errorAt: string[] }; watchedUntil?: string };
  kickedAt?: string;
  /** W6: what the run did to stage it, and when (`deploy-held.ts`). */
  deployHeld?: DeployHeld;
  /** When the run restarted the dependency sense for its day after the first merge (`mergeDay`). */
  dayAsked?: string;
  /** The error lines of each dependency sense the run restarted for a day, read before its pod went (`askDay`). */
  senseBefore?: { errors: string[]; errorAt: string[] };
  /** When the run summoned Dependabot (test 20; test 22, at its reset). */
  summonedAt?: string;
  /** The scratch GitHub worker's poll, in seconds, as its Deployment sets it (60 when it sets none). */
  workerPollS?: number;
  pods0?: Record<string, number>;
  /** Pods already failed when the run began (a canary's journeys Job from before it): no dirt of this run's. */
  failed0?: string[];
  watchedUntil?: string;
  scan2?: Scan | undefined;
  /** `errorAt`: when each error line was logged (ISO; '' where the line gave no time), so a move answers only for those since its pull request opened. */
  clean?: { errors: string[]; unhealthy: string[]; restarted: string[]; errorAt?: string[] };
  /** The end of what the run's logs are read from Loki to: when they were first read. */
  logsUntil?: string;
  /** The forgeries forge.ts made for this run: each test's pull request and the commit that must be held. */
  forged?: Record<string, { number?: number; head?: string; refused?: string; landed?: string }>;
  seen: Record<string, Seen>;
  /**
   * Tests dropped at the pre-flight, each with why: its pull request of Dependabot's could not be had. The run goes
   * on without them, and each reads "pre-flight, no verdict".
   */
  dropped?: Record<string, string>;
  /**
   * Tests the run ended with no verdict during the watch, each with why: Dependabot's pull request for the factory's
   * workflows merged into the app copy's main, so no deploy after it is the worker's to queue (decide.ts's `groupGuard`).
   */
  noVerdict?: Record<string, string>;
  /** Dependabot's pull requests for the factory's workflows the run closed, each said once. */
  groupClosed?: number[];
  done?: boolean;
}

export interface Cluster {
  apps: Map<string, { sync: string; health: string; revision?: string; charts: Map<string, string> }>;
  pods: {
    name: string;
    ready: boolean;
    phase: string;
    images: string[];
    restarts: number;
    waiting: string[];
    deployment?: string | undefined;
  }[];
}

/**
 * A test run only by name, never beside another of the same move: it turns a check red, asks for changes, stands on a
 * baseline of its own, or on a release that has not waited.
 */
export const apart = (test: Test): boolean => Boolean(test.variables || test.staged || test.asksChanges || test.young);

/**
 * Whether a run of the harness stands for a test: one of its campaign's, the one an app run names and the forgeries it
 * carries (`--with`), or one a small run names; never one the simulation alone proves. A test that turns a check red on
 * purpose (`variables`) stands on a move another test has too (W1a on test 2's), so does one Martin asks for changes on
 * (25 on 14b's), and one that needs a baseline of its own (`staged`) changes what others do: a factory run has each
 * only by name, and the first two never beside a test of the same move.
 */
export function inRun(state: Pick<State, 'campaign' | 'test' | 'only' | 'with'>, test: Test): boolean {
  if (test.campaign !== state.campaign || simulationAlone(test)) return false;
  if (state.with?.includes(test.id)) return true;
  if (state.test && test.id !== state.test) return false;
  return state.only ? state.only.includes(test.id) : Boolean(state.test) || !apart(test);
}

/**
 * A move's name as `PIN_WATCH_ONLY` gives it for a test's repository: bare for the factory's, `<app>:<name>` for the
 * app's, which the worker reads as that repository's alone (apps/factory/src/github/config.ts, `pinScopeIn`).
 */
export const watchName = (test: Pick<Test, 'repo'>, name: string): string =>
  test.repo === FACTORY ? name : `${test.repo}:${name}`;

/**
 * The moves of tests that end as an issue of the worker's (24), each as `PIN_WATCH_ONLY` names it: what an app run
 * tells the pin watch (`issueWatch`), and what its pre-flight then holds the ConfigMap to.
 */
export const issueWatchNames = (tests: Test[]): string[] =>
  tests.filter((t) => t.issue).flatMap((t) => t.moves.map((name) => watchName(t, name)));

/** The moves the scratch pin watch must take for these tests (a forgery's are those it copies, `needs`). */
export function pinWatchNames(tests: Test[]): string[] {
  return [
    ...new Set(
      tests.flatMap((t) =>
        t.pr.by === 'forged'
          ? t.repo === FACTORY
            ? (t.needs ?? [])
            : []
          : t.pr.by === 'pin' || t.pr.by === 'lockfile'
            ? [...t.moves, ...(t.alsoTakes ?? [])].map((name) => watchName(t, name))
            : [],
      ),
    ),
  ];
}

/**
 * The moves a run's scan must list for these tests: each one's own, those a forgery copies (`needs`), and the one a
 * test of the scan's waits reads (28). A first scan after a reset that lacks any is not the one the run stands on.
 */
export const scanNeeds = (tests: Test[]): string[] => [
  ...new Set(tests.flatMap((t) => [...t.moves, ...(t.needs ?? []), ...(t.waits ? [t.waits.move] : [])])),
];

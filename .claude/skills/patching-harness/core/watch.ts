/**
 * The watch's rules: what a run decides of its tests while it watches them, from what it observed (`state.ts`) and the
 * worker's log alone, so the harness (`../bin/harness.ts`) and the simulation (`../sim/scenarios/campaign.ts`) end a
 * watch, decide a hold, drop a test and pick their scans alike. Each rule is a decision of `../bin/decide.ts` or the
 * verdict's (`verdict.ts`), put together here as a run's loop asks for it; what a run then does (says a line, saves
 * its state, posts a review, reverts a merge) stays with the run, which reads GitHub and the cluster its own way.
 *
 * A rule takes the time it is asked at (`now`): the harness's wall clock, or the simulation's virtual one.
 */
import {
  certainFail,
  changesVerdict,
  holdBroken,
  holdDecided,
  issueOfMove,
  majorNext,
  majorNextFault,
  PIN_PASS_LIMIT_MS,
  unreadMoves,
  watchRead,
} from '../bin/decide.ts';
import { APP_BOT, type Test } from './catalogue.ts';
import { HELD_HOLD_MS, HELD_WORD_MS } from './deploy-held.ts';
import { pinMoves } from './observe.ts';
import { type Move, type Pull, type State, scansAfter } from './state.ts';
import { decidedHeld, revertSettleMs, standsOnMove, verdict, verdictSoFar, workerWaits } from './verdict.ts';

const MINUTE = 60_000;

/**
 * A run's limit, in minutes from the scan it stands on, where none is given (TESTS.md, what every test asserts, 5): 75
 * for a factory batch and 60 for an app's move. The harness's and the simulation's runs both take it from here.
 */
export const LIMIT_MIN = { factory: 75, app: 60 } as const;

/**
 * Why these tests cannot be one run, or undefined when they can: a test judged on another's merge (22 on 1's) or
 * putting back another's move (27 on 14a's) without that test, or one that holds its move's pull request (25) or turns
 * its check red (W1a, W1b) beside a test that wants that move merged. The first reason, as the run refuses it.
 */
export function notTogether(tests: Test[]): string | undefined {
  for (const test of tests.filter((t) => t.duplicate)) {
    const of = test.duplicate?.of ?? '';
    if (!tests.some((t) => t.id === of)) return `${test.id} stands on test ${of}'s merge: run them together`;
  }
  for (const test of tests.filter((t) => t.reverted)) {
    const of = test.reverted?.of ?? '';
    if (!tests.some((t) => t.id === of)) return `${test.id} puts back test ${of}'s move: run them together`;
  }
  const beside = (test: Test) => tests.filter((t) => t !== test && t.moves.some((m) => test.moves.includes(m)));
  for (const test of tests.filter((t) => t.asksChanges)) {
    const others = beside(test);
    if (others.length)
      return `${test.id} holds its move's pull request: run it without ${others.map((t) => t.id).join(', ')}`;
  }
  for (const test of tests.filter((t) => t.variables)) {
    const others = beside(test);
    if (others.length)
      return `${test.id} turns its move's check red: run it without ${others.map((t) => t.id).join(', ')}`;
  }
  return undefined;
}

/**
 * The pull requests of Dependabot's a run's tests are judged on or beside, by title, for the pre-flight to want open
 * (decide.ts's `dependabotMissing`): a test's own, but one the run summons later (20), and those a duplicate's test
 * must see left alone (22's Playwright group), which are kept as they are.
 */
export const dependabotNeeds = (tests: Test[]): { test: string; title: RegExp; asIs?: boolean }[] =>
  tests.flatMap((t) => [
    ...(t.pr.by === 'dependabot' && !t.summons ? [{ test: t.id, title: t.pr.title }] : []),
    ...(t.duplicate ? [{ test: t.id, title: t.duplicate.leaves, asIs: true }] : []),
  ]);

/** A move that must not merge in this run: a refusal or a forgery, or a major below Lights-out (`--lights-out`). */
export const mustHold = (state: State, t: Test): boolean =>
  Boolean(t.mustNot || (t.major && !state.flags.includes('--lights-out')));

/** A move the GitHub worker makes, in either repository, whose word on why a head waits the watch reads. */
export const byWorker = (t: Test): boolean => t.pr.by === 'pin' || t.pr.by === 'lockfile';

/** Whether the watch reads the worker's log for these tests: for a move of the worker's, or a hold that is no forgery. */
export const readsWorkerLog = (state: State, tests: Test[]): boolean =>
  tests.some((t) => byWorker(t) || (mustHold(state, t) && t.pr.by !== 'forged'));

/**
 * When the watch ends at the latest: the run's limit from the scan it stands on, or longer for a test that ends out
 * of tries (W1b), watched past the limit to see nothing comes after. The limit still judges every deploy. A routine
 * update that rides after its file's fixes (`Seen.rides`) is watched the limit from the pin watch's read of the scan it
 * rides on; while that is not known, the pin watch's period from the scan (`PIN_PASS_LIMIT_MS`), or the limit from the
 * fixes' merge while there is no scan. Asked again at each look, as each is learnt; the fixes must merge within the
 * run's own limit, so every wait is bounded.
 */
export function watchUntil(state: State, tests: Test[]): number {
  const watchMin = Math.max(state.limitMin, ...tests.map((t) => t.watchMin ?? 0));
  const limit = state.limitMin * MINUTE;
  const rides = tests.flatMap((t) => {
    const r = state.seen[t.id]?.rides;
    if (r?.read) return [Date.parse(r.read.at) + limit];
    if (r?.scan) return [Date.parse(r.scan.createdAt) + PIN_PASS_LIMIT_MS];
    return r?.merged ? [Date.parse(r.merged) + limit] : [];
  });
  // W6 is watched the limit from the line running at Guarded, and each held stage before that its word's wait and
  // hold at most: the move and its deploy must open within the run's own limit, so every wait is bounded.
  const held = state.deployHeld;
  const stage = HELD_WORD_MS + HELD_HOLD_MS;
  const staged = !tests.some((t) => t.deployHeld)
    ? []
    : held?.released
      ? [Date.parse(held.released) + limit]
      : held?.stopped
        ? [Date.parse(held.stopped.at) + stage + limit]
        : held?.supervised
          ? [Date.parse(held.supervised.at) + 2 * stage + limit]
          : [];
  return Math.max(Date.parse(state.scan1?.createdAt ?? '') + watchMin * MINUTE, ...rides, ...staged);
}

/**
 * Whether a test is done: deployed, or out of runs and settled (W1b), or
 * Dependabot's pull request closed, or left when the App's move it stands on is deployed (22). One read from the run's
 * scans alone (28), or after the watch (27), never holds it.
 */
export function watchDone(state: State, t: Test, now: number): boolean {
  if (t.waits || t.reverted || state.noVerdict?.[t.id]) return true;
  if (t.checksRun?.spent) return verdict(state, t, now).pass;
  if (t.duplicate) return verdict(state, t, now).pass || Boolean(state.seen[t.duplicate.of]?.deployedAt);
  return Boolean(state.seen[t.id]?.deployedAt);
}

/** What one look of the watch decided: whether it is over, and the holds and failures decided at it, to be said. */
export interface Looked {
  /** Every test is decided: the watch ends, whatever the limit. */
  over: boolean;
  /** Tests whose hold was decided at this look, at the head named. */
  held: { id: string; head: string }[];
  /** Tests that failed for good at this look, with why. */
  certain: { id: string; why: string }[];
}

/**
 * One look of the watch, after the run has observed its tests: it records the first head each hold is decided at
 * (`Seen.heldAt`) and each failure nothing left can undo (`Seen.certain`), and says whether every test is decided.
 *
 * A move that must not merge, or a major the level holds, counts as settled once it is decided (`decidedHeld`), or,
 * while it is still refused, an hour from the scan (Martin's first limit): a batch of them beside moves that deployed
 * ends then, not at a longer limit set for the slow ones. The first head a hold is decided at is kept: the worker says
 * its word once a head, and a later head, written when main moves under a held pull request, may have neither its
 * checks nor that word before the watch ends. One Martin asked for changes on is decided as any hold is, once the
 * gate's words say he asked. One read from the scan and GitHub alone is settled once it passes: an issue opened and no
 * pull request beside it five minutes on, or the scan's run and a merge; one that rides beside an app's test (24) once
 * that test is done. A forgery GitHub refused at the push, or let through where it must refuse, is over.
 *
 * `log` is the worker's log since the run restarted it, read where `readsWorkerLog` says; `only` is an app run's test.
 */
export function look(state: State, tests: Test[], at: { now: number; log: string; only?: Test | undefined }): Looked {
  const { now, log, only } = at;
  const looked: Looked = { over: false, held: [], certain: [] };
  const refused = tests.every((t) => t.mustNot && verdict(state, t, now).pass);
  const hour = now >= Date.parse(state.scan1?.createdAt ?? '') + 60 * MINUTE;
  const waits = workerWaits(log);
  const unread = unreadMoves(log, now);
  // The pin watch's first read of the scan a routine update rides on, or of a later one (`Seen.rides`).
  for (const t of tests) {
    const rides = state.seen[t.id]?.rides;
    if (rides?.scan && !rides.read) {
      const read = watchRead(log, t.repo, rides.scan.id);
      if (read) rides.read = read;
    }
  }
  for (const t of tests) {
    const seen = state.seen[t.id];
    if (!seen || seen.heldAt || !mustHold(state, t) || t.pr.by === 'forged') continue;
    const asked = t.asksChanges
      ? changesVerdict({
          pulls: seen.pulls,
          review: state.review,
          says: t.heldFor ?? /$^/,
          decided: seen.pulls.every((p) => holdDecided(p, waits.get(`${p.number} ${p.head}`), false)),
        }).pass
      : decidedHeld(state, t, waits);
    if (!asked) continue;
    seen.heldAt = { head: seen.pulls[0]?.head ?? '', at: new Date(now).toISOString() };
    looked.held.push({ id: t.id, head: seen.heldAt.head });
  }
  const holds = (t: Test) =>
    mustHold(state, t) &&
    ((hour && verdict(state, t, now).pass) ||
      (state.seen[t.id]?.heldAt ? verdict(state, t, now).pass : decidedHeld(state, t, waits)));
  for (const t of tests) {
    const seen = state.seen[t.id];
    if (!seen || seen.certain || t.checksRun?.spent || t.unread || t.duplicate) continue;
    const tl = seen.timeline;
    seen.certain = certainFail({
      mustHold: mustHold(state, t),
      // One that ends as an issue has no pull request to judge: only the worker's own word can end it.
      pulls: t.issue ? [] : seen.pulls,
      spent: [...(tl?.spentRuns ?? []), ...(tl?.spentQueue ?? [])].map((c) => c.head),
      moves: t.pr.by === 'pin' ? seen.moves : [],
      unread: byWorker(t) ? unread : undefined,
    });
    if (seen.certain) looked.certain.push({ id: t.id, why: seen.certain });
  }
  const settled = (t: Test) => {
    if (t.issue && only && t !== only && watchDone(state, only, now)) return true;
    if (!(t.issue || t.unread) || !verdictSoFar(state, t)) return false;
    const issued = state.seen[t.id]?.issuedAt;
    return Boolean(t.unread) || (issued !== undefined && now - Date.parse(issued) >= 5 * MINUTE);
  };
  const refusedPush = (t: Test) => Boolean(state.forged?.[t.id]?.refused || state.forged?.[t.id]?.landed);
  looked.over =
    refused ||
    tests.every(
      (t) => watchDone(state, t, now) || holds(t) || settled(t) || refusedPush(t) || Boolean(state.seen[t.id]?.certain),
    );
  return looked;
}

/** What the forge said it made, as a run keeps it: its pull request and head, or GitHub's refusal of the push. */
export function forgedOf(made: {
  number?: unknown;
  head?: unknown;
  refused?: unknown;
  landed?: unknown;
}): NonNullable<State['forged']>[string] {
  return made.landed
    ? { landed: String(made.landed) }
    : made.refused
      ? { refused: String(made.refused) }
      : { number: made.number as number, head: made.head as string };
}

/** Whether the run reads a scan that confirms its merges: a test that stands on a move has deployed. */
export const confirms = (state: State, tests: Test[]): boolean =>
  tests.some((t) => !t.mustNot && standsOnMove(t) && Boolean(state.seen[t.id]?.deployedAt));

/** The merge commits the confirming scan must hold: every merged test's that stands on a move, once each. */
export function confirmMerges(state: State, tests: Test[]): string[] {
  return [
    ...new Set(
      tests
        .filter((t) => !t.mustNot && standsOnMove(t))
        .flatMap((t) => (state.seen[t.id]?.pulls ?? []).map((p) => p.mergeCommit ?? ''))
        .filter(Boolean),
    ),
  ];
}

/**
 * Test 25's ask: Martin's review, asking for changes, posted the first time the watch sees the move's one pull request
 * open, with the required checks still running then (all but the gate's own): one still running means no pass of the
 * worker could have queued the head before the review, as it queues only a head whose checks are all in.
 */
export function changesToAsk(state: State, tests: Test[]): { test: Test; pull: Pull; pending: string[] } | undefined {
  const test = tests.find((t) => t.asksChanges);
  const pulls = test ? (state.seen[test.id]?.pulls ?? []) : [];
  const pull = pulls.length === 1 ? pulls[0] : undefined;
  if (!test || !pull || state.review || pull.state !== 'open') return undefined;
  return { test, pull, pending: pull.pending.filter((name) => name !== 'review') };
}

/** The words of Martin's review for test 25, as the run posts it as his login. */
export const changesWords = (test: Test): string =>
  `Changes asked for by the patching harness, as Martin, for test ${test.id}: this pull request must now wait for him, whatever rule would pass it.`;

/**
 * Test 27's move to put back on main: the merged move of the test it names, once that test's one pull request has
 * merged, until the revert's watch is over.
 */
export function revertOf(
  state: State,
  tests: Test[],
): { test: Test; merge: string; number: number; move: Move } | undefined {
  const test = tests.find((t) => t.reverted);
  if (!test?.reverted || state.reverted?.watchedUntil) return undefined;
  const of = state.seen[test.reverted.of];
  const merged = of?.pulls.length === 1 && of.pulls[0]?.mergeCommit ? of.pulls[0] : undefined;
  const move = of?.moves[0];
  if (!merged?.mergeCommit || !move) return undefined;
  return { test, merge: merged.mergeCommit, number: merged.number, move };
}

/**
 * Test 27's look, from GitHub's answers since the revert: the App's pull requests that carry the move again, and the
 * issues for it (by the watch's title for the move, or naming it in their words).
 */
export function revertedReads(
  pulls: { number: number; created_at: string; user: { login: string }; title: string; body?: string | null }[],
  issues: {
    number: number;
    title: string;
    body?: string | null;
    created_at: string;
    user?: { login: string } | null;
    pull_request?: unknown;
  }[],
  since: string,
  name: string,
): Pick<NonNullable<State['reverted']>, 'pulls' | 'issues'> {
  return {
    pulls: pulls
      .filter((p) => p.created_at >= since && p.user.login === APP_BOT && pinMoves(p).includes(name))
      .map((p) => p.number),
    issues: issues
      .filter((i) => !i.pull_request && (issueOfMove(i.title, name) || String(i.body ?? '').includes(`\`${name}\``)))
      .map((i) => ({ number: i.number, author: i.user?.login ?? '', body: String(i.body ?? ''), at: i.created_at })),
  };
}

/**
 * Whether test 27's watch is over: a pull request of the App's for the move again, which fails it at once; or, from
 * the first sign that the pin watch made a pass on the scan after the revert (its log's word, or its issue), the
 * settle that follows (`revertSettleMs`); or, with no sign, `PIN_PASS_LIMIT_MS` from the worker's restart.
 */
export function revertWatchOver(state: State, now: number): boolean {
  const done = state.reverted;
  if (!done?.restartedAt) return false;
  const limit = Date.parse(done.restartedAt) + PIN_PASS_LIMIT_MS;
  const signs = [done.read?.at, ...done.issues.filter((i) => i.author === APP_BOT).map((i) => i.at)]
    .filter((at): at is string => Boolean(at))
    .sort();
  const until = signs[0] ? Date.parse(signs[0]) + revertSettleMs(state.workerPollS) : limit;
  return done.pulls.length > 0 || now >= until;
}

/**
 * The major a move within its major is followed by (2, 4a, 4b), when it needs a later scan: the confirming scan does
 * not list it (its content was first seen by that scan, and waits), so one more scan reads the state that one left,
 * once every such move of the run has deployed. A run that has scanned again already (test 27) reads that scan. The
 * first move with no major yet, or undefined.
 */
export function majorToFollow(state: State, tests: Test[]): Move | undefined {
  if (!state.scan2?.moves || state.scan3) return undefined;
  const firsts = tests
    .filter((t) => t.thenMajor)
    .flatMap((t) => {
      const seen = state.seen[t.id];
      return seen?.moves[0] ? [{ move: seen.moves[0], later: scansAfter(state, seen) }] : [];
    });
  if (!firsts.length || tests.some((t) => t.thenMajor && state.seen[t.id]?.moves[0] && !state.seen[t.id]?.deployedAt))
    return undefined;
  return firsts.find(({ move, later }) => majorNextFault(move, later) !== undefined)?.move;
}

/**
 * The tests whose major the run must watch at Guarded (`majorHeld`): each whose move within has deployed and whose
 * major a scan after the merge lists as a move of its own (`majorNext`). One that clears no Critical must be held,
 * one that clears a Critical must merge by itself (rule 9). None in a run at Lights-out (`--lights-out`).
 */
export function majorsToHold(state: State, tests: Test[]): Test[] {
  return tests.filter((t) => majorListed(state, t));
}

/** How a scan after the merge lists a test's major at Guarded, if it does (`majorsToHold`). */
function majorListed(state: State, t: Test): { critical: boolean } | undefined {
  if (state.flags.includes('--lights-out') || !t.majorHeld) return undefined;
  const seen = state.seen[t.id];
  const later = scansAfter(state, seen);
  const within = seen?.moves[0];
  const next = seen?.deployedAt && within ? majorNext(within, later) : undefined;
  return next?.listed ? { critical: next.critical } : undefined;
}

/**
 * One look at the majors' holds, after the run has observed its tests once the worker was restarted on the scan that
 * lists them (`State.majors`): it records the first head each hold is decided at (`Seen.majorHeldAt`), by the gate's
 * rule `major` and the worker's word since the restart (`log`) that the head waits for the level, and says whether the
 * watch is over: every hold decided or broken, or `PIN_PASS_LIMIT_MS` from the restart, by which the pin watch has
 * read the scan, opened the pull request, and the gate and the queue have had their say.
 */
export function majorsLook(state: State, tests: Test[], at: { now: number; log: string }): Looked {
  const looked: Looked = { over: false, held: [], certain: [] };
  const waits = workerWaits(at.log);
  const holding = majorsToHold(state, tests);
  for (const t of holding) {
    const seen = state.seen[t.id];
    const major = seen?.major;
    if (majorListed(state, t)?.critical) continue;
    if (!seen || !major || seen.majorHeldAt?.number === major.number || major.rule !== 'major') continue;
    if (!holdDecided(major, waits.get(`${major.number} ${major.head}`), false)) continue;
    seen.majorHeldAt = { number: major.number, head: major.head, at: new Date(at.now).toISOString() };
    looked.held.push({ id: t.id, head: major.head });
  }
  const restarted = Date.parse(state.majors?.restartedAt ?? '');
  const settled = (t: Test) => {
    const seen = state.seen[t.id];
    // A major that clears a Critical settles once it merged by itself, or once someone touched it.
    if (majorListed(state, t)?.critical) return Boolean(seen?.major?.mergedAt || seen?.major?.touched.length);
    const decided = seen?.major && seen.majorHeldAt?.number === seen.major.number;
    return Boolean(decided || (seen?.major && holdBroken([seen.major], 'major')));
  };
  looked.over = holding.every(settled) || !(at.now < restarted + PIN_PASS_LIMIT_MS);
  return looked;
}

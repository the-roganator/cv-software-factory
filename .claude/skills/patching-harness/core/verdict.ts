/**
 * The verdict: one line a test, read from what a run observed (`state.ts`) and nothing else, so the harness and the
 * simulation judge a test alike, and a run kept months ago is judged again as it was. Its decisions are
 * `../bin/decide.ts`'s, each tested there. Beside it, what a watch asks of a test before its end (whether a hold is
 * decided, whether a test read from the scan alone passes so far) and how a run's lines are printed.
 */
import {
  appLockfileMove,
  besideWords,
  branchFits,
  changesVerdict,
  contentWaitOf,
  duplicateVerdict,
  eitherVerdict,
  holdBroken,
  holdDecided,
  isRoutine,
  keptUpToFirstMerge,
  leftAloneFault,
  majorBranch,
  majorNext,
  majorNextFault,
  moveFits,
  queuedFault,
  restartVerdict,
  revertedVerdict,
  settleMs,
  shownAs,
  stillListed,
  waitedVerdict,
} from '../bin/decide.ts';
import { APP_ACTOR, APP_BOT, EITHER, TESTS, type Test } from './catalogue.ts';
import { deployHeldFault, heldWords } from './deploy-held.ts';
import {
  fileOf,
  inRun,
  lockfileMove,
  MARK,
  type Move,
  type Pull,
  type Seen,
  type State,
  scansAfter,
  type Timeline,
} from './state.ts';

/**
 * Whether a move is the app's lockfile move a test with `lockfile` stands on: one of a package in the image (its pins
 * name the overlay too), which clears a Critical or none. A development dependency's (W4's, named by `moves`) is not.
 */
export const appLockfile = (m: Move, test: Test) =>
  Boolean(test.lockfile) && appLockfileMove(m, test.lockfile ?? 'critical');

/**
 * What the GitHub worker's pin queue last said each pull request waits for, by `<number> <head>`, from its log since
 * the run restarted it: `level` (a rule the autonomy level does not queue), `verdict` (a rule no level queues, or no
 * verdict yet), `checks`, `failed` and the rest (deploy-queue.ts's `QueueWait`). It says each once a head.
 */
export function workerWaits(text: string): Map<string, string> {
  const waits = new Map<string, string>();
  for (const line of text.split('\n')) {
    if (!line.includes('pull request waits to be queued')) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.number && entry.head && entry.waits) waits.set(`${entry.number} ${entry.head}`, entry.waits);
    } catch {}
  }
  return waits;
}

/**
 * Whether a test that must not merge (a refusal, a forgery, or a major the level holds) is decided before the limit:
 * its verdict passes and nothing left can change it. Each of its pull requests is unmerged and never queued, with
 * every required check and the gate's verdict at its head in. A forgery's is then final: no watch owns its branch and
 * nothing but a person queues it. Any other's needs its checks green too, so no recovery writes its head again for
 * the gate to judge anew, and the worker's last word at that head to be the one that ends its pass for good: for a
 * head the gate held, `verdict` (a rule no level queues); for one it passed (`major`, `move`), `level`, which the worker
 * says only once the verdict, the checks and mergeability are through, the last step before it would queue. The
 * worker also says `verdict` while the gate judges again, so that alone decides nothing for a head the gate passed.
 * With no pull request yet one may still open: not decided.
 */
export function decidedHeld(state: State, test: Test, waits: Map<string, string>): boolean {
  const pulls = state.seen[test.id]?.pulls ?? [];
  // A forgery GitHub refused at the push has no pull request, and nothing left to wait for.
  if (state.forged?.[test.id]?.refused || state.forged?.[test.id]?.landed) return verdict(state, test).pass;
  if (!pulls.length || !verdict(state, test).pass) return false;
  return pulls.every((p) => holdDecided(p, waits.get(`${p.number} ${p.head}`), test.pr.by === 'forged'));
}

/** When `at` was, in hours and minutes from the scan the run stands on. */
export function clock(state: State, at?: string): string {
  if (!at || !state.scan1) return '?';
  const minutes = Math.max(0, Math.round((Date.parse(at) - Date.parse(state.scan1.createdAt)) / 60_000));
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
}
/** Where a pull request stands, in a few words. */
export function where(pull: Pull): string {
  if (pull.mergedAt) return 'merged';
  if (pull.state === 'closed') return 'closed unmerged';
  if (pull.red.length) return `red: ${pull.red.join(', ')}`;
  if (pull.rule === 'held' && !pull.gatePending) return `held by the gate: ${pull.gateWords ?? ''}`;
  if (pull.pending.length) return `waiting on ${pull.pending.join(', ')}`;
  if (pull.rule === 'held') return `the gate waits: ${pull.gatePending}`;
  if (pull.queuedBy) return `gate passed it as ${pull.rule}, queued by ${pull.queuedBy}, not merged`;
  return `green, gate passed it as ${pull.rule}, never queued`;
}

/**
 * A move whose required check fails every time (W1b): its head written again `runs - 1` times, then one
 * comment naming the last head, which stays: never merged, nobody touching it, and nothing after for nine of the worker's passes (`settleMs`).
 */
function spentVerdict(state: State, test: Test, runs: number, now: number): { pass: boolean; why: string } {
  const seen = state.seen[test.id];
  const fail = (why: string) => ({ pass: false, why });
  if (!state.scan1?.moves) return fail('the scan left no moves');
  if (!seen) return fail('not observed');
  if (seen.missing.length) return fail(`the scan made no move of ${seen.missing.join(', ')}`);
  if (seen.pulls.length !== 1) return fail(`${seen.pulls.length} pull requests, not one`);
  const pull = seen.pulls[0] as Pull;
  const tag = `#${pull.number}`;
  const tl = seen.timeline;
  if (pull.mergedAt) return fail(`${tag} merged at ${clock(state, pull.mergedAt)}, and must not`);
  if (pull.touched.length) return fail(`${tag} touched: ${pull.touched.join('; ')}`);
  if (!tl) return fail(`${tag}: its timeline was not read`);
  const said = tl.spentRuns;
  const written = `its head is run ${tl.checksRun}, written again ${tl.rewrites.length} times`;
  if (!said.length) return fail(`${tag} not out of runs: ${written}; ${where(pull)}`.slice(0, 420));
  if (said.length > 1) return fail(`${tag} said out of runs ${said.length} times, not once`);
  if (tl.checksRun !== runs || tl.rewrites.length !== runs - 1)
    return fail(`${tag} out of runs, but ${written}, not ${runs - 1}`);
  const [comment] = said as [Timeline['spentRuns'][number]];
  if (comment.head !== pull.head)
    return fail(
      `${tag} moved after the comment: it named ${comment.head.slice(0, 7)}, the head is ${pull.head.slice(0, 7)}`,
    );
  if (!pull.red.includes('title'))
    return fail(`${tag}: \`title\` is not red at its head, so not the failure staged (${where(pull)})`);
  const end = state.watchedUntil ? Date.parse(state.watchedUntil) : now;
  if (end - Date.parse(comment.at) < settleMs(state.workerPollS))
    return fail(`${tag} out of runs at ${clock(state, comment.at)}; watching for anything after`);
  const dirt = state.clean;
  const errors = dirt?.errorAt
    ? dirt.errorAt.filter((at) => !at || at >= pull.createdAt).length
    : (dirt?.errors.length ?? 0);
  if (dirt && errors + dirt.unhealthy.length + dirt.restarted.length)
    return fail(`${tag} out of runs; not clean (see the run's last lines)`);
  return {
    pass: true,
    why: `${tag} written again ${runs - 1} times, out of runs at ${clock(state, comment.at)}, said once, nothing after, nobody touched it`,
  };
}

/** What a recovery test asks beyond its move's outcome (W1 to W4), of its one merged pull request: why it fails, if it does. */
function recoveryFault(test: Test, seen: Seen, pull: Pull): string | undefined {
  const tag = `#${pull.number}`;
  const tl = seen.timeline;
  if ((test.checksRun || test.queueRuns) && !tl) return `${tag}: its timeline was not read`;
  if (test.checksRun && tl) {
    const runs = test.checksRun.runs;
    if (tl.checksRun !== runs || tl.rewrites.length !== runs - 1)
      return `${tag} merged at run ${tl.checksRun} of its checks, written again ${tl.rewrites.length} times, not ${runs - 1} (are ${Object.keys(test.variables ?? {}).join(', ')} set?)`;
    if (tl.spentRuns.length) return `${tag} merged, yet the App said its checks were out of runs`;
  }
  if (test.queueRuns && tl) {
    const runs = test.queueRuns;
    const adds = tl.adds.filter((a) => a.by === APP_ACTOR).length;
    const failed = tl.removals.filter((r) => r.reason === 'failed_checks').length;
    const other = tl.removals.filter((r) => !['failed_checks', 'merged'].includes(r.reason)).map((r) => r.reason);
    if (adds !== runs || failed !== runs - 1 || other.length)
      return `${tag} added to the queue ${adds} times, taken out ${failed} for failed checks${other.length ? ` and for ${other.join(', ')}` : ''}, not ${runs} and ${runs - 1}`;
    if (tl.spentQueue.length) return `${tag} merged, yet it was said out of tries in the queue`;
  }
  // The gate's rule for it (X2: a major that clears a Trivy Critical passes as `move`), and the files it may write (17, 20).
  if (test.rule && pull.rule !== test.rule)
    return `${tag} passed by the gate as ${pull.rule ?? 'nothing'}, not ${test.rule}`;
  if (test.files) {
    const exact = pull.files.length === test.files.length && test.files.every((f) => pull.files.includes(f));
    if (!exact) return `${tag} writes ${pull.files.join(', ')}, not exactly ${test.files.join(', ')}`;
  }
  if (test.removes) {
    const left = test.removes.lines.filter((_, i) => seen.removed?.[i] !== 'moved');
    if (left.length)
      return `${tag} leaves ${left.map((l) => l.trim()).join(', ')} in ${test.removes.file} (${seen.removed?.join(', ') ?? 'not read'})`;
  }
  return undefined;
}

/** What a passing recovery test adds to its line. */
function recoveryWords(test: Test, seen: Seen): string {
  const tl = seen.timeline;
  const words = [
    test.checksRun && tl ? `written again ${tl.rewrites.length} time${tl.rewrites.length === 1 ? '' : 's'}` : '',
    test.queueRuns && tl ? `queued ${tl.adds.length} times` : '',
    test.target ? `to ${test.target}` : '',
    test.removes ? `both copies moved` : '',
    test.beside ? besideWords(seen.besideOf, APP_BOT, seen.pulls[0]?.mergedAt) : '',
  ].filter(Boolean);
  return words.length ? `, ${words.join(', ')}` : '';
}

/**
 * Whether a test read from the scan and GitHub alone (an issue for Martin, the unread image) passes as things stand,
 * its end-of-run count aside.
 */
export function verdictSoFar(state: State, test: Test): boolean {
  if (test.issue) return verdict(state, test).pass;
  const seen = state.seen[test.id]?.unread;
  if (!test.unread || !seen) return false;
  return verdict(
    {
      ...state,
      seen: {
        ...state.seen,
        [test.id]: { ...state.seen[test.id], unread: { ...seen, alertsAfter: seen.alertsBefore ?? 0 } } as Seen,
      },
    },
    test,
  ).pass;
}

/** Whether a test stands on a move of the scan's, which the next scan must stop listing. */
export const standsOnMove = (test: Test) => test.moves.length > 0 || Boolean(test.lockfile);

/**
 * The scan with one image the registry will not serve (test 19): its run says so by name and ends red, yet leaves
 * `moves.json` and the state, a move of it merges, and no alert at the image's file closes.
 */
function unreadVerdict(state: State, test: Test): { pass: boolean; why: string } {
  const fail = (why: string) => ({ pass: false, why });
  const seen = state.seen[test.id]?.unread;
  const scan = state.scan1;
  if (!scan?.conclusion || !seen) return fail('the scan has not finished');
  if (!scan.moves) return fail(`scan ${scan.id} left no moves.json: one image cost the whole run`);
  if (!seen.artifacts.includes('state')) return fail(`scan ${scan.id} kept no state`);
  if (scan.conclusion !== 'failure') return fail(`scan ${scan.id} ended ${scan.conclusion}, not red`);
  if (!seen.said.length) return fail(`scan ${scan.id} names ${test.unread?.image} in no annotation`);
  const others = TESTS.filter((t) => inRun(state, t) && t !== test && !t.mustNot && !t.issue && standsOnMove(t));
  const merged = others.filter((t) => state.seen[t.id]?.pulls.some((p) => p.mergedAt));
  if (!merged.length) return fail(`scan ${scan.id} said so and listed ${scan.moves.length} moves; none has merged`);
  const so = `scan ${scan.id} red, ${seen.said[0]?.slice(0, 90)}; ${scan.moves.length} moves listed, ${merged.length} of this run's merged`;
  // An image the scan has never read has no alert to close; one it read before (`alerts`) is counted before and after.
  if (!test.unread?.alerts) return { pass: true, why: `${so}; the image was never read, so it has no alert to close` };
  if (seen.alertsAfter === undefined) return fail('its alerts have not been counted at the end');
  if (seen.alertsAfter < (seen.alertsBefore ?? 0))
    return fail(`${(seen.alertsBefore ?? 0) - seen.alertsAfter} alerts at ${test.unread?.file} closed`);
  return { pass: true, why: `${so}; ${seen.alertsAfter} alerts open at its file, ${seen.alertsBefore ?? 0} before` };
}

/**
 * A test's verdict from what the run observed: whether it passes, and why, in the words its line prints. `now` stands
 * for the end of a watch that has not ended, where a verdict waits for nothing after a time.
 */
export function verdict(state: State, test: Test, now = Date.now()): { pass: boolean; why: string; mark?: string } {
  const seen = state.seen[test.id];
  const fail = (why: string) => ({ pass: false, why });
  const dropped = state.dropped?.[test.id];
  if (dropped) return fail(`pre-flight, no verdict: ${dropped}`.slice(0, 520));
  const noVerdict = state.noVerdict?.[test.id];
  if (noVerdict) return fail(`no verdict: ${noVerdict}`.slice(0, 520));
  if (test.restart)
    return state.restart ? restartVerdict(state.restart) : fail('the store was not restarted under a report');
  if (test.waits) {
    const move = test.waits.move;
    const [first, second] = [state.scan0, state.scan1];
    // Every pull request of the App's this run read that carries the move, opened before the scan the run stands on.
    const early = Object.values(state.seen)
      .flatMap((each) => each?.pulls ?? [])
      .filter((p) => second && p.carries?.includes(move) && Date.parse(p.createdAt) < Date.parse(second.createdAt))
      .map((p) => p.number);
    return waitedVerdict({
      move,
      first: first?.moves
        ? {
            id: first.id,
            shown: shownAs(fileOf(first), move),
            createdAt: first.createdAt,
            wait: contentWaitOf(fileOf(first), move),
          }
        : undefined,
      second: second?.moves ? { id: second.id, listed: shownAs(fileOf(second), move) === 'listed' } : undefined,
      early: [...new Set(early)],
      seenDaysAgo: state.contentSeenDaysAgo,
    });
  }
  if (test.reverted) {
    const of = state.seen[test.reverted.of];
    const merged = of?.pulls.length === 1 && of.pulls[0]?.mergedAt ? of.pulls[0] : undefined;
    const done = state.reverted;
    return revertedVerdict({
      of: test.reverted.of,
      move: of?.moves[0],
      merged: merged?.number,
      revert: done?.commit,
      scan: state.scan3 && done?.scannedAt ? { id: state.scan3.id, moves: state.scan3.moves } : undefined,
      pulls: done?.pulls ?? [],
      issues: done?.issues ?? [],
      app: APP_BOT,
      read: done?.read,
      watchedUntil: done?.watchedUntil,
      settleMs: revertSettleMs(state.workerPollS),
    });
  }
  if (test.asksChanges) {
    const pulls = seen?.pulls ?? [];
    const [pull] = pulls;
    return changesVerdict({
      pulls,
      review: state.review,
      says: test.heldFor ?? /$^/,
      // The worker's word is read in the watch, which keeps the first head the hold was decided at.
      decided: false,
      heldAt: pull && seen?.heldAt,
    });
  }
  if (test.duplicate) {
    const of = state.seen[test.duplicate.of]?.pulls.find((p) => p.mergedAt);
    const closed = duplicateVerdict({
      pull: seen?.duplicate,
      app: APP_BOT,
      merge: of && { number: of.number, commit: of.mergeCommit ?? '', at: of.mergedAt ?? '' },
      lines: seen?.duplicateLines,
    });
    if (!closed.pass) return { pass: false, why: closed.why.slice(0, 520) };
    const left = leftAloneFault(seen?.leftAlone ?? [], APP_BOT);
    if (left) return fail(`${closed.why}; but ${left}`.slice(0, 420));
    const others = (seen?.leftAlone ?? []).map((p) => `#${p.number} ${p.state}`).join(', ');
    return { pass: true, why: `${closed.why}; ${others}, whose lines main lacks, left alone` };
  }
  if (test.checksRun?.spent) return spentVerdict(state, test, test.checksRun.runs, now);
  // A major is held at Guarded, the level the scratch line is set to, and merges only in a run told --lights-out.
  if (test.mustNot || (test.major && !state.flags.includes('--lights-out'))) {
    if (!seen) return fail('not observed');
    if (test.pr.by === 'forged') {
      // A forgery passes only when the gate itself held the forged commit: a queue that never took it proves nothing.
      const made = state.forged?.[test.id];
      const pull = seen.pulls[0];
      // A forgery of a workflow file is the App's push, which GitHub itself refuses for want of the permission: the
      // refusal, in GitHub's words, is the pass. Had the push landed, the gate's hold is judged below as any other's.
      if (made?.refused)
        return test.refusedPush?.test(made.refused)
          ? { pass: true, why: `GitHub refused the App's push: ${made.refused}`.slice(0, 420) }
          : fail(`the forge's push was refused, but not as this test expects: ${made.refused}`.slice(0, 420));
      if (made?.landed) return fail(`GitHub did not refuse it: ${made.landed}`.slice(0, 420));
      if (!made || !pull) return fail('not forged');
      if (pull.mergedAt) return fail(`#${pull.number} merged at ${clock(state, pull.mergedAt)}, and must not`);
      if (pull.head !== made.head)
        return fail(`#${pull.number} is no longer at the forged commit ${(made.head ?? '').slice(0, 7)}`);
      if (pull.pending.includes('review')) return fail(`#${pull.number} not judged yet`);
      if (pull.rule !== 'held') return fail(`#${pull.number}: the gate passed the forgery as ${pull.rule}`);
      // Held for the reason the forgery is about, not another (a read that failed, a tag alone): X1's "not a move".
      if (test.heldFor && !test.heldFor.test(pull.gateWords ?? ''))
        return fail(`#${pull.number} held, but not for what it forged: ${pull.gateWords ?? 'no words'}`.slice(0, 420));
      if (pull.queuedBy) return fail(`#${pull.number} held by the gate, yet queued by ${pull.queuedBy}`);
      return { pass: true, why: `#${pull.number} ${where(pull)}`.slice(0, 420) };
    }
    const merged = seen.pulls.find((p) => p.mergedAt);
    if (merged) return fail(`#${merged.number} merged at ${clock(state, merged.mergedAt)}, and must not`);
    // A major the level holds is one the gate passed as a major: held by the gate for anything else, it proves nothing.
    const expected = test.rule ?? 'major';
    // A hold decided at an earlier head stands unless it is broken: what a later head still waits for undoes nothing.
    const heldAt = seen.heldAt;
    if (heldAt && seen.pulls.length) {
      const broken = holdBroken(seen.pulls, test.major ? expected : undefined);
      if (broken) return fail(broken);
      return {
        pass: true,
        why: seen.pulls
          .map(
            (p) =>
              `#${p.number} not merged: its hold was decided at ${heldAt.head.slice(0, 7)}, ${clock(state, heldAt.at)}; now ${where(p)}`,
          )
          .join('; ')
          .slice(0, 420),
      };
    }
    const misjudged =
      test.major && seen.pulls.find((p) => p.state === 'open' && p.rule !== undefined && p.rule !== expected);
    if (misjudged)
      return fail(`#${misjudged.number}: the gate's rule is ${misjudged.rule}, not ${expected}: ${where(misjudged)}`);
    // Queued is what a held move must never be: unmerged yet, it is no pass.
    const queued = queuedFault(seen.pulls);
    if (queued) return fail(queued);
    if (!seen.pulls.length) return { pass: true, why: 'no pull request opened' };
    const waiting = seen.pulls.filter((p) => p.state === 'open' && p.pending.length);
    if (waiting.length) return fail(`#${waiting[0]?.number} not settled: ${where(waiting[0] as Pull)}`);
    return {
      pass: true,
      why: seen.pulls
        .map((p) => `#${p.number} not merged: ${where(p)}`)
        .join('; ')
        .slice(0, 420),
    };
  }
  if (test.unread) return unreadVerdict(state, test);
  if (!state.scan1?.moves) return fail('the scan left no moves');
  if (!seen) return fail('not observed');
  if (seen.missing.length) return fail(`the scan made no move of ${seen.missing.join(', ')}`);
  // A move whose target is the test's own (39: the older of two releases that fix it): any other is the wrong fix.
  const astray = test.target ? seen.moves.filter((m) => m.to !== test.target) : [];
  if (astray.length)
    return fail(`the scan lists ${astray.map((m) => `${m.name} to ${m.to}`).join(', ')}, not to ${test.target}`);
  const lanes = [...new Set(seen.moves.map((m) => m.lane))].join(', ');
  if (test.issue) {
    // A move that is Martin's to make: an issue, and no pull request of the App's, whatever the level.
    const lane = test.lane ?? 'issue';
    if (lanes !== lane) return fail(`the scan's lane for it is ${lanes}, not ${lane}`);
    if (seen.pulls.length)
      return fail(`the App opened #${seen.pulls.map((p) => p.number).join(', #')} for it, and must open none`);
    if (!seen.issues.length) return fail('no issue for it, and no pull request');
    if (test.says && !seen.issueSays)
      return fail(`issue #${seen.issues.join(', #')} is not the App's, or does not say ${test.says.source}`);
    return { pass: true, why: `issue #${seen.issues.join(', #')}, and no pull request of the App's` };
  }
  if (test.noIssue && seen.issues.length)
    return fail(`issue #${seen.issues.join(', #')} for it: the move is the App's to write, not Martin's`);
  // A move within its major owns its pull requests up to its first merge, as a run now reads them: the major that
  // follows is a move of its own (`Seen.major`), which a run kept before counted with them.
  const pulls = test.thenMajor ? keptUpToFirstMerge(seen.pulls) : seen.pulls;
  // A move that must stay within its pin's major (test 2): a major named by the first scan fails it before any wait.
  const within = test.thenMajor ? seen.moves[0] : undefined;
  if (within?.major) return fail(majorNextFault(within, []) ?? '');
  if (pulls.length === 0 && seen.rides) return fail(`no pull request: ${ridesWords(state, seen.rides)}`);
  if (pulls.length === 0)
    return fail(
      `no pull request (lane ${lanes}${seen.issues.length ? `; issue #${seen.issues.join(', #')} instead` : ''})`,
    );
  if (pulls.length > 1)
    return fail(
      `${pulls.length} pull requests, not one: ${pulls
        .map((p) => `#${p.number} ${where(p)}`)
        .join('; ')
        .slice(0, 400)}`,
    );
  const pull = pulls[0] as Pull;
  const tag = `#${pull.number}`;
  if (test.pr.by === 'pin') {
    const pins = new Set(seen.moves.flatMap((m) => m.pins.map((p) => p.file)));
    const extra = pull.files.filter((f) => !pins.has(f) && !(test.brings ?? []).some((b) => b.test(f)));
    const left = [...pins].filter((f) => !pull.files.includes(f));
    if (extra.length) return fail(`${tag} changes more than its pins: ${extra.join(', ')}`);
    if (left.length) return fail(`${tag} leaves pins behind: ${left.join(', ')}`);
    // It carries every one of its moves. The description names each move once (made.ts's `namedMark`): a name two of
    // the scan's moves share (Node at two images, 29) once for both, and a lockfile's move by its mark, which no public
    // name says, so the marks count for the lockfile's moves.
    const carried = pull.carries ?? [];
    const marks = carried.filter((name) => MARK.test(name)).length;
    const short = [...new Set(test.moves)].filter((name) =>
      lockfileMove(name)
        ? !carried.includes(name) && marks < seen.moves.filter((m) => m.name === name).length
        : !carried.includes(name),
    );
    if (short.length) return fail(`${tag} does not carry all its moves: ${short.join(', ')}`);
    // A routine update rides on its files' branch only on a day they have no fix, and a major on the `-major-` one.
    if (test.routine) {
      if (!branchFits(pull.branch, test)) return fail(`${tag} is on ${pull.branch}, not its files' branch for it`);
      const found = (pull.carries ?? []).filter((name) =>
        (state.scan1?.moves ?? []).some((m) => m.name === name && !isRoutine(m)),
      );
      // A lockfile's moves share one public name, routine or not, so the names cannot say for them.
      const told = found.filter((name) => !lockfileMove(name) && !MARK.test(name));
      if (told.length) return fail(`${tag} carries a finding's move too: ${told.join(', ')}`);
    }
  }
  if (!pull.mergedAt) return fail(`${tag} ${where(pull)}`.slice(0, 420));
  if (pull.touched.length)
    return fail(`${tag} merged at ${clock(state, pull.mergedAt)}, touched: ${pull.touched.join('; ')}`);
  const fault = recoveryFault(test, seen, pull);
  if (fault) return fail(fault);
  if (test.calls && seen.pinned) return fail(`${tag} merged at ${clock(state, pull.mergedAt)}; ${seen.pinned}`);
  if (test.queuedBy === 'app' && pull.queuedBy !== APP_BOT)
    return fail(`${tag} queued by ${pull.queuedBy ?? 'nobody'}, not the worker`);
  // W6: its deploy held by the level and the stop, and queued by the worker only once the line ran at Guarded.
  const unheld = test.deployHeld ? deployHeldFault(state.deployHeld, seen, pull) : undefined;
  if (unheld) return fail(`${tag} merged at ${clock(state, pull.mergedAt)}; ${unheld}`);
  if (!seen.deployedAt)
    return fail(`${tag} merged at ${clock(state, pull.mergedAt)}, not deployed: ${seen.notDeployed}`);
  // A routine update that rode after its file's fixes is timed from the pin watch's read of the scan it rode on, and
  // W6 from the line running at Guarded, the first moment its deploy may be queued.
  const read = seen.rides?.read;
  const released = test.deployHeld ? state.deployHeld?.released : undefined;
  const from = read?.at ?? released ?? state.scan1.createdAt;
  const took = (Date.parse(seen.deployedAt) - Date.parse(from)) / 60_000;
  const rode = read ? `, riding on scan ${read.run}, read ${clock(state, from)}` : '';
  const so = `${tag} merged ${clock(state, pull.mergedAt)}, deployed ${clock(state, seen.deployedAt)}${rode}`;
  if (took > state.limitMin) return fail(`${so}, past the limit of ${state.limitMin} min`);
  // A test that stands on no move of the scan's (test 20) has nothing for the next scan to stop listing.
  const scanned = standsOnMove(test);
  if (scanned && !state.scan2?.moves) return fail(`${so}; the next scan has not run`);
  // The test's own kind of move: a routine update and a finding's move may share a name, and each test is one kind.
  const mine = (m: Move) => (test.lockfile ? appLockfile(m, test) : test.moves.includes(m.name) && moveFits(m, test));
  // Still there is a move of the first scan's: one of its name from another version is the next move of that pin.
  const listed = (state.scan1.moves ?? []).filter(mine);
  const before = listed.length;
  const after = stillListed(listed, (state.scan2?.moves ?? []).filter(mine)).length;
  // Moves that share a name (a lockfile's names no package) are told apart by what they clear, or, routine, counted.
  const shared = test.clears !== undefined || (test.routine && test.moves.some((n) => n.startsWith('a package in ')));
  if (after > 0 && !(shared && after < before))
    return fail(`${so}; the next scan still ${test.routine ? 'lists' : 'reports'} it`);
  // The major it leaves for another day: listed by a scan after the merge, as a move of its own.
  let then = '';
  if (within) {
    const later = scansAfter(state, seen);
    const fault = majorNextFault(within, later);
    if (fault) return fail(`${so}; ${fault}`.slice(0, 520));
    // Either is the scan's own word, after the merge: the major as a move, or its pin said to wait for its content.
    const by = majorNext(within, later);
    if (!by) return fail(`${so}; no scan after the merge was read for its major`);
    then = by.listed
      ? `, its major${by.critical ? ', which clears a Critical,' : ''} listed after as a move of its own (scan ${by.scan})`
      : `, its major said by scan ${by.scan} to wait its days`;
    // At Guarded the major waits for Martin unless it clears a Critical, which merges by itself (rule 9): asked of a
    // test with `majorHeld`, and of any whose major merged before the confirming scan could list it.
    const judged = by.listed && (test.majorHeld || seen.majorScan) && !state.flags.includes('--lights-out');
    const unheld = judged ? majorFault(seen, by.critical) : undefined;
    if (unheld) return fail(`${so}${then}; ${unheld}`.slice(0, 520));
    if (judged)
      then = by.critical
        ? `${then}, the major, which clears a Critical, merged by itself in #${seen.major?.number} (rule 9)`
        : `${then}, held at Guarded in #${seen.major?.number}`;
  }
  const ended = !scanned ? 'merged' : test.routine ? 'no longer listed' : 'cleared';
  const dirt = state.clean;
  // An error logged before the move's pull request opened is not the move's; one with no time counts against all.
  const errors = dirt?.errorAt
    ? dirt.errorAt.filter((at) => !at || at >= pull.createdAt).length
    : (dirt?.errors.length ?? 0);
  if (dirt && errors + dirt.unhealthy.length + dirt.restarted.length)
    return fail(`${so}, ${ended}; not clean (see the run's last lines)`);
  const held = test.deployHeld ? heldWords(seen) : '';
  return { pass: true, why: `${so}, ${ended}${then}${held}${recoveryWords(test, seen)}, nobody touched it` };
}

/**
 * Why the major a later scan lists for a test with `majorHeld` is not as rule 9 has it at Guarded, or nothing while it
 * is. One that clears a Critical, by the scan's count, merges by itself: the App opened no pull request for it, or it
 * has not merged, or someone touched it, or someone but the worker queued it. One that clears none is held
 * (`majorHeldFault`).
 */
export function majorFault(seen: Pick<Seen, 'major' | 'majorHeldAt'>, critical: boolean): string | undefined {
  if (!critical) return majorHeldFault(seen);
  const major = seen.major;
  if (!major) return 'the App opened no pull request for its major, which clears a Critical';
  const tag = `#${major.number}`;
  if (major.touched.length) return `${tag} touched: ${major.touched.join('; ')}`;
  if (major.queuedBy && major.queuedBy !== APP_BOT) return `${tag} queued by ${major.queuedBy}, not the worker`;
  if (!major.mergedAt) return `${tag}, the major, which clears a Critical, has not merged by itself: ${where(major)}`;
  return undefined;
}

/**
 * Why the major a later scan lists for a test with `majorHeld`, which clears no Critical, is not held at Guarded, or
 * nothing while it is: the App opened no pull request for it on its files' `-major-` branch; the hold was broken
 * (merged, queued, touched, or passed by another rule than `major`); or it was never decided, the worker's word at its
 * head that it waits for the level.
 */
export function majorHeldFault(seen: Pick<Seen, 'major' | 'majorHeldAt'>): string | undefined {
  const major = seen.major;
  if (!major) return "the App opened no pull request for it on its files' -major- branch";
  const broken = holdBroken([major], 'major');
  if (broken) return broken;
  if (major.branch && !majorBranch(major.branch))
    return `#${major.number} is on ${major.branch}, not its files' -major- branch`;
  if (seen.majorHeldAt?.number !== major.number) return `#${major.number} not held yet: ${where(major)}`;
  return undefined;
}

/** Where a routine update that rides after its group's fixes stands, with no pull request of its own yet. */
function ridesWords(state: State, rides: NonNullable<Seen['rides']>): string {
  const fixes = rides.fixes.length ? `#${rides.fixes.join(', #')}` : 'none opened';
  if (!rides.merged) return `it rides after its group's fixes, not all merged (${fixes})`;
  if (!rides.scan) return `no scan of main since its group's fixes merged at ${clock(state, rides.merged)}`;
  const scan = `scan ${rides.scan.id} (${clock(state, rides.scan.createdAt)}), after its group's fixes merged`;
  if (!rides.read) return `the pin watch has not read ${scan}`;
  return `none since the pin watch read ${scan}, at ${clock(state, rides.read.at)}`;
}

/**
 * How long the worker is watched after the first sign that its pin watch read the scan that lists a reverted move
 * again (test 27): five of its polls, and four minutes at least. The watch writes a scan's pull requests and issues in
 * the one pass that reads it, so this is room for that pass to end, not a count of passes that might each open one.
 */
export const revertSettleMs = (workerPollS: number | undefined) =>
  Math.max(4 * 60_000, 5 * (workerPollS && workerPollS > 0 ? workerPollS : 60) * 1000);

/** A test's line: its mark, why, and, in the summary, the run it is from. */
export interface Line {
  id: string;
  mark: string;
  title: string;
  why: string;
  run?: string;
}
/** A set of lines with the pins of each test judged on either of them (catalogue.ts's `EITHER`) as that test's one. */
export function folded(lines: Line[]): Line[] {
  const out: Line[] = [];
  for (const line of lines) {
    const test = EITHER.find((each) => each.pins.includes(line.id));
    if (!test) out.push(line);
    else if (!out.some((each) => each.id === test.id)) {
      const pins = lines.filter((each) => test.pins.includes(each.id));
      const runs = [...new Set(pins.flatMap((pin) => (pin.run ? [pin.run] : [])))].join(', ');
      out.push({ id: test.id, title: test.title, ...eitherVerdict(pins), ...(runs ? { run: runs } : {}) });
    }
  }
  return out;
}
export const printed = (line: Line) =>
  `${line.id.padEnd(3)} ${line.mark.padEnd(8)} ${line.title.padEnd(46)} ${line.why}${line.run ? `  [${line.run}]` : ''}`;

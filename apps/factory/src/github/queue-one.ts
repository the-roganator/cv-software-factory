/**
 * Takes one pull request to the merge queue, at a head the review gate passed (`queueOne`): what the worker's three
 * queues share, `deploy-queue.ts`, `pin-queue.ts` and `workflow-pin-queue.ts`, each of which says which pull requests
 * are its own. Here too are what a queue keeps of them between passes, and the open pull requests it reads.
 *
 * When one is added, written again or left for Martin is in docs/COMPONENTS/APPROVAL-ROUTING.md#the-workers-part. How
 * the queues do it is in docs/COMPONENTS/GITHUB-WORKER.md#the-deploy-queue.
 */
import type { Logger } from 'pino';
import { z } from 'zod';
import { enqueues } from '../../../../policy/line.ts';
import { ACTIONS_APP } from '../gates/counts.ts';
import { type Actions, checksRunOf } from './actions.ts';
import type { WatchedHeads } from './branches.ts';
import { type GitHub, GitHubError } from './client.ts';
import type { DeployProposals } from './deploy-proposals.ts';
import { IssueRefused } from './issues.ts';
import type { LevelReader } from './level.ts';
import { type MergeQueue, queueOwn, REVIEW_CHECK } from './merging.ts';
import {
  checksAt,
  gateHold,
  type PullSource,
  type PullStates,
  type QueueSay,
  ruleAt,
  settledPulls,
} from './pull-states.ts';
import {
  QUEUE_TRIES,
  REMOVED_MARK,
  RUN_TRIES,
  removedComment,
  SPENT_RUNS_MARK,
  spentComment,
  spentRunsComment,
  spentSaid,
} from './queue-comments.ts';
import {
  checksWait,
  failedRun,
  latestRequired,
  levelWait,
  PULLS,
  type QueuePull,
  type QueueRule,
  type QueueWait,
  UNANSWERED_MS,
  unanswered,
  verdictWait,
} from './queue-waits.ts';
import { type CheckRun, finished, outcomeOf, type Reads } from './reads.ts';
import type { RefusalRecorder } from './refusals.ts';
import { refusalOf } from './server.ts';

export interface DeployQueueDependencies {
  github: GitHub;
  reads: Pick<Reads, 'checkRuns' | 'requiredChecks' | 'reviewVerdict' | 'mergeability' | 'mergeQueue'>;
  /**
   * The enqueue, the comment that says a head is out of tries, and the watch's commit written again for a failed check
   * at a head: without `comment` that is only logged, and without `commitAgain` a failed check waits for Martin.
   */
  actions: Pick<Actions, 'enqueuePullRequest'> & Partial<Pick<Actions, 'comment' | 'commitAgain'>>;
  /** What keeps, logs and signs a refusal; without it, a refusal is only logged. */
  recorder?: RefusalRecorder | undefined;
  /**
   * The commit each watch last wrote to its branch (`WatchedHeads`): a pull request is added only at that commit, the
   * watch's own work for its move or build, however its branch got anywhere else. A commit the queue writes again for
   * a failed check is recorded there as the watch's (`set`); without `set`, none is written.
   */
  heads: Pick<WatchedHeads, 'has'> & Partial<Pick<WatchedHeads, 'set'>>;
  /** Where the pin and workflow pin queues say what they decided of each pull request, for the read `pulls`. */
  pulls?: PullStates | undefined;
  /** The deploy watch's open proposals, which say what the app's deploy runs and what it runs now (`movesOnlyWait`). */
  proposals?: Pick<DeployProposals, 'get'> | undefined;
  /**
   * The line's stop and the level in force (`level.ts`): what the app's deploy is queued by, as an exact pin, as the
   * line queued it. The factory's deploy pin runs only what is already merged, and reads neither.
   */
  level?: LevelReader | undefined;
  /** The clock a head's age is read against. */
  now?: (() => number) | undefined;
  log: Logger;
}

/** How often a head is tried after a failure that may pass, before it is left for Martin. */
export const MAX_TRIES = 5;

/** The failures that may pass: a 409, or a GraphQL error that does not fit the state now; a limit; an outage. */
const PASSING: readonly string[] = ['conflict', 'rate-limited', 'server', 'network'];

/** A head the queue last tried to add, and how often a failure that may pass was met there. */
interface Attempt {
  at: string;
  failures: number;
  /** Once this worker added it, or found it in the queue: out of the queue with no removal of the queue's own read, it is not added again. */
  queued: boolean;
  /** Once it is refused, out of tries, or out of the queue for good. */
  done: boolean;
  /** Once the pull request says its checks are out of runs at this head (`RUN_TRIES`): nothing runs them again. */
  ranOut: boolean;
}

/**
 * What one watch keeps of the pull requests it queues, each by number: the head it last tried and what it last said of
 * it, so it tries each head once and says each wait once. Only the current head of each is kept. A watch of moves
 * (`source`) also says what it decided of each head, for the read `pulls` (`note`).
 */
export function queueState(deps: DeployQueueDependencies, repo: string, kind: string, source?: PullSource) {
  const { log } = deps;
  const tried = new Map<number, Attempt>();
  const said = new Map<number, string>();
  const pulls = source ? deps.pulls : undefined;
  /** The heads the level holds this pass, by number. */
  const held = new Map<number, 'level'>();
  return {
    /** Whether what the queue decides is said for the read `pulls`. */
    noting: pulls !== undefined,
    /**
     * What the queue decided of a head: in place of what it said there before when `replace`, else added to it. A hold
     * the level gives this pass (`levelHeld`) stands over any wait said after it: nothing queues the head below it.
     */
    note(number: number, head: string, say: QueueSay, replace = false) {
      if (replace) held.delete(number);
      const level = held.get(number);
      pulls?.say(repo, number, head, level && say.hold ? { ...say, hold: level } : say, replace);
    },
    /** The level's hold of a head this pass: said, and kept over any later wait's. */
    levelHeld(number: number, head: string, hold: 'level') {
      held.set(number, hold);
      pulls?.say(repo, number, head, { hold });
    },
    /** The pass made, with the pull requests it read as open. */
    passed(open: ReadonlySet<number>) {
      if (source === 'pin-queue' || source === 'workflow-queue') pulls?.passedQueue(repo, source, open);
    },
    attempt(number: number, head: string): Attempt {
      const at = `${number} ${head}`;
      const kept = tried.get(number);
      if (kept?.at === at) return kept;
      const attempt = { at, failures: 0, queued: false, done: false, ranOut: false };
      tried.set(number, attempt);
      return attempt;
    },
    wait(number: number, head: string, w: QueueWait) {
      const key = `${head} ${w.waits} ${w.why}`;
      if (said.get(number) === key) return;
      said.set(number, key);
      log.info({ repo, number, head, waits: w.waits, why: w.why }, `the ${kind} pull request waits to be queued`);
    },
    /** Forgets the pull requests no longer open, so a long-lived worker keeps nothing of them. */
    keep(open: ReadonlySet<number>) {
      for (const number of tried.keys()) if (!open.has(number)) tried.delete(number);
      for (const number of said.keys()) if (!open.has(number)) said.delete(number);
    },
  };
}

/** The checks that failed on the queue's commit, by name. */
const failedOnQueue = (queue: Pick<MergeQueue, 'checks'>): string[] =>
  queue.checks.filter((run) => finished(run) && outcomeOf(run.conclusion) === 'failure').map((run) => run.name);

/** A commit's message, as git's data API gives it. */
const MESSAGE = z.object({ message: z.string() });
/** When a commit was made. */
const MADE_AT = z.object({ committer: z.object({ date: z.string() }) });

/**
 * What the queues do with a head of the App's own move, which the gate passed, whose required checks failed: once
 * every required check there has finished, the watch's commit is written again (`commitAgain`: the same tree on the
 * same parent, its `Checks-run:` line one more), so GitHub runs every check, and the gate, on a new head, which is
 * recorded as the watch's. At `RUN_TRIES` it says so once on the pull request and leaves the head red for Martin. A
 * failed check another app posted is not GitHub Actions' to run again, and is left as it is. Each case waits, and says
 * why once, as every wait does.
 */
async function writeAgain(
  deps: DeployQueueDependencies,
  state: ReturnType<typeof queueState>,
  repo: string,
  kind: string,
  pull: QueuePull,
  attempt: Attempt,
  latest: readonly CheckRun[],
  wait: QueueWait,
  silent: readonly string[] = [],
): Promise<void> {
  const { github, actions, heads, log } = deps;
  const { number } = pull;
  const head = pull.head.sha;
  const failed = latest.filter(failedRun);
  if (!actions.commitAgain || !heads.set || attempt.ranOut || failed.some((run) => run.app !== ACTIONS_APP)) {
    state.note(number, head, { hold: 'checks-spent' });
    return state.wait(number, head, wait);
  }
  // Each case below runs the checks again, but where it says they are out of tries.
  state.note(number, head, { hold: 'checks' });
  const going = latest.filter((run) => !finished(run)).map((run) => run.name);
  if (going.length)
    return state.wait(number, head, { waits: 'checks', why: `${wait.why}; waiting for ${going.join(', ')}` });
  const names = [...failed.map((run) => run.name), ...silent];
  const { body: commit } = await github.poll(repo, `/repos/${repo}/git/commits/${head}`, MESSAGE);
  const run = checksRunOf(commit.message);
  if (run >= RUN_TRIES) {
    // Said before the head is left, so a comment that could not be made is tried on the next pass: made once, across
    // restarts, and on a pin move's pull request once for every head the watch makes of it, which its words cover. A
    // check Martin runs again and passes lets the head on, as any green check does.
    if (actions.comment && !(await spentSaid(github, repo, number, kind === 'pin' ? null : head, SPENT_RUNS_MARK)))
      await actions.comment(repo, number, spentRunsComment(head, names, kind === 'pin'));
    attempt.ranOut = true;
    state.note(number, head, { hold: 'checks-spent' });
    log.warn(
      { repo, number, head, checks: names },
      `the ${kind} pull request's checks failed in ${RUN_TRIES} runs: it waits for Martin`,
    );
    return state.wait(number, head, wait);
  }
  let again: string;
  try {
    // The two hold the same changes, so whichever the branch is at, should the answer be lost, is the watch's.
    again = await actions.commitAgain(repo, pull.head.ref, head, run + 1, (made) =>
      heads.set?.(repo, pull.head.ref, made, head),
    );
  } catch (error) {
    if (error instanceof GitHubError && PASSING.includes(error.kind) && ++attempt.failures < MAX_TRIES) {
      log.info({ repo, number, head, err: error }, `the ${kind} pull request's head was not written again yet`);
      return;
    }
    // Refused, or a failure that will not pass: the head is Martin's, and says why in the log.
    attempt.ranOut = true;
    state.note(number, head, { hold: 'checks-spent' });
    log.warn(
      { repo, number, head, err: error },
      `the ${kind} pull request's head was not written again: it waits for Martin`,
    );
    return;
  }
  heads.set(repo, pull.head.ref, again);
  attempt.done = true;
  log.info(
    { repo, number, head, commit: again, run: run + 1, checks: names },
    `wrote the ${kind} pull request's head again, so its checks run again`,
  );
}

/**
 * Adds one pull request, already known to be one of its kind the worker queues, to the queue at its head once the gate
 * passed that head by the rule and its checks are green; otherwise says why it waits. `confirm`, when given, is read
 * last, once all else passes and just before the enqueue, as it costs more and should be fresh: a wait it gives is
 * said as the others are. `level`, when given, is asked whether it queues the rule. `theirs`, for a head the worker
 * did not write and never writes, is what a required check that failed there waits for, in place of the head written
 * again.
 */
export async function queueOne(
  deps: DeployQueueDependencies,
  state: ReturnType<typeof queueState>,
  repo: string,
  kind: string,
  pull: QueuePull,
  rules: readonly QueueRule[],
  attempt: Attempt,
  {
    confirm,
    level,
    theirs,
  }: { confirm?: () => Promise<QueueWait | undefined>; level?: LevelReader; theirs?: string } = {},
): Promise<void> {
  const { github, reads, actions, recorder, log } = deps;
  const { number } = pull;
  const head = pull.head.sha;
  // Each a conditional request, read together: one that has not changed costs nothing against the rate limit.
  const [verdict, runs, required, mergeable] = await Promise.all([
    reads.reviewVerdict(repo, number),
    reads.checkRuns(repo, head),
    reads.requiredChecks(repo, 'main'),
    reads.mergeability(repo, number),
  ]);
  if (state.noting) {
    // What the head is, said afresh each pass: the gate's rule there, and its checks, of the tries the worker gives.
    const judged = ruleAt(verdict, head);
    const names = required.filter((name) => name !== REVIEW_CHECK);
    const of = theirs === undefined && actions.commitAgain ? RUN_TRIES : 1;
    const checks = await checksAt(github, repo, head, latestRequired(runs, required), names, of);
    state.note(number, head, { ...(judged ? { rule: judged } : {}), ...(names.length ? { checks } : {}) }, true);
  }
  const gate = verdictWait(verdict, head, rules);
  // What never answered here, once the head is old enough. A verdict that holds is an answer, and GitHub runs nothing on
  // a head that conflicts, which its watch makes again.
  let silent = theirs === undefined && actions.commitAgain ? unanswered(verdict, head, runs, required) : [];
  if ((gate && !silent.includes(REVIEW_CHECK)) || mergeable.head !== head || mergeable.conflicts !== false) silent = [];
  if (silent.length) {
    const { body } = await github.poll(repo, `/repos/${repo}/git/commits/${head}`, MADE_AT);
    // Since the head was made, or since the gate last ended there with no answer, if that is later.
    const since = Math.max(Date.parse(body.committer.date), Date.parse(verdict.check?.completedAt ?? '') || 0);
    if (!((deps.now ?? Date.now)() - since >= UNANSWERED_MS)) silent = [];
  }
  if (gate && !silent.length) {
    if (state.noting)
      state.note(number, head, { hold: await gateHold(github, repo, number, verdict, head, theirs !== undefined) });
    return state.wait(number, head, gate);
  }
  // The rule it passed by, one of `rules`: the verdict was read for this head.
  const rule = verdict.judged?.rule as QueueRule;
  // A rule the level never queues (a major below Lights-out) waits on Martin whatever else it waits for: said first, as
  // the waits below may return before the level is read for the enqueue. What the queue does is unchanged.
  if (!gate && state.noting && level && !enqueues(await level(), rule)) state.levelHeld(number, head, 'level');
  const checks = checksWait(runs, required);
  const red = checks?.waits === 'failed';
  if (red && theirs !== undefined) {
    state.note(number, head, { hold: 'checks-spent' });
    return state.wait(number, head, { waits: 'failed', why: `${checks.why}: ${theirs}` });
  }
  if (checks && !red && !silent.length) {
    state.note(number, head, { hold: 'checks' });
    return state.wait(number, head, checks);
  }
  const queue = await reads.mergeQueue(repo, number);
  const out = queue.head === head ? queue.removed : null;
  const failed = out !== null && queueOwn(out);
  // Taken out at this head by a person, by GitHub's record of it (or by nobody it names, for no reason of the
  // queue's), it stays out, as a restart reads the same record, and is not written again for a check that failed there,
  // which would queue it as a new head. Said before the head is left, once across restarts, as below.
  if (out?.atHead && !failed) {
    if (actions.comment && !(await spentSaid(github, repo, number, head, REMOVED_MARK)))
      await actions.comment(repo, number, removedComment(head, out));
    attempt.done = true;
    state.note(number, head, { hold: 'dequeued' });
    log.warn(
      { repo, number, head, reason: out.reason, by: out.by },
      `someone took the ${kind} pull request out of the merge queue: it waits for Martin`,
    );
    return;
  }
  // Taken out by the queue itself (a failed check, a group ahead that failed, a stack below it that changed, a conflict
  // that has since gone: `queueOwn`), it goes in again below, up to `QUEUE_TRIES` times; then it stays out too, and a
  // check that fails there since is not run again, as one written again would be queued as a new head.
  if (failed && out.failures >= QUEUE_TRIES) {
    // Said before the head is left, so a comment that could not be made is tried on the next pass, and only when the
    // pull request does not say it already: it is made once, across restarts.
    if (actions.comment && !(await spentSaid(github, repo, number, head)))
      await actions.comment(repo, number, spentComment(head, failedOnQueue(queue), out.reason));
    attempt.done = true;
    state.note(number, head, { hold: 'queue-spent' });
    log.warn(
      { repo, number, head, failures: out.failures, reason: out.reason },
      `the merge queue took the ${kind} pull request out itself ${QUEUE_TRIES} times: it waits for Martin`,
    );
    return;
  }
  const waits = gate ?? checks;
  // One in the queue is the queue's to answer for: written again, it would leave it.
  if (waits && silent.length && queue.head === head && queue.queued) return state.wait(number, head, waits);
  if (waits) return writeAgain(deps, state, repo, kind, pull, attempt, latestRequired(runs, required), waits, silent);
  if (mergeable.head !== head || mergeable.conflicts !== false) {
    const why = mergeable.conflicts ? 'it conflicts with main' : 'GitHub has not said whether it conflicts';
    // GitHub not having said yet is no conflict: it says on a later pass.
    if (mergeable.conflicts) state.note(number, head, { hold: 'conflict' });
    return state.wait(number, head, { waits: 'conflict', why });
  }
  if (queue.head === head && queue.queued) {
    attempt.queued = true;
    state.note(number, head, { queued: true });
    return;
  }
  // Added by this worker and gone from the queue with no removal of the queue's own read: not added again.
  if (attempt.queued && !failed) {
    attempt.done = true;
    // Out of the queue by no removal of the queue's own: the worker adds this head no more, as for one a person took out.
    state.note(number, head, { hold: 'dequeued' });
    return;
  }
  // The line's stop and the level, read now, just before the enqueue, so what Martin changed holds from this pass:
  // none read is stopped, at Supervised (`level.ts`).
  if (level) {
    const merging = await level();
    const allowed = levelWait(merging, rule);
    if (allowed) {
      // Stopped only where the level itself would queue it, and moves once the line runs; else it waits on Martin.
      state.note(number, head, { hold: enqueues(merging, rule) ? 'stopped' : 'level' });
      return state.wait(number, head, allowed);
    }
  }
  // Read the last thing before the enqueue, so what it confirms (who labelled a pin move) is as fresh as it can be:
  // GitHub's enqueue takes no condition on a label: a label taken off in the one request between is not seen, and
  // nothing takes a pull request out of the queue once it is in. Martin takes it out by hand.
  const confirmed = await confirm?.();
  if (confirmed) {
    // What is confirmed last is who labelled a pin move: a label someone else took off, now or on an earlier pull
    // request of the move, or events that cannot be read whole, which hold as a label taken off.
    state.note(number, head, { hold: 'label' });
    return state.wait(number, head, confirmed);
  }

  try {
    const entry = await actions.enqueuePullRequest(repo, number, head);
    attempt.queued = true;
    state.note(number, head, { queued: true });
    log.info(
      { repo, number, head, rule, position: entry.position, ...(failed ? { again: out.failures } : {}) },
      `added the ${kind} pull request to the merge queue`,
    );
  } catch (error) {
    if (error instanceof GitHubError && PASSING.includes(error.kind) && ++attempt.failures < MAX_TRIES) {
      log.info({ repo, number, head, err: error }, `the ${kind} pull request was not queued yet: tries again`);
      return;
    }
    attempt.done = true;
    state.note(number, head, { hold: 'martin' });
    // The guard's refusal of an issue the App did not open is kept by the guard; a branch's, a deploy's or GitHub's
    // 403 is kept here, as the worker's door keeps one.
    const refusal =
      error instanceof IssueRefused ? undefined : refusalOf(error, 'enqueuePullRequest', repo, { number });
    if (refusal && recorder) {
      await recorder.record(refusal).catch((kept: unknown) => {
        log.error({ repo, number, err: kept }, 'could not keep a refusal');
      });
    }
    log.warn(
      { repo, number, head, err: error, refused: refusal !== undefined || error instanceof IssueRefused },
      `the ${kind} pull request was not added to the merge queue: it waits for Martin`,
    );
  }
}

/** How many pages of a hundred open pull requests a pass reads: the pin watch opens one for each file's moves. */
export const OPEN_PAGES = 5;

/** A repository's open pull requests, oldest first, up to `OPEN_PAGES` pages; any past them are left for the next pass. */
export async function openPulls(
  deps: { github: GitHub; log: Logger },
  repo: string,
  kind: string,
): Promise<QueuePull[]> {
  const pulls: QueuePull[] = [];
  for (let page = 1; page <= OPEN_PAGES; page++) {
    const { body } = await deps.github.poll(
      repo,
      `/repos/${repo}/pulls?state=open&per_page=100&sort=created&direction=asc&page=${page}`,
      PULLS,
    );
    pulls.push(...body);
    if (body.length < 100) return pulls;
  }
  deps.log.warn(
    { repo, read: pulls.length },
    `more pull requests are open than the ${kind} queue reads: it reads the oldest`,
  );
  return pulls;
}

/**
 * The pull requests the record has open that are no longer in the open list a queue read whole: merged or closed since
 * the pin watch, which reads each hour, last saw them, said so now. A list cut short says nothing of what it left out.
 */
export async function settleGone(
  deps: { github: GitHub; pulls?: PullStates | undefined; log: Logger },
  repo: string,
  open: readonly QueuePull[],
): Promise<void> {
  const { pulls } = deps;
  if (!pulls || open.length >= OPEN_PAGES * 100) return;
  const listed = new Set(open.map((pull) => pull.number));
  const gone = pulls.openPulls(repo).filter((each) => each.number !== undefined && !listed.has(each.number));
  if (!gone.length) return;
  try {
    pulls.settle(repo, await settledPulls(deps.github, repo, gone));
  } catch (error) {
    deps.log.warn({ repo, err: error }, 'could not read what became of a pull request that left the open list');
  }
}

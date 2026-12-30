/**
 * What the line does next with a work item, decided from its events and the little the line knows beside them
 * (`Facts`): how it goes round is in docs/COMPONENTS/ORCHESTRATOR.md#the-line, and past its merge in
 * docs/COMPONENTS/RELEASE-AND-VERIFY.md. Pure, so a test drives it with a list of events, and a line that stopped or
 * crashed carries on from the last event it appended.
 *
 * `fold` (`state.ts`) turns the events into where the work item is, and `decide` turns that into one next action
 * (`Next`). What Martin's answer to a hold does depends on why it was held: `ANSWERS` has a rule for each cause and
 * each answer. The bounds on the loop are `LIMITS`; those on one step, its turns and its deadline, are its agent's
 * (`agents/`).
 */
import {
  ALWAYS_HELD,
  CLOSE_AGREES,
  closedBy,
  cutTo,
  type GateRule,
  LIMITS,
  type PayloadOf,
  pointsAtSomething,
  STAGES,
  type Stage,
  sameVersion,
  ticketPoints,
  touches,
  WORDS_LEAVE_HELD,
} from '@software-factory/events';
import { DRY_RUN_NUMBERS_FROM } from '../github/actions.ts';
import { whoAborted } from '../release/watch.ts';
import { type MergeFacts, mergeDecision } from './merging.ts';
import { fold, type LineEvent, type WorkItemState } from './state.ts';

/** The agents the line runs, each in a runner. */
export type LineAgent = 'planner' | 'coder' | 'reviewer' | 'describer';

/** The bounds on the loop, shared with the console, which draws how near a work item is to them. */
export { LIMITS };

/** One thing to do next. */
export type Next =
  /** Open the ticket's issue in the app's repository, as the work item enters Plan. */
  | { do: 'open-issue' }
  /**
   * Record the issue the row names, which GitHub has, as `issue.opened`, when its record failed as it opened: the line
   * asks for it in place of the planner's first step (`recordFirst`).
   */
  | { do: 'record-issue'; issue: number }
  /** Run an agent's step in a runner. A coder's later round resumes its own session. */
  | { do: 'step'; agent: LineAgent; round: number }
  /**
   * Send the work back to an earlier stage, with what sent it as figures: the review's blocking findings, an approving
   * review's suggestions, or the required checks that failed. Martin's answer sends it back with none of them.
   */
  | { do: 'return'; from: Stage; to: Stage; reason: string; blocking?: number; suggestions?: number; failed?: string[] }
  /** Hold the work item for Martin. */
  | { do: 'hold'; hold: PayloadOf<'hold.started'> }
  /** Add the pull request to the merge queue at the head the review gate judged, by its rule (`merging.ts`). */
  | { do: 'enqueue'; number: number; head: string; rule: GateRule }
  /** Record the review gate's refusal of the pull request's head, signed by the GitHub worker and verified. */
  | { do: 'refused'; head: string; refusal: PayloadOf<'action.refused'> }
  /**
   * Answer the open threads of the latest review (`acceptedFindings`), and of each earlier finding one holds again,
   * saying Martin accepted it in the console, with his words if they are not his alone, and resolve them: his approval
   * of the hold stood in for the reviewer's.
   */
  | { do: 'accept'; review: number; answer: number; words?: string }
  /**
   * Nothing to do until something outside the line happens: the gates (the review gate's verdict among them), Martin,
   * the merge queue, the release in flight, or the work in flight a spec that overlaps waits on.
   */
  | { do: 'wait'; for: 'gates' | 'martin' | 'queue' | 'release' | 'overlap' }
  /** Wait on the work in flight whose specs share files with this one's, before the coder starts. */
  | { do: 'wait-on'; on: string[]; files: string[] }
  /** Verify the promoted release that carries the change, by the sense that saw the defect. */
  | { do: 'verify'; release: PayloadOf<'release.promoted'> }
  /**
   * Hand a released improvement over to the flag pass: its change is in the app behind its flag, off, and Martin
   * widens it from the console. Its row on the line ends; the work item stays open, for the flag pass to judge.
   */
  | { do: 'hand-over'; release: PayloadOf<'release.promoted'> }
  /**
   * Look again at a work item's signal, by the sense that saw it, at the version the stable Service runs: at a held or
   * waiting one, after a release (`release`), or as the work it waited on ended (`wait`); at a ticket the line has just
   * taken, before Plan (`take`).
   */
  | { do: 'recheck'; for: 'release' | 'wait' | 'take' }
  /**
   * Close the work item as verified, and its issue as completed, saying what cleared it: the verification, Martin's
   * word, with what he said, or a look again that found the defect gone on a release that did not carry its fix,
   * naming the fixes the releases since its signal was last seen carried. Its pull request, if it has one open, closes
   * with it. A ticket that cleared as the line took it has no issue yet, and none is opened.
   */
  | {
      do: 'verified';
      verification: PayloadOf<'verification.finished'> | undefined;
      answer?: string;
      rechecked?: PayloadOf<'signal.rechecked'>;
    }
  /** Close the work item, as Martin answered: before its merge, or after it, at Release or Verify. */
  | { do: 'close'; reason: string; merged: boolean }
  /**
   * The work item is over: it closed. Closed by Martin himself (`discarded`), its pull request, unmerged, and its issue
   * close with it, with his reason.
   */
  | { do: 'finish'; discarded?: string };

/** What the line knows of a work item beside its events: its issue, and how often its step in hand has failed. */
export interface Facts {
  issue: number | null;
  failures: number;
  /** Why the last attempt failed. */
  failure: string | null;
  /**
   * What the work item has spent on models, as the gateway counts it, and the most it may: the gateway refuses its
   * agents' calls from then on, so the line holds it rather than start a step that cannot finish. None, no cap.
   */
  spend?: { spentUsd: number; limitUsd: number };
  /**
   * The work items in flight whose specs share files with this one's, each with the files: given only at the point
   * after Plan where a spec is checked against them. None known, no wait.
   */
  overlaps?: { workItem: string; files: string[] }[];
  /** For each work item it waits on, when it closed, or null while it is open. Not known, it waits on. */
  waitedOn?: Record<string, { closedAt: string } | null>;
  /**
   * The latest real release promoted, which the stable Service runs, and whether a look again at it is still due: no
   * more than the policy's wait after it, or after the hold or wait started, whichever is later; always, for a ticket
   * the line has just taken (`atTake`). None known, no look.
   */
  stable?: Stable;
  /**
   * What GitHub says of the pull request now, and the controls in force, given only at the point where a change that
   * passed its gates and review is ready to merge (`atMerge`); null when the line could not read it, and it waits. None
   * given, the change is held for Martin's merge, as it is with nothing read.
   */
  merge?: MergeFacts | null;
}

/** The release the stable Service runs, as a look again at a held or waiting work item needs it. */
export interface Stable {
  release: string;
  version: string;
  /** Whether it is soon enough, after the release or the hold or wait, to look. */
  due: boolean;
}

/** The stage a decision puts a work item in, as the line's table records it. */
export type QueueStage = 'plan' | 'build' | 'waiting' | 'gates' | 'review' | 'release' | 'verify' | 'held' | 'ended';

export interface Decision {
  stage: QueueStage;
  next: Next;
}

/** The stage each agent works in. */
export const STAGE_OF: Record<LineAgent, 'plan' | 'build' | 'review'> = {
  planner: 'plan',
  coder: 'build',
  reviewer: 'review',
  describer: 'review',
};

/**
 * The planner's first step waits for the record of the issue the row names (`issue.opened`), which GitHub has: the
 * issue is recorded before any spec. A dry run's issue, which GitHub never had, has none.
 */
export function recordFirst(next: Next, state: WorkItemState, issue: number | null): Next {
  // Only before anything was planned, pushed, merged or sent back: a work item that was has had its issue since, and
  // nothing is backfilled.
  if (next.do !== 'step' || next.agent !== 'planner' || state.begun || issue === null) return next;
  if (issue >= DRY_RUN_NUMBERS_FROM || state.issueRecorded === issue) return next;
  return { do: 'record-issue', issue };
}

export function decide(events: readonly LineEvent[], facts: Facts): Decision {
  const s = fold(events);
  if (s.closed) {
    if (s.discarded !== undefined) return { stage: 'ended', next: { do: 'finish', discarded: s.discarded } };
    return { stage: 'ended', next: { do: 'finish' } };
  }
  // A merge held for Martin is decided again on what GitHub says now: the gate may have judged its head again.
  if (s.hold?.cause === 'merge' && facts.merge && !s.merged) {
    const merging = mergeDecision(s, facts.merge);
    if (merging) return merging;
  }
  // His approval of a merge's hold in the console waits for the merge; the line still adds it to the queue when the gate
  // and the controls let it, as it would have without his word.
  if (s.answer?.cause === 'merge' && s.answer.resolution === 'wait' && facts.merge && !s.merged) {
    const merging = mergeDecision(s, facts.merge);
    if (merging?.next.do === 'enqueue' || merging?.next.do === 'refused') return merging;
  }
  if (s.hold) {
    if (!WORDS_LEAVE_HELD.includes(s.hold.cause)) {
      if (s.cleared && closesWhenCleared(s)) {
        return { stage: 'held', next: { do: 'verified', verification: undefined, rechecked: s.cleared } };
      }
      if (lookDue(s, facts.stable)) return { stage: 'held', next: { do: 'recheck', for: 'release' } };
    }
    return { stage: 'held', next: { do: 'wait', for: 'martin' } };
  }
  const answered = s.answer && afterAnswer(s.answer, s.merged);
  if (answered) return answered;
  if (s.merged) return afterMerge(s);

  const step = (agent: LineAgent): Decision => {
    const stage = STAGE_OF[agent];
    if (facts.spend && facts.spend.spentUsd >= facts.spend.limitUsd) {
      const { spentUsd, limitUsd } = facts.spend;
      const reason = `The work item has spent $${spentUsd.toFixed(2)} on models, and may spend $${limitUsd.toFixed(2)}`;
      return {
        stage: 'held',
        next: { do: 'hold', hold: { stage, kind: 'held', cause: 'spend', reason, limitUsd, spentUsd } },
      };
    }
    if (facts.failures >= LIMITS.failures) {
      const why = facts.failure ? `: ${facts.failure}` : '';
      return {
        stage: 'held',
        next: {
          do: 'hold',
          hold: {
            stage,
            kind: 'held',
            cause: 'failures',
            reason: cutTo(`The ${agent} failed ${facts.failures} times${why}`, 300),
          },
        },
      };
    }
    return { stage, next: { do: 'step', agent, round: s.round } };
  };

  if (!s.spec) {
    // Before its issue opens and the planner starts: a ticket whose signal is gone from the stable version, which a
    // release since may have fixed, closes as verified, with nothing spent on it.
    if (atTake(s) && facts.issue === null) {
      if (s.cleared) return { stage: 'plan', next: { do: 'verified', verification: undefined, rechecked: s.cleared } };
      if (lookDue(s, facts.stable)) return { stage: 'plan', next: { do: 'recheck', for: 'take' } };
    }
    // A report's ticket that names only its page waits for Martin's words before its issue opens, so a public issue
    // never carries a guess, and before every plan of it, a first or a later one.
    if (undescribed(s)) return { stage: 'held', next: { do: 'hold', hold: undescribedHold(s) } };
    if (facts.issue === null) return { stage: 'plan', next: { do: 'open-issue' } };
    return step('planner');
  }
  // Before the coder starts, and before a spec that always needs Martin is held for him: the work item may close as
  // verified on another's fix.
  if (s.waiting) {
    if (s.cleared) return { stage: 'waiting', next: { do: 'verified', verification: undefined, rechecked: s.cleared } };
    if (!s.waiting.ended) {
      const { waitedOn } = facts;
      const over = waitedOn !== undefined && s.waiting.on.every((workItem) => waitedOn[workItem]);
      // An improvement has no signal to look at again: the work it waited on closed, and it goes on.
      if (over && !s.request) return { stage: 'waiting', next: { do: 'recheck', for: 'wait' } };
      if (!over) {
        if (lookDue(s, facts.stable)) return { stage: 'waiting', next: { do: 'recheck', for: 'release' } };
        return { stage: 'waiting', next: { do: 'wait', for: 'overlap' } };
      }
    }
  } else if (!s.pullRequest && !s.rebuild && facts.overlaps?.length) {
    const on = facts.overlaps.map((o) => o.workItem).slice(0, 40);
    const files = [...new Set(facts.overlaps.flatMap((o) => o.files))].slice(0, 40);
    return { stage: 'waiting', next: { do: 'wait-on', on, files } };
  }
  // Every spec of an improvement waits for Martin before any code: it widens what the app does, whatever its risks.
  if (s.request && !s.specApproved) {
    const reason =
      'The spec of an improvement Martin asked for: it waits for his approval before any code is written, in every autonomy mode';
    return { stage: 'held', next: { do: 'hold', hold: { stage: 'plan', kind: 'approval', cause: 'spec', reason } } };
  }
  // The rule holds the specs written under it: the planner's since its criteria named where each comes from. One in
  // the store from before carries on as it was.
  const underRule = s.spec.criteria.some((criterion) => criterion.from !== undefined);
  const held = underRule ? s.spec.risks.filter((risk) => ALWAYS_HELD.includes(risk)) : [];
  if (held.length && !s.specApproved) {
    const reason = `The spec is tagged ${held.join(', ')}: the fix changes behaviour beyond what the ticket is about, which needs Martin in every autonomy mode`;
    return { stage: 'held', next: { do: 'hold', hold: { stage: 'plan', kind: 'approval', cause: 'spec', reason } } };
  }
  // The change was made to the spec before: the coder meets the new one in a round of its own.
  if (s.respecified && !s.rebuild) {
    const reason = 'The planner wrote the spec again: the change is held to the new one';
    return { stage: 'build', next: { do: 'return', from: 'review', to: 'build', reason } };
  }
  if (!s.pullRequest || s.rebuild) {
    if (s.fenceRefusals >= LIMITS.fenceRefusals) {
      return { stage: 'held', next: { do: 'hold', hold: fenceHold(s.fenceRefusals) } };
    }
    return step('coder');
  }
  if (!s.gatesPassed) {
    if (s.gates?.conclusion !== 'failed') return { stage: 'gates', next: { do: 'wait', for: 'gates' } };
    const reason = cutTo(`The gates failed: ${s.gates.failed.join(', ') || 'a check'}`, 200);
    if (s.gateReturns >= LIMITS.gateReturns) {
      return { stage: 'held', next: { do: 'hold', hold: { stage: 'gates', kind: 'held', cause: 'gates', reason } } };
    }
    return { stage: 'build', next: { do: 'return', from: 'gates', to: 'build', reason, failed: s.gates.failed } };
  }
  if (!s.review) return step('reviewer');
  switch (s.review.verdict) {
    case 'escalated': {
      const cause = s.review.findings.some((f) => f.ticket) ? 'beyond-ticket' : 'review';
      return {
        stage: 'held',
        next: { do: 'hold', hold: { stage: 'review', kind: 'held', cause, reason: cutTo(s.review.note, 300) } },
      };
    }
    case 'changes-requested': {
      const reason = cutTo(`Review asked for changes: ${s.review.note}`, 200);
      if (s.reviews.length >= LIMITS.reviews) {
        return {
          stage: 'held',
          next: { do: 'hold', hold: { stage: 'review', kind: 'held', cause: 'review', reason } },
        };
      }
      const blocking = s.review.findings.filter((f) => f.blocking).length;
      return { stage: 'build', next: { do: 'return', from: 'review', to: 'build', reason, blocking } };
    }
    case 'approved': {
      // His approval of a held review answers its open threads before the change goes on, so none stays open.
      if (s.accepted) {
        const { words, answer } = s.accepted;
        return {
          stage: 'review',
          next: { do: 'accept', review: s.reviews.length, answer, ...(words === undefined ? {} : { words }) },
        };
      }
      const suggestions = s.review.findings.filter((f) => !f.blocking).length;
      // His approval stands in for the reviewer's, and sends the change on as it is.
      if (suggestions && suggestionsGoBack(s) && s.answer?.resolution !== 'approve') {
        const reason = `The review approved, with ${suggestions === 1 ? 'a suggestion' : `${suggestions} suggestions`} to take or decline`;
        return { stage: 'build', next: { do: 'return', from: 'review', to: 'build', reason, suggestions } };
      }
      if (!s.described) return step('describer');
      if (s.enqueued) return { stage: 'review', next: { do: 'wait', for: 'queue' } };
      if (facts.merge === null) return { stage: 'review', next: { do: 'wait', for: 'gates' } };
      if (facts.merge) return mergeDecision(s, facts.merge) ?? { stage: 'held', next: { do: 'wait', for: 'martin' } };
      return {
        stage: 'held',
        next: {
          do: 'hold',
          hold: {
            stage: 'review',
            kind: 'approval',
            cause: 'merge',
            reason: s.request
              ? `The improvement in pull request #${s.pullRequest.number} has passed its gates and review, and waits for Martin to merge it, as an improvement does in every mode`
              : `The fix in pull request #${s.pullRequest.number} has passed its gates and review, and waits for Martin to merge it`,
          },
        },
      };
    }
  }
}

/**
 * Whether a work item is where a change that passed its gates and review is ready to merge, and what GitHub says of its
 * pull request decides what the line does next (`merging.ts`): held for the merge, or answered by Martin to wait for
 * it, or about to be held for it with nothing read. Not once it is merged or in the merge queue.
 */
export function atMerge(s: WorkItemState, events: readonly LineEvent[], facts: Facts): boolean {
  if (s.merged || s.closed || !s.pullRequest || s.enqueued) return false;
  if (s.hold) return s.hold.cause === 'merge';
  if (s.answer?.cause === 'merge' && s.answer.resolution === 'wait') return true;
  const { merge: _, ...unread } = facts;
  const { next } = decide(events, unread);
  return next.do === 'hold' && next.hold.cause === 'merge';
}

/**
 * Whether Martin's answer closes the work item, and the line has yet to: it closes its pull request, its issue and
 * itself (`afterAnswer`), so a read of GitHub meanwhile leaves the pull request to it. Closed by the line and not yet
 * recorded, after a crash, it would otherwise read as closed by Martin on GitHub, with none of his reason.
 */
export function closesOnAnswer(state: WorkItemState): boolean {
  return !state.closed && !state.hold && state.answer?.resolution === 'close';
}

/**
 * Whether a held work item closes as verified by itself when a look again finds its signal cleared: the line held it
 * because its steps, gates or cap stopped the work, as the fence kept refusing the coder, the gates kept failing, a
 * step kept failing, the spend reached its cap, or the reviewer asked for changes once too often (the latest review
 * asks for changes). Any other hold waits on Martin's judgement, and only says the signal cleared.
 */
export function closesWhenCleared(state: WorkItemState): boolean {
  // An improvement has no defect to clear.
  if (state.request) return false;
  const cause = state.hold?.cause;
  if (cause === 'review') return state.reviews.at(-1)?.verdict === 'changes-requested';
  return cause === 'scope' || cause === 'gates' || cause === 'failures' || cause === 'spend';
}

/**
 * Whether a visitor's report's work item waits for Martin to describe what is wrong before any planner step: its ticket
 * points at nothing narrower than its page (a symptom of the whole page, none of the page's passages or elements
 * chosen, a page that could not be read, or a ticket from before triage could point), and none of his answers the
 * planner reads has his words, which on such a work item reach it only shared. No agent reads a report, so a planner
 * given only the route and the kind of problem could find and fix another defect of that kind there, and the reviewer
 * would pass it. Once his shared words reach the planner, on this hold or any other, it plans from them, and this never
 * holds again.
 */
export const undescribed = (state: WorkItemState): boolean =>
  state.firstSense === 'report' &&
  state.ticket !== undefined &&
  !state.request &&
  !pointsAtSomething(ticketPoints(state.ticket)) &&
  !state.answers.some((answer) => answer.answer !== undefined);

/**
 * The hold for a report's ticket that names only its page (`undescribed`): it asks Martin to describe what is wrong,
 * in words that go to the agents and are public, which he shares with his passkey again (`sharesWords`).
 */
export function undescribedHold(state: WorkItemState): PayloadOf<'hold.started'> {
  const page = state.ticket?.points?.page;
  const reason = `A visitor reported a problem${page ? ` on ${page}` : ''}, and triage could point at nothing narrower than the page: no agent reads a report, so the planner would have only the route and the kind of problem to go on`;
  return {
    stage: 'plan',
    kind: 'question',
    cause: 'report-undescribed',
    reason: cutTo(reason, 300),
    question: UNDESCRIBED_ASKS,
  };
}

/** What a report's ticket that names only its page asks Martin, which the planner is told beside his answer. */
export const UNDESCRIBED_ASKS =
  'What is wrong on the page, for the planner to fix? Your words go to the agents and are public: describe it in your own words, never the visitor’s.';

/**
 * Whether a ticket is where the line looks again at its signal as it takes it: never planned, never sent back to Plan
 * by Verify or Martin, never reopened, held or waiting. One that came back was looked at already, by Verify or triage.
 */
export const atTake = (state: WorkItemState) =>
  state.ticket !== undefined &&
  !state.request &&
  !state.lastSpec &&
  !state.replan &&
  !state.persisted.length &&
  !state.reopened.length &&
  !state.hold &&
  !state.waiting &&
  !state.closed;

/**
 * Whether the sense that saw a held or waiting work item's defect, or that of a ticket the line has just taken, should
 * look again at the release the stable Service runs: one it has not looked at under this hold or wait, or since the
 * take, still due, that does not carry its own fix, by a sense that can look again (not a visitor's report or the
 * planner), and with no signal of the ticket seen on that version, which already says the defect is there.
 */
export function lookDue(state: WorkItemState, stable: Stable | undefined): boolean {
  if (!stable?.due || !state.ticket || state.request) return false;
  // A release of its own fix is in the stable version, or on its way: Verify's to look at, not this.
  if (state.release && !state.release.ended) return false;
  if (!state.firstSense || state.firstSense === 'report' || state.firstSense === 'planner') return false;
  if (state.rechecked?.release === stable.release) return false;
  return !state.seenOn.some((version) => sameVersion(version, stable.version));
}

/** Why a change whose release ended without its promotion waits for Martin again. */
function endedReason(
  change: 'fix' | 'improvement',
  version: string,
  ended: NonNullable<NonNullable<WorkItemState['release']>['ended']>,
): string {
  if (ended.how === 'rolled-back' && ended.by === 'martin')
    return `Martin aborted the release that carried the ${change}, ${version}, which the analysis judged bad, so it rolled back: it waits for the next deploy pull request to carry it, or for his retry`;
  if (ended.how === 'rolled-back')
    return `The release that carried the ${change}, ${version}, rolled back: it waits for the next deploy pull request to carry it, or for Martin to retry it`;
  if (ended.how === 'errored')
    return `The release that carried the ${change}, ${version}, stopped when its analysis could not judge it: it waits for Martin to retry it, or for the next deploy pull request to carry it`;
  const who = ended.by === 'martin' ? 'him' : 'Martin';
  return `${whoAborted(ended.by)} the release that carried the ${change}, ${version}: it waits for ${who} to retry it, or for the next deploy pull request to carry it`;
}

/**
 * Whether an approving review's suggestions would send the work back to the coder: once in a pass, and only before
 * the describer has written the change up.
 */
export const suggestionsGoBack = (s: WorkItemState) => s.suggestionReturns < LIMITS.suggestions && !s.described;

/**
 * Where a merged change is: waiting for a release to carry it, in one, or verified by the sense that saw the defect.
 * A dry run's merge, which no deploy pull request can carry, waits at Release for the dry run's release instead. An
 * improvement, once a release that carries it is promoted, is handed over to the flag pass: no sense saw it.
 */
function afterMerge(s: WorkItemState): Decision {
  const { release } = s;
  const change = s.request ? 'improvement' : 'fix';
  if (!release && (s.pullRequest?.number ?? 0) >= DRY_RUN_NUMBERS_FROM) {
    return { stage: 'release', next: { do: 'wait', for: 'release' } };
  }
  if (!release || release.ended) {
    const reason = release?.ended
      ? endedReason(change, release.started.version, release.ended)
      : `The ${change}${s.pullRequest ? ` in pull request #${s.pullRequest.number}` : ''} is merged, and waits for a deploy pull request to carry it to the app`;
    return {
      stage: 'held',
      next: { do: 'hold', hold: { stage: 'release', kind: 'approval', cause: 'deploy', reason } },
    };
  }
  if (!release.promoted) return { stage: 'release', next: { do: 'wait', for: 'release' } };
  // Handed over at its promotion, for good: a promoted release is over, and the release watch records nothing more of
  // it (`forTarget` in `release/watch.ts`), so it never rolls back, errs or is aborted after this. A later release that
  // takes the change back out is another release; until then the flag is Martin's to turn off.
  if (s.request) return { stage: 'ended', next: { do: 'hand-over', release: release.promoted } };
  const { verification } = s;
  if (!verification) return { stage: 'verify', next: { do: 'verify', release: release.promoted } };
  if (verification.outcome === 'cleared') return { stage: 'verify', next: { do: 'verified', verification } };
  const seen = `${verification.sense ? `The ${verification.sense}` : 'Verify'} still saw “${verification.check}”`;
  const on = `on ${verification.version ?? release.promoted.version}`;
  const persisted = s.persisted.length - s.persistedBefore;
  if (persisted >= LIMITS.persists) {
    const reason = cutTo(`${seen} ${on}, after ${persisted} fixes were released: it needs Martin`, 300);
    return { stage: 'held', next: { do: 'hold', hold: { stage: 'verify', kind: 'held', cause: 'verify', reason } } };
  }
  const reason = cutTo(`${seen} ${on}, the release that carried the fix`, 200);
  return { stage: 'plan', next: { do: 'return', from: 'verify', to: 'plan', reason } };
}

/**
 * What a dry run left on a work item that a line running live must end, or undefined for none, given the work item's
 * issue. A work item whose pull request is the dry run's, merged or not, or whose issue is, has nothing GitHub ever had
 * to carry on from, and closes with no change. A ticket a dry run verified, whose fix never shipped, still has its
 * defect, and reopens. The line asks only of a work item that is not waiting to come back into Plan after a
 * reopening: taking it back forgets a dry run's issue. A
 * work item that already ended either way, that a dry run never touched, or that Martin judged verified, which the
 * line closes as he answered, has nothing left.
 */
export function dryRunLeft(
  events: readonly LineEvent[],
  issue: number | null,
): { end: 'close'; why: 'merge' | 'pull-request' | 'issue' } | { end: 'reopen'; against: string } | undefined {
  const s = fold(events);
  if (!s.closed) {
    if (s.answer?.resolution === 'verified') return undefined;
    if ((s.pullRequest?.number ?? 0) >= DRY_RUN_NUMBERS_FROM) {
      return { end: 'close', why: s.merged ? 'merge' : 'pull-request' };
    }
    return (issue ?? 0) >= DRY_RUN_NUMBERS_FROM ? { end: 'close', why: 'issue' } : undefined;
  }
  const closed = events.findLast((event) => event.type === 'work-item.closed');
  if (closed?.type !== 'work-item.closed' || closed.payload.outcome !== 'verified') return undefined;
  return s.verification?.dryRun ? { end: 'reopen', against: s.verification.against } : undefined;
}

/**
 * The hold for a coder that changed nothing, and said why. After a return, it holds where the work came back from,
 * under that stage's cause: Martin's answer to it means what it means for gates that kept failing, or a review that
 * still blocks. A first round, with no pull request yet, has nothing to have returned: the coder found the code
 * already doing what the spec asks, which questions the spec.
 */
export function unchangedHold(state: WorkItemState, why: string): PayloadOf<'hold.started'> {
  if (!state.rebuild) {
    const reason = cutTo(`The coder found nothing to fix: ${why}`, 300);
    return { stage: 'build', kind: 'held', cause: 'nothing-to-fix', reason };
  }
  const from = state.rebuild.from === 'gates' ? 'gates' : 'review';
  const reason = cutTo(`The coder changed nothing when the work came back from ${from}: ${why}`, 300);
  return { stage: from, kind: 'held', cause: from, reason };
}

/** How many times something happened, in words: once, twice, or the number. */
export const timesOf = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

/**
 * The hold for a scope the coder's patches kept straying from: the fence refused it this many times. The planner is
 * told the same, in the same words (`whyBack`).
 */
export function fenceHold(refusals: number): PayloadOf<'hold.started'> {
  const reason = `The scope fence refused the coder’s patch ${timesOf(refusals)}: it changed files outside the spec’s scope`;
  return { stage: 'build', kind: 'held', cause: 'scope', reason };
}

/**
 * The hold for a coder that named files outside the spec's scope it needs to change: `scope`, as when the fence kept
 * refusing its patch, so Martin's approval sends the work back to the planner, told the files, to widen the scope to
 * them. Those no scope may name (`protectedPaths`) are marked `barred`, and said first, so a reason cut to fit still
 * says it: the planner may not widen to them, and rejects the work item if it needs them. Nothing of the round is
 * pushed. Each reason is one line, as the card and the planner's prompt show it.
 */
export function needsHold(
  named: readonly { path: string; reason: string }[],
  protectedPaths: readonly string[],
): PayloadOf<'hold.started'> {
  const needs = named.map(({ path, reason }) => ({
    path,
    reason: reason.replace(/\s+/g, ' ').trim(),
    ...(touches(path, protectedPaths) ? { barred: true as const } : {}),
  }));
  const barred = needs.filter((need) => need.barred).map(({ path }) => path);
  const files = `${needs.length === 1 ? 'a file' : `${needs.length} files`} outside the spec’s scope`;
  const never = barred.length ? `, and no scope may name ${barred.join(', ')}` : '';
  const reason = `The coder needs ${files} to meet its criteria${never}: ${needs.map(({ path }) => path).join(', ')}`;
  return { stage: 'build', kind: 'held', cause: 'scope', reason: cutTo(reason, 300), needs };
}

/** What the line does straight after Martin's answer, or undefined to carry on as the work item's events say. */
function afterAnswer(answer: NonNullable<WorkItemState['answer']>, merged: boolean): Decision | undefined {
  const words = answer.text;
  const said = words ? `: ${words}` : '';
  switch (answer.resolution) {
    case 'verified':
      return {
        stage: 'verify',
        next: { do: 'verified', verification: undefined, ...(words ? { answer: words } : {}) },
      };
    case 'replan':
      // After the merge, the planner's new spec starts a fresh pass: the work goes back to Plan for it.
      if (!merged) return undefined;
      return {
        stage: 'plan',
        next: { do: 'return', from: answer.stage, to: 'plan', reason: cutTo(`Martin sent it back${said}`, 200) },
      };
    case 'close': {
      // Approving closes only a rejection, the planner's or the coder's finding nothing to fix: he agrees with it.
      // Close stands in for approving there, so it agrees as approving does (`CLOSE_AGREES`).
      const agrees = answer.decision === 'approved' || CLOSE_AGREES.includes(answer.cause);
      const why = agrees ? `Martin agreed with the ${closedBy(answer.cause)}` : 'Martin rejected it';
      return { stage: 'held', next: { do: 'close', reason: cutTo(`${why}${said}`, 200), merged } };
    }
    case 'wait':
      return { stage: 'held', next: { do: 'wait', for: 'martin' } };
    case 'return':
      // Only from a stage after Build; the rules never ask for more.
      if (STAGES.indexOf(answer.stage) <= STAGES.indexOf('build')) return undefined;
      return {
        stage: 'build',
        next: { do: 'return', from: answer.stage, to: 'build', reason: cutTo(`Martin sent it back${said}`, 200) },
      };
    default:
      return undefined;
  }
}

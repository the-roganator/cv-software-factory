/**
 * Where a work item is, from its events alone: `fold` reads them in order into `WorkItemState`, which `decide`
 * (`machine.ts`) turns into what the line does next. Pure, so a line that stopped or crashed reads the same state again
 * from the events it appended.
 *
 * What each event changes is a case of `fold`, and those that change the most are each a function of their own. A
 * work item that goes back to Plan starts a fresh pass (`startAgain`), which says what carries over to it.
 */
import {
  ANSWERS,
  type HoldAnswer,
  type HoldCause,
  type PayloadOf,
  type Resolution,
  type SignalSource,
  type Stage,
  sameVersion,
  WORDS_LEAVE_HELD,
} from '@software-factory/events';
import { DRY_RUN_NUMBERS_FROM } from '../github/actions.ts';
import { failedChecks } from '../github/merging.ts';
import { type Finding, suggestionsLeft } from './review.ts';

/** An event as the line reads it: its type and payload, upcast to the current version. */
export type LineEvent = { [K in keyof Payloads]: { type: K; payload: Payloads[K] } }[keyof Payloads];

type Payloads = {
  [K in
    | 'ticket.opened'
    | 'improvement.requested'
    | 'issue.opened'
    | 'spec.written'
    | 'pull-request.pushed'
    | 'suggestions.answered'
    | 'wait.started'
    | 'signal.received'
    | 'signal.rechecked'
    | 'gates.started'
    | 'gate.finished'
    | 'gates.finished'
    | 'review.submitted'
    | 'review.accepted'
    | 'work-item.summarised'
    | 'work.returned'
    | 'hold.started'
    | 'hold.answered'
    | 'action.refused'
    | 'pull-request.enqueued'
    | 'pull-request.dequeued'
    | 'pull-request.merged'
    | 'release.started'
    | 'release.promoted'
    | 'release.rolled-back'
    | 'release.aborted'
    | 'release.errored'
    | 'verification.finished'
    | 'work-item.closed'
    | 'work-item.reopened']: PayloadOf<K>;
};

/** A check that failed on a commit, with what it said was wrong: none, when it named nothing. */
export interface GateFailure {
  check: string;
  annotations: NonNullable<PayloadOf<'gate.finished'>['annotations']>;
}

/**
 * Why the work went back to Build: where from, and the reason. Work the gates sent back has each required check that
 * failed too, with what it said, so the coder is told why and not only which.
 */
export interface Rebuild {
  from: Stage;
  reason: string;
  failures?: GateFailure[];
}

/** Where a work item is, from its events. */
export interface WorkItemState {
  ticket: PayloadOf<'ticket.opened'> | undefined;
  /** The issue `issue.opened` last recorded, which the line's row should name too. */
  issueRecorded: number | undefined;
  /** Whether anything was ever planned, pushed, merged or sent back: never cleared, not even by a fresh pass. */
  begun: boolean;
  /**
   * Martin's request, when the work item is an improvement he asked for: the line reads it only from his roles, and
   * takes the work item only when he opened it too (`queue.ts`). A request makes it an improvement, whatever else it
   * has.
   */
  request: PayloadOf<'improvement.requested'> | undefined;
  spec: PayloadOf<'spec.written'> | undefined;
  /** The latest pull request pushed, and whether the coder must build again since. */
  pullRequest: PayloadOf<'pull-request.pushed'> | undefined;
  rebuild: Rebuild | undefined;
  /** The coder's round: 1, and one more each time work returns to Build. */
  round: number;
  /** The scope fence's output on the coder's last patch, when it refused that patch and nothing was pushed since. */
  fenced: string | undefined;
  /** The coder's patches the scope fence has refused, since Martin last answered a hold. */
  fenceRefusals: number;
  /** The gates on the latest push: the commit they started on, and how they ended, once they have. */
  gates:
    | { commit: string; conclusion: 'passed' | 'failed' | undefined; failed: string[]; failures: GateFailure[] }
    | undefined;
  /**
   * Whether the gates passed on the latest push, in its latest run that has ended: a run on a newer commit of the
   * push (main merged in) leaves them passed while it runs, and replaces them when it ends.
   */
  gatesPassed: boolean;
  gateReturns: number;
  /** The review of the latest push, if it has one. */
  review: PayloadOf<'review.submitted'> | undefined;
  /** The times an approving review's suggestions sent the work back in this pass, which `LIMITS.suggestions` bounds. */
  suggestionReturns: number;
  /**
   * The coder's answer to the latest review's suggestions, once it has given one: those it declined, each with its
   * reason, which the next reviewer is told. A suggestion answered is not sent to the coder again.
   */
  suggestionsAnswered: PayloadOf<'suggestions.answered'> | undefined;
  /**
   * Whether Martin approved the spec in force, when it carries a risk that always holds it (`ALWAYS_HELD`), or is an
   * improvement's.
   */
  specApproved: boolean;
  /** Whether the spec was written again after the latest push, which the coder has not yet been sent back to meet. */
  respecified: boolean;
  /**
   * Every review of any push, in order: the thread the describer reads. Its length is what `LIMITS.reviews` bounds,
   * and its last is the review a later reviewer checks first.
   */
  reviews: PayloadOf<'review.submitted'>[];
  /** Each time the work went back to Build, in order, and why. */
  returns: { from: Stage; reason: string }[];
  /**
   * Martin's approval of a held review with threads open (`acceptedFindings`), until the line has answered them on the
   * pull request (`review.accepted`), saying he accepted it: his words, unless they stay his, and which of his answers
   * it was, counting from 0 among the work item's `hold.answered` events, so the line says when he gave it.
   */
  accepted: { words: string | undefined; answer: number } | undefined;
  /** Whether the describer has written up the approved change. */
  described: boolean;
  /** The hold in force, if any. */
  hold: PayloadOf<'hold.started'> | undefined;
  /** Martin's answer to the last hold, until the work item moves on from it: what it does, and what he said. */
  answer:
    | {
        cause: HoldCause;
        stage: Stage;
        decision: HoldAnswer;
        resolution: Resolution;
        /** His words, unless they stay his, on a work item a visitor's report opened, where he did not share them. */
        text: string | undefined;
      }
    | undefined;
  /**
   * Martin's answers to the holds at Plan, and to those that send the work item back to it, each with what he was
   * asked (the planner's question, why it was held, or what the scope fence printed), for every later step of the
   * planner's: a second question should not forget the first answer.
   */
  answers: Answer[];
  /**
   * Martin approved the planner's question with no answer, until it writes a spec or his words on another hold reach
   * it: no answer will come, so the planner is told so and may not ask again, where it would only ask the same.
   */
  unanswered: boolean;
  /**
   * Why the work item is back at Plan for another spec, from the hold Martin answered or the return that sent it,
   * until the planner writes one: what the planner is told of why its last spec came back.
   */
  replan: Replan | undefined;
  merged: boolean;
  /** The line's adding of the latest push's pull request to the merge queue, until the queue takes it out. */
  enqueued: PayloadOf<'pull-request.enqueued'> | undefined;
  /** The merge queue's taking it out, without merging it, since the latest push. */
  dequeued: PayloadOf<'pull-request.dequeued'> | undefined;
  /** The head of each time since the latest push the merge queue took it out because a check failed (`merging.ts`). */
  queueFailures: string[];
  /** The heads the review gate's refusal of the pull request is recorded for (`action.refused`, `review-gate`). */
  refusedHeads: string[];
  /** Whether any spec of the work item was tagged out-of-scope: never the line's to merge, whatever Martin approved. */
  outOfScope: boolean;
  /**
   * The latest release that carried the change since its merge: how it started, its promotion once it has one, and
   * whether it rolled back, erred or was aborted.
   */
  release:
    | {
        started: PayloadOf<'release.started'>;
        promoted: PayloadOf<'release.promoted'> | undefined;
        ended:
          | { how: 'rolled-back'; by: PayloadOf<'release.rolled-back'>['by'] }
          | { how: 'errored' }
          | { how: 'aborted'; by: PayloadOf<'release.aborted'>['by'] }
          | undefined;
      }
    | undefined;
  /** The latest verification of that release, once it is promoted. */
  verification: PayloadOf<'verification.finished'> | undefined;
  /**
   * Every verification that found the ticket's signal persisting after a release, in every pass: how many since the
   * ticket last reopened is what `LIMITS.persists` bounds, and the planner is told of each.
   */
  persisted: PayloadOf<'verification.finished'>[];
  /** Each time the ticket reopened after it was verified, in order: what came back, which the planner is told. */
  reopened: PayloadOf<'work-item.reopened'>[];
  /** How many of `persisted` came before the last reopening: `LIMITS.persists` bounds those since, a fix's own. */
  persistedBefore: number;
  closed: boolean;
  /**
   * Martin's reason, when he closed the work item himself, as a discard (`admin/close.ts`): the line then closes its
   * pull request and issue as it finishes, whatever it takes. Only his roles discard a work item the line has.
   */
  discarded: string | undefined;
  /** The sense of the ticket's first signal, which looks again at a held or waiting work item. */
  firstSense: SignalSource | undefined;
  /** The versions of the app the ticket's signals were seen on: triage records each sense's first in each version. */
  seenOn: string[];
  /**
   * The latest spec, in any pass: what the work item is about, even back at Plan for another, and what the planner
   * is told it wrote last when the work comes back to it.
   */
  lastSpec: PayloadOf<'spec.written'> | undefined;
  /**
   * Whether the change built to the last spec merged into the app's main: a dry run's merge, which reaches no main,
   * does not. Kept through a fresh pass, so a replan after it is told that spec as what shipped, met on main.
   */
  shipped: boolean;
  /** The spec in force when the pull request was last pushed: what a merge of it ships. */
  builtTo: PayloadOf<'spec.written'> | undefined;
  /** The work items it waits on after Plan, the files their specs share with its own, and whether the wait is over. */
  waiting: { on: string[]; files: string[]; ended: boolean } | undefined;
  /** The latest look again under the hold or wait in force, and the release it looked at. */
  rechecked: PayloadOf<'signal.rechecked'> | undefined;
  /** That look, while it cleared and nothing since says the defect is there. */
  cleared: PayloadOf<'signal.rechecked'> | undefined;
}

/** A work item with no events yet. */
const initial = (): WorkItemState => ({
  ticket: undefined,
  issueRecorded: undefined,
  begun: false,
  request: undefined,
  spec: undefined,
  pullRequest: undefined,
  rebuild: undefined,
  round: 1,
  fenced: undefined,
  fenceRefusals: 0,
  gates: undefined,
  gatesPassed: false,
  gateReturns: 0,
  review: undefined,
  suggestionReturns: 0,
  suggestionsAnswered: undefined,
  specApproved: false,
  respecified: false,
  reviews: [],
  returns: [],
  accepted: undefined,
  described: false,
  hold: undefined,
  answer: undefined,
  answers: [],
  unanswered: false,
  replan: undefined,
  merged: false,
  enqueued: undefined,
  dequeued: undefined,
  queueFailures: [],
  refusedHeads: [],
  outOfScope: false,
  release: undefined,
  verification: undefined,
  persisted: [],
  reopened: [],
  persistedBefore: 0,
  closed: false,
  discarded: undefined,
  firstSense: undefined,
  seenOn: [],
  lastSpec: undefined,
  shipped: false,
  builtTo: undefined,
  waiting: undefined,
  rechecked: undefined,
  cleared: undefined,
});

/**
 * The required checks that failed in the gates' round that ended, each with what it said, for work they send back to
 * Build: in the order the round named them, and nothing for work sent back from anywhere else.
 */
function gateFailures(state: WorkItemState, from: Stage): Pick<Rebuild, 'failures'> {
  const gates = state.gates;
  if (from !== 'gates' || gates?.conclusion !== 'failed') return {};
  const failures = gates.failed.map(
    (check) => gates.failures.find((f) => f.check === check) ?? { check, annotations: [] },
  );
  return failures.length ? { failures } : {};
}

/** A look again stands only under the hold or wait it was made under. */
const forgetLook = (state: WorkItemState) => Object.assign(state, { rechecked: undefined, cleared: undefined });

/**
 * Ends the wait for a merge, whether its hold still stands or Martin answered it to wait: the head it waited to merge
 * is not one to merge, as its gates failed after they passed.
 */
function endMergeWait(state: WorkItemState): void {
  if (state.hold?.cause !== 'merge' && state.answer?.cause !== 'merge') return;
  Object.assign(state, { hold: undefined, answer: undefined });
  forgetLook(state);
}

/** The events that set `begun`: the line planned, pushed, merged or sent back something. */
const BEGINS = new Set<LineEvent['type']>([
  'spec.written',
  'pull-request.pushed',
  'pull-request.merged',
  'work.returned',
]);

export function fold(events: readonly LineEvent[]): WorkItemState {
  const state = initial();
  // Martin's answers so far, which `accepted` names its own among.
  let answers = 0;
  // The head whose gates a hold of the gates' was started for: the one their round had last finished on.
  let gatesHeldAt: string | undefined;
  for (const event of events) {
    // Anything that moves the work item on is past the answer that moved it.
    if (MOVES_ON.has(event.type)) state.answer = undefined;
    // An improvement's wait on overlapping work has no look to end it: whatever the line does next ends it, as the
    // work it waited on has closed (`decide`).
    if (state.request && state.waiting && !state.waiting.ended && MOVES_ON.has(event.type)) {
      state.waiting = { ...state.waiting, ended: true };
    }
    if (BEGINS.has(event.type)) state.begun = true;
    switch (event.type) {
      case 'ticket.opened':
        state.ticket = event.payload;
        break;
      case 'issue.opened':
        state.issueRecorded = event.payload.number;
        break;
      case 'improvement.requested':
        state.request = event.payload;
        break;
      case 'spec.written':
        takeSpec(state, event.payload);
        break;
      case 'pull-request.pushed':
        takePush(state, event.payload);
        break;
      // A run on a newer commit of the same push (main merged into the branch, as to resolve a conflict) replaces the
      // run before once it ends: until then, gates that passed still stand, and the work item waits where it is.
      case 'gates.started':
        state.gates = { commit: event.payload.commit, conclusion: undefined, failed: [], failures: [] };
        break;
      case 'gate.finished':
        if (state.gates?.commit === event.payload.commit && event.payload.conclusion === 'failure') {
          const { check, annotations = [] } = event.payload;
          state.gates.failures = [...state.gates.failures.filter((f) => f.check !== check), { check, annotations }];
        }
        break;
      case 'gates.finished':
        endGates(state, event.payload, gatesHeldAt);
        break;
      case 'review.submitted':
        state.review = event.payload;
        state.reviews.push(event.payload);
        state.suggestionsAnswered = undefined;
        state.accepted = undefined;
        break;
      case 'review.accepted':
        state.accepted = undefined;
        break;
      case 'suggestions.answered':
        state.suggestionsAnswered = event.payload;
        // After a push this changes nothing. Alone, the coder declined every suggestion it was sent back for, and
        // changed nothing: the approval it was sent back from stands.
        state.rebuild = undefined;
        break;
      case 'work-item.summarised':
        // Triage writes the first summary; the describer's follows an approving review.
        if (state.review?.verdict === 'approved') state.described = true;
        break;
      case 'work.returned':
        sendBack(state, event.payload);
        break;
      case 'hold.started':
        // A hold for a deploy decided as a release started is already answered by it.
        if (event.payload.cause === 'deploy' && state.release && !state.release.ended) break;
        // A canary's hold is of the release in flight that carries the change: one of any other, or one that has
        // ended, holds nothing.
        if (event.payload.cause === 'canary' && !inFlight(state, event.payload.release)) break;
        state.hold = event.payload;
        if (event.payload.cause === 'gates') gatesHeldAt = state.gates?.commit;
        forgetLook(state);
        break;
      case 'wait.started':
        state.waiting = { on: event.payload.on, files: event.payload.files, ended: false };
        forgetLook(state);
        break;
      case 'signal.received': {
        state.firstSense ??= event.payload.sense;
        state.seenOn.push(event.payload.version);
        // Seen since on the version it cleared on, or a later one: the defect is there after all. Triage records a
        // signal late only on the version before the look, which says nothing of it.
        if (state.cleared?.against && !sameVersion(state.cleared.against, event.payload.version)) {
          state.cleared = undefined;
        }
        break;
      }
      case 'signal.rechecked':
        state.rechecked = event.payload;
        if (event.payload.outcome === 'cleared') state.cleared = event.payload;
        else if (event.payload.outcome === 'persists') state.cleared = undefined;
        if (event.payload.for === 'wait' && state.waiting) state.waiting = { ...state.waiting, ended: true };
        break;
      case 'hold.answered':
        answerHold(state, event.payload, answers);
        answers += 1;
        break;
      case 'action.refused':
        if (event.payload.mechanism === 'scope-fence') {
          state.fenced = event.payload.output;
          state.fenceRefusals += 1;
        }
        // The review gate's refusal of a head, recorded once for it.
        if (event.payload.mechanism === 'review-gate' && event.payload.subject?.kind === 'commit') {
          state.refusedHeads.push(event.payload.subject.name);
        }
        break;
      // The line added it to the queue: the hold for the merge is over, and the queue merges it or takes it out.
      case 'pull-request.enqueued':
        if (state.pullRequest?.number !== event.payload.number) break;
        state.enqueued = event.payload;
        state.dequeued = undefined;
        if (state.hold?.cause === 'merge') {
          state.hold = undefined;
          forgetLook(state);
        }
        break;
      case 'pull-request.dequeued':
        if (state.enqueued?.number !== event.payload.number || state.enqueued.commit !== event.payload.commit) break;
        state.enqueued = undefined;
        state.dequeued = event.payload;
        if (failedChecks(event.payload.reason)) state.queueFailures.push(event.payload.commit);
        break;
      case 'pull-request.merged':
        takeMerge(state, event.payload);
        break;
      // A release before the merge cannot have carried the change.
      case 'release.started':
        if (!state.merged) break;
        state.release = { started: event.payload, promoted: undefined, ended: undefined };
        state.verification = undefined;
        if (state.hold?.cause === 'deploy' || state.hold?.cause === 'canary') state.hold = undefined;
        break;
      // The end of a release other than the latest to carry the change says nothing about it. Its end, however it
      // came, ends a canary's hold.
      case 'release.promoted':
        if (state.release?.started.release === event.payload.release) {
          state.release = { ...state.release, promoted: event.payload };
          endCanaryHold(state);
        }
        break;
      case 'release.rolled-back':
        if (state.release?.started.release === event.payload.release) {
          state.release = { ...state.release, ended: { how: 'rolled-back', by: event.payload.by } };
          endCanaryHold(state);
        }
        break;
      case 'release.aborted':
        if (state.release?.started.release === event.payload.release) {
          state.release = { ...state.release, ended: { how: 'aborted', by: event.payload.by } };
          endCanaryHold(state);
        }
        break;
      case 'release.errored':
        if (state.release?.started.release === event.payload.release) {
          state.release = { ...state.release, ended: { how: 'errored' } };
          endCanaryHold(state);
        }
        break;
      case 'verification.finished':
        state.verification = event.payload;
        if (event.payload.outcome === 'persists') state.persisted.push(event.payload);
        break;
      case 'work-item.closed':
        state.closed = true;
        state.discarded = event.payload.outcome === 'discarded' ? event.payload.reason : undefined;
        break;
      // The same defect came back after it was verified: a fresh pass, as after a return to Plan. Nothing that held
      // or answered the closed pass carries over to it.
      case 'work-item.reopened':
        startAgain(state);
        Object.assign(state, { hold: undefined, answer: undefined, closed: false, discarded: undefined });
        // A ticket a dry run verified comes back with nothing shipped: a first plan again, not a replan of the dry
        // run's spec, whose flag no one moved.
        if (event.payload.dryRun) Object.assign(state, { lastSpec: undefined, shipped: false, replan: undefined });
        else state.replan = { cause: 'reopened' };
        state.reopened.push(event.payload);
        state.persistedBefore = state.persisted.length;
        break;
    }
  }
  return state;
}

/** A spec takes the place of the one before, and nothing that judged the change against that one still stands. */
function takeSpec(state: WorkItemState, payload: PayloadOf<'spec.written'>): void {
  state.spec = payload;
  state.lastSpec = payload;
  state.shipped = false;
  if (payload.risks.includes('out-of-scope')) state.outOfScope = true;
  state.replan = undefined;
  state.unanswered = false;
  state.specApproved = false;
  // A hold on the spec before is a hold on what Martin read: his answer to it says nothing of this one, which
  // is held afresh if it needs him. His approval of the old card, appended after, finds no hold, and approves
  // nothing.
  if (state.hold?.cause === 'spec') state.hold = undefined;
  // A new spec is checked against the work in flight again.
  state.waiting = undefined;
  state.respecified = state.pullRequest !== undefined;
  // A new spec is a new scope: what the fence refused under the last one is no part of it, and a review held
  // the change to the old one, so the change is reviewed again against this.
  state.fenced = undefined;
  state.review = undefined;
}

/** A push is a change with no gates, review or place in the merge queue of its own yet. */
function takePush(state: WorkItemState, payload: PayloadOf<'pull-request.pushed'>): void {
  state.pullRequest = payload;
  state.builtTo = state.spec;
  state.respecified = false;
  state.rebuild = undefined;
  state.fenced = undefined;
  state.gates = undefined;
  state.gatesPassed = false;
  state.review = undefined;
  state.accepted = undefined;
  state.enqueued = undefined;
  state.dequeued = undefined;
  state.queueFailures = [];
}

/** Ends a run of the gates. `heldAt` is the head whose gates the hold of theirs in force was started for, if one is. */
function endGates(state: WorkItemState, payload: PayloadOf<'gates.finished'>, heldAt: string | undefined): void {
  if (state.gates?.commit === payload.commit) {
    state.gates = { ...state.gates, conclusion: payload.conclusion, failed: payload.failed };
    state.gatesPassed = payload.conclusion === 'passed';
    // Gates that pass answer the failure that sent the work back, whoever moved the branch: main merged into
    // it, or a check run again. The coder has nothing left to put right.
    if (state.gatesPassed && state.rebuild?.from === 'gates') state.rebuild = undefined;
    // Gates that fail after they passed end the wait for Martin's merge, which GitHub would refuse, whether the
    // hold still stands or he answered it to wait: the failure sends the work back to Build, as on the push's
    // first run. A round recorded with the merge comes before it, and the merge carries the work item on to
    // Release whatever the round said.
    if (!state.gatesPassed) endMergeWait(state);
    // Gates that pass on the head a hold of theirs was started for end it, a check run again there: nothing is
    // left for Martin to answer, and the change goes on to review as any other. A pass on another head, or under
    // a hold of another cause, leaves the hold to him.
    if (state.gatesPassed && state.hold?.cause === 'gates' && payload.commit === heldAt) {
      state.hold = undefined;
      forgetLook(state);
    }
  }
}

/** Sends the work back, to Build for another round or to Plan for a fresh pass. */
function sendBack(state: WorkItemState, payload: PayloadOf<'work.returned'>): void {
  // Work sent back leaves the threads open for the round it goes to.
  state.accepted = undefined;
  if (payload.to === 'build') {
    state.rebuild = {
      from: payload.from,
      reason: payload.reason,
      ...gateFailures(state, payload.from),
    };
    state.respecified = false;
    // A change written up is written up again: the next round is a different change, and its pull request
    // went back to draft with the return, until the describer readies it again.
    state.described = false;
    state.returns.push({ from: state.rebuild.from, reason: state.rebuild.reason });
    state.round += 1;
    if (payload.from === 'gates') state.gateReturns += 1;
    if (payload.suggestions !== undefined) state.suggestionReturns += 1;
  }
  if (payload.to === 'plan') {
    // Martin's answer that sent it back says more of why than the return does.
    state.replan ??= { cause: 'returned', from: payload.from, reason: payload.reason };
    startAgain(state);
  }
}

/** Martin's answer to the hold in force, by its cause's rule (`ANSWERS`). `nth` is its place among his answers, from 0. */
function answerHold(state: WorkItemState, payload: PayloadOf<'hold.answered'>, nth: number): void {
  if (!state.hold) return;
  const { cause, stage } = state.hold;
  // A canary's hold is answered on the Canary panel, and ends with its release; an answer of the holds', which
  // the admin service refuses, would leave the canary paused with nothing on the line saying so.
  if (cause === 'canary') return;
  const resolution = ANSWERS[cause][payload.decision];
  // His words on a work item a visitor's report opened stay his: no agent reads them, as none reads a report,
  // since what an agent writes is public and a paraphrase of a report would pass any redactor. His answer still
  // does what it does. Words he shared there, as their author, are read as on any other work item.
  const words = payload.report && !payload.shared ? undefined : payload.answer;
  // Approved or answered in words, a scope hold goes back to the planner, which is told what it may not take in.
  const replanScope = cause === 'scope' && resolution === 'replan';
  const reading = replanScope
    ? scopeAnswered(state.hold, payload.decision, words)
    : words
      ? { answer: words }
      : undefined;
  // Words settle nothing for triage's holds: the hold stands, and the work item waits as it did.
  if (payload.decision === 'answered' && WORDS_LEAVE_HELD.includes(cause)) return;
  if ((stage === 'plan' || resolution === 'replan') && reading) {
    state.answers.push({ ...askedOf(state.hold, state.fenced), ...reading });
  }
  // A question carried on with no words: the planner plans again told none will come, and may not ask again.
  if (cause === 'question') state.unanswered = resolution === 'carry-on' && words === undefined;
  // Words he gives, on any hold, reach it: it may ask again.
  else if (words !== undefined) state.unanswered = false;
  if (resolution === 'replan') {
    // The reviewer's findings that cite the ticket (beyond it, or short of Martin's answer), when its escalation
    // is what he answered.
    const beyond = cause === 'beyond-ticket' ? state.review?.findings.filter((f) => f.ticket) : undefined;
    state.replan = {
      cause,
      approved: payload.decision === 'approved',
      answered: words !== undefined,
      reason: state.hold.reason,
      ...(state.hold.needs ? { needs: state.hold.needs } : {}),
      ...(cause === 'scope' && state.fenced ? { fenced: state.fenced } : {}),
      ...(beyond?.length ? { beyond } : {}),
    };
  }
  state.hold = undefined;
  forgetLook(state);
  state.answer = {
    cause,
    stage,
    decision: payload.decision,
    resolution,
    text: words,
  };
  state.fenceRefusals = 0;
  if (resolution === 'replan') state.spec = undefined;
  if (cause === 'spec' && resolution === 'carry-on') state.specApproved = true;
  if (resolution === 'approve') {
    // His approval overrules the review of the latest push, if there is one, and the review that sent the work
    // back, if one did: the coder has nothing to do. With no review of the spec in force, the reviewer runs. The
    // review's open threads are answered first, as his acceptance.
    const { blocking, suggestions } = acceptedFindings(state);
    if (blocking.length || suggestions.length) state.accepted = { words, answer: nth };
    if (state.review) state.review = { ...state.review, verdict: 'approved' };
    state.rebuild = undefined;
  }
}

/** The change is in the app's main, or a dry run says so: it goes on to Release. */
function takeMerge(state: WorkItemState, payload: PayloadOf<'pull-request.merged'>): void {
  state.merged = true;
  // What shipped is the last spec only if the change merged was built to it: Martin may merge a change he sent
  // back to the planner after it wrote another, which nothing has built yet.
  state.shipped = payload.number < DRY_RUN_NUMBERS_FROM && !!state.lastSpec && state.builtTo === state.lastSpec;
  // His merge answers whatever held the change before it: the change is in, and goes on to Release.
  state.hold = undefined;
  state.release = undefined;
  state.verification = undefined;
}

/** Whether a release is the one in flight that carries the change: started, and neither promoted nor ended. */
const inFlight = (state: WorkItemState, release: string | undefined) =>
  state.release !== undefined &&
  state.release.started.release === release &&
  !state.release.promoted &&
  !state.release.ended;

/** Ends a hold of a canary paused for Martin: its release has ended. */
function endCanaryHold(state: WorkItemState): void {
  if (state.hold?.cause === 'canary') state.hold = undefined;
}

/**
 * Work sent back to Plan starts a fresh pass: the planner writes a new spec, and the coder's first round opens a new
 * pull request, with its own gates, review, merge and release. Only the ticket or the request, the hold, Martin's
 * answers, the verifications that persisted and the reopenings carry over: the planner should not forget an answer,
 * nor a fix that did not work or did not last. So do the ticket's signals, the last spec, which still says what it is
 * about, whether its change shipped, and why the work came back; and what is so in every pass: its issue's record, that
 * it has begun, and whether any spec of it was tagged out-of-scope.
 */
function startAgain(state: WorkItemState): void {
  const { ticket, request, hold, answer, answers, persisted, reopened, persistedBefore, closed } = state;
  const { firstSense, seenOn, lastSpec, shipped, replan, outOfScope, issueRecorded, begun } = state;
  Object.assign(state, initial(), { ticket, request, hold, answer, answers, persisted, reopened, persistedBefore });
  Object.assign(state, { closed, firstSense, seenOn, lastSpec, shipped, replan, outOfScope, issueRecorded, begun });
}

/**
 * One of Martin's answers at Plan, or one that sent the work back to it, as an agent is told it. Only his own words
 * are his: what the line reads into an answer, and what an agent said that he read with it, are told beside them,
 * and no criterion may quote either.
 */
export interface Answer {
  /** What he was asked: the planner's question, why the work item was held, or what the scope fence printed. */
  asked: string;
  /** What an agent said that he read with it: the files the coder needs, and why. */
  said?: string;
  /** His own words, when he wrote any. */
  answer?: string;
  /** What the line reads his answer as, beside his words or in place of them for an approval in none. */
  line?: string;
  /** Whether he approved, rather than answering in words. */
  approved?: true;
}

/** Why the work item is back at Plan: the hold Martin answered, or the return or reopening that sent it there. */
export type Replan =
  | {
      cause: HoldCause;
      /** Whether he approved, rather than answering in words. */
      approved: boolean;
      /** Whether he answered in words the planner is told: not on a work item a visitor's report opened, unshared. */
      answered: boolean;
      /** Why the work item was held, as the hold said it. */
      reason: string;
      /** The files the coder named outside the scope, each with why, for a `scope` hold it made. */
      needs?: NonNullable<PayloadOf<'hold.started'>['needs']>;
      /** What the scope fence printed of the coder's last patch, for a `scope` hold the fence made. */
      fenced?: string;
      /** The review's findings that cite the ticket, beyond it or short of Martin's answer, for a `beyond-ticket` hold. */
      beyond?: PayloadOf<'review.submitted'>['findings'];
    }
  /** Returned from a stage after the merge, as when the signal persisted after the fix was released. */
  | { cause: 'returned'; from: Stage; reason: string }
  /** The ticket reopened: the defect came back after its fix was verified. */
  | { cause: 'reopened' };

/** What the line reads Martin's approval of a hold of the scope fence's as, for the planner. */
const FENCE_APPROVED = 'The coder needed those files: let the scope take them in.';

/**
 * What an answer to a scope hold says, for the planner: his words, if any, and what the line reads into his answer:
 * of a file no scope may name, that it stays out of the scope.
 */
function scopeAnswered(
  hold: PayloadOf<'hold.started'>,
  decision: HoldAnswer,
  words: string | undefined,
): Pick<Answer, 'answer' | 'line' | 'approved'> | undefined {
  const approved = decision === 'approved';
  const his = { ...(words ? { answer: words } : {}), ...(approved ? { approved: true as const } : {}) };
  if (!hold.needs?.some((need) => need.barred)) {
    if (words) return his;
    return approved ? { ...his, line: FENCE_APPROVED } : undefined;
  }
  // His own words never drop what the planner may not do.
  const said = !words && approved ? 'Let the scope take in the files the coder needed that a scope may name. ' : '';
  return { ...his, line: `${said}A file no scope may name stays out of it: if the fix needs one, reject the ticket.` };
}

/**
 * What Martin was asked by a hold, as the planner is told it, and what the coder said of each file it needs, which
 * the planner is told beside it, but may quote no criterion from: an agent's words are not what he asked for.
 */
function askedOf(hold: PayloadOf<'hold.started'>, fenced: string | undefined): { asked: string; said?: string } {
  if (hold.needs) {
    const said = hold.needs.map(
      ({ path, reason, barred }) =>
        `The coder said of ${path}${barred ? ', which no scope may name' : ''}: ${reason.replace(/[.\s]+$/, '')}.`,
    );
    return { asked: hold.reason.endsWith('…') ? hold.reason : `${hold.reason}.`, said: said.join(' ') };
  }
  if (hold.cause === 'scope' && fenced)
    return { asked: `${hold.reason}. The scope fence printed: ${fenced.split('\n').join('; ')}.` };
  return { asked: hold.question ?? hold.reason };
}

const MOVES_ON = new Set<LineEvent['type']>([
  'spec.written',
  'pull-request.pushed',
  'suggestions.answered',
  'wait.started',
  'review.submitted',
  'work-item.summarised',
  'work.returned',
  'hold.started',
  'pull-request.enqueued',
  'pull-request.dequeued',
  'pull-request.merged',
  'release.started',
  'release.promoted',
  'release.rolled-back',
  'release.aborted',
  'release.errored',
  'verification.finished',
  'work-item.reopened',
]);

/**
 * The findings of the latest review whose threads Martin's approval of its hold answers, so that he resolves none by
 * hand: what it blocked on, and its suggestions, which his approval sends on with no round of their own, less those
 * the coder declined, whose threads it answered already.
 */
export function acceptedFindings(state: WorkItemState): { blocking: Finding[]; suggestions: Finding[] } {
  const findings = state.review?.findings ?? [];
  return {
    blocking: findings.filter((f) => f.blocking),
    suggestions: suggestionsLeft(findings, state.suggestionsAnswered),
  };
}

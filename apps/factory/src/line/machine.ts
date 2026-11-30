/**
 * What the line does next with a work item, decided from its events alone. A pure function, so a test drives it with
 * a list of events, and a line that stopped or crashed carries on from the last event it appended: nothing about a
 * work item's progress lives anywhere else.
 *
 *     ticket → [issue] → planner → spec → coder → pull request → gates → reviewer → describer → the merge
 *                                            ▲                      │          │
 *                                            └──── work returned ───┴──────────┘
 *
 * A visitor's report's ticket that points at nothing narrower than its page waits at Plan for Martin to describe what is
 * wrong, before its issue opens and before every plan of it (`undescribed`): no agent reads a report, so the planner
 * would have only the route and the kind of problem. His words, shared, carry it on to the planner, which may quote
 * them; his rejection closes it.
 *
 * The coder's patch passes the scope fence before it reaches GitHub. One the fence refuses goes back to the coder
 * once, with the fence's output, and stays in Build; a second refusal holds the work item for Martin. A scope the
 * coder keeps straying from is the planner's to fix, so his answer sends the work item back to Plan, and the planner
 * is told what the fence printed and what he said. A coder that cannot meet the criteria without a file outside the
 * scope (an existing test the change rightly makes wrong) says so instead, naming each file and why, and the work
 * item holds the same way at once, with nothing of its round pushed (`needsHold`): the planner is told the files.
 *
 * A review that blocks sends the work back to the coder, whose next round resumes its session with the blocking
 * findings and the suggestions, and the gates and a fresh reviewer run again on what it pushes. A review that still
 * blocks after the second holds the work item for Martin, as does one the reviewer escalates. His approval of a held
 * review stands in for the reviewer's: before the change goes on, the line answers the thread of each finding it
 * blocked on, and of each suggestion it sends on with no round, saying he accepted it, and resolves it
 * (`review.accepted`), so he resolves none by hand. His words leave the threads open for the coder he sends the work
 * back to.
 *
 * A review that approves and leaves suggestions sends the work back to the coder once in a pass
 * (`LIMITS.suggestions`), before the describer writes the change up, to take each or decline it with a reason, as the
 * factory asks of agents answering a review; the app's `main` merges nothing with a review thread open. A coder that
 * takes any pushes, and the gates and a fresh reviewer run again; the review after that goes on whatever it suggests,
 * so suggestions never send the work round again on their own. That review counts toward `LIMITS.reviews` like any
 * other, and is at least the second: one that blocks after the coder's change for a suggestion holds for Martin, since
 * the change the reviewer approved is what the suggestion broke. One that declines them all changes nothing, and the
 * approval stands (`suggestions.answered`). Martin's approval sends the change on as it is, with no such round.
 *
 * A coder the work came back to may change nothing, and say why: a gate failed on a defect its change uncovered and
 * did not cause, or its change already does what was asked. That is an outcome, not a failed step: the work item
 * holds for Martin with the coder's reason, under the cause of what sent the work back (`gates` or `review`), so his
 * answer means what it would have meant there (`unchangedHold`). A first round that changes nothing questions the
 * spec instead, and holds as `nothing-to-fix`.
 *
 * A spec tagged with a risk that always needs a person (`ALWAYS_HELD`: a fix that changes behaviour beyond its
 * ticket) holds for Martin's approval before the coder starts, whatever the autonomy and whatever the round: every
 * spec so tagged, a rewritten one too. Approving carries on to Build; answering sends it back to the planner with what
 * he said.
 *
 * A review whose findings cite the ticket (the spec or the change goes beyond what it asks, or the spec lacks what
 * Martin's answer asks) holds as `beyond-ticket`:
 * the coder cannot put a spec right, so his answer sends it back to the planner, and his approval stands in for the
 * reviewer's. A spec written again once there is a pull request sends the work back to the coder, held to the new one.
 *
 * A work item that has spent as much on models as one may holds before its next step, since the gateway would refuse
 * every call that step made.
 *
 * A change that passed its gates and review merges through the merge queue: the line adds it to the queue itself when
 * the review gate's verdict on its head and the autonomy level allow, and otherwise holds it for Martin's
 * merge, saying why (`merging.ts`). The queue taking it out is recorded, and holds it too. The merge, the line's or
 * Martin's, answers whatever held the change before it, and the work item goes on to Release and Verify:
 *
 *     merged → [waits for a deploy] → release started → promoted → verify → cleared → closed, verified
 *                       ▲                    │                       │
 *                       └─ rolled back, ─────┘                       └─ persists → back to Plan, once; then held
 *                          erred or aborted
 *
 * A merged change waits at Release, held for Martin (`deploy`), until a release that carries it starts: the deploy
 * pull request that carries it is his to merge, and the release's start ends the hold by itself. A release that rolls
 * back holds it again, for the next; so does one whose analysis erred, or that Martin aborted, until he retries it,
 * which starts it again, or a later release carries the change. With auto-rollback off, a canary the analysis judges
 * bad pauses for Martin, and the release watch holds the work item (`canary`) until the release ends: promoted fully,
 * it goes on to Verify; aborted by him, it rolled back, and is held for the next, or for his retry, as any rollback. A dry run's merge, which no deploy can carry, is not
 * held: it waits at Release for the dry run's release. One that promotes moves it to Verify, where the sense that saw
 * the defect looks again (`verify.ts`). A signal that has cleared closes the work item as verified. One that persists
 * sends the work back to Plan, with the verification for the planner: a fresh pass, with a new spec, a new pull
 * request, its own gates, review, merge and release. A second that persists holds for Martin, as does a ticket only a visitor's report saw,
 * which no sense can look at again: approving closes it as verified, answering sends it back to Plan with his words.
 *
 * A verified ticket whose signal comes back reopens (triage decides it): the same defect regressed. The work item
 * starts a fresh pass at Plan, as after a return to Plan, and the planner is told what came back. A ticket a dry run
 * verified reopens the same way when the line runs live (`dryRunLeft`), with nothing come back to tell.
 *
 * A dependency's move follows the scan. Triage joins a signal that names another target, or other findings, to the
 * move's open ticket, or one whose counts of the rest differ, and until the change merges the line takes it up before
 * anything else: it writes its issue again from that signal (`issueBehind`), so one issue carries the move and no agent
 * is told what the issue has not named. An issue written again for another target leaves an open pull request's pins
 * behind it (`behind`): Build starts afresh on that pull request, as a first round does, from main with the pin step's
 * move to the new target, and the pull request takes the new head, to be gated, reviewed and written up as any new
 * head is. One in the merge queue is the queue's first: merged at the older target, the newer signal is Verify's to
 * read, which finds the move still listed and sends the work back to Plan; taken out, it is built afresh. A work item
 * that closes because main already has the newer target closes the pull request left at the older one as it finishes.
 * A spec written for the older target is behind its issue too (`specBehind`), with a pull request or none: the planner
 * writes it again from the newest signal before anything is built, so no criterion holds the change to a version the
 * move no longer makes, and Build starts afresh on the new spec.
 *
 * The events are folded into where the work item is (`fold`), and `decide` turns that into one next action. Each
 * action either appends events, which moves the work item on, or waits for something outside the line: the gates
 * (GitHub's checks, which the line reads and appends as events) or Martin. The bounds a step has (its turns and
 * deadline) are each agent's (`agents/`); the bounds on the loop are `LIMITS`.
 *
 * A hold waits for Martin's answer, and what the answer does depends on why the work item is held: `ANSWERS` has a
 * rule for each cause and each answer. An answer in words to one of triage's holds leaves it standing
 * (`WORDS_LEAVE_HELD`): only his approval or his rejection settles those.
 *
 * An improvement Martin asked for (`improvement.requested`, the console's "+") comes onto the line as a ticket does,
 * and goes the same way to his merge, with three differences. Its spec is held for his approval before any code, every
 * spec of it, rewritten or not, whatever its risks: an improvement widens what the app does. It has no signal, so no
 * sense looks at it again, and a wait on overlapping work ends when that work closes. And once a release that carries
 * it is promoted, the line hands it over (`hand-over`): its change is in the app behind its flag, off, and the flag
 * pass (`flags.ts`) judges it from there, at each stage Martin widens the flag to. A rollback, or a release that erred
 * or was aborted, holds it for the next deploy as a fix is held.
 *
 * A held work item's defect may go some other way: another work item's fix, Martin's own commit, a dependency update.
 * So after each real release is promoted, and once as a hold starts, the sense that saw it looks again at the version
 * the stable Service runs (`lookDue`), unless a signal on that version already says the defect is there. A hold the
 * line made because its steps, gates or cap stopped the work (`closesWhenCleared`) closes as verified when the signal
 * has cleared; one that waits on Martin's judgement stays, and says the signal cleared, and his closing its pull request
 * then closes it as verified. A signal since, or a later look that finds it, ends the clearance.
 *
 * So may an open ticket's, before the line takes it. As it takes one whose signal was last seen on a version before
 * the one the stable Service runs, before its issue opens and the planner starts (`atTake`), the sense looks again the
 * same way: cleared, it closes as verified, with no issue opened and nothing spent; otherwise it goes on to Plan.
 *
 * Two tickets can be one defect, which shows only once the planner names the files. After Plan, a work item whose
 * spec's scope shares a file with the spec of work in flight waits (`wait.started`), before the coder starts and before
 * a spec that always needs Martin is held for him, until each of those work items is verified or closed. Then its
 * sense looks again: cleared, it closes as verified; otherwise it goes on to Build with its spec as written. While it
 * waits, each release is looked at as for a hold. A work item never waits on one that waits on it.
 */
import {
  ALWAYS_HELD,
  ANSWERS,
  CLOSE_AGREES,
  closedBy,
  cutTo,
  type GateRule,
  type HoldAnswer,
  type HoldCause,
  LIMITS,
  type PayloadOf,
  pointsAtSomething,
  type Resolution,
  type SignalSource,
  STAGES,
  type Stage,
  sameVersion,
  ticketPoints,
  ticketSeverity,
  touches,
  WORDS_LEAVE_HELD,
} from '@software-factory/events';
import { DRY_RUN_NUMBERS_FROM } from '../github/actions.ts';
import { failedChecks } from '../github/merging.ts';
import { whoAborted } from '../release/watch.ts';
import { type MergeFacts, mergeDecision } from './merging.ts';
import { type DisclosedMove, disclosedMove } from './moves.ts';
import { type Finding, suggestionsLeft } from './review.ts';

/** The agents the line runs, each in a runner. */
export type LineAgent = 'planner' | 'coder' | 'reviewer' | 'describer';

/** The bounds on the loop, shared with the console, which draws how near a work item is to them. */
export { LIMITS };

/** An event as the line reads it: its type and payload, upcast to the current version. */
export type LineEvent = { [K in keyof Payloads]: { type: K; payload: Payloads[K] } }[keyof Payloads];

type Payloads = {
  [K in
    | 'ticket.opened'
    | 'ticket.rated'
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
  /** What that record says a move's issue names: its versions, pins and findings, as the issue was last written. */
  issueNames: DisclosedMove | undefined;
  /** What a move's newest dependency signal says of it, as an issue written from it would name it. */
  scanned: DisclosedMove | undefined;
  /**
   * Whether the issue was written again for another target since the open pull request's last push: its pins are the
   * older target's, until Build has started afresh on it and pushed.
   */
  behind: boolean;
  /**
   * Whether the spec was written for an older target than the move's issue names now: the planner writes it again
   * before anything is built to it.
   */
  specBehind: boolean;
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
  /** Why it closed, as its close says. */
  closedWhy: string | undefined;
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
  issueNames: undefined,
  scanned: undefined,
  behind: false,
  specBehind: false,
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
  closedWhy: undefined,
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
 * is not one to merge, as its gates failed after they passed, or its pins are an older target's.
 */
function endMergeWait(state: WorkItemState): void {
  if (state.hold?.cause !== 'merge' && state.answer?.cause !== 'merge') return;
  Object.assign(state, { hold: undefined, answer: undefined });
  forgetLook(state);
}

/**
 * Whether a move's issue is to be written again: triage has joined a dependency signal since the one the issue was
 * last written for (`Facts.scanSince`), and it joins one only when the signal says other than the last did
 * (`moveSays`: the versions, the findings, the counts of the rest, or whether it is a routine update), each of which
 * the issue prints. The line then writes the issue again before anything else (`rewrite-issue`), so no agent runs
 * ahead of it. Only an issue GitHub has and the line recorded, the one its row names: a dry run's is neither. Not once
 * the change has merged, when the newer signal is Verify's, or the work item has closed.
 */
export const issueBehind = (state: WorkItemState, facts: Pick<Facts, 'issue' | 'scanSince'>): boolean =>
  !state.closed &&
  !state.merged &&
  facts.issue !== null &&
  state.issueRecorded === facts.issue &&
  state.scanned !== undefined &&
  facts.scanSince === true;

/** Why Build starts afresh on a pull request whose pins are an older target's, as its return and the coder say it. */
export const TARGET_MOVED =
  'The scan names another target for the move: Build starts afresh on main, with nothing of the rounds before, and the pull request takes the new head';

/**
 * The planner's first step waits for the record of the issue the row names (`issue.opened`), which GitHub has: the
 * disclosure is recorded before a spec that may name the move. A dry run's issue, which GitHub never had, has none.
 */
const BEGINS = new Set<LineEvent['type']>([
  'spec.written',
  'pull-request.pushed',
  'pull-request.merged',
  'work.returned',
]);

export function recordFirst(next: Next, state: WorkItemState, issue: number | null): Next {
  // Only before anything was planned, pushed, merged or sent back: a work item that was has had its issue since, and
  // nothing is backfilled.
  if (next.do !== 'step' || next.agent !== 'planner' || state.begun || issue === null) return next;
  if (issue >= DRY_RUN_NUMBERS_FROM || state.issueRecorded === issue) return next;
  return { do: 'record-issue', issue };
}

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
      // Triage raised the ticket's severity, which only ever rises (`ticketSeverity`).
      case 'ticket.rated':
        if (state.ticket)
          state.ticket = { ...state.ticket, severity: ticketSeverity(state.ticket.severity, [event.payload.severity]) };
        break;
      case 'issue.opened': {
        const { number, move } = event.payload;
        // Written again for another target while a pull request is open: the pull request's pins are behind it. A
        // record that names no target, as of an issue opened before any signal, names none the pull request is known
        // to have: it is behind the first target written after it. What the line holds of the older head says nothing
        // of the one to come: its review, and a merge held or waited for, which would be the older target's.
        const moved = !state.merged && move?.to !== undefined && move.to !== state.issueNames?.to;
        if (moved && state.pullRequest) {
          state.behind = true;
          // A round the older head was sent back for is not the new target's: its Build starts afresh, told why.
          state.rebuild = undefined;
          state.review = undefined;
          state.accepted = undefined;
          endMergeWait(state);
        }
        // So is a spec, with a pull request or none: its criteria quote the older target's lines.
        if (moved && state.spec) {
          state.specBehind = true;
          state.replan = { cause: 'retargeted' };
        }
        state.issueRecorded = number;
        state.issueNames = move;
        break;
      }
      case 'improvement.requested':
        state.request = event.payload;
        break;
      case 'spec.written':
        state.spec = event.payload;
        state.lastSpec = event.payload;
        state.shipped = false;
        if (event.payload.risks.includes('out-of-scope')) state.outOfScope = true;
        state.replan = undefined;
        state.specBehind = false;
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
        break;
      case 'pull-request.pushed':
        state.pullRequest = event.payload;
        state.behind = false;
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
        if (state.gates?.commit === event.payload.commit) {
          state.gates = { ...state.gates, conclusion: event.payload.conclusion, failed: event.payload.failed };
          state.gatesPassed = event.payload.conclusion === 'passed';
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
          if (state.gatesPassed && state.hold?.cause === 'gates' && event.payload.commit === gatesHeldAt) {
            state.hold = undefined;
            forgetLook(state);
          }
        }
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
        // Work sent back leaves the threads open for the round it goes to.
        state.accepted = undefined;
        if (event.payload.to === 'build') {
          state.rebuild = {
            from: event.payload.from,
            reason: event.payload.reason,
            ...gateFailures(state, event.payload.from),
          };
          state.respecified = false;
          // A change written up is written up again: the next round is a different change, and its pull request
          // went back to draft with the return, until the describer readies it again.
          state.described = false;
          state.returns.push({ from: state.rebuild.from, reason: state.rebuild.reason });
          state.round += 1;
          if (event.payload.from === 'gates') state.gateReturns += 1;
          if (event.payload.suggestions !== undefined) state.suggestionReturns += 1;
        }
        if (event.payload.to === 'plan') {
          // Martin's answer that sent it back says more of why than the return does.
          state.replan ??= { cause: 'returned', from: event.payload.from, reason: event.payload.reason };
          startAgain(state);
        }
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
        // A move's newest signal, as the line reads it for the issue (`#dependencySignal`): never one with a report.
        const { move, report } = event.payload;
        if (event.payload.sense === 'dependency' && move && !report) {
          state.scanned = disclosedMove({ name: move.name, ecosystem: move.ecosystem }, event.payload);
        }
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
      case 'hold.answered': {
        answers += 1;
        if (!state.hold) break;
        const { cause, stage } = state.hold;
        // A canary's hold is answered on the Canary panel, and ends with its release; an answer of the holds', which
        // the admin service refuses, would leave the canary paused with nothing on the line saying so.
        if (cause === 'canary') break;
        const resolution = ANSWERS[cause][event.payload.decision];
        // His words on a work item a visitor's report opened stay his: no agent reads them, as none reads a report,
        // since what an agent writes is public and a paraphrase of a report would pass any redactor. His answer still
        // does what it does. Words he shared there, as their author, are read as on any other work item.
        const words = event.payload.report && !event.payload.shared ? undefined : event.payload.answer;
        // Approved or answered in words, a scope hold goes back to the planner, which is told what it may not take in.
        const replanScope = cause === 'scope' && resolution === 'replan';
        const reading = replanScope
          ? scopeAnswered(state.hold, event.payload.decision, words)
          : words
            ? { answer: words }
            : undefined;
        // Words settle nothing for triage's holds: the hold stands, and the work item waits as it did.
        if (event.payload.decision === 'answered' && WORDS_LEAVE_HELD.includes(cause)) break;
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
            approved: event.payload.decision === 'approved',
            answered: words !== undefined,
            reason: state.hold.reason,
            ...(state.hold.needs ? { needs: state.hold.needs } : {}),
            ...(cause === 'scope' && state.fenced ? { fenced: state.fenced } : {}),
            ...(beyond?.length ? { beyond } : {}),
            ...(state.specBehind ? { retargeted: true as const } : {}),
          };
        }
        state.hold = undefined;
        forgetLook(state);
        state.answer = {
          cause,
          stage,
          decision: event.payload.decision,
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
          if (blocking.length || suggestions.length) state.accepted = { words, answer: answers - 1 };
          if (state.review) state.review = { ...state.review, verdict: 'approved' };
          state.rebuild = undefined;
        }
        break;
      }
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
        state.merged = true;
        // Merged at the older target, from the queue: the spec is what shipped, and the newer target is Verify's.
        if (state.specBehind) {
          state.specBehind = false;
          if (state.replan?.cause === 'retargeted') state.replan = undefined;
        }
        // What shipped is the last spec only if the change merged was built to it: Martin may merge a change he sent
        // back to the planner after it wrote another, which nothing has built yet.
        state.shipped =
          event.payload.number < DRY_RUN_NUMBERS_FROM && !!state.lastSpec && state.builtTo === state.lastSpec;
        // His merge answers whatever held the change before it: the change is in, and goes on to Release.
        state.hold = undefined;
        state.release = undefined;
        state.verification = undefined;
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
        state.closedWhy = event.payload.reason;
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
 * about, whether its change shipped, and why the work came back.
 */
function startAgain(state: WorkItemState): void {
  const { ticket, request, hold, answer, answers, persisted, reopened, persistedBefore, closed } = state;
  const { firstSense, seenOn, lastSpec, shipped, replan, outOfScope, issueRecorded, begun } = state;
  const { issueNames, scanned } = state;
  Object.assign(state, initial(), { ticket, request, hold, answer, answers, persisted, reopened, persistedBefore });
  Object.assign(state, { closed, firstSense, seenOn, lastSpec, shipped, replan, outOfScope, issueRecorded, begun });
  Object.assign(state, { issueNames, scanned });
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
      /** The move's issue names another target than the spec he sent back was written for, as well. */
      retargeted?: true;
    }
  /** Returned from a stage after the merge, as when the signal persisted after the fix was released. */
  | { cause: 'returned'; from: Stage; reason: string }
  /** The ticket reopened: the defect came back after its fix was verified. */
  | { cause: 'reopened' }
  /** A move's issue names another target than the spec was written for. */
  | { cause: 'retargeted' };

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

/** One thing to do next. */
export type Next =
  /** Open the ticket's issue in the app's repository, as the work item enters Plan. */
  | { do: 'open-issue' }
  /**
   * Record the issue the row names, which GitHub has, as `issue.opened`, when its record failed as it opened: the line
   * asks for it in place of the planner's first step, whose spec may name the move (`recordFirst`).
   */
  | { do: 'record-issue'; issue: number }
  /**
   * Write a move's issue again, in place, to name what its newest signal says, and record what it now names
   * (`issue.opened` again): before anything else the work item needs (`issueBehind`).
   */
  | { do: 'rewrite-issue'; issue: number }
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
   * close with it, with his reason. Closed with its pull request's pins still behind its issue (`left`), as when main
   * already has the newer target, that pull request closes with it, unmerged, with the close's reason: the close is
   * recorded first, so a failure before the pull request closes is finished here, never read as someone else's close.
   */
  | { do: 'finish'; discarded?: string; left?: { pullRequest: number; reason: string } };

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
  /**
   * Whether triage has joined a dependency signal to a move since the one its row says its issue was last written
   * for, or could not be written for: given for a move whose issue is recorded, until its change merges. Not known, no
   * issue is written again.
   */
  scanSince?: boolean;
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

export function decide(events: readonly LineEvent[], facts: Facts): Decision {
  const s = fold(events);
  const decision = decided(s, facts);
  // A move's issue names what the newest scan says before the line does anything else with the work item, where it is.
  if (issueBehind(s, facts) && facts.issue !== null) {
    return { stage: decision.stage, next: { do: 'rewrite-issue', issue: facts.issue } };
  }
  return decision;
}

function decided(s: WorkItemState, facts: Facts): Decision {
  if (s.closed) {
    if (s.discarded !== undefined) return { stage: 'ended', next: { do: 'finish', discarded: s.discarded } };
    const left =
      s.behind && s.pullRequest && !s.merged
        ? { left: { pullRequest: s.pullRequest.number, reason: s.closedWhy ?? '' } }
        : {};
    return { stage: 'ended', next: { do: 'finish', ...left } };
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
  // A move's spec written for an older target than its issue names: the planner writes it again from the newest signal
  // before anything is built to it. One in the merge queue is the queue's first, as below.
  if (s.specBehind) {
    if (s.enqueued) return { stage: 'review', next: { do: 'wait', for: 'queue' } };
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
  // The pull request's pins are an older target's than its issue names: Build starts afresh on it, on the spec the
  // planner wrote again for the new target, which is that round's too. One in the merge queue is the queue's first,
  // and nothing runs on the head it holds: merged, the newer target is Verify's; taken out, it comes back here.
  if (s.behind && !s.rebuild) {
    if (s.enqueued) return { stage: 'review', next: { do: 'wait', for: 'queue' } };
    return { stage: 'build', next: { do: 'return', from: 'review', to: 'build', reason: TARGET_MOVED } };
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

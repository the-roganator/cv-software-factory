/**
 * Needs you: one card per hold that has something for Martin to do, the line's and triage's, oldest first, with what
 * the hold is, the one piece of evidence that explains it, and each answer it takes beside what that answer does; and
 * under them, Martin's answers today. A visitor reads the same, as Waiting on Martin.
 *
 * The line holds every merged fix for its deploy, and most of that wait moves by itself: `needsView` gives each hold a
 * card and marks which have something for him (`forMartin`), the panel lists and counts only those, and a work item's
 * sheet draws the other as where its deploy stands.
 *
 * What each answer does is the line's own table, `ANSWERS` in the events package, so the two cannot drift; only the
 * words are the console's. An answer that would do nothing is left off (`answersTo`): a fix waiting for Martin's
 * deploy takes only his rejection, and two that take no words and do the same are one, named for what it does. On a
 * work item a visitor's report opened, answering in words shares them, with the passkey again, as no agent reads them
 * otherwise; on triage's holds there his words stay his.
 *
 * A canary paused for Martin (auto-rollback off, judged bad) has one card of its own, drawn from the release's events
 * (`release.ts`'s `judgedBad`), whether or not it carries a work item: Martin's drill releases a change that carries
 * none, which the line holds nothing for. Where it carries some, the line's `canary` hold on each is the same card, not
 * another. Its answers are the Canary panel's own controls, through `/admin/release/*`: no answer of the holds' does
 * anything to it.
 */
import {
  ANSWERS,
  answersTo,
  CLOSE_AGREES,
  closedBy,
  type GateTag,
  type HoldAnswer,
  type HoldCause,
  AUTONOMY as LEVELS,
  type PayloadOf,
  type PublicEvent,
  pointsAtSomething,
  pointWords,
  type Resolution,
  type Stage,
  sharesWords,
  takesWords,
  WORDED_ANSWERS,
  WORDS_LEAVE_HELD,
} from '@software-factory/events';
import { ENQUEUES } from '@software-factory/policy/line';
import { GUARDRAIL_HOLDS, IMPROVEMENT_STEP_UP, SHARE_STEP_UP } from '../access.ts';
import { APP_REPO, AUTONOMY, clock, duration, jobUrl, money, shortVersion, startOfDay } from '../format.ts';
import { type ClaudeCode, claudeCode } from './claude-code.ts';
import { deployWords, HIS_DEPLOY, type Said, saidOf, saidTo, type Whose } from './fixing.ts';
import { deployNeedsMartin, deployRecord, deployWaitsForMartin, type Hold, type ItemState } from './items.ts';
import { type PatchingDay, type PatchingNeed, patchingNeed } from './patch-needs.ts';
import { judgedSaid, judgedWords, ownTitle, type Release } from './release.ts';

/** The one piece of evidence that explains a hold: a check's or the fence's own output, a question, or words. */
export type Evidence =
  | { kind: 'output'; heading: string; text: string }
  /** The files a coder needs outside its scope, with why, each marked when no scope may name it. */
  | { kind: 'needs'; heading: string; needs: { path: string; reason: string; barred: boolean }[] }
  | { kind: 'question'; before: string; question: string }
  /** Words, and how a visitor reads them where they speak to Martin ("yours"): his in the third person. */
  | { kind: 'words'; text: string; visitor?: string }
  /** An improvement's spec: the flag it names, the pages it changes, and how many acceptance criteria it has. */
  | { kind: 'spec'; flag: string | undefined; pages: string[]; criteria: number }
  /**
   * The review gate's hold of a merge for its risk tags: its own words, each tag with what in the diff gave it, what it
   * found clear, and the head it judged, which Martin's approval on GitHub is of.
   */
  | {
      kind: 'gate';
      said: string | undefined;
      tags: { tag: GateTag; because: string }[];
      clear: string[];
      head: string;
      /** Whether his approval of that head sends it to the merge queue: the line then adds it. */
      approving: boolean;
    };

interface AnswerRow {
  answer: HoldAnswer;
  label: string;
  /** What it does, in a sentence, or, where it speaks to Martin, in his words and a visitor's. */
  does: Said;
  /** Whether it goes with his words, in a field the card opens. */
  words: boolean;
  /**
   * Whether those words are shared: on a work item a visitor's report opened, but for triage's holds, his words reach
   * an agent only shared, so answering in words there shares them, with the passkey again (`hold.share-words`).
   */
  share: boolean;
  /** Whether it asks for the passkey again: approving a guardrail's hold, or an improvement's spec. */
  stepUp: boolean;
}

export interface Need {
  workItem: string;
  /** The hold's own id, which an answer names, so the admin service answers this hold or none. */
  hold: string;
  cause: HoldCause;
  /** What the hold is: "Held by a gate", or, where it speaks to Martin, his words and a visitor's. */
  kicker: Said;
  stage: Stage;
  /** How long it has waited: "1d", "50min". */
  waited: string;
  since: number;
  title: string;
  evidence: Evidence;
  /**
   * A link the card offers beside its evidence: the settings, to raise a spend cap; the build's job that did not
   * succeed, for a deploy its pipeline did not sign.
   */
  link: { href: string; label: Said } | undefined;
  /**
   * A sentence after the evidence: what would let the line merge a change it holds for Martin's merge itself, or why a
   * hold on a work item a visitor's report opened takes no words.
   */
  note: string | undefined;
  /**
   * The way a merge or a deploy ends, which the card offers first: its pull request, on GitHub, where Martin merges it,
   * or, for a merge the review gate held for its risk tags, reviews it, as the console can't give his own review of
   * its head. A sample's never existed, so it has no `href`, as the sheet's facts link it nowhere too (`SAMPLE_PULL`
   * says why). `there` is what he does there and what follows, which the card says beside it in his words or a
   * visitor's.
   */
  way:
    | { verb: 'Merge' | 'Deploy' | 'Review'; pullRequest: number; href: string | undefined; there: WayThere }
    | undefined;
  /** Martin's link to a Claude Code session on the work item, told what holds it: his alone, on his card. */
  claude: ClaudeCode | undefined;
  answers: AnswerRow[];
  /**
   * On a work item a visitor's report opened, what its ticket points at, from the page as the factory read it: what
   * was reported, which a fix must be for. Every card on such a work item says it, Verify's among them.
   */
  reported: string | undefined;
  /** A visitor's report opened the work item, so Martin's words on it stay his: no visitor and no agent reads them. */
  aboutReport: boolean;
  /**
   * Whether there is anything for Martin to do: every hold but a deploy that is moving by itself (`deployNeedsMartin`).
   * Needs you lists and counts only these; a work item's sheet draws the other too, as where its deploy stands.
   */
  forMartin: boolean;
}

/**
 * What Martin does on GitHub, by the way forward, and what follows: merge it (`merge`), once its conflict with main is
 * put right (`conflict`), once he has seen why the queue took it out or refused it (`queue`); see a deploy pull
 * request's checks running, which the line queues or he merges once they pass (`checks`), merge one now (`deploy`), once he has seen why the queue took it out
 * (`deploy-dequeued`), or run its failed checks again (`deploy-failed`), or nothing, while the merge queue merges the one the line added to it (`deploy-queued`); or approve a held merge's head, after which the line adds
 * it to the merge queue (`approve`) or he merges it there too (`approve-merge`).
 */
export type WayThere =
  | 'merge'
  | 'conflict'
  | 'queue'
  | 'checks'
  | 'deploy'
  | 'deploy-queued'
  | 'deploy-failed'
  | 'deploy-dequeued'
  | 'approve'
  | 'approve-merge';

export interface Answered {
  at: number;
  workItem: string;
  /** How he answered: "Approved", "Answered in words, still held". */
  how: string;
  /** His words, or `kept` when they stay his (a hold about a visitor's report), or none when he gave none. */
  words: string | 'kept' | undefined;
  /** What the answer did, in a few words: "Sent back to the coder." */
  did: string | undefined;
}

/**
 * A canary paused for Martin: the release, judged bad by its analysis with auto-rollback off, and what its card says.
 * Its answers are the release's own controls (`release.ts`'s `controlsOf`).
 */
export interface CanaryNeed {
  release: Release;
  kicker: Said;
  /** What the card names on the right: the first work item it carries, or its version when it carries none. */
  label: string;
  /** The work item it opens, if it carries one. */
  workItem: string | undefined;
  title: string;
  waited: string;
  since: number;
  /** The analysis's own words, on the station face. */
  said: string[];
  /** What the analysis judged bad, and by how much. */
  bad: string;
}

export interface NeedsView {
  holds: Need[];
  /** The canary paused for Martin, if one is. */
  canary: CanaryNeed | undefined;
  /**
   * Patching's one card (`patch-needs.ts`): what of the sense's last day waits on Martin, by what he does, while
   * anything does or the day is stale.
   */
  patching: PatchingNeed | undefined;
  /** Today's answers, the viewer's own day, newest first. */
  answered: Answered[];
}

/** The agent that works at a stage, for a question it asks. */
const ASKS: Partial<Record<Stage, string>> = { plan: 'planner', build: 'coder', review: 'reviewer' };

/** The signal that opened a work item, which says who opened it. */
const openerOf = (item: ItemState) =>
  item.events.find((event) => event.type === 'signal.received')?.payload as PayloadOf<'signal.received'> | undefined;

/**
 * What a work item's hold is: its card's kicker, and the note on its row at a station, which takes the visitor's version
 * for everyone (`holdNoteWords`). Closed over every cause, so a new one does not type-check until it has its words.
 */
const holdKicker = (item: ItemState, hold: Hold): Said =>
  (hold.merge && mergeKicker(hold.merge)) ??
  kickerOf(hold.cause, hold.stage, openerOf(item)?.sense, item.kind === 'improvement');

/** A hold's kicker as its row at a station says it, which reads the same for everyone: of Martin, never to him. */
export const holdNoteWords = (item: ItemState, hold: Hold) => saidTo(holdKicker(item, hold), false);

/**
 * A merge's kicker. The gate also holds, with no tags, for what it could not read or trust (test integrity's run, a
 * risk label someone else removed): that hold is the gate's, not its tags'.
 */
const mergeKicker = (merge: Merge) =>
  merge.why === 'held' && !merge.tags?.length ? 'Held by the review gate' : MERGE_KICKER[merge.why];

/** A merge's hold, by why the line does not add it to the merge queue itself, where it is more than a wait for him. */
const MERGE_KICKER: Partial<Record<MergeWhy, string>> = {
  held: 'Held for its risk tags',
  conflict: 'Conflicts with main',
  queue: 'Out of the merge queue',
  refused: 'The merge queue refused it',
};

type Merge = NonNullable<Hold['merge']>;
type MergeWhy = Merge['why'];

const HIS_CANARY: Said = { martin: 'A canary paused for you', visitor: 'A canary paused for Martin' };

function kickerOf(cause: HoldCause, stage: Stage, opener: string | undefined, improvement: boolean): Said {
  switch (cause) {
    case 'suggestion':
      return opener === 'planner' ? 'The planner suggests' : 'A visitor suggests';
    case 'finding':
      return 'The planner found';
    case 'burst':
      return 'A burst of problems';
    case 'environment':
      return 'Held for its backends';
    case 'report-undescribed':
      return { martin: 'Describe a report', visitor: 'A report to describe' };
    case 'spec':
      return improvement ? 'An improvement’s spec' : 'A spec to approve';
    case 'question':
      return `The ${ASKS[stage] ?? 'line'} asks`;
    case 'ticket-rejected':
      return 'The planner turned it down';
    case 'scope':
      return 'Held to its scope';
    case 'nothing-to-fix':
      return 'The coder found nothing';
    case 'failures':
      return 'A step kept failing';
    case 'gates':
      return 'Held by a gate';
    case 'review':
      return 'Held by review';
    case 'beyond-ticket':
      return 'Beyond or short of ticket';
    case 'merge':
      return saidOf((your) => `Waiting for ${your} merge`);
    case 'deploy':
      return HIS_DEPLOY;
    case 'canary':
      return HIS_CANARY;
    case 'verify':
      return { martin: 'Verify asks you', visitor: 'Verify asks Martin' };
    case 'spend':
      return 'At its spend cap';
    case 'tests-first':
      return 'Tests that prove nothing';
    case 'unknown':
      return 'Held';
  }
}

/**
 * The work item's pull request while it is open, as the line reads it: from its push until it merges, or the work
 * starts a fresh pass (back to Plan after a merge, or reopened), whose first round opens another. A pull request
 * closed unmerged closes the work item, so a hold never sees one.
 */
function openPullRequest(item: ItemState): number | undefined {
  let open: number | undefined;
  for (const event of item.events) {
    if (event.type === 'pull-request.pushed') open = event.payload.number;
    else if (event.type === 'pull-request.merged' && event.payload.number === open) open = undefined;
    else if (event.type === 'work-item.reopened' || (event.type === 'work.returned' && event.payload.to === 'plan')) {
      open = undefined;
    }
  }
  return open;
}

/**
 * What an answer does, by what the line does with it, for the hold's cause. Rejecting closes the work item, its issue
 * and its pull request, unmerged, which the card names; a merged change stays merged.
 */
function doesOf(
  cause: HoldCause,
  answer: HoldAnswer,
  workItem: string,
  improvement: boolean,
  pullRequest: number | undefined,
): Said {
  const resolution: Resolution = ANSWERS[cause][answer];
  if (answer === 'answered' && WORDS_LEAVE_HELD.includes(cause)) {
    return cause === 'suggestion'
      ? {
          martin: 'Kept with the hold. It stays held until you reject it.',
          visitor: 'Kept with the hold. It stays held until Martin rejects it.',
        }
      : {
          martin: 'Kept with the hold. It stays held until you approve or reject it.',
          visitor: 'Kept with the hold. It stays held until Martin approves or rejects it.',
        };
  }
  // One Close, where approving would close it as well: it agrees with the agent that closed it.
  if (answer === 'rejected' && CLOSE_AGREES.includes(cause)) {
    return pullRequest === undefined
      ? `Agrees with the ${closedBy(cause)}, and closes #${workItem}. Nothing is built.`
      : `Agrees with the ${closedBy(cause)}, and closes #${workItem} and its pull request #${pullRequest}, unmerged.`;
  }
  if (answer === 'rejected') {
    if (cause === 'deploy')
      return `Closes #${workItem}. Its change stays merged, and goes out with the next deploy anyway.`;
    if (cause === 'finding') return 'Dropped. No ticket is opened.';
    if (cause === 'suggestion') return `Closes #${workItem}. Nothing is built.`;
    if (cause === 'burst' || cause === 'environment') {
      return 'Closes it with no tickets. A problem still there is found again.';
    }
    // At Verify its change has merged and shipped: closing it takes nothing back out.
    if (cause === 'verify') return `Closes #${workItem}. Its change stays merged.`;
    // Back with the planner before the merge, its pull request is still open, and closes with it.
    if (pullRequest !== undefined) return `Closes #${workItem} and its pull request #${pullRequest}, unmerged.`;
    if (cause === 'question' || cause === 'spec' || cause === 'report-undescribed') {
      return `Closes #${workItem}. Nothing is built.`;
    }
    return `Closes #${workItem}, unmerged.`;
  }
  if (answer === 'approved') {
    if (cause === 'finding') return 'Triage opens its ticket, and it goes down the line like any other.';
    if (cause === 'burst' || cause === 'environment') return 'Triage opens a ticket for each problem it holds.';
    if (cause === 'gates') return 'Sends it back to the coder for one more round, past the gates’ limit.';
    if (cause === 'scope') return 'The planner writes the spec again, told the coder needed those files.';
    if (cause === 'spend') return 'The line carries on, and holds again until the cap is raised.';
    if (cause === 'spec' && improvement) {
      const starts = 'The coder starts: tests first, with the flag on and off.';
      return {
        martin: `${starts} Its pull request waits for you too.`,
        visitor: `${starts} Its pull request waits for Martin too.`,
      };
    }
    if (cause === 'spec') return 'The spec goes on to Build as it stands.';
    // Only the planner asks: approving has it plan again with no answer, which, about a report, it cannot ask for.
    if (cause === 'question') return 'The planner plans again, with no answer.';
  }
  if (answer === 'answered' && cause === 'question') {
    return saidOf((your) => `The planner reads ${your} answer, and carries on with it.`);
  }
  if (answer === 'answered' && cause === 'report-undescribed') {
    return saidOf((your) => `The planner plans the fix from ${your} words, and its criteria may quote them.`);
  }
  // Words that would go to the coder go to the planner instead: the spec, not the change, is what is wrong.
  if (answer === 'replanned') {
    return saidOf(
      (your) => `The planner writes the spec again from ${your} words, and the coder rebuilds the change on it.`,
    );
  }
  switch (resolution) {
    case 'carry-on':
      return answer === 'answered'
        ? saidOf((your) => `The line carries on from where it was held, with ${your} words.`)
        : 'The line carries on from where it was held.';
    case 'replan':
      return answer === 'answered'
        ? saidOf((your) => `The planner reads ${your} words and writes the spec again.`)
        : 'The planner writes the spec again.';
    case 'approve':
      return saidOf((your) => `Stands in for the reviewer’s approval: it goes on to its write-up and ${your} merge.`);
    case 'return':
      return saidOf((your) => `Sends it back to the coder, with ${your} words as the reason.`);
    case 'verified':
      return {
        martin: `Closes #${workItem} as verified: you judge the fix works in production.`,
        visitor: `Closes #${workItem} as verified: Martin judges the fix works in production.`,
      };
    case 'close':
      return `Agrees with the ${cause === 'nothing-to-fix' ? 'coder' : 'planner'}, and closes #${workItem}.`;
    case 'wait':
      return 'Changes nothing: it waits as it is.';
  }
}

const LABEL: Record<HoldAnswer, string> = {
  approved: 'Approve',
  answered: 'Answer in words',
  replanned: 'Back to the planner',
  rejected: 'Reject',
};

/** Its button: Close where it stands in for approving too, as it agrees with the agent that closed it. */
const labelOf = (cause: HoldCause, answer: HoldAnswer, workItem: string) =>
  answer === 'rejected' && CLOSE_AGREES.includes(cause) ? `Close #${workItem}` : LABEL[answer];

/** How Martin answered, for Answered today. */
const HOW: Record<HoldAnswer, string> = {
  approved: 'Approved',
  rejected: 'Rejected',
  answered: 'Answered in words',
  replanned: 'Sent back to the planner',
};

/** What an answer did, in a few words, for Answered today. */
function didOf(cause: HoldCause | undefined, decision: HoldAnswer): string | undefined {
  if (!cause) return undefined;
  if (decision === 'answered' && WORDS_LEAVE_HELD.includes(cause)) return undefined;
  // How he answered says already where it went.
  if (decision === 'replanned') return undefined;
  const resolution = ANSWERS[cause][decision];
  if (decision === 'approved' && (cause === 'finding' || cause === 'burst' || cause === 'environment')) {
    return 'Triage opened its tickets.';
  }
  return {
    'carry-on': 'The line carried on.',
    replan: 'Back to the planner.',
    approve: 'On to its write-up.',
    return: 'Sent back to the coder.',
    wait: undefined,
    verified: 'Closed as verified.',
    close: 'Closed.',
  }[resolution];
}

const latest = <K extends PublicEvent['type']>(item: ItemState, type: K) =>
  item.events.findLast((event): event is PublicEvent<K> => event.type === type);

/** A check's output, cut to its first lines: the sheet has the rest. */
const OUTPUT_LINES = 6;
const firstLines = (text: string) => {
  const lines = text.trim().split('\n');
  return lines.length > OUTPUT_LINES ? `${lines.slice(0, OUTPUT_LINES).join('\n')}\n…` : lines.join('\n');
};

/** The one piece of evidence that explains a hold, from the work item's events. */
function evidenceOf(item: ItemState, cause: HoldCause): Evidence {
  const hold = item.hold;
  const reason = hold?.reason ?? '';
  if (cause === 'gates') {
    const failed = item.events.findLast(
      (event): event is PublicEvent<'gate.finished'> =>
        event.type === 'gate.finished' &&
        event.payload.conclusion === 'failure' &&
        event.payload.required &&
        event.payload.pullRequest === item.pullRequest,
    );
    if (failed) {
      const text = firstLines(failed.payload.output ?? failed.payload.summary ?? reason);
      return { kind: 'output', heading: `${failed.payload.check} · PR #${failed.payload.pullRequest}`, text };
    }
  }
  // The coder said which files it needs, and why: the fence refused nothing. The hold's reason heads them, saying
  // first any no scope may name, and each of those is marked too, since a reason cut to fit may not reach them all.
  // Every one is shown, never cut: approving sends them all to the planner.
  if (cause === 'scope' && hold?.needs) {
    const needs = hold.needs.map(({ path, reason, barred }) => ({ path, reason, barred: barred === true }));
    return { kind: 'needs', heading: reason, needs };
  }
  if (cause === 'scope') {
    const refused = item.events.findLast(
      (event): event is PublicEvent<'action.refused'> =>
        event.type === 'action.refused' && event.payload.mechanism === 'scope-fence',
    );
    if (refused) return { kind: 'output', heading: 'scope fence', text: firstLines(refused.payload.output) };
  }
  if (hold?.question) return { kind: 'question', before: reason, question: hold.question };
  if (cause === 'spend' && hold?.limitUsd !== undefined) {
    const spent = hold.spentUsd === undefined ? '' : `It had spent ${money(hold.spentUsd)} `;
    return {
      kind: 'words',
      text: `${spent}${spent ? 'of' : 'It reached'} its ${money(hold.limitUsd)} cap on models. Raising a work item’s cap past what it has spent carries it on.`,
    };
  }
  if (cause === 'deploy') {
    return { kind: 'words', text: deployEvidence(item, 'yours'), visitor: deployEvidence(item, 'Martin’s') };
  }
  if (cause === 'merge' && hold?.merge?.why === 'held') return gateEvidence(hold.merge);
  if (cause === 'merge' && hold?.merge?.queue) {
    const { reason, failed } = hold.merge.queue;
    const text = failed.length ? failed.map((check) => `✕ ${check}`).join('\n') : 'No check failed on its commit.';
    return { kind: 'output', heading: `merge queue · ${reason} · PR #${hold.merge.pullRequest}`, text };
  }
  // The planner's latest spec, which the line holds: no other's counts.
  const spec =
    item.kind === 'improvement' && cause === 'spec'
      ? item.events.findLast(
          (event): event is PublicEvent<'spec.written'> => event.type === 'spec.written' && event.actor === 'planner',
        )
      : undefined;
  if (spec) {
    const { flag, pages = [], criteria } = spec.payload;
    return { kind: 'spec', flag, pages, criteria: criteria.length };
  }
  return { kind: 'words', text: reason };
}

/** Each risk tag the review gate found, with what in the diff gave it, as its verdict names them. */
function gateEvidence(merge: Merge): Evidence {
  const tags = (merge.tags ?? []).map(({ tag, because, more }) => ({
    tag,
    because: `${because.join(', ')}${more ? `, and ${more} more` : ''}`,
  }));
  const found = new Set(tags.map(({ tag }) => tag));
  // What it found clear only where the verdict named its tags: with none read, the gate said neither.
  const clear = merge.tags
    ? [
        ...(found.has('code-owned') ? [] : ['no path CODEOWNERS gives Martin']),
        ...(found.has('release') || found.has('improvement') ? [] : ['not a release, not an improvement']),
      ]
    : [];
  return { kind: 'gate', said: merge.said, tags, clear, head: merge.head, approving: merge.approving };
}

/**
 * What would let the line add a change it holds for Martin's merge to the merge queue itself: the levels whose rules
 * take the gate's. Nothing where no level would.
 */
function mergeNote(merge: Merge | undefined): string | undefined {
  if (merge?.why !== 'level' || !merge.rule) return undefined;
  const rule = merge.rule;
  const levels = LEVELS.filter((level) => ENQUEUES[level].includes(rule)).map((level) => AUTONOMY[level]);
  if (!levels.length) return undefined;
  return `At ${levels.join(' or ')}, the line would add it to the merge queue itself.`;
}

/**
 * What a fix held for a deploy waits for, from the deploy pull request that carries it as the line last recorded it:
 * none yet, while its image is built and signed, or a build its pipeline did not sign; its checks running or failed; passed, when merging it is Martin's;
 * merged, until Argo CD syncs; or closed unmerged, for the next build's. After a release that carried it was stopped,
 * the hold's own reason, which names his retry.
 */
function deployEvidence(item: ItemState, whose: Whose): string {
  const merged = latest(item, 'pull-request.merged');
  const at = `Merged${merged ? ` at ${clock(Date.parse(merged.ts))}` : ''}.`;
  if (!item.deploy && item.releaseStopped) return item.hold?.reason ?? at;
  return `${at} ${deployWords(deployRecord(item), whose).evidence}`;
}

/** Why a sample's way forward links nowhere, said beside it. */
export const SAMPLE_PULL = 'A sample’s pull request: it never existed, so it links nowhere.';

/** What Martin does on a deploy pull request that is still the way on, by where it stands. */
const DEPLOY_THERE = {
  checking: 'checks',
  passed: 'deploy',
  queued: 'deploy-queued',
  failed: 'deploy-failed',
  dequeued: 'deploy-dequeued',
} as const satisfies Record<string, WayThere>;

/** The pull request a merge or a deploy waits for, on GitHub, or only named for a sample's, which never existed. */
function wayOf(item: ItemState, cause: HoldCause): Need['way'] {
  const pull = (verb: 'Merge' | 'Deploy' | 'Review', pullRequest: number, there: WayThere): Need['way'] => ({
    verb,
    pullRequest,
    href: item.sample ? undefined : `${APP_REPO}/pull/${pullRequest}`,
    there,
  });
  const merge = item.hold?.merge;
  // A merge the gate held is approved first, with Martin's own review of its head.
  if (cause === 'merge' && merge?.why === 'held') {
    return pull('Review', merge.pullRequest, merge.approving ? 'approve' : 'approve-merge');
  }
  if (cause === 'merge' && item.pullRequest !== undefined) {
    const why = merge?.why;
    const there = why === 'conflict' ? 'conflict' : why === 'queue' || why === 'refused' ? 'queue' : 'merge';
    return pull('Merge', item.pullRequest, there);
  }
  // While it is open, the deploy pull request is the way on (its checks running, passed or failed, in the merge queue
  // or taken out of it): once it closed or merged, what moves the fix on is a newer build or Argo CD, and the evidence
  // says which.
  const deploy = item.deploy;
  if (cause === 'deploy' && deploy && deploy.state in DEPLOY_THERE) {
    return pull('Deploy', deploy.pullRequest, DEPLOY_THERE[deploy.state as keyof typeof DEPLOY_THERE]);
  }
  return undefined;
}

/**
 * The answers a hold takes, as the admin service takes them (`answersTo`): a merge the gate held for its risk tags is
 * approved on GitHub, so it takes words, which send it back to the coder, and Reject.
 */
const answersOf = (hold: Hold): HoldAnswer[] => {
  const offered = answersTo(hold.cause, hold.stage);
  return hold.merge?.why === 'held' ? offered.filter((answer) => answer !== 'replanned') : offered;
};

/** The one sentence after a hold's evidence, if it has one: the first that says what its rows do not. */
const noteOf = (hold: Hold) => (hold.cause === 'merge' && mergeNote(hold.merge)) || undefined;

/** A spend cap's link: a visitor may read the settings, and only Martin raises the cap there. */
const RAISE_THE_CAP: Said = { martin: 'Raise the cap in the settings', visitor: 'See the cap in the settings' };

/**
 * The settings, for a spend cap; and the build's job that did not succeed, on GitHub, for a deploy whose build its
 * pipeline did not sign, where Martin runs it again. A sample's job never ran, so it links nowhere.
 */
const linkOf = (item: ItemState, cause: HoldCause): Need['link'] => {
  if (cause === 'spend') return { href: '?view=settings', label: RAISE_THE_CAP };
  // Once the deploy waits for Martin (his retry, after a stop), the card is that wait's, and links nothing of the build.
  const job = cause === 'deploy' && !deployWaitsForMartin(item) ? item.unsigned?.job : undefined;
  if (!job || item.sample) return undefined;
  return { href: jobUrl(job), label: `See ${job.name} on GitHub` };
};

/** Whole units: "1d", "50min", the first part of a duration. */
/** How long something has waited, to its largest unit: "1d", "50min". */
export const waited = (ms: number) => duration(Math.max(1000, ms)).split(/\s/)[0] ?? '';

/** The card of a canary paused for Martin: the release in flight, when its analysis judged it bad. */
function canaryNeed(flight: Release | undefined, t: number): CanaryNeed | undefined {
  const judged = flight?.judgedBad;
  if (!flight || !judged) return undefined;
  const first = flight.items[0];
  const more = flight.items.length > 1 ? ` and ${flight.items.length - 1} more` : '';
  return {
    release: flight,
    kicker: HIS_CANARY,
    label: first ? `#${first.number}` : shortVersion(flight.version),
    workItem: first?.number,
    title: first ? `${first.title}${more}` : ownTitle(flight),
    waited: waited(t - judged.at),
    since: judged.at,
    said: judgedSaid(judged),
    bad: judgedWords(judged),
  };
}

/**
 * Needs you at t: every open hold, oldest first, each marked with whether it has anything for Martin to do
 * (`forMartin`), the canary paused for Martin among them, and his answers since the viewer's day began. `flight` is the release in flight, if one is; `patching`, the sense's last day.
 */
export function needsView(items: readonly ItemState[], t: number, flight?: Release, patching?: PatchingDay): NeedsView {
  const holds = items
    .flatMap((item): Need[] => {
      const hold = item.hold;
      // A canary's hold is the release's card, drawn from its events once, not one per work item it carries.
      if (!hold || item.closedAt !== undefined || hold.cause === 'canary') return [];
      const opener = openerOf(item);
      const aboutReport = opener?.sense === 'report';
      const guardrail = (GUARDRAIL_HOLDS as readonly HoldCause[]).includes(hold.cause);
      // Approving an improvement's spec sets the line building something new, so it asks for the passkey too, by the
      // work item's kind, as the admin service decides.
      const improvement = item.kind === 'improvement';
      const keyed =
        guardrail || (hold.cause === 'spec' && improvement && IMPROVEMENT_STEP_UP['hold.approve-improvement-spec']);
      // A deploy waits for Martin from when it became his at its head (its checks passed and the line did not queue it,
      // or the queue took it out), as the line's gauge counts it.
      const since =
        hold.cause === 'deploy' && item.deploy?.waitsSince !== undefined ? item.deploy.waitsSince : hold.since;
      // On a work item a visitor's report opened, words go to an agent only shared: answering in words there shares
      // them, with the passkey again. Triage's holds keep his words with them, for him alone.
      const shares = sharesWords(hold.cause, aboutReport);
      const rows: AnswerRow[] = answersOf(hold).map((answer) => {
        const words = takesWords(answer);
        const share = shares && words;
        return {
          answer,
          label: labelOf(hold.cause, answer, item.number),
          words,
          share,
          does:
            answer === 'approved' && hold.needs?.some((n) => n.barred)
              ? 'The planner writes the spec again, told to take in the files a scope may name, or reject it.'
              : doesOf(
                  hold.cause,
                  answer,
                  item.number,
                  improvement,
                  // A sample's pull request never existed, so there is none to close.
                  item.sample ? undefined : openPullRequest(item),
                ),
          stepUp: (answer === 'approved' && keyed) || (share && SHARE_STEP_UP['hold.share-words']),
        };
      });
      const kicker =
        hold.cause === 'deploy' && !deployWaitsForMartin(item)
          ? deployWords(deployRecord(item)).kicker
          : holdKicker(item, hold);
      return [
        {
          workItem: item.number,
          hold: hold.id,
          cause: hold.cause,
          kicker,
          stage: hold.stage,
          waited: waited(t - since),
          since,
          title: item.title,
          evidence: evidenceOf(item, hold.cause),
          link: linkOf(item, hold.cause),
          note: noteOf(hold),
          way: wayOf(item, hold.cause),
          claude: claudeCode(item, saidTo(kicker, true)),
          answers: rows,
          reported: reportedOf(item),
          aboutReport,
          forMartin: hold.cause !== 'deploy' || deployNeedsMartin(item),
        },
      ];
    })
    .sort((a, b) => a.since - b.since);

  const from = startOfDay(t);
  const answered: Answered[] = [];
  for (const item of items) {
    let cause: HoldCause | undefined;
    for (const event of item.events) {
      if (event.type === 'hold.started') cause = event.payload.cause;
      if (event.type !== 'hold.answered') continue;
      const at = Date.parse(event.ts);
      if (at < from || at > t) continue;
      const { decision, answer, report } = event.payload;
      const kept = decision === 'answered' && cause !== undefined && WORDS_LEAVE_HELD.includes(cause);
      const closes = decision === 'rejected' && cause !== undefined && CLOSE_AGREES.includes(cause);
      const how = closes ? `Closed, agreeing with the ${closedBy(cause as HoldCause)}` : HOW[decision];
      answered.push({
        at,
        workItem: item.number,
        how: kept ? `${how}, still held` : how,
        // An answer in words with none in its view had them, unshared, about a visitor's report: they stay his.
        words: answer ?? (report && WORDED_ANSWERS.includes(decision) ? 'kept' : undefined),
        did: closes ? undefined : didOf(cause, decision),
      });
    }
  }
  answered.sort((a, b) => b.at - a.at);
  return { holds, canary: canaryNeed(flight, t), patching: patchingNeed(patching, t), answered };
}

/** What a report's ticket points at, as a card says it; undefined for any other work item's. */
export function reportedOf(item: Pick<ItemState, 'ticket'>): string | undefined {
  const points = item.ticket?.points;
  if (!points) return undefined;
  return pointsAtSomething(points)
    ? `A visitor reported ${pointWords(points)}, as the factory read the page.`
    : `A visitor reported something on ${points.page}, and triage could point at nothing narrower than the page.`;
}

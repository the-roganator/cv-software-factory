/**
 * What the line says of a defect that cleared, or came back: in a work item's closing, and in its comments on the issue
 * and the pull request.
 */
import type { PayloadOf } from '@software-factory/events';
import { clearedOnWords } from '@software-factory/events';
import { redactSecrets } from '@software-factory/events/public';
import { CANARY_ANY_ROUTE } from '@software-factory/triage/events';
import { release as RELEASE, type Release } from '../../../../policy/release.ts';
import { AGREEMENT_CHECK } from '../logs/agreement.ts';
import { short } from '../release/recorded.ts';

/** What cleared a work item, in a sentence for its issue and its closing: the verification, or Martin's word. */
export function whatCleared(
  verification: PayloadOf<'verification.finished'> | undefined,
  answer?: string,
  policy: Release['verify'] = RELEASE.verify,
): string {
  if (!verification) return `Martin judged it cleared${answer ? `, saying: ${redactSecrets(answer)}` : ''}`;
  if (verification.dryRun) return 'The dry run’s word: its release never shipped, so no sense looked';
  return clearedBy(verification, undefined, policy);
}

/**
 * What a look again found cleared, in a sentence for the work item's issue, its pull request and its closing: as
 * Verify says it, on a release that did not carry the work item's fix, and what that release carried instead.
 */
export function whatClearedOnLook(
  rechecked: PayloadOf<'signal.rechecked'>,
  policy: Release['verify'] = RELEASE.verify,
): string {
  return clearedBy(rechecked, clearedOnWords(rechecked), policy);
}

/**
 * What a sense saw clear, in its own terms: on the release that carries the fix (`release` undefined), or on the
 * release the words name.
 */
function clearedBy(
  seen: Pick<PayloadOf<'signal.rechecked'>, 'sense' | 'check' | 'evidence' | 'version' | 'against'>,
  release: string | undefined,
  policy: Release['verify'],
): string {
  const { sense, check, evidence } = seen;
  const version = short(seen.version ?? '');
  const on = release ? `, on ${release}` : '';
  switch (sense) {
    case 'probe':
    case 'crawler':
      return `The ${sense}’s check “${check}” passed ${times(policy.checks.inARow)} in a row on ${version}, ${release ?? 'which carries the fix'}`;
    case 'metrics':
      return `The ${check} of ${version}’s requests stayed inside its objective for ${policy.metrics.windowMinutes} minutes${on}`;
    case 'logs': {
      const minutes = policy.logs.windowMinutes;
      if (check === AGREEMENT_CHECK['missing-log']) {
        return `The log of ${version} recorded the requests counted elsewhere, for ${minutes} minutes${on}`;
      }
      if (check === AGREEMENT_CHECK['wrong-metric']) {
        return `The metrics of ${version} counted the requests its log and traces did, for ${minutes} minutes${on}`;
      }
      const served = evidence?.kind === 'logs' ? `, over ${evidence.requests} requests` : '';
      return `No error like the one the log watcher saw came from ${version} in ${minutes} minutes${served}${on}`;
    }
    case 'canary': {
      const against = short(evidence?.kind === 'canary' ? evidence.against : (seen.against ?? ''));
      return `The canary’s ${check} passed against ${against} as ${version} was released, and it was promoted${on}`;
    }
    default:
      return `Verify found “${check}” cleared on ${version}${on}`;
  }
}

/** The comment on the issue as the factory closes it, as verified by Verify, by Martin, or by a look again. */
export function closingComment(
  verification: PayloadOf<'verification.finished'> | undefined,
  workItem: string,
  answer?: string,
  rechecked?: PayloadOf<'signal.rechecked'>,
): string {
  const cleared = rechecked ? whatClearedOnLook(rechecked) : whatCleared(verification, answer);
  return [
    `Verified in production. ${cleared}.`,
    '',
    `The factory’s work item #${workItem} is closed as verified.`,
  ].join('\n');
}

/** The comment on a held or waiting work item's pull request as the factory closes it unmerged, its defect gone. */
export function closingPullComment(rechecked: PayloadOf<'signal.rechecked'>, workItem: string): string {
  return [
    `Closed unmerged: the defect this fixes is gone from production. ${whatClearedOnLook(rechecked)}.`,
    '',
    `The factory’s work item #${workItem} is closed as verified.`,
  ].join('\n');
}

/**
 * The comment on the issue as the factory opens it again: what came back, as the sense saw it, or that the dry run's
 * fix it was verified on never shipped.
 */
export function reopeningComment(reopened: PayloadOf<'work-item.reopened'>, workItem: string): string {
  if (reopened.dryRun) {
    return [
      'A dry run verified a fix for this, and that fix never shipped: the defect is still in the app.',
      '',
      `The factory’s work item #${workItem} is open again, and goes back to Plan for a fix that ships.`,
    ].join('\n');
  }
  const where =
    reopened.route !== '*' ? `\`${reopened.route}\`` : reopened.sense === 'canary' ? CANARY_ANY_ROUTE : 'every page';
  return [
    `It came back after its fix was verified: the ${reopened.sense} saw “${reopened.check}” again on ${where}, in version ${short(reopened.version)}.`,
    '',
    `The factory’s work item #${workItem} is open again, and goes back to Plan for another fix.`,
  ].join('\n');
}

const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

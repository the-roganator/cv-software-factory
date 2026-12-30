/**
 * A work item's issue in the app's repository, through the GitHub worker: opened as the work item enters Plan, from
 * what anyone may read of it, and closed as the work item closes.
 */
import { pointsAtSomething, pointWords } from '@software-factory/events';
import { redactSecrets } from '@software-factory/events/public';
import type { Logger } from 'pino';
import { workItemMark } from '../github/issue-mark.ts';
import type { ActionArgs } from '../github/server.ts';
import { GitHubWorkerError, issueGone } from '../github/worker-client.ts';
import type { LineContext } from './context.ts';
import type { GitHubPort } from './ports.ts';
import type { WorkItemState } from './state.ts';

/** Where an issue is opened, and what of its work item it is opened from. */
type Issues = Pick<LineContext, 'github' | 'repo' | 'workItems'>;

/**
 * The app's own words as plain text in an issue's Markdown: a page's passage or a link's words may hold anything the
 * app shows, and an `@name` there would notify that account, or a bracket make a link.
 */
const asText = (words: string) => words.replace(/[\\`*_[\]<>#|~@]/g, '\\$&');

/**
 * Opens the ticket's issue in the app's repository, from the ticket's public view. Every issue's body ends in the
 * work item's mark (`github/issue-mark.ts`): asked again for the same work item, the GitHub worker gives back the
 * issue it opened, and opens no second.
 */
export async function openTicketIssue(o: Issues, workItem: string, state: WorkItemState): Promise<number> {
  const ticket = await o.workItems.publicTicket(workItem, state);
  const where =
    'class' in ticket.fingerprint
      ? `\`${ticket.fingerprint.class}\` on \`${ticket.fingerprint.route}\``
      : `the words “${asText(ticket.fingerprint.text)}” on \`${ticket.fingerprint.page}\``;
  const body = [
    `The factory’s ticket #${workItem}: ${where}.`,
    '',
    `- Category: ${ticket.category}`,
    `- Severity: ${ticket.severity}`,
    ...(ticket.points && pointsAtSomething(ticket.points)
      ? [`- A visitor reported ${asText(pointWords(ticket.points))}, as the factory read the page`]
      : []),
    ...(ticket.traces.length ? [`- Traces: ${ticket.traces.map((t) => `\`${t}\``).join(', ')}`] : []),
    '',
    'The factory is working on it: its fix will come as a pull request that refers here. The issue closes when the fix is verified in production.',
    '',
    workItemMark(workItem),
  ].join('\n');
  return o.github.act('openIssue', o.repo, { title: ticket.title, body }, { workItem });
}

/**
 * Opens an improvement's issue in the app's repository, from the public views of its opening and Martin's request:
 * the title, and his words as anyone may read them.
 */
export async function openImprovementIssue(o: Issues, workItem: string): Promise<number> {
  const request = await o.workItems.publicRequest(workItem);
  const quoted = request.words
    .split('\n')
    .map((line) => `> ${line}`.trimEnd())
    .join('\n');
  const body = [
    `The factory’s improvement #${workItem}. Martin asked for this improvement:`,
    '',
    quoted,
    '',
    'The factory is planning it: Martin approves its spec before any code is written, and its change comes as a pull request that refers here, behind a feature flag that stays off until he turns it on.',
    '',
    workItemMark(workItem),
  ].join('\n');
  return o.github.act('openIssue', o.repo, { title: request.title, body }, { workItem });
}

/** Records the work item's issue, which GitHub has, as `issue.opened`. */
export async function recordIssue(o: Issues, workItem: string, issue: number): Promise<void> {
  await o.workItems.append(workItem, [
    {
      type: 'issue.opened',
      actor: 'factory',
      summary: `Opened issue #${issue} in ${o.repo}`,
      payload: { repository: o.repo, number: issue },
    },
  ]);
}

/**
 * Closes a work item's issue, as not planned or completed, with a comment saying why. One GitHub no longer has, or that
 * the App may no longer change, is left as it is, and logged: asking again would not help, and the work item closes all
 * the same. Any other failure is thrown, for the caller to try again later; the GitHub worker never says a comment
 * twice.
 */
export async function closeIssue(
  github: Pick<GitHubPort, 'act'>,
  repo: string,
  args: ActionArgs['closeIssue'],
  workItem: string,
  log: Pick<Logger, 'warn'>,
): Promise<void> {
  await github.act('closeIssue', repo, args, { workItem }).catch((error: unknown) => {
    if (!issueGone(error)) throw error;
    // The GitHub worker's guard refusing it (guardrail 10) is told apart from an issue that is gone: it is no issue
    // of the App's, and the worker kept a record of the refusal.
    const refused = error instanceof GitHubWorkerError && error.kind === 'issue-refused';
    log.warn(
      { workItem, issue: args.number, err: error },
      refused ? 'the GitHub worker refused to close an issue the App did not open' : 'the issue cannot be closed',
    );
  });
}

/**
 * The comment on a work item's pull request as the line closes it unmerged on Martin's answer: why it closed, in the
 * close's own reason, with his words when he gave them and may share them (`fold`), and that its issue goes with it.
 */
export function rejectedPullComment(given: string, workItem: string): string {
  // The comment is public, as the close's event is in the public view: anything secret-shaped in his words is redacted,
  // as the public view redacts it.
  const reason = redactSecrets(given);
  // A full stop only after a word: a reason cut to fit ends in an ellipsis, and his words may end in their own mark.
  const said = /[\p{L}\p{N}]$/u.test(reason) ? `${reason}.` : reason;
  return [
    `The factory closes this pull request unmerged. ${said}`,
    '',
    `The factory’s work item #${workItem} is closed with no change, and its issue with it.`,
  ].join('\n');
}

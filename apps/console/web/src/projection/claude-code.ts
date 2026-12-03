/**
 * Martin's way out of the console into Claude Code: a link that starts a cloud session on a work item, in a new tab,
 * for the work the line's narrow steps are not made for (thinking a change through before it is built, or getting a
 * held work item moving). claude.ai fills in the app's repository, its cloud environment and the prompt, and he
 * presses Enter there. The console holds no credential for it and learns nothing back from it: what the session
 * makes is a pull request of Martin's own, which the gates judge as any of his.
 *
 * The prompt is the console's own sentences, the work item's numbers and its title, never a report, a reason or
 * anything else a signal or an agent wrote at length: that text is untrusted, and the session reads the issue itself,
 * where GitHub has it as the line wrote it. A title is the factory's own words (triage makes a ticket's from its table
 * of symptoms and the route, and an improvement's is from Martin's request or its spec), and it is made plain and cut
 * short as a visitor's report is before it is shown.
 *
 * It asks that a pull request's description end with a line naming the work item by its number, and with the
 * session's link: the two things the factory may read back from a pull request of Martin's. Every work item has a
 * number, where a ticket the line has not taken has no issue yet. Where there is an issue it asks for a reference to
 * it too, for GitHub's own cross-reference, and one that does not close it: the line closes its own issues.
 *
 * What comes back is the line's doing, not the console's: it records a session's pull request on the work item the
 * description names (`session.changed`), and the sheet shows it, with the session's address as his way back in.
 */
import { type PayloadOf, SESSION_LINK } from '@software-factory/events';
import { REPOSITORIES } from '../repositories.ts';
import type { ItemState } from './items.ts';
import { reportText } from './report.ts';

/** Where Claude Code's cloud sessions start, with the repository, the environment and the prompt filled in. */
const START = 'https://claude.ai/code';

export interface ClaudeCode {
  /** The session's address. None for a sample: it is not work on the app, so there is nothing for a session to do. */
  href: string | undefined;
}

/** What the session is told: one work item, by its numbers and title, and what holds it, in the console's words. */
export interface About {
  workItem: string;
  /** Its title, made plain: none when nothing of it is left. */
  title: string | undefined;
  /** Its issue in the app's repository, once the line has taken it. */
  issue: number | undefined;
  pullRequest: number | undefined;
  held: string | undefined;
}

export function claudeCodePrompt({ workItem, title, issue, pullRequest, held }: About): string {
  const first = [
    `This is work item ${workItem} of the software factory that looks after this repository${title ? `, titled “${title}”` : ''}.`,
    issue === undefined ? 'It has no issue here yet.' : `Its issue here is #${issue}.`,
    ...(pullRequest === undefined ? [] : [`Its pull request is #${pullRequest}.`]),
  ].join(' ');
  const reads = [
    ...(issue === undefined ? [] : ['the issue']),
    ...(pullRequest === undefined ? [] : ['the pull request']),
  ].join(' and ');
  const ask = held
    ? `The factory's line is holding it (“${held}”). ${reads ? `Read ${reads}, tell me what you find, and help` : 'Help'} me get it moving. Change nothing until I say so.`
    : `${reads ? `Read ${reads} first. ` : ''}I want to think it through with you before anything is built: ask me what I have in mind, then explore, design and plan with me. Change nothing until I say so.`;
  const refs =
    issue === undefined ? '' : ` Put “Refs #${issue}” in it too, with no closing keyword such as Fixes or Closes.`;
  const after = `If I ask for a pull request, end its description with two lines, each alone on its line: “Work item ${workItem}”, and this session's link.${refs}`;
  return [first, ask, after].join('\n\n');
}

/**
 * The link for a work item, or none: only one still open, and never an attack, which is not work on the app. `held`
 * is its hold's kicker, in Martin's words.
 */
export function claudeCode(item: ItemState, held: string | undefined): ClaudeCode | undefined {
  if (item.closedAt !== undefined || item.kind === 'red-team') return undefined;
  if (item.sample) return { href: undefined };
  const repository = item.issue?.repository ?? REPOSITORIES.app;
  // The cloud environment is named as the repository is, which claude.ai takes in place of its id.
  const environment = repository.split('/').at(-1) ?? repository;
  const prompt = claudeCodePrompt({
    workItem: item.number,
    title: reportText(item.title),
    issue: item.issue?.number,
    pullRequest: item.pullRequest,
    held,
  });
  // Encoded by hand: a space as `%20`, which every reader of a query takes, where `URLSearchParams` writes `+`.
  const query = [
    `repositories=${encodeURIComponent(repository)}`,
    `environment=${encodeURIComponent(environment)}`,
    `prompt=${encodeURIComponent(prompt)}`,
  ].join('&');
  return { href: `${START}?${query}` };
}

/** A pull request one of Martin's sessions opened for a work item, as the sheet shows it. */
export interface SessionPull {
  pullRequest: number;
  /** Where it stands, in the sheet's words. */
  stands: string;
  /** The way back into the session, for Martin: none in a visitor's events, which never carry it. */
  resume: string | undefined;
}

const STANDS: Record<PayloadOf<'session.changed'>['state'], string> = {
  open: 'open',
  merged: 'merged',
  closed: 'closed unmerged',
};

/**
 * The sessions' pull requests of a work item, as the line recorded them from GitHub. A closed work item takes no more
 * events, so one recorded open there says when that was: what became of it since is GitHub's to say. The way back is
 * drawn as a link only when it is a Claude Code session's address and nothing else, checked here again: a session
 * wrote the description it came from.
 */
export const sessionPulls = (item: Pick<ItemState, 'sessions' | 'closedAt'>): SessionPull[] =>
  item.sessions.map(({ pullRequest, state, session }) => ({
    pullRequest,
    stands: state === 'open' && item.closedAt !== undefined ? 'open when the work item closed' : STANDS[state],
    resume: session !== undefined && SESSION_LINK.test(session) ? session : undefined,
  }));

export interface ClaudeWay {
  /** The fact's name on the sheet. */
  name: 'Resume session' | 'New session';
  /** Where it leads, for Martin: none for a visitor, or on a sample. */
  href: string | undefined;
  /** Where it leads nowhere, why, as its tooltip. */
  title: string | undefined;
}

const NO_SAMPLE = 'A sample is not work on the app, so there is no session on it.';

/**
 * The way into Claude Code a sheet offers, or none. The latest session's pull request decides: Martin resumes it when
 * the line recorded its address, and a visitor, whose events never carry one, is told what it does when signed in.
 */
export function claudeWay(
  claude: ClaudeCode | undefined,
  sessions: readonly SessionPull[],
  viewer: 'martin' | 'visitor',
  sample: boolean,
): ClaudeWay | undefined {
  const latest = sessions.at(-1);
  if (latest && (viewer === 'visitor' || latest.resume)) {
    const href = viewer === 'martin' && !sample ? latest.resume : undefined;
    return {
      name: 'Resume session',
      href,
      title: href
        ? undefined
        : viewer === 'martin'
          ? NO_SAMPLE
          : sample
            ? 'Resume a Claude Code session on a real work item when signed in.'
            : 'Resume this Claude Code session when signed in.',
    };
  }
  if (!claude) return undefined;
  const href = viewer === 'martin' ? claude.href : undefined;
  return {
    name: 'New session',
    href,
    title: href
      ? undefined
      : viewer === 'martin'
        ? NO_SAMPLE
        : `Start a Claude Code session on ${sample ? 'a real' : 'this'} work item when signed in.`,
  };
}

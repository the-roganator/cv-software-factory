/**
 * Martin's way out of the console into Claude Code: a link that starts a cloud session on a work item, in a new tab,
 * for the work the line's narrow steps are not made for (thinking a change through before it is built, or getting a
 * held work item moving). claude.ai fills in the app's repository, its cloud environment and the prompt, and he
 * presses Enter there. The console holds no credential for it and learns nothing back from it: what the session
 * makes is a pull request of Martin's own, which the gates judge as any of his.
 *
 * The prompt is the console's own sentences and numbers, never a title, a report or anything else a signal carried:
 * that text is untrusted, and the session reads the issue itself, where GitHub has it as the line wrote it. It asks
 * for a reference to the issue that does not close it (the line closes its own issues), and for the session's link.
 */
import type { ItemState } from './items.ts';

/** Where Claude Code's cloud sessions start, with the repository, the environment and the prompt filled in. */
const START = 'https://claude.ai/code';

export interface ClaudeCode {
  /** The session's address. None for a sample: its issue never existed, so there is nothing for a session to read. */
  href: string | undefined;
}

/** What the session is told: one work item, by its numbers, and what holds it in the console's words, if it is held. */
export interface About {
  workItem: string;
  issue: number;
  pullRequest: number | undefined;
  held: string | undefined;
}

export function claudeCodePrompt({ workItem, issue, pullRequest, held }: About): string {
  const pull = pullRequest === undefined ? '' : ` Its pull request is #${pullRequest}.`;
  const first = `This is work item ${workItem} of the software factory that looks after this repository. Its issue here is #${issue}.${pull}`;
  const ask = held
    ? `The factory's line is holding it (“${held}”). Read the issue${pullRequest === undefined ? '' : ' and the pull request'}, tell me what you find, and help me get it moving. Change nothing until I say so.`
    : 'Read the issue first. I want to think it through with you before anything is built: ask me what I have in mind, then explore, design and plan with me. Change nothing until I say so.';
  const after = `If I ask for a pull request, put “Refs #${issue}” in its description, with no closing keyword such as Fixes or Closes, and this session's link on a line of its own at the end.`;
  return [first, ask, after].join('\n\n');
}

/**
 * The link for a work item, or none: only one still open that has its issue, which is what a session reads, and never
 * an attack, which is not work on the app. `held` is its hold's kicker, in Martin's words.
 */
export function claudeCode(item: ItemState, held: string | undefined): ClaudeCode | undefined {
  if (item.closedAt !== undefined || !item.issue || item.kind === 'red-team') return undefined;
  if (item.sample) return { href: undefined };
  const { repository, number: issue } = item.issue;
  // The cloud environment is named as the repository is, which claude.ai takes in place of its id.
  const environment = repository.split('/').at(-1) ?? repository;
  const prompt = claudeCodePrompt({ workItem: item.number, issue, pullRequest: item.pullRequest, held });
  // Encoded by hand: a space as `%20`, which every reader of a query takes, where `URLSearchParams` writes `+`.
  const query = [
    `repositories=${encodeURIComponent(repository)}`,
    `environment=${encodeURIComponent(environment)}`,
    `prompt=${encodeURIComponent(prompt)}`,
  ].join('&');
  return { href: `${START}?${query}` };
}

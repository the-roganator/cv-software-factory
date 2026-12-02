/**
 * The pull requests Martin's Claude Code cloud sessions open in a repository, read and never acted on. He starts a
 * session on a work item from its sheet in the console (`claude-code.ts` there), and what the session makes is a pull
 * request of his own: opened by his user, from a `claude/` branch of the repository, into `main`. The factory holds no
 * credential for Claude, so this read is how it learns of one: the line asks for it, and records each on the work item
 * its description names (`line/sessions.ts`), for the sheet to link.
 *
 * - **Whose.** Only one Martin opened, by his numeric id, from a `claude/` branch of the repository itself, into its
 *   default branch. Anyone else's, a fork's, or one from another branch is not read at all.
 * - **What of it.** The description is a session's words, and so untrusted, whoever opened the pull request. Two
 *   things are taken from it, each by a pattern that admits nothing else, and the rest never leaves this module: the
 *   work item it names (the first line that is exactly `Work item <number>`, as the console's prompt asks for it),
 *   and the session's address (the last line that is exactly one, wherever it sits: a session ends its description
 *   with a line of its own after whatever it was asked for). No title, no branch's name, no other word. The issue a
 *   description refers to (`Refs #57`) is for GitHub's own cross-reference, and is not read.
 * - **Nothing done.** Guardrail 10 holds every action to the App's own issues and pull requests (`issues.ts`). This
 *   asks for none: no comment, label, review, check or merge is ever made on a pull request of Martin's.
 */
import { SESSION_LINK } from '@software-factory/events';
import { z } from 'zod';
import { type GitHub, GitHubError } from './client.ts';
import { MARTIN } from './issues.ts';

/** The branches Claude Code's cloud sessions push: `claude/` and a few random words. */
export const SESSION_BRANCH = 'claude/';

/** The most pages of a repository's open pull requests read, a hundred each. */
const PAGES = 10;

/** A session's open pull request, as far as the factory reads it. */
export interface SessionPull {
  number: number;
  /** The work item its description names, as written: the line holds it to an open work item the store has. */
  workItem?: string;
  /** The session's address, when the description has it on a line of its own. */
  session?: string;
}

const WORK_ITEM = /^Work item ([1-9]\d{0,8})$/;

/** What a description says of its work item and its session: only this is taken from it. */
export function sessionOf(body: string | null | undefined): Omit<SessionPull, 'number'> {
  // As GitHub keeps a body, whatever ends its lines; a line is read whole, but for the space that trails it.
  const lines = (body ?? '').split(/\r?\n/).map((line) => line.trimEnd());
  const workItem = lines.map((line) => WORK_ITEM.exec(line)?.[1]).find((named) => named !== undefined);
  const session = lines.findLast((line) => SESSION_LINK.test(line));
  return {
    ...(workItem === undefined ? {} : { workItem }),
    ...(session === undefined ? {} : { session }),
  };
}

const PULLS = z.array(
  z.object({
    number: z.number().int().positive(),
    body: z.string().nullable().optional(),
    // GitHub gives a deleted account as null.
    user: z.object({ id: z.number().int() }).nullable(),
    head: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
    base: z.object({ ref: z.string(), repo: z.object({ default_branch: z.string() }) }),
  }),
);

/** Whether a listed pull request is one of Martin's sessions': his, from a `claude/` branch here, into the default branch. */
const sessions = (repo: string, pull: z.infer<typeof PULLS>[number]): boolean =>
  pull.user?.id === MARTIN &&
  pull.head.repo?.full_name === repo &&
  pull.head.ref.startsWith(SESSION_BRANCH) &&
  pull.base.ref === pull.base.repo.default_branch;

/** The open pull requests Martin's sessions opened in a repository, oldest first. */
export async function sessionPulls(github: GitHub, repo: string): Promise<SessionPull[]> {
  const out: SessionPull[] = [];
  // One page past the most read, to tell exactly that many from more.
  for (let page = 1; page <= PAGES + 1; page++) {
    const { body } = await github.poll(repo, `/repos/${repo}/pulls?state=open&per_page=100&page=${page}`, PULLS);
    if (page > PAGES && body.length) break;
    for (const pull of body) {
      if (sessions(repo, pull)) out.push({ number: pull.number, ...sessionOf(pull.body) });
    }
    if (body.length < 100) return out.sort((a, b) => a.number - b.number);
  }
  throw new GitHubError(
    'malformed',
    `${repo} has more than ${PAGES * 100} open pull requests: its sessions' are not all read.`,
  );
}

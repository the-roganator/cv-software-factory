/**
 * What the factory says on a pull request whose head it leaves for Martin, out of its tries or taken out of the merge
 * queue: how many tries a head has, the words, and the mark each comment carries, by which it is said once
 * (docs/COMPONENTS/APPROVAL-ROUTING.md#the-workers-part).
 */
import { z } from 'zod';
import type { GitHub } from './client.ts';
import { APP_USER } from './issues.ts';
import { failedChecks } from './merging.ts';

/**
 * How often one head goes into the merge queue before the worker stops adding it: each time but the last, the queue
 * having taken it out itself, for a failed check or another reason of its own (`queueOwn`). Three, so one flake, or two, costs a pin minutes and not a day, and a move
 * that breaks main costs three runs of main's checks and no more.
 */
export const QUEUE_TRIES = 3;

/**
 * What the worker, or the line for its own pull request, says on a pull request whose head the queue took out
 * `QUEUE_TRIES` times, with the checks that failed the last time: for failed checks each time, unless `reason` gives
 * the last removal's, when it was another of the queue's own.
 */
export function spentComment(head: string, failed: readonly string[], reason?: string | null): string {
  const last = failed.length
    ? ` The last time, ${[...new Set(failed)].map((name) => `\`${name}\``).join(', ')} failed.`
    : '';
  const why =
    reason === undefined || failedChecks(reason)
      ? "each time because a required check failed on the queue's commit."
      : `each time by the queue itself and nobody's hand (GitHub's reason the last time: \`${word(reason).toLowerCase()}\`).`;
  return (
    `The merge queue has taken this pull request out ${QUEUE_TRIES} times at ${head.slice(0, 7)}, ` +
    `${why}${last} The factory adds this head no more: it is Martin's ` +
    'to add to the queue again or close. A new head starts again.\n\n' +
    `<!-- factory: out of tries ${head} -->`
  );
}

/** The mark of the comment that says a head is out of tries, by the head it names. */
const SPENT_MARK = /<!-- factory: out of tries ([0-9a-f]{40}) -->/;

/** A removal's reason or actor as a comment says it: GitHub's own word, and nothing that could end the comment. */
const word = (text: string | null) => (text ?? '').replace(/[^A-Za-z0-9_ [\]-]/g, '').slice(0, 60) || 'unknown';

/**
 * What the worker says on its own pull request whose head a person took out of the merge queue (or nobody GitHub
 * names, for no reason of the queue's): who took it out and GitHub's reason, and that the head stays out.
 */
export function removedComment(head: string, removed: { by: string | null; reason: string | null }): string {
  return (
    `This pull request left the merge queue at ${head.slice(0, 7)}, taken out by \`${word(removed.by)}\` ` +
    `(GitHub's reason: \`${word(removed.reason).toLowerCase()}\`). The factory adds a head again only when the queue ` +
    "itself took it out, so it adds this head no more: it is Martin's to add to the queue again or " +
    'close. A new head starts again.\n\n' +
    `<!-- factory: out of the queue ${head} -->`
  );
}

/** The mark of the comment that says a head left the queue for good, by the head it names. */
export const REMOVED_MARK = /<!-- factory: out of the queue ([0-9a-f]{40}) -->/;

/**
 * How many runs of its checks one commit of a watch's gets, its first and each time it is written again
 * (`commitAgain`), before the queue stops writing it again: a required check that failed or hung on the App's own move
 * (a hung job is cancelled by its own time limit, and fails) may be a flake, as in the queue (`QUEUE_TRIES`), and a
 * move left red waits for its watch's next write: a deploy's, a newer build; a pin move's, the day's moves at its files
 * changing, or, `main` having moved, the head turning a day old (`SPENT_REMAKE_MS`, pins.ts). Counted from the head's
 * own message (its `Checks-run:` line, `checksRunOf`), so a restart does not start the count again.
 */
export const RUN_TRIES = 3;

/**
 * What the worker says on a pull request whose required checks failed on the `RUN_TRIES`th run of them; for a pin
 * move's (`pin`), said once however many heads fail so, that the pin watch makes the move again once `main` has moved
 * and the head is a day old.
 */
export function spentRunsComment(head: string, failed: readonly string[], pin = false): string {
  const next = pin
    ? "The factory writes this commit again no more. While the checks fail, it makes the move again on `main`'s head once `main` has moved and the head is a day old, and says so here this once; meanwhile it is Martin's to run the checks again or close."
    : "The factory writes it again no more: it is Martin's to run the checks again or close.";
  return (
    `A required check failed, or never answered, on this pull request in ${RUN_TRIES} runs, the factory writing its commit again for ` +
    `each: ${failed.map((name) => `\`${name}\``).join(', ')} the last time, at ${head.slice(0, 7)}. ` +
    `${next}\n\n<!-- factory: checks out of tries ${head} -->`
  );
}

/** The mark of the comment that says a head's checks are out of tries, by the head it names. */
export const SPENT_RUNS_MARK = /<!-- factory: checks out of tries ([0-9a-f]{40}) -->/;

/** How many pages of a hundred comments are read of a pull request for the App's own. */
const COMMENT_PAGES = 10;

/**
 * Whether the App has already said on the pull request what a mark says of this head, by the mark its own comment
 * carries (the App's by its id, `APP_USER`): read from GitHub, so a worker that restarts says it no more than once,
 * whichever checks failed last when it reads; with no head (`null`), of any head. Every page, oldest first, up to `COMMENT_PAGES`; past them it is taken
 * as not said, since anyone may comment on a public repository: the App says it, perhaps again, and the head is left
 * for Martin, where a read that failed would have the queue try the head for ever.
 */
export async function spentSaid(github: GitHub, repo: string, number: number, head: string | null, mark = SPENT_MARK) {
  for (let page = 1; page <= COMMENT_PAGES; page++) {
    const comments = await github.read(
      repo,
      `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`,
      z.array(z.object({ body: z.string().nullable(), user: z.object({ id: z.number().int() }).nullable() })),
    );
    const said = (body: string | null) => mark.exec(body ?? '')?.[1];
    if (comments.some((made) => made.user?.id === APP_USER && (head ? said(made.body) === head : said(made.body))))
      return true;
    if (comments.length < 100) return false;
  }
  return false;
}

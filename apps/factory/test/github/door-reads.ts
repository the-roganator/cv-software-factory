import { GitHubError } from '../../src/github/client.ts';
import type { PullRequestState, Reads } from '../../src/github/reads.ts';

/**
 * The read the worker's door makes before an action that names a number, to refuse one on the pin watch's or the deploy
 * watch's pull request. Each number given is a pull request from that branch. Any other is an issue's, not found as a
 * pull request, so a test about something else is not held by it.
 */
export function doorReads(heads: Record<number, string> = {}): Reads {
  const pullRequest = async (_repo: string, number: number): Promise<PullRequestState> => {
    const ref = heads[number];
    if (ref === undefined) throw new GitHubError('not-found', `#${number} is not a pull request.`, 404);
    return { head: { ref } } as PullRequestState;
  };
  return { pullRequest } as unknown as Reads;
}

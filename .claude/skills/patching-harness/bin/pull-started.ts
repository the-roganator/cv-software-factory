/**
 * Whether GitHub Actions took a pull request that was just opened, and one more try where it did not. Actions starts
 * a pull request's workflows on the event of its opening, and has been seen to start none (21 December 2026, the app
 * copy's #778: no check suite of Actions at its head in twenty minutes, on a day its status page said nothing; #777,
 * opened the same way half an hour before, had four in four seconds). The required checks then never come, and the
 * review gate, which runs after them, never judges. Closing the pull request and opening it again sends the event
 * again, which started #778's workflows at once.
 */
import type { Api } from './app-commit.ts';
import { type Clock, until } from './until.ts';

interface Suites {
  check_suites: { app?: { slug?: string } | null }[];
}

export interface Opened {
  repo: string;
  number: number;
  head: string;
}

/**
 * Waits `minutes` for a check suite of Actions at the head; where none comes, closes the pull request and opens it
 * again, once, saying so, and waits `minutes` more. It throws when Actions still has not taken it.
 */
export async function started(
  api: Api,
  { repo, number, head }: Opened,
  say: (words: string) => void,
  clock?: Clock,
  minutes = 3,
): Promise<void> {
  const taken = async () => {
    const { check_suites } = await api<Suites>('GET', `/repos/${repo}/commits/${head}/check-suites?per_page=100`);
    return check_suites.some((suite) => suite.app?.slug === 'github-actions')
      ? { done: true }
      : { wait: `Actions has no check suite at ${head.slice(0, 7)}` };
  };
  const what = `#${number}'s workflows started`;
  // Only the wait's own end is a reason to try again: a read that fails is thrown as it is.
  const waited = await until(minutes, what, taken, clock).catch((error: Error) => {
    if (!error.message.startsWith(`${what} within `)) throw error;
    return false;
  });
  if (waited) return;
  say(`Actions started nothing for #${number} in ${minutes} minutes: closing it and opening it again, once`);
  await api('PATCH', `/repos/${repo}/pulls/${number}`, { state: 'closed' });
  await api('PATCH', `/repos/${repo}/pulls/${number}`, { state: 'open' });
  await until(minutes, `${what}, opened again`, taken, clock);
}

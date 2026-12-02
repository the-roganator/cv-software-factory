/**
 * The sheet's one way into Claude Code on a work item (`projection/claude-code.ts`): Claude's mark and the two words,
 * opening claude.ai in a new tab. It tells claude.ai nothing of where it came from.
 *
 * - **Resume session**, once a session has opened a pull request for the work item: back into the latest such
 *   session, by the address the line recorded. It takes New session's place, since what a session holds is what the
 *   next one would start from.
 * - **New session**, until then, on a work item still open: a session on it, with the repository, the environment
 *   and the prompt filled in.
 *
 * Only Martin has either: a visitor sees the same words with no link, and a tooltip saying what it does when signed
 * in, on a sample too. A sample's is the words and no link for him too, as its pull request's number is: it is
 * not work on the app, so there is no session.
 */
import type { ClaudeWay } from '../projection/claude-code.ts';
import { ToolMark } from './Logos.tsx';

export function ClaudeCodeLink({ way }: { way: ClaudeWay }) {
  const words = (
    <>
      <ToolMark name="claude" /> Claude Code
    </>
  );
  return way.href ? (
    <a className="claude-code" href={way.href} target="_blank" rel="noopener noreferrer">
      {words}
      <span className="sr">
        {way.name === 'New session'
          ? ' (starts a session on this work item, in a new tab)'
          : ' (opens the session in a new tab)'}
      </span>
    </a>
  ) : (
    <span className="claude-code" title={way.title}>
      {words}
    </span>
  );
}

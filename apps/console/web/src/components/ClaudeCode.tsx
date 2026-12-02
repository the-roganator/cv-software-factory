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
 * Only Martin has either: a visitor sees the same words with no link, and a line saying whose it is, as the console
 * shows every control of his, on a sample too, where it says what he does on a real one. A sample's is the words and no link for him too, as its pull request's number is: it is
 * not work on the app, so there is no session.
 */
import type { ClaudeWay } from '../projection/claude-code.ts';
import { ToolMark } from './Logos.tsx';

export function ClaudeCodeLink({ way }: { way: ClaudeWay }) {
  const words = (
    <>
      <ToolMark name="claude" /> Claude Code
      {way.opened !== undefined && <span className="opened"> opened #{way.opened}</span>}
    </>
  );
  if (way.href) {
    return (
      <a className="claude-code" href={way.href} target="_blank" rel="noopener noreferrer">
        {words}
        <span className="sr">
          {way.name === 'New session'
            ? ' (starts a session on this work item, in a new tab)'
            : ' (opens that session in a new tab)'}
        </span>
      </a>
    );
  }
  return (
    <>
      <span
        className="claude-code"
        title={way.whose ? undefined : 'A sample is not work on the app, so there is no session on it.'}
      >
        {words}
      </span>
      {way.whose && <small>{way.whose}</small>}
    </>
  );
}

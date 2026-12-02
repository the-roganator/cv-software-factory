/**
 * Martin's link to a Claude Code session on a work item (`projection/claude-code.ts`): Claude's mark and the two
 * words, on the sheet alone, opening claude.ai in a new tab with the repository, the environment and the prompt filled in. It tells
 * claude.ai nothing of where he came from. A sample's is the same two words and no link, as its pull request's number
 * is: it is not work on the app, so a session would have nothing to do.
 */
import type { ClaudeCode, SessionPull } from '../projection/claude-code.ts';
import { ToolMark } from './Logos.tsx';

export function ClaudeCodeLink({ claude }: { claude: ClaudeCode }) {
  const words = (
    <>
      <ToolMark name="claude" /> Claude Code
    </>
  );
  return claude.href ? (
    <a className="claude-code" href={claude.href} target="_blank" rel="noopener noreferrer">
      {words}
      <span className="sr"> (starts a session on this work item, in a new tab)</span>
    </a>
  ) : (
    <span className="claude-code" title="A sample is not work on the app, so there is no session to start on it.">
      {words}
    </span>
  );
}

/**
 * Martin's way back into the sessions that opened a pull request for the work item: Claude's mark and the pull
 * request each one opened, opening that session in a new tab. Only his events carry a session's address. A sample's
 * is named and links nowhere, as its pull request's number does: there is no such session.
 */
export function ResumeSessions({ sessions, sample }: { sessions: readonly SessionPull[]; sample: boolean }) {
  return (
    <>
      {sessions.map(({ pullRequest, resume }) => {
        if (!resume) return null;
        const words = (
          <>
            <ToolMark name="claude" /> Claude Code <span className="opened">opened #{pullRequest}</span>
          </>
        );
        return (
          <span key={pullRequest} className="session-pull">
            {sample ? (
              <span className="claude-code" title="A sample’s session never ran, so there is none to go back to.">
                {words}
              </span>
            ) : (
              <a className="claude-code" href={resume} target="_blank" rel="noopener noreferrer">
                {words}
                <span className="sr"> (opens that session in a new tab)</span>
              </a>
            )}
          </span>
        );
      })}
    </>
  );
}

/**
 * Martin's link to a Claude Code session on a work item (`projection/claude-code.ts`): Claude's mark and the two
 * words, on the sheet alone, opening claude.ai in a new tab with the repository, the environment and the prompt filled in. It tells
 * claude.ai nothing of where he came from. A sample's is the same two words and no link, as its pull request's number
 * is: it is not work on the app, so a session would have nothing to do.
 */
import type { ClaudeCode } from '../projection/claude-code.ts';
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

/**
 * The sheet's one way into Claude Code on a work item, in a new tab: back into its latest session, or a new one, as
 * `claudeWay` decides (docs/COMPONENTS/CONSOLE.md#signing-in, "Claude Code"). It tells claude.ai nothing of where it
 * came from. For a visitor, or on a sample, it is the words with no link, and a tooltip.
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

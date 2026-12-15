/**
 * A failure of a read or a write of GitHub's, with a kind the caller can act on (`client.ts`). It carries GitHub's own
 * message, which says what was refused and why; a token never appears in one, or in a log line.
 *
 * Apart from the client, which holds the App's tokens: a reader of what the scan left (vulnerabilities/read-moves.ts)
 * throws one with nothing of the client loaded.
 */
export type GitHubErrorKind =
  /** Not allowed: the App lacks the permission, a ruleset forbids it, or GitHub refused for its own reasons. */
  | 'refused'
  | 'not-found'
  /** The request is not valid for the state it found (a stale head, a branch that exists, a validation failure). */
  | 'conflict'
  | 'rate-limited'
  | 'server'
  | 'network'
  /** A write with no App key: the worker is running read-only. */
  | 'read-only'
  /** An answer that is not the shape the factory expects. */
  | 'malformed';

export class GitHubError extends Error {
  override name = 'GitHubError';
  readonly kind: GitHubErrorKind;
  readonly status: number | undefined;

  constructor(kind: GitHubErrorKind, message: string, status?: number) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

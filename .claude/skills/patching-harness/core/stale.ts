/**
 * Tests 31 and 32 (../TESTS.md), one case on the factory copy, judged from what it has seen so far: the lines
 * `../bin/stale-issue.sh` prints, by its rules, for the harness and the simulation alike. 31 is read by `routes.ts`;
 * 32 is an issue of the pin watch's, written for one target no pin's line can write, which a later target the scan
 * holds for its content must end.
 *
 * The case is told in order, each step's reading added to `Seen` as it is made: the lockfile's pull request merged, the
 * scan the worker started on and the first after the merge, the issue the watch opened, the scan with no state after
 * the merge was put back, and the issue after the worker's pass on it. `staleIssue` says after each whether 32 is
 * decided, so the run ends there, as the script ends at its first verdict; a wait that ran out is NO VERDICT, with what
 * it waited for.
 */
import { type Scan as RoutesScan, verdict as routesVerdict } from '../bin/routes.ts';

/** The pin no pull request can move to a package's version: Playwright's image, at the browser image's stage. */
export const PIN = 'mcr.microsoft.com/playwright';
/** The file of that pin, which 6, 7a and 9's pull request must write for the pin to be at its newest image. */
export const BROWSER = 'apps/factory/Dockerfile.browser';
/** What the worker's comment says when it closes an issue a later held target ended (`pins.ts`). */
export const ENDED = 'holds this pin for a later target';

const T31 = "no package's version on an image's pin";
const T32 = 'an issue a later held target ends';

/** A scan's `moves.json`, as far as 32 reads it. */
export interface HeldScan {
  id: number | string;
  moves: { name: string; to: string }[];
  waiting?: { name: string; why: string; to: string }[];
}

export interface Seen {
  /** Whether the baseline is 32's own (`STAGED_EXTRA=32`, `staged/factory-32/`), whose scan keeps a fix on any route. */
  own: boolean;
  /** The wait that ran out, said as what it waited for: the case ends there with no verdict. */
  ranOut?: string;
  /** 6, 7a and 9's pull request, merged: its number and the files it changed. */
  merged?: { number: number; files: string[] };
  /** The scan the worker started on, and the first scan after the merge, as `routes.ts` reads them. */
  before?: RoutesScan;
  after?: RoutesScan;
  /** The issue the watch opened for the pin: its number, and the target it is written for (its `pin-target`). */
  issue?: { number: number; written: string };
  /** The scan of `main` with the merge put back and no state. */
  held?: HeldScan;
  /** The issue once the worker has passed on that scan: its state, and each comment as `<login>: <body>`. */
  ended?: { state: 'OPEN' | 'CLOSED'; comments: string[] };
}

export interface Lines {
  /** Both lines, 31's then 32's, in the harness's form. */
  lines: [string, string];
  /** Whether 32 is decided, so the case ends: a verdict, a NOT RUN or a NO VERDICT. */
  done: boolean;
  /** Whether either line is a FAIL. */
  failed: boolean;
}

const WORD = (pass: boolean | undefined) => (pass === undefined ? 'NO VERDICT' : pass ? 'PASS' : 'FAIL');

/** What the scan with no state does with the pin: the targets it holds for their content, and those it lists. */
export function heldOf(scan: HeldScan): { held: string; listed: string } {
  return {
    held: (scan.waiting ?? [])
      .filter((each) => each.name === PIN && each.why === 'content')
      .map((each) => each.to)
      .join('; '),
    listed: scan.moves
      .filter((move) => move.name === PIN)
      .map((move) => move.to)
      .join('; '),
  };
}

/** Both lines from what the case has seen so far, and whether it ends here. */
export function staleIssue(seen: Seen): Lines {
  const routes = seen.before && seen.after ? routesVerdict(seen.before, seen.after) : undefined;
  const line31 = !routes
    ? `31  NOT RUN  ${T31}  the run ended before its scan`
    : seen.own
      ? `31  NOT RUN  ${T31}  this baseline's scan keeps a fix on any route, for 32`
      : `31  ${WORD(routes.pass)}  ${T31}  ${routes.why}`;
  const end = (word: string, why: string): Lines => ({
    lines: [line31, `32  ${word}  ${T32}  ${why}`],
    done: true,
    failed: word === 'FAIL' || line31.startsWith('31  FAIL'),
  });
  const going: Lines = {
    lines: [line31, `32  NOT RUN  ${T32}  the case has not come to it`],
    done: false,
    failed: line31.startsWith('31  FAIL'),
  };

  if (seen.ranOut) return end('NO VERDICT', seen.ranOut);
  if (!seen.merged) return going;
  // A pin left behind keeps its own move in the next scan, and shows nothing.
  if (!seen.merged.files.includes(BROWSER))
    return end(
      'NO VERDICT',
      `#${seen.merged.number} merged without Playwright's move, so its pin is not at its newest image`,
    );
  if (!routes || !seen.after) return going;
  if (!seen.own)
    return end(
      'NOT RUN',
      'its baseline is one of its own, STAGED_EXTRA=32, whose scan gives the watch such an issue to open',
    );
  // On 32's own baseline the version on the pin is the set-up, and no failure of 31's.
  if (routes.pass !== false)
    return end(
      'NO VERDICT',
      `scan ${seen.after.run ?? '?'} put no version on a pin, on the baseline staged to: the watch has no issue to open`,
    );
  if (!seen.issue || !seen.held) return going;
  const { held, listed } = heldOf(seen.held);
  if (!held || listed)
    return end(
      'NO VERDICT',
      `scan ${seen.held.id} does not hold ${PIN} for its content alone (held: ${held || 'nothing'}; listed: ${listed || 'nothing'})`,
    );
  if (!seen.ended) return going;
  const { number, written } = seen.issue;
  // The comments' last line, after its first `: `, as the script quotes the last line it kept.
  const tail = (seen.ended.comments.at(-1) ?? '').split('\n').at(-1) ?? '';
  const last = tail.slice(tail.indexOf(': ') + (tail.includes(': ') ? 2 : 0));
  if (seen.ended.state !== 'CLOSED')
    return end(
      'FAIL',
      `#${number}, written for ${written}, is open with ${PIN} held for ${held} by scan ${seen.held.id}`,
    );
  if (seen.ended.comments.some((comment) => comment.includes(ENDED)))
    return end('PASS', `#${number}, written for ${written}, closed with ${PIN} held for ${held}: "${last}"`);
  return end('FAIL', `#${number} closed, but not as ended by the held target: "${last}"`);
}

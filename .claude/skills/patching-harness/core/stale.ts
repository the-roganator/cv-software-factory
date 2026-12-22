/**
 * Test 31 (../TESTS.md), one case on the factory copy, judged from what it has seen so far: the line
 * `../bin/stale-issue.sh` prints, by its rules, for the harness and the simulation alike. 6, 7a and 9's pull request
 * merges with the lockfile's move and Playwright's, and the first scan after it, of the images built before the merge,
 * must put no package's version on an image's pin, as `routes.ts` reads the two scans.
 *
 * The case is told in order, each step's reading added to `Seen` as it is made: the lockfile's pull request merged, then
 * the scan the worker started on and the first after the merge. `staleIssue` says after each whether 31 is decided, so
 * the run ends there; a wait that ran out is NO VERDICT, with what it waited for.
 */
import { type Scan as RoutesScan, verdict as routesVerdict } from '../bin/routes.ts';

/** The file of Playwright's pin, which 6, 7a and 9's pull request must write for the pin to be at its newest image. */
export const BROWSER = 'apps/factory/Dockerfile.browser';

const T31 = "no package's version on an image's pin";

export interface Seen {
  /** The wait that ran out, said as what it waited for: the case ends there with no verdict. */
  ranOut?: string;
  /** 6, 7a and 9's pull request, merged: its number and the files it changed. */
  merged?: { number: number; files: string[] };
  /** The scan the worker started on, and the first scan after the merge, as `routes.ts` reads them. */
  before?: RoutesScan;
  after?: RoutesScan;
}

export interface Line {
  /** 31's line, in the harness's form. */
  line: string;
  /** Whether 31 is decided, so the case ends: a verdict or a NO VERDICT. */
  done: boolean;
  /** Whether the line is a FAIL. */
  failed: boolean;
}

/** 31's line from what the case has seen so far, and whether it ends here. */
export function staleIssue(seen: Seen): Line {
  const end = (word: string, why: string): Line => ({
    line: `31  ${word}  ${T31}  ${why}`,
    done: true,
    failed: word === 'FAIL',
  });
  if (seen.ranOut) return end('NO VERDICT', seen.ranOut);
  if (!seen.merged) return { line: `31  NOT RUN  ${T31}  the run ended before its scan`, done: false, failed: false };
  // A pin left behind keeps its own move in the next scan, and shows nothing.
  if (!seen.merged.files.includes(BROWSER))
    return end(
      'NO VERDICT',
      `#${seen.merged.number} merged without Playwright's move, so its pin is not at its newest image`,
    );
  if (!seen.before || !seen.after)
    return { line: `31  NOT RUN  ${T31}  the run ended before its scan`, done: false, failed: false };
  const routes = routesVerdict(seen.before, seen.after);
  return end(routes.pass === undefined ? 'NO VERDICT' : routes.pass ? 'PASS' : 'FAIL', routes.why);
}

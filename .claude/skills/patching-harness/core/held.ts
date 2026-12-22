/**
 * Test 32 (../TESTS.md), proven by the simulation alone (`../sim/scenarios/held-issue.ts`), judged from what the case
 * has seen so far: an issue the App opened for a move it leaves unmade, whose why is its target's own, which a later
 * scan that holds the pin for a later target's content must end, the App closing it and saying so.
 *
 * The issue is one of the target's own kind (`endedBy`, apps/factory/src/github/pins.ts): Postgres's move, test 1's,
 * merged and put back on `main` by Martin, which the watch leaves unmade until its target changes. A workflow's pin, a
 * bench run and the rest are a person's whatever the target, and stay.
 *
 * The case is told in order, each step's reading added to `Seen`: the issue, the scan after the world changed, and the
 * issue after the worker's pass on that scan. A wait that ran out is NO VERDICT, with what it waited for.
 */

/** The pin: Postgres's image, under `deploy/base/postgres/`. */
export const PIN = 'postgres';
/** What the worker's comment says when it closes an issue a later held target ended (`pins.ts`). */
export const ENDED = 'holds this pin for a later target';

const T32 = 'an issue a later held target ends';

/** A scan's `moves.json`, as far as 32 reads it. */
export interface HeldScan {
  id: number | string;
  moves: { name: string; to: string }[];
  waiting?: { name: string; why: string; to?: string }[];
}

export interface Seen {
  /** The wait that ran out, said as what it waited for: the case ends there with no verdict. */
  ranOut?: string;
  /** The issue the watch opened for the pin: its number, and the target it is written for (its `pin-target`). */
  issue?: { number: number; written: string };
  /** The scan after the world changed: a later release, and an advisory that makes the target no better. */
  held?: HeldScan;
  /** The issue once the worker has passed on that scan: its state, and each comment as `<login>: <body>`. */
  ended?: { state: 'OPEN' | 'CLOSED'; comments: string[] };
}

export interface Line {
  /** 32's line, in the harness's form. */
  line: string;
  /** Whether 32 is decided, so the case ends. */
  done: boolean;
  failed: boolean;
}

/** What a scan does with the pin: the targets it holds for their content, and those it lists. */
export function heldOf(scan: HeldScan): { held: string; listed: string } {
  return {
    held: (scan.waiting ?? [])
      .filter((each) => each.name === PIN && each.why === 'content')
      .map((each) => each.to ?? '')
      .join('; '),
    listed: scan.moves
      .filter((move) => move.name === PIN)
      .map((move) => move.to)
      .join('; '),
  };
}

/** 32's line from what the case has seen so far, and whether it ends here. */
export function heldIssue(seen: Seen): Line {
  const end = (word: string, why: string): Line => ({
    line: `32  ${word}  ${T32}  ${why}`,
    done: true,
    failed: word === 'FAIL',
  });
  const going: Line = { line: `32  NOT RUN  ${T32}  the case has not come to it`, done: false, failed: false };
  if (seen.ranOut) return end('NO VERDICT', seen.ranOut);
  if (!seen.issue || !seen.held) return going;
  const { number, written } = seen.issue;
  const { held, listed } = heldOf(seen.held);
  // The set-up: the scan holds the pin for a later target than the issue's, and lists no move of it.
  if (!held || listed || held.split('; ').some((to) => encodeURIComponent(to) === written))
    return end(
      'NO VERDICT',
      `scan ${seen.held.id} does not hold ${PIN} for a later target alone (held: ${held || 'nothing'}; listed: ${listed || 'nothing'}; #${number} written for ${decodeURIComponent(written)})`,
    );
  if (!seen.ended) return going;
  // The comments' last line, after its first `: `, as the script quoted the last line it kept.
  const tail = (seen.ended.comments.at(-1) ?? '').split('\n').at(-1) ?? '';
  const last = tail.slice(tail.indexOf(': ') + (tail.includes(': ') ? 2 : 0));
  const was = `#${number}, written for ${decodeURIComponent(written)}`;
  if (seen.ended.state !== 'CLOSED')
    return end('FAIL', `${was}, is open with ${PIN} held for ${held} by scan ${seen.held.id}`);
  if (seen.ended.comments.some((comment) => comment.includes(ENDED)))
    return end('PASS', `${was}, closed with ${PIN} held for ${held}: "${last}"`);
  return end('FAIL', `#${number} closed, but not as ended by the held target: "${last}"`);
}

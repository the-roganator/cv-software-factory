import { describe, expect, it } from 'vitest';
import { heldIssue, PIN, type Seen } from './held.ts';

const T1 = 'image 18.7-alpine3.24@sha256:a';
const T2 = 'image 18.8-alpine3.24@sha256:b';
const issue = { number: 9, written: encodeURIComponent(T1) };
const held = { id: 13, moves: [], waiting: [{ name: PIN, why: 'content', to: T2 }] };
const said = 'the-roganator-scratch-factory[bot]: The scan of today holds this pin for a later target, and so on.';

const line = (seen: Seen) => heldIssue(seen).line;

describe('test 32, an issue a later held target ends', () => {
  it('goes on until the issue and the scan after the change are read, and ends at a wait that ran out', () => {
    expect(heldIssue({})).toMatchObject({ done: false, failed: false });
    expect(heldIssue({ issue })).toMatchObject({ done: false });
    expect(line({ ranOut: 'the worker opened no issue for postgres in 15 minutes' })).toBe(
      '32  NO VERDICT  an issue a later held target ends  the worker opened no issue for postgres in 15 minutes',
    );
  });

  it('needs the scan to hold the pin for a later target than the issue’s, and to list no move of it', () => {
    expect(heldIssue({ issue, held }).done).toBe(false);
    expect(line({ issue, held: { ...held, moves: [{ name: PIN, to: T1 }] } })).toBe(
      `32  NO VERDICT  an issue a later held target ends  scan 13 does not hold postgres for a later target alone (held: ${T2}; listed: ${T1}; #9 written for ${T1})`,
    );
    expect(line({ issue, held: { id: 13, moves: [] } })).toMatch(/held: nothing; listed: nothing/);
    expect(line({ issue, held: { ...held, waiting: [{ name: PIN, why: 'content', to: T1 }] } })).toMatch(
      /^32 {2}NO VERDICT .*\(held: image 18\.7/,
    );
  });

  it('passes an issue the worker closed as ended by the held target, and fails one open or closed in other words', () => {
    const at = { issue, held };
    expect(heldIssue({ ...at, ended: { state: 'CLOSED', comments: [said] } })).toEqual({
      line: `32  PASS  an issue a later held target ends  #9, written for ${T1}, closed with postgres held for ${T2}: "The scan of today holds this pin for a later target, and so on."`,
      done: true,
      failed: false,
    });
    expect(heldIssue({ ...at, ended: { state: 'OPEN', comments: [] } })).toEqual({
      line: `32  FAIL  an issue a later held target ends  #9, written for ${T1}, is open with postgres held for ${T2} by scan 13`,
      done: true,
      failed: true,
    });
    expect(line({ ...at, ended: { state: 'CLOSED', comments: ['mrogan: Closed by hand.'] } })).toBe(
      '32  FAIL  an issue a later held target ends  #9 closed, but not as ended by the held target: "Closed by hand."',
    );
  });
});

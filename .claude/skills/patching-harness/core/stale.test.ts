import { describe, expect, it } from 'vitest';
import type { Scan } from '../bin/routes.ts';
import { BROWSER, PIN, type Seen, staleIssue } from './stale.ts';

const ours = [{ kind: 'ours', item: 'ghcr.io/o/r/factory-browser:abc' }];
const before: Scan = { run: '11', moves: [], scanned: ours };
const versioned = {
  name: PIN,
  from: 'v1.66.0-noble',
  to: 'versions 5.7.2 and 7.5.2',
  pins: [{ file: BROWSER, line: 1 }],
};
const next = (stray: boolean): Scan => ({ run: '12', moves: stray ? [versioned] : [], scanned: ours });
const merged = { number: 7, files: ['pnpm-lock.yaml', BROWSER] };
const issue = { number: 9, written: 'versions%205.7.2' };
const held = { id: 13, moves: [], waiting: [{ name: PIN, why: 'content', to: 'image v1.67.0-noble@sha256:a' }] };
const said = 'the-roganator-scratch-factory[bot]: The scan of today holds this pin for a later target, and so on.';

const lines = (seen: Seen) => staleIssue(seen).lines;

describe('tests 31 and 32, as stale-issue.sh judges them', () => {
  it('goes on until the lockfile pull request merged, and ends at a wait that ran out', () => {
    expect(staleIssue({ own: false })).toMatchObject({ done: false, failed: false });
    expect(lines({ own: false, ranOut: 'no scan of main finished in 25 minutes of the reset' })).toEqual([
      "31  NOT RUN  no package's version on an image's pin  the run ended before its scan",
      '32  NO VERDICT  an issue a later held target ends  no scan of main finished in 25 minutes of the reset',
    ]);
  });

  it("gives no verdict where the merge left Playwright's pin behind", () => {
    expect(staleIssue({ own: true, merged: { number: 7, files: ['pnpm-lock.yaml'] } })).toMatchObject({
      done: true,
      lines: [
        expect.any(String),
        "32  NO VERDICT  an issue a later held target ends  #7 merged without Playwright's move, so its pin is not at its newest image",
      ],
    });
  });

  it('reads 31 by routes.ts on the shared baseline, and ends with 32 not run', () => {
    const pass = staleIssue({ own: false, merged, before, after: next(false) });
    expect(pass).toMatchObject({ done: true, failed: false });
    expect(pass.lines[0]).toMatch(/^31 {2}PASS {2}no package's version on an image's pin {2}scan 12 after scan 11/);
    expect(pass.lines[1]).toBe(
      '32  NOT RUN  an issue a later held target ends  its baseline is one of its own, STAGED_EXTRA=32, whose scan gives the watch such an issue to open',
    );
    const fail = staleIssue({ own: false, merged, before, after: next(true) });
    expect(fail).toMatchObject({ done: true, failed: true });
    expect(fail.lines[0]).toMatch(/^31 {2}FAIL .* lists mcr\.microsoft\.com\/playwright from v1\.66\.0-noble/);
  });

  it("on 32's baseline, takes the version on the pin as the set-up, and needs it", () => {
    const set = staleIssue({ own: true, merged, before, after: next(true) });
    expect(set).toMatchObject({ done: false, failed: false });
    expect(set.lines[0]).toBe(
      "31  NOT RUN  no package's version on an image's pin  this baseline's scan keeps a fix on any route, for 32",
    );
    expect(lines({ own: true, merged, before, after: next(false) })[1]).toBe(
      '32  NO VERDICT  an issue a later held target ends  scan 12 put no version on a pin, on the baseline staged to: the watch has no issue to open',
    );
  });

  it('needs the scan with no state to hold the pin for its content, and to list no move of it', () => {
    const at = { own: true, merged, before, after: next(true), issue };
    expect(staleIssue(at).done).toBe(false);
    expect(
      lines({ ...at, held: { id: 13, moves: [{ name: PIN, to: 'image v1.67.0' }], waiting: held.waiting } })[1],
    ).toBe(
      '32  NO VERDICT  an issue a later held target ends  scan 13 does not hold mcr.microsoft.com/playwright for its content alone (held: image v1.67.0-noble@sha256:a; listed: image v1.67.0)',
    );
    expect(lines({ ...at, held: { id: 13, moves: [] } })[1]).toMatch(/held: nothing; listed: nothing/);
    expect(staleIssue({ ...at, held }).done).toBe(false);
  });

  it('passes an issue the worker closed as ended by the held target, and fails one open or closed in other words', () => {
    const at = { own: true, merged, before, after: next(true), issue, held };
    expect(staleIssue({ ...at, ended: { state: 'CLOSED', comments: [said] } })).toMatchObject({
      done: true,
      failed: false,
      lines: [
        expect.stringMatching(/^31 {2}NOT RUN /),
        '32  PASS  an issue a later held target ends  #9, written for versions%205.7.2, closed with mcr.microsoft.com/playwright held for image v1.67.0-noble@sha256:a: "The scan of today holds this pin for a later target, and so on."',
      ],
    });
    expect(lines({ ...at, ended: { state: 'OPEN', comments: [] } })[1]).toBe(
      '32  FAIL  an issue a later held target ends  #9, written for versions%205.7.2, is open with mcr.microsoft.com/playwright held for image v1.67.0-noble@sha256:a by scan 13',
    );
    const other = staleIssue({ ...at, ended: { state: 'CLOSED', comments: ['mrogan: Closed by hand.'] } });
    expect(other).toMatchObject({ failed: true });
    expect(other.lines[1]).toBe(
      '32  FAIL  an issue a later held target ends  #9 closed, but not as ended by the held target: "Closed by hand."',
    );
  });
});

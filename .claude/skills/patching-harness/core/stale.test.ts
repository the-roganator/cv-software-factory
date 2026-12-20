import { describe, expect, it } from 'vitest';
import type { Scan } from '../bin/routes.ts';
import { BROWSER, staleIssue } from './stale.ts';

const ours = [{ kind: 'ours', item: 'ghcr.io/o/r/factory-browser:abc' }];
const before: Scan = { run: '11', moves: [], scanned: ours };
const versioned = {
  name: 'mcr.microsoft.com/playwright',
  from: 'v1.66.0-noble',
  to: 'versions 5.7.2 and 7.5.2',
  pins: [{ file: BROWSER, line: 1 }],
};
const next = (stray: boolean): Scan => ({ run: '12', moves: stray ? [versioned] : [], scanned: ours });
const merged = { number: 7, files: ['pnpm-lock.yaml', BROWSER] };

describe('test 31, as stale-issue.sh judges it', () => {
  it('goes on until the lockfile pull request merged, and ends at a wait that ran out', () => {
    expect(staleIssue({})).toMatchObject({ done: false, failed: false });
    expect(staleIssue({ ranOut: 'no scan of main finished in 25 minutes of the reset' })).toEqual({
      line: "31  NO VERDICT  no package's version on an image's pin  no scan of main finished in 25 minutes of the reset",
      done: true,
      failed: false,
    });
  });

  it("gives no verdict where the merge left Playwright's pin behind", () => {
    expect(staleIssue({ merged: { number: 7, files: ['pnpm-lock.yaml'] } }).line).toBe(
      "31  NO VERDICT  no package's version on an image's pin  #7 merged without Playwright's move, so its pin is not at its newest image",
    );
  });

  it('waits for both scans, then reads 31 by routes.ts', () => {
    expect(staleIssue({ merged, before }).done).toBe(false);
    const pass = staleIssue({ merged, before, after: next(false) });
    expect(pass).toMatchObject({ done: true, failed: false });
    expect(pass.line).toMatch(/^31 {2}PASS {2}no package's version on an image's pin {2}scan 12 after scan 11/);
    const fail = staleIssue({ merged, before, after: next(true) });
    expect(fail).toMatchObject({ done: true, failed: true });
    expect(fail.line).toMatch(/^31 {2}FAIL .* lists mcr\.microsoft\.com\/playwright from v1\.66\.0-noble/);
  });
});

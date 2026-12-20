/**
 * Test 40's verdict, held to the line `unanswered.sh` printed for a real run on the copies (2026-12-17, its
 * `runs/20261217T0826Z-unanswered/`), and to each rule's own word where a run goes otherwise.
 */
import { describe, expect, it } from 'vitest';
import { APP_BOT } from './catalogue.ts';
import {
  k3dIssue,
  k3dMoves,
  type UnansweredRun,
  unansweredLine,
  unansweredVerdict,
  writesLockEntry,
} from './unanswered.ts';

/** The issue's words as the run kept them: its title, then its body. */
const text = (move: string) =>
  [
    `Move ${move} to image 5.9.0@sha256:7be4`,
    `<!-- factory: pin-issue ${move.replace(/\//g, '-')} -->`,
    'The scan’s pin step could not make it on the commit it read: a registry did not answer when the step asked it. Nothing is asked of you: the watch makes the move on a later day’s scan, once the registry answers, and closes this issue then.',
  ].join('\n');

const moves = ['ghcr.io/k3d-io/k3d-tools', 'ghcr.io/k3d-io/k3d-proxy'];
/** The run of 2026-12-17, as the script read it. */
const recorded: UnansweredRun = {
  first: 50010306461,
  silent: { id: 50011574702, listed: moves, silenced: true, pins: 'success' },
  opened: {
    issues: [
      { number: 1440, text: text('ghcr.io/k3d-io/k3d-proxy') },
      { number: 1439, text: text('ghcr.io/k3d-io/k3d-tools') },
    ],
    pulls: [],
  },
  answered: { id: 50013449946, listed: moves, silenced: false, pins: 'success' },
  closed: { open: [], pulls: [1438], closedBy: { 1439: APP_BOT, 1440: APP_BOT } },
};

describe("test 40's verdict", () => {
  it('reads the recorded run as the script did', () => {
    expect(unansweredLine(unansweredVerdict(recorded))).toBe(
      '40  PASS  a registry that did not answer the pin step  #1440, #1439 opened on scan 50011574702 saying a registry did not answer, with no pull request for k3d; closed by the App on scan 50013449946, with #1438 carrying k3d',
    );
  });

  it('fails what the code did wrong, at each stage', () => {
    const at = (change: Partial<UnansweredRun>) => unansweredVerdict({ ...recorded, ...change });
    expect(at({ opened: { issues: recorded.opened?.issues ?? [], pulls: [1441] } })).toEqual({
      mark: 'FAIL',
      why: 'the worker opened #1441 carrying k3d from scan 50011574702, whose step api.github.com did not answer',
    });
    expect(
      at({
        opened: {
          issues: [
            { number: 1440, text: 'Move x\nThe scan’s pin step could not make it.' },
            { number: 1439, text: '' },
          ],
          pulls: [],
        },
      }),
    ).toMatchObject({
      mark: 'FAIL',
      why: '#1440, for a move api.github.com did not answer for, does not say so: The scan’s pin step could not make it.',
    });
    expect(at({ closed: { open: [1439], pulls: [1438], closedBy: {} } }).why).toBe(
      "#1439 still open with scan 50013449946's step answered: an issue for a registry's silence must end by itself",
    );
    expect(at({ closed: { open: [], pulls: [], closedBy: {} } }).mark).toBe('FAIL');
    expect(at({ closed: { open: [], pulls: [1438], closedBy: { 1439: APP_BOT, 1440: 'mrogan' } } })).toEqual({
      mark: 'FAIL',
      why: '#1440 was closed by mrogan, not by the App',
    });
  });

  it('has no verdict where the set-up did not hold or a wait ran out', () => {
    const at = (change: Partial<UnansweredRun>) => unansweredVerdict({ ...recorded, ...change });
    expect(unansweredVerdict({}).mark).toBe('NO VERDICT');
    expect(at({ silent: { id: 7, listed: [], silenced: true, pins: 'success' } }).why).toBe(
      "scan 7 lists no move of k3d's: nothing for the step to be refused",
    );
    expect(at({ silent: { id: 7, listed: moves, silenced: false, pins: 'success' } }).why).toMatch(
      /^scan 7's pins job did not keep api\.github\.com away/,
    );
    expect(at({ silent: { id: 7, listed: moves, silenced: true, pins: 'failure' } }).why).toMatch(/sealed nothing/);
    expect(at({ opened: { issues: [recorded.opened?.issues[0] ?? (undefined as never)], pulls: [] } })).toEqual({
      mark: 'NO VERDICT',
      why: "the worker opened only #1440 for k3d's 2 moves in 15 minutes of its start on scan 50011574702",
    });
    expect(at({ answered: { id: 8, listed: moves, silenced: true, pins: 'success' } }).why).toBe(
      "scan 8's pins job still kept api.github.com away",
    );
    const { answered: _, ...unanswered } = recorded;
    expect(unansweredVerdict(unanswered).why).toBe(
      'the scan with api.github.com answering did not finish in 25 minutes',
    );
  });

  it("reads k3d's moves, its issues and a diff that writes its entry of mise.lock as the script greps them", () => {
    expect(k3dMoves([{ name: 'postgres' }, { name: moves[0] as string }])).toEqual([moves[0]]);
    expect(k3dIssue({ title: 'Move ghcr.io/k3d-io/k3d-tools to …', body: '<!-- factory: pin-issue x -->' })).toBe(true);
    expect(k3dIssue({ title: 'Move ghcr.io/k3d-io/k3d-tools to …', body: 'no mark' })).toBe(false);
    const diff = (version: string) =>
      `@@ -169,3 +169,3 @@\n [[tools.k3d]]\n-version = "5.8.3"\n${version}\n backend = "aqua:k3d-io/k3d"`;
    expect(writesLockEntry(diff('+version = "5.9.0"'), 'k3d')).toBe(true);
    expect(writesLockEntry(diff(''), 'k3d')).toBe(false);
    expect(writesLockEntry(diff('+version = "5.9.0"').replace('tools.k3d', 'tools.node'), 'k3d')).toBe(false);
  });
});

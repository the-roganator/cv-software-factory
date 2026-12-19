import { describe, expect, it } from 'vitest';
import type { Waits } from '../../../../../policy/vulnerabilities.ts';
import type { Target } from '../../../src/vulnerabilities/fixes.ts';
import type { Dated, Found, Release, Where } from '../../../src/vulnerabilities/kinds/release.ts';
import { waited } from '../../../src/vulnerabilities/kinds/wait.ts';
import { alertKey, type Finding, type Severity } from '../../../src/vulnerabilities/sarif.ts';

/**
 * A fix's wait (kinds/wait.ts), on releases written out: no registry, no state and no kind of pin, only what a
 * release says of itself and the table.
 */
const DAY = 86_400_000;
const NOW = Date.parse('2026-11-10T04:30:00Z');
const ago = (days: number) => NOW - days * DAY;
const WAITS: Waits = { critical: 1, high: 3, other: 7, major: 14, slackHours: 0 };

const finding = (advisory: string, severity: Severity): Finding => ({
  item: 'item',
  label: 'item',
  file: 'pnpm-lock.yaml',
  line: 1,
  type: 'pnpm',
  package: 'example',
  installed: '1.0.0',
  advisory,
  severity,
});
const version = (...versions: string[]): Target => ({ kind: 'version', versions });
const PIN: Where = { kind: 'lockfile', name: 'example', pin: { file: 'pnpm-lock.yaml', line: 1 }, from: '1.0.0' };

/** The wait of each result on one pin, each with what its kind found for it. */
function judge(results: [Severity, Found | undefined][], excepted: number[] = [], pin: Where = PIN) {
  const findings = results.map(([severity], index) => finding(`CVE-2099-${index}`, severity));
  return waited(
    results.map(([, found]) => found),
    findings,
    results.map(() => pin),
    new Set(excepted.map((index) => alertKey(findings[index] as Finding))),
    WAITS,
    NOW,
  );
}

describe('a fix’s wait', () => {
  it('waits the days of the finding its release fixes, from the release’s own day', () => {
    const release: Release = { target: version('1.0.1'), day: ago(2) };
    const critical = judge([['CRITICAL', { release }]]);
    expect(critical).toMatchObject({ days: [1], at: [ago(2) + DAY], began: [ago(2)], sighted: [false] });
    expect(judge([['HIGH', { release }]]).at).toEqual([ago(2) + 3 * DAY]);
    expect(judge([['LOW', { release }]]).at).toEqual([ago(2) + 7 * DAY]);
  });

  it('waits a major’s days across a major that clears no Critical', () => {
    const release: Release = { target: version('2.0.0'), day: ago(2) };
    expect(judge([['HIGH', { release }]]).days).toEqual([14]);
    expect(judge([['CRITICAL', { release }]]).days).toEqual([1]);
  });

  it('gives a release the worst of the findings it is the fix of, and no finding a nearer one fixes', () => {
    const near: Release = { target: version('1.0.1'), day: ago(10) };
    const far: Release = { target: version('1.0.2'), day: ago(2) };
    // The Critical's own fix is the nearer release: it gives the further one, which a Low needs, nothing.
    const judged = judge([
      ['CRITICAL', { release: near }],
      ['LOW', { release: far }],
    ]);
    expect(judged.days).toEqual([1, 7]);
    expect(judged.at).toEqual([ago(10) + DAY, ago(2) + 7 * DAY]);
  });

  it('has a finding ride the move of another that reaches its release sooner', () => {
    const near: Release = { target: version('1.0.1'), day: ago(1) };
    const far: Release = { target: version('1.0.2'), day: ago(2) };
    // The Low's own release would wait a week; the Critical's further one is installable now, and clears it too.
    const judged = judge([
      ['LOW', { release: near }],
      ['CRITICAL', { release: far }],
    ]);
    expect(judged.at).toEqual([ago(2) + DAY, ago(2) + DAY]);
    expect(judged.days).toEqual([1, 1]);
    expect(judged.began).toEqual([ago(2), ago(2)]);
  });

  it('leaves an excepted finding out of the count', () => {
    const release: Release = { target: version('1.0.1'), day: ago(2) };
    const judged = judge(
      [
        ['CRITICAL', { release }],
        ['LOW', { release }],
      ],
      [0],
    );
    // The Low's release is no Critical's fix once the Critical is excepted; the excepted one still counts its own.
    expect(judged.days).toEqual([1, 7]);
  });

  describe('chosen among a pin’s releases (a tool’s, k3s’s)', () => {
    const tool = (version: string, days: number): Dated => ({
      target: { kind: 'tool', tool: 'pnpm', version },
      day: ago(days),
    });
    const pin: Where = { kind: 'ours', name: 'pnpm', pin: { file: 'mise.lock', line: 2 }, from: '12.0.0' };

    it('takes the newest that has waited the ordinary days over a younger one that has waited its own', () => {
      const among = [tool('12.3.0', 2), tool('12.2.0', 9), tool('12.1.0', 30)];
      expect(judge([['CRITICAL', { among }]], [], pin)).toMatchObject({
        fixes: [among[1]?.target],
        at: [ago(9) + DAY],
        days: [1],
        began: [ago(9)],
      });
    });

    it('takes the oldest that has waited its own days where none has waited the ordinary ones', () => {
      const among = [tool('12.3.0', 0.5), tool('12.2.0', 2), tool('12.1.0', 4)];
      expect(judge([['CRITICAL', { among }]], [], pin)).toMatchObject({ fixes: [among[2]?.target], days: [1] });
      expect(judge([['HIGH', { among }]], [], pin)).toMatchObject({ fixes: [among[2]?.target], days: [3] });
    });

    it('keeps the release it takes as the days pass: the oldest is the first to wait the ordinary days', () => {
      // A Critical with a fix six and a half days old and one two days old: the older today, and the next day too,
      // when it has waited seven.
      const today = judge([['CRITICAL', { among: [tool('12.3.0', 2), tool('12.2.0', 6.5)] }]], [], pin);
      const tomorrow = judge([['CRITICAL', { among: [tool('12.3.0', 3), tool('12.2.0', 7.5)] }]], [], pin);
      expect(today.fixes).toEqual([{ kind: 'tool', tool: 'pnpm', version: '12.2.0' }]);
      expect(tomorrow.fixes).toEqual(today.fixes);
    });

    it('takes the one due first where none has waited', () => {
      const among = [tool('12.3.0', 1), tool('12.2.0', 2)];
      expect(judge([['LOW', { among }]], [], pin)).toMatchObject({ fixes: [among[1]?.target], at: [ago(2) + 7 * DAY] });
    });

    it('gives a release no shorter wait for a Critical on the pin it does not fix', () => {
      const young = tool('12.3.0', 0.5);
      const older = tool('12.2.0', 2);
      // The Medium's older fix waits a Medium's week; the Critical's release, which clears it too, comes due first.
      const judged = judge(
        [
          ['CRITICAL', { among: [young] }],
          ['MEDIUM', { among: [young, older] }],
        ],
        [],
        pin,
      );
      expect(judged.fixes).toEqual([young.target, young.target]);
      expect(judged.at).toEqual([ago(0.5) + DAY, ago(0.5) + DAY]);
      expect(judged.days).toEqual([1, 1]);
    });

    it('counts a release’s wait by the findings that take it', () => {
      const young = tool('12.3.0', 2);
      const aged = tool('12.1.0', 10);
      // The Medium takes the aged release, the Critical the young one that also fixes the Medium.
      const medium = judge(
        [
          ['MEDIUM', { among: [young, aged] }],
          ['CRITICAL', { among: [young] }],
        ],
        [],
        pin,
      );
      expect(medium.fixes).toEqual([aged.target, young.target]);
      expect(medium.days).toEqual([7, 1]);
      expect(medium.at).toEqual([ago(10) + 7 * DAY, ago(2) + DAY]);
      // The Critical takes the aged release; the High's young one, which the Critical needs no more, waits a High's.
      const high = judge(
        [
          ['CRITICAL', { among: [young, aged] }],
          ['HIGH', { among: [young] }],
        ],
        [],
        pin,
      );
      expect(high.fixes).toEqual([aged.target, young.target]);
      expect(high.days).toEqual([1, 3]);
      expect(high.at).toEqual([ago(10) + DAY, ago(2) + 3 * DAY]);
    });
  });

  it('gives a release counted from the scan’s first sight its days and no day, which the state counts', () => {
    const target: Target = { kind: 'image', tag: '18.7', digest: `sha256:${'a'.repeat(64)}` };
    const judged = judge([['HIGH', { release: { target, sighted: true } }]]);
    expect(judged).toMatchObject({ at: [undefined], days: [3], began: [undefined], sighted: [true] });
  });

  it('holds a release to the day what it brings has waited', () => {
    const target: Target = { kind: 'image', tag: '24.22.2', digest: `sha256:${'a'.repeat(64)}` };
    const judged = judge([['HIGH', { release: { target, sighted: true, brings: ago(1) } }]]);
    expect(judged).toMatchObject({ at: [ago(1) + 3 * DAY], began: [ago(1)] });
  });

  it('never has a release installable before the time it names', () => {
    const release: Release = { target: version('1.0.1'), day: ago(2), notBefore: NOW + DAY };
    expect(judge([['CRITICAL', { release }]]).at).toEqual([NOW + DAY]);
  });

  it('has a release nothing holds installable from its own day', () => {
    const release: Release = { target: version('1.0.1'), day: ago(0), unheld: true };
    expect(judge([['LOW', { release }]])).toMatchObject({ at: [ago(0)], days: [7], began: [ago(0)] });
  });

  it('gives a line no longer built its target and no day, and a refusal nothing', () => {
    const judged = judge([
      ['HIGH', { unbuilt: ago(200) }],
      ['HIGH', { refused: 'example 1.0.0' }],
      ['HIGH', undefined],
    ]);
    expect(judged.fixes).toEqual([{ kind: 'unbuilt', built: ago(200) }, undefined, undefined]);
    expect(judged.at).toEqual([undefined, undefined, undefined]);
    expect(judged.days).toEqual([undefined, undefined, undefined]);
  });
});

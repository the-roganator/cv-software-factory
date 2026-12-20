import { describe, expect, it } from 'vitest';
import type { Target } from '../../../src/vulnerabilities/fixes.ts';
import type { Dated, Found, Release, Where } from '../../../src/vulnerabilities/kinds/release.ts';
import { waited } from '../../../src/vulnerabilities/kinds/wait.ts';
import { alertKey, type Finding, type Severity } from '../../../src/vulnerabilities/sarif.ts';

/**
 * A fix's wait (kinds/wait.ts), on releases written out: no registry, no state and no kind of pin, only what a
 * release says of itself and the one wait.
 */
const DAY = 86_400_000;
const NOW = Date.parse('2026-11-10T04:30:00Z');
const ago = (days: number) => NOW - days * DAY;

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
    NOW,
  );
}

describe('a fix’s wait', () => {
  it('waits seven days from the release’s own day, whatever the finding’s rating and whatever its major', () => {
    const release: Release = { target: version('1.0.1'), day: ago(2) };
    expect(judge([['CRITICAL', { release }]])).toMatchObject({
      at: [ago(2) + 7 * DAY],
      began: [ago(2)],
      sighted: [false],
    });
    expect(judge([['HIGH', { release }]]).at).toEqual([ago(2) + 7 * DAY]);
    expect(judge([['LOW', { release }]]).at).toEqual([ago(2) + 7 * DAY]);
    const major: Release = { target: version('2.0.0'), day: ago(2) };
    expect(judge([['HIGH', { release: major }]]).at).toEqual([ago(2) + 7 * DAY]);
  });

  it('has a finding ride the move of another that reaches its release sooner', () => {
    const near: Release = { target: version('1.0.1'), day: ago(1) };
    const far: Release = { target: version('1.0.2'), day: ago(2) };
    // The Low's own release comes due a day later; the Critical's further one, which clears it too, comes due first.
    const judged = judge([
      ['LOW', { release: near }],
      ['CRITICAL', { release: far }],
    ]);
    expect(judged.at).toEqual([ago(2) + 7 * DAY, ago(2) + 7 * DAY]);
    expect(judged.began).toEqual([ago(2), ago(2)]);
    // An excepted finding's move is ridden by none: the Low waits its own release.
    expect(
      judge(
        [
          ['LOW', { release: near }],
          ['CRITICAL', { release: far }],
        ],
        [1],
      ).at,
    ).toEqual([ago(1) + 7 * DAY, ago(2) + 7 * DAY]);
  });

  describe('chosen among a pin’s releases (a tool’s, k3s’s)', () => {
    const tool = (version: string, days: number): Dated => ({
      target: { kind: 'tool', tool: 'pnpm', version },
      day: ago(days),
    });
    const pin: Where = { kind: 'ours', name: 'pnpm', pin: { file: 'mise.lock', line: 2 }, from: '12.0.0' };

    it('takes the newest that has waited', () => {
      const among = [tool('12.3.0', 2), tool('12.2.0', 9), tool('12.1.0', 30)];
      expect(judge([['CRITICAL', { among }]], [], pin)).toMatchObject({
        fixes: [among[1]?.target],
        at: [ago(9) + 7 * DAY],
        began: [ago(9)],
      });
    });

    it('keeps the release it takes as the days pass: the oldest is the first to wait', () => {
      // A Critical with a fix six and a half days old and one two days old: the older today, and the next day too,
      // when it has waited seven.
      const today = judge([['CRITICAL', { among: [tool('12.3.0', 2), tool('12.2.0', 6.5)] }]], [], pin);
      const tomorrow = judge([['CRITICAL', { among: [tool('12.3.0', 3), tool('12.2.0', 7.5)] }]], [], pin);
      expect(today.fixes).toEqual([{ kind: 'tool', tool: 'pnpm', version: '12.2.0' }]);
      expect(tomorrow.fixes).toEqual(today.fixes);
    });

    it('takes the one due first where none has waited, whatever the rating', () => {
      const among = [tool('12.3.0', 1), tool('12.2.0', 2)];
      for (const rating of ['CRITICAL', 'LOW'] as const)
        expect(judge([[rating, { among }]], [], pin)).toMatchObject({
          fixes: [among[1]?.target],
          at: [ago(2) + 7 * DAY],
        });
    });
  });

  it('gives a release counted from the scan’s first sight no day, which the state counts', () => {
    const target: Target = { kind: 'image', tag: '18.7', digest: `sha256:${'a'.repeat(64)}` };
    const judged = judge([['HIGH', { release: { target, sighted: true } }]]);
    expect(judged).toMatchObject({ at: [undefined], began: [undefined], sighted: [true] });
  });

  it('holds a release to the day what it brings has waited', () => {
    const target: Target = { kind: 'image', tag: '24.22.2', digest: `sha256:${'a'.repeat(64)}` };
    const judged = judge([['CRITICAL', { release: { target, sighted: true, brings: ago(1) } }]]);
    expect(judged).toMatchObject({ at: [ago(1) + 7 * DAY], began: [ago(1)] });
  });

  it('never has a release installable before the time it names', () => {
    const release: Release = { target: version('1.0.1'), day: ago(8), notBefore: NOW + DAY };
    expect(judge([['CRITICAL', { release }]]).at).toEqual([NOW + DAY]);
  });

  it('has a release nothing holds installable from its own day', () => {
    const release: Release = { target: version('1.0.1'), day: ago(0), unheld: true };
    expect(judge([['LOW', { release }]])).toMatchObject({ at: [ago(0)], began: [ago(0)] });
  });

  it('gives a line no longer built its target and no day, and a refusal nothing', () => {
    const judged = judge([
      ['HIGH', { unbuilt: ago(200) }],
      ['HIGH', { refused: 'example 1.0.0' }],
      ['HIGH', undefined],
    ]);
    expect(judged.fixes).toEqual([{ kind: 'unbuilt', built: ago(200) }, undefined, undefined]);
    expect(judged.at).toEqual([undefined, undefined, undefined]);
  });
});

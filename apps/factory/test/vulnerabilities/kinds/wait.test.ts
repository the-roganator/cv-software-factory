import { describe, expect, it } from 'vitest';
import type { Waits } from '../../../../../policy/vulnerabilities.ts';
import type { Target } from '../../../src/vulnerabilities/fixes.ts';
import type { Found, Release, Where } from '../../../src/vulnerabilities/kinds/release.ts';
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

  it('chooses among a pin’s releases by age: the newest that has waited, or the oldest where none has', () => {
    const among: Release[] = [
      { target: { kind: 'tool', tool: 'pnpm', version: '12.3.0' }, day: ago(1) },
      { target: { kind: 'tool', tool: 'pnpm', version: '12.2.0' }, day: ago(4) },
      { target: { kind: 'tool', tool: 'pnpm', version: '12.1.0' }, day: ago(9) },
    ];
    const pin: Where = { kind: 'ours', name: 'pnpm', pin: { file: 'mise.lock', line: 2 }, from: '12.0.0' };
    expect(judge([['HIGH', { among }]], [], pin)).toMatchObject({
      fixes: [among[1]?.target],
      at: [ago(4) + 3 * DAY],
      days: [3],
      began: [ago(4)],
    });
    const young = among.slice(0, 1);
    expect(judge([['LOW', { among: young }]], [], pin)).toMatchObject({
      fixes: [young[0]?.target],
      at: [ago(1) + 7 * DAY],
    });
  });

  it('keeps the day of a release counted from the scan’s first sight, which the state counts', () => {
    const target: Target = { kind: 'image', tag: '18.7', digest: `sha256:${'a'.repeat(64)}` };
    const judged = judge([['HIGH', { release: { target, day: ago(30), sighted: true } }]]);
    expect(judged).toMatchObject({ at: [ago(30)], days: [3], began: [undefined], sighted: [true] });
  });

  it('holds a release to the day what it brings has waited', () => {
    const target: Target = { kind: 'image', tag: '24.22.2', digest: `sha256:${'a'.repeat(64)}` };
    const judged = judge([['HIGH', { release: { target, day: ago(30), sighted: true, brings: ago(1) } }]]);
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

import { describe, expect, it } from 'vitest';
import type { Target } from '../../../src/vulnerabilities/fixes.ts';
import type { Found, Release } from '../../../src/vulnerabilities/kinds/release.ts';
import { asking, fixOf, type Newer, targetOf, type Updates, waited } from '../../../src/vulnerabilities/kinds/wait.ts';
import { imageTarget } from './reading.ts';

/**
 * The one wait and the one target (kinds/wait.ts), on releases written out: no registry, no state and no kind of pin,
 * only what a release says of itself.
 */
const DAY = 86_400_000;
const NOW = Date.parse('2026-11-10T04:30:00Z');
const ago = (days: number) => NOW - days * DAY;
const version = (...versions: string[]): Target => ({ kind: 'version', versions });
/** A release of a version, so many days old, on another line than the pin's where `major`. */
const release = (each: string, days: number, major = false): Newer => ({
  target: version(each),
  day: ago(days),
  major,
});
const names = (found: Newer | undefined) => (found?.target.kind === 'version' ? found.target.versions : undefined);
const judge = (found: (Found | undefined)[]) => waited(found);

describe('the one target', () => {
  it('is the newest release on the pin’s own line that has waited seven days', () => {
    expect(names(targetOf([release('1.4.0', 2), release('1.3.0', 7), release('1.2.0', 30)], NOW))).toEqual(['1.3.0']);
    expect(targetOf([release('1.4.0', 6.9)], NOW)).toBeUndefined();
  });

  it('is the next major’s only once the pin’s own line has nothing newer', () => {
    // The own line's release has not waited: the pin waits for it, and never takes the major meanwhile.
    expect(targetOf([release('2.0.0', 30, true), release('1.4.0', 2)], NOW)).toBeUndefined();
    expect(names(targetOf([release('2.1.0', 2, true), release('2.0.0', 30, true)], NOW))).toEqual(['2.0.0']);
  });
});

describe('a finding’s fix', () => {
  const clears =
    (...fixed: string[]) =>
    (each: Newer) =>
      fixed.some((one) => names(each)?.includes(one));

  it('is the target where that clears it, else the oldest younger release that does, which comes due first', async () => {
    const releases = [release('1.4.0', 1), release('1.3.0', 3), release('1.2.0', 9)];
    expect(names(await fixOf(releases, NOW, clears('1.2.0', '1.3.0', '1.4.0')))).toEqual(['1.2.0']);
    expect(names(await fixOf(releases, NOW, clears('1.3.0', '1.4.0')))).toEqual(['1.3.0']);
  });

  it('is another line’s only where the pin’s own has none, by the same rule', async () => {
    const releases = [release('2.0.1', 1, true), release('2.0.0', 9, true), release('1.2.0', 9)];
    expect(names(await fixOf(releases, NOW, clears('2.0.0', '2.0.1', '1.2.0')))).toEqual(['1.2.0']);
    expect(names(await fixOf(releases, NOW, clears('2.0.0', '2.0.1')))).toEqual(['2.0.0']);
    expect(await fixOf(releases, NOW, clears('3.0.0'))).toBeUndefined();
  });
});

describe('a fix’s wait', () => {
  it('waits seven days from the release’s own day, whatever its major', () => {
    const own: Release = { target: version('1.0.1'), day: ago(2) };
    expect(judge([{ release: own }])).toMatchObject({ at: [ago(2) + 7 * DAY], began: [ago(2)], sighted: [false] });
  });

  it('gives a release counted from the scan’s first sight no day, which the state counts', () => {
    const target: Target = { kind: 'image', tag: '18.7', digest: `sha256:${'a'.repeat(64)}` };
    expect(judge([{ release: { target, sighted: true } }])).toMatchObject({
      at: [undefined],
      began: [undefined],
      sighted: [true],
    });
  });

  it('holds a release to the day what it brings has waited', () => {
    const target: Target = { kind: 'image', tag: '24.22.2', digest: `sha256:${'a'.repeat(64)}` };
    const judged = judge([{ release: { target, sighted: true, brings: ago(1) } }]);
    expect(judged).toMatchObject({ at: [ago(1) + 7 * DAY], began: [ago(1)] });
  });

  it('gives a line no longer built its target and no day, and a refusal nothing', () => {
    const judged = judge([{ unbuilt: ago(200) }, { refused: 'example 1.0.0' }, undefined]);
    expect(judged.fixes).toEqual([{ kind: 'unbuilt', built: ago(200) }, undefined, undefined]);
    expect(judged.at).toEqual([undefined, undefined, undefined]);
  });
});

describe('a kind’s pins, as the listing asks them', () => {
  it('is one pin of every place it is written, named as a finding on it would be', async () => {
    const updates: Updates<string> = {
      pins: (targets) => ({
        found: targets.map((target) => ({
          where: {
            kind: target.kind,
            name: 'example/image',
            pin: { file: target.file, line: target.line ?? 1 },
            from: '2.17.0',
          },
          part: target.image ?? '',
        })),
        left: 2,
      }),
      held: (parts) => [`held by ${parts.length}`],
      source: (pin) => `the registry of ${pin.name}`,
      behind: async (pin) => (pin.parts.length === 2 ? 'listed' : 'current'),
    };
    const targets = [
      imageTarget('example/image:2.17.0', { file: 'b/Dockerfile', line: 3 }),
      imageTarget('example/image:2.17.0', { file: 'a/Dockerfile', line: 1 }),
    ];
    const { pins, left } = asking(updates, targets);
    expect(left).toBe(2);
    expect(pins.map(({ pin, source, quiet }) => ({ pin, source, quiet }))).toEqual([
      {
        pin: {
          kind: 'third-party',
          name: 'example/image',
          from: '2.17.0',
          pins: [
            { file: 'a/Dockerfile', line: 1 },
            { file: 'b/Dockerfile', line: 3 },
          ],
          parts: ['example/image:2.17.0', 'example/image:2.17.0'],
          held: ['held by 2'],
        },
        source: 'the registry of example/image',
        quiet: false,
      },
    ]);
  });
});

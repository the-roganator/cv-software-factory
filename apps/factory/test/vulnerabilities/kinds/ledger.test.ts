import { describe, expect, it } from 'vitest';
import type { Target } from '../../../src/vulnerabilities/fixes.ts';
import { asking, ledger, type Pinned, type Updates } from '../../../src/vulnerabilities/kinds/ledger.ts';
import type { StateRoutine } from '../../../src/vulnerabilities/state.ts';
import { DAY, digest, imageTarget, NOW } from './reading.ts';

/**
 * A routine update's wait (kinds/ledger.ts), on releases written out and the records a last state kept: no registry,
 * no scan and no kind of pin.
 */
const WAITS = { critical: 1, high: 3, other: 3, major: 7, slackHours: 2 };
const day = (ago: number) => new Date(NOW - ago * DAY).toISOString().replace('.000Z', 'Z');
const PIN: Pinned = {
  kind: 'third-party',
  name: 'example/image',
  from: '2.17.0',
  pins: [{ file: 'deploy/x.yaml', line: 12 }],
  parts: [],
  held: [digest('a')],
};
const tag = (name: string, letter = 'b'): Target & { kind: 'image' } => ({
  kind: 'image',
  tag: name,
  digest: digest(letter),
});
const version = (each: string): Target => ({ kind: 'version', versions: [each] });
const record = (to: string, seen: string, more: Partial<StateRoutine> = {}): StateRoutine => ({
  name: PIN.name,
  from: PIN.from,
  to,
  pins: PIN.pins,
  held: PIN.held,
  seen,
  ...more,
});
const book = (last: StateRoutine[] = [], seen?: Map<string, number>) =>
  ledger({ waits: WAITS, now: NOW, last, seen, left: () => false });

describe('a routine update’s wait', () => {
  it('counts a release from the day its registry gives, in whole days', () => {
    const page = book().page(PIN);
    expect(page.waited({ target: version('1.0.1'), day: NOW - 3 * DAY })).toBe(true);
    expect(page.waited({ target: version('1.0.2'), day: NOW - 3 * DAY + 1 })).toBe(false);
  });

  it('counts a release with no day of its own from the scan’s first sight, less the slack of an early scan', () => {
    const target = tag('2.18.1');
    const first = book();
    // With no state to read, the wait starts today, and the record says so.
    expect(first.page(PIN).waited({ target, sighted: true })).toBe(false);
    const [kept] = first.listing().records;
    expect(kept).toEqual({
      name: 'example/image',
      from: '2.17.0',
      to: `image 2.18.1@${digest('b')}`,
      pins: PIN.pins,
      held: PIN.held,
      seen: day(0),
    });
    const seen = (ago: number) => book([record(`image 2.18.1@${digest('b')}`, day(ago))]).page(PIN);
    expect(seen(2).waited({ target, sighted: true })).toBe(false);
    // Three days less two hours is three days, by a scan that started a little early.
    expect(seen(3 - 1 / 24).waited({ target, sighted: true })).toBe(true);
  });

  it('never takes a release’s own day to be later than its first sight, nor one before any image could be made', () => {
    const target = version('1.0.1');
    const page = book([record('version 1.0.1', day(5), { held: undefined })]).page({ ...PIN, held: [] });
    // First seen five days ago, though its registry now says yesterday: it has waited.
    expect(page.waited({ target, day: NOW - DAY })).toBe(true);
    expect(book().page(PIN).waited({ target, day: 0 })).toBe(false);
  });

  it('keeps a wait by the pin as it is: once the pin holds another digest, its records are another pin’s', () => {
    const last = [record(`image 2.18.1@${digest('b')}`, day(9))];
    expect(
      book(last)
        .page(PIN)
        .waited({ target: tag('2.18.1'), sighted: true }),
    ).toBe(true);
    expect(
      book(last)
        .page({ ...PIN, held: [digest('c')] })
        .waited({ target: tag('2.18.1'), sighted: true }),
    ).toBe(false);
  });

  it('never has a release before the time it names', () => {
    const page = book().page(PIN);
    expect(page.waited({ target: version('1.0.1'), day: NOW - 9 * DAY, notBefore: NOW + 1 })).toBe(false);
  });

  it('has a move once listed stand, whatever the wait has grown to', () => {
    const listed = record('version 1.0.1', day(1), { move: 1 });
    const page = book([listed]).page({ ...PIN, held: [] });
    expect(page.stands(version('1.0.1'))).toBe(false);
    const stood = book([{ ...listed, held: undefined }]).page({ ...PIN, held: [] });
    expect(stood.stands(version('1.0.1'))).toBe(true);
    expect(stood.waited({ target: version('1.0.1'), day: NOW - DAY })).toBe(true);
  });

  it('opens a major once its first release has waited a major’s days, at its newest release that has waited', () => {
    const release = (each: string, ago: number) => ({ target: version(each), day: NOW - ago * DAY });
    const releases = [release('2.0.2', 1), release('2.0.1', 4), release('2.0.0', 8)];
    const due = (first: number) => [...book().page(PIN).due(releases, release('2.0.0', first))];
    expect(due(8).map((each) => each.target)).toEqual([version('2.0.1'), version('2.0.0')]);
    // The first release six days old: nothing of the major is due, however long its fixes have waited.
    expect(due(6)).toEqual([]);
  });

  it('lists a release only once what it brings has waited its own days, and says until then that it waits', () => {
    const made = book();
    const page = made.page(PIN);
    expect(page.list({ target: tag('2.18.1'), sighted: true, brings: NOW - DAY })).toBe('waiting');
    // Never in neither the moves nor waiting: Verify would take an update that is not made for one that is.
    expect(made.listing().waits).toEqual([
      {
        kind: 'third-party',
        name: 'example/image',
        pins: PIN.pins,
        from: '2.17.0',
        to: tag('2.18.1'),
        until: NOW + 2 * DAY,
      },
    ]);
    expect(page.list({ target: tag('2.18.1'), sighted: true, brings: NOW - 3 * DAY })).toBe('listed');
    expect(page.list({ target: tag('2.18.2'), sighted: true, brings: 0 })).toBe('listed');
    expect(made.listing().waits).toHaveLength(1);
  });

  it('lists a tag at the digest it serves once that has waited, or at the newest it has seen that has', () => {
    const [b, c] = [`image 2.18.1@${digest('b')}`, `image 2.18.1@${digest('c')}`];
    // The tag served b five days ago, and serves c today: the move lists at b, and c waits its own days.
    const last = [record(b, day(5), { content: [{ target: b, seen: day(5) }] })];
    const content = book(last).page(PIN).content(tag('2.18.1', 'c'));
    expect(content.due).toEqual({ target: b, seen: day(5) });
    expect(content.kept).toEqual([
      { target: b, seen: day(5) },
      { target: c, seen: day(0) },
    ]);
    // A digest the scan saw elsewhere keeps the day it was first seen.
    const known = book([], new Map([[digest('c'), NOW - 4 * DAY]]))
      .page(PIN)
      .content(tag('2.18.1', 'c'));
    expect(known.due).toEqual({ target: c, seen: day(4) });
  });

  it('says a pin whose tag has waited and whose content has not waits, with the first digest to come due', () => {
    const made = book();
    const outcome = made.page(PIN).waitsForContent([{ target: `image 2.18.1@${digest('b')}`, seen: day(1) }]);
    expect(outcome).toBe('waiting');
    expect(made.listing().waits).toEqual([
      {
        kind: 'third-party',
        name: 'example/image',
        pins: PIN.pins,
        from: '2.17.0',
        to: tag('2.18.1'),
        until: NOW - DAY + 3 * DAY - 2 * 3_600_000,
      },
    ]);
  });

  it('keeps the last run’s records of a pin not read today', () => {
    const last = [record(`image 2.18.1@${digest('b')}`, day(2), { move: 3 })];
    const made = book(last);
    made.unread(PIN);
    expect(made.listing().records).toEqual([record(`image 2.18.1@${digest('b')}`, day(2))]);
    expect(book(last).listing().records).toEqual([]);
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
    expect(await pins[0]?.behind(book().page(PIN))).toBe('listed');
  });
});

/**
 * The verdict on a move whose target moved on after its pull request opened (TESTS.md 21, on the factory's side):
 * the same pull request takes the new target and passes as its test does, or it fails, saying how.
 */
import { describe, expect, it } from 'vitest';
import { type MovedOnRun, movedOnVerdict, titleTarget } from './moved.ts';

const head1 = 'a'.repeat(40);
const head2 = 'b'.repeat(40);
const run: MovedOnRun = {
  test: '1',
  pin: 'postgres',
  opened: { number: 1, head: head1, title: 'chore(pin): move postgres to 18.7-alpine3.24', scan: 1000118 },
  published: '18.8-alpine3.24',
  listed: { scan: 1000140, target: '18.8-alpine3.24' },
  moved: {
    head: head1,
    how: '#1 at aaaaaaa moves it to 18.7-alpine3.24, the newest scan\u2019s move is to 18.8-alpine3.24',
    at: '2026-12-19T23:50:00.000Z',
  },
  pulls: [
    {
      number: 1,
      head: head2,
      title: 'chore(pin): move postgres to 18.8-alpine3.24',
      mergedAt: '2026-12-20T01:00:00Z',
    },
  ],
  verdict: { pass: true, why: '#1 merged 1:30, deployed 1:34, cleared, nobody touched it' },
};

describe('a target that moves on under its pull request', () => {
  it('passes when the same pull request takes the new target and its test passes', () => {
    expect(movedOnVerdict(run)).toEqual({
      mark: 'PASS',
      why: `#1 opened for 18.7-alpine3.24 on scan 1000118; scan 1000140 listed 18.8-alpine3.24; ${run.moved?.how}; written again at bbbbbbb: #1 merged 1:30, deployed 1:34, cleared, nobody touched it`,
    });
    const { moved: _, ...queued } = run;
    expect(movedOnVerdict({ ...queued, queuedOld: 3 }).why).toContain(
      'the gate passed aaaaaaa before then, and held it in the merge queue (added 3 times); written again at bbbbbbb',
    );
  });

  it('fails a second pull request, an old target merged, or its test failing', () => {
    const second = { number: 2, head: head2, title: 'chore(pin): move postgres to 18.8-alpine3.24' };
    expect(movedOnVerdict({ ...run, pulls: [...run.pulls, second] }).why).toBe(
      '#2 opened for postgres beside #1: the new target is to take the same pull request',
    );
    const merged = { number: 1, head: head1, title: run.opened?.title ?? '', mergedAt: '2026-12-20T00:30:00Z' };
    expect(movedOnVerdict({ ...run, pulls: [merged] })).toEqual({
      mark: 'FAIL',
      why: '#1 names 18.7-alpine3.24, not 18.8-alpine3.24, which scan 1000140 lists, and merged so',
    });
    expect(movedOnVerdict({ ...run, verdict: { pass: false, why: 'not deployed' } }).why).toBe(
      '#1 at 18.8-alpine3.24: not deployed',
    );
  });

  it('has no verdict where nothing moved, or the reading of the moved target was never made', () => {
    const { listed: _, ...unlisted } = run;
    expect(movedOnVerdict(unlisted)).toEqual({
      mark: 'NO VERDICT',
      why: 'no verdict: no scan listed postgres at 18.8-alpine3.24: its target never moved',
    });
    const { moved: __, ...unread } = run;
    expect(movedOnVerdict(unread).mark).toBe('NO VERDICT');
    expect(titleTarget('chore(pin): move postgres to 18.8-alpine3.24')).toBe('18.8-alpine3.24');
    expect(titleTarget('chore(deploy): run the factory abc1234')).toBeUndefined();
  });
});

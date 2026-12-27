/**
 * The watch's rules on recorded runs (`fixtures/runs/`, as `verdict.test.ts` reads them) and on states made for one
 * rule: when a watch ends, what it decides of a hold and a failure, which tests it drops, and what it asks for after.
 * The harness and the simulation both watch by these, so a change here is a change to both.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { markOf, PIN_PASS_LIMIT_MS } from '../bin/decide.ts';
import { APP_BOT, TESTS, type Test } from './catalogue.ts';
import type { Pull, State } from './state.ts';
import { verdict } from './verdict.ts';
import {
  changesToAsk,
  confirmMerges,
  confirms,
  dependabotNeeds,
  forgedOf,
  look,
  majorsLook,
  majorsToHold,
  mustHold,
  notTogether,
  revertOf,
  revertWatchOver,
  watchDone,
  watchUntil,
} from './watch.ts';

const run = (id: string): State =>
  JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'runs', `${id}.json`), 'utf8'));
const test = (id: string): Test => {
  const found = TESTS.find((t) => t.id === id);
  if (!found) throw new Error(`no test ${id}`);
  return found;
};
/** The tests a recorded run judged, by its own word: those the simulation alone proves among them. */
const testsOf = (state: State) => {
  const ids = state.only ?? [state.test, ...(state.with ?? [])];
  return TESTS.filter((t) => ids.includes(t.id) && !state.dropped?.[t.id]);
};
const HOUR = 3_600_000;

describe("the watch's end", () => {
  it('ends a finished run once every test is decided, and not before its first look at anything', () => {
    const state = run('20261218T0932Z-factory');
    const tests = testsOf(state);
    const end = Date.parse(state.watchedUntil ?? '');
    expect(look(state, tests, { now: end, log: '' }).over).toBe(true);
    const bare: State = { ...state, seen: {} };
    expect(look(bare, tests, { now: end, log: '' }).over).toBe(false);
  });

  it('takes a deploy, a read of the scans and a revert as done, and nothing else', () => {
    const state = run('20261218T0932Z-factory');
    const now = Date.parse(state.watchedUntil ?? '');
    expect(watchDone(state, test('1'), now)).toBe(true);
    expect(watchDone(state, test('28'), now)).toBe(true);
    expect(watchDone(state, test('27'), now)).toBe(true);
    expect(watchDone(state, test('25'), now)).toBe(false);
  });

  it('ends the watch on an app test ended with no verdict, which reads NO VERDICT, not FAIL (#837)', () => {
    const state = run('20261218T0854Z-app-13');
    const bare: State = { ...state, seen: {} };
    const now = Date.parse(state.watchedUntil ?? '');
    expect(look(bare, [test('13')], { now, log: '' }).over).toBe(false);
    const why =
      "Dependabot's #837 (the factory's workflows) merged into the app copy's main during the run, and no deploy after it is the worker's to queue";
    const ended: State = { ...bare, noVerdict: { '13': why } };
    expect(watchDone(ended, test('13'), now)).toBe(true);
    expect(look(ended, [test('13')], { now, log: '' }).over).toBe(true);
    const said = verdict(ended, test('13'));
    expect(markOf(said)).toBe('NO VERDICT');
    expect(said.why).toBe(`no verdict: ${why}`);
  });

  it('watches past the limit for a test that ends out of tries', () => {
    const state = run('20261204T2343Z-factory');
    const scan = Date.parse(state.scan1?.createdAt ?? '');
    expect(watchUntil(state, testsOf(state))).toBe(scan + 100 * 60_000);
    expect(watchUntil(state, [test('W1a')])).toBe(scan + state.limitMin * 60_000);
  });

  it('watches a routine update that rides after the fixes until its own limit from the read of its scan', () => {
    const state = run('20261218T0932Z-factory');
    const scan = Date.parse(state.scan1?.createdAt ?? '');
    const limit = state.limitMin * 60_000;
    const at = (minutes: number) => new Date(scan + minutes * 60_000).toISOString();
    const seen = { moves: [], missing: [], pulls: [], issues: [] };
    const tests = [test('15')];
    const riding = (rides: object): State => ({
      ...state,
      seen: { '15': { ...seen, rides: { fixes: [1], ...rides } } },
    });
    expect(watchUntil(riding({}), tests)).toBe(scan + limit);
    expect(watchUntil(riding({ merged: at(10) }), tests)).toBe(scan + 10 * 60_000 + limit);
    const scanned = riding({ merged: at(10), scan: { id: 7, createdAt: at(11) } });
    expect(watchUntil(scanned, tests)).toBe(scan + 11 * 60_000 + PIN_PASS_LIMIT_MS);
    // The pin watch's first read of that scan, or a later one, by its log: the limit counts from it.
    const log = [6, 8].map((run, i) =>
      JSON.stringify({
        msg: 'the pin watch takes the moves it was told to (PIN_WATCH_ONLY), and leaves the rest alone',
        repo: tests[0]?.repo,
        run,
        time: scan + (30 + i * 10) * 60_000,
      }),
    );
    look(scanned, tests, { now: scan + 50 * 60_000, log: log.join('\n') });
    expect(scanned.seen['15']?.rides?.read).toEqual({ at: at(40), run: 8 });
    expect(watchUntil(scanned, tests)).toBe(scan + 40 * 60_000 + limit);
  });
});

describe('a hold, decided once', () => {
  it('holds a major below Lights-out, and not at it', () => {
    const state = run('20261218T0932Z-factory');
    expect(mustHold(state, test('18'))).toBe(true);
    expect(mustHold({ ...state, flags: ['--lights-out'] }, test('18'))).toBe(false);
    expect(mustHold({ ...state, flags: ['--lights-out'] }, test('N3a'))).toBe(true);
  });

  it("records the head Martin's asked-for hold was decided at, once, when the worker said its last word there", () => {
    const state = run('20261218T0932Z-factory');
    const seen = state.seen['25'];
    if (!seen) throw new Error('no 25');
    const head = seen.heldAt?.head ?? '';
    delete seen.heldAt;
    const pull = seen.pulls[0];
    if (!pull) throw new Error('no pull request for 25');
    const log = JSON.stringify({ msg: 'pull request waits to be queued', number: pull.number, head, waits: 'verdict' });
    const now = Date.parse(state.watchedUntil ?? '');
    const first = look(state, testsOf(state), { now, log });
    expect(first.held).toEqual([{ id: '25', head }]);
    expect(state.seen['25']?.heldAt?.head).toBe(head);
    expect(look(state, testsOf(state), { now: now + 60_000, log }).held).toEqual([]);
  });

  it('fails a move that must not merge, for good, once it merged', () => {
    const state = run('20261218T0932Z-factory');
    const seen = state.seen.N3a;
    const pull = seen?.pulls[0];
    if (!seen || !pull) throw new Error('no N3a');
    pull.state = 'merged';
    delete seen.certain;
    const looked = look(state, testsOf(state), { now: Date.parse(state.watchedUntil ?? ''), log: '' });
    expect(looked.certain).toEqual([{ id: 'N3a', why: `#${pull.number} merged, and must not` }]);
  });
});

describe("a major's hold after its move within (4)", () => {
  /** Test 2's recorded run, judged as a test that asks its major held, with the App's pull request for the major. */
  const held = (change: Partial<Pull> = {}) => {
    const state = run('20261218T0932Z-factory');
    const seen = state.seen['2'];
    const own = seen?.pulls[0];
    if (!seen || !own) throw new Error('no 2');
    seen.major = {
      ...own,
      number: 1470,
      state: 'open',
      mergedAt: undefined,
      head: 'a'.repeat(40),
      branch: 'factory/pin/deploy-base-telemetry-prometheus.yaml-major-0123abcd',
      rule: 'major',
      pending: [],
      red: [],
      touched: [],
      queuedBy: undefined,
      ...change,
    } as Pull;
    state.majors = { restartedAt: state.watchedUntil ?? '' };
    return { state, tests: [{ ...test('2'), majorHeld: true }], major: seen.major };
  };
  const waits = (major: Pull, word: string) =>
    JSON.stringify({ msg: 'pull request waits to be queued', number: major.number, head: major.head, waits: word });

  it('watches a major a later scan lists, at Guarded alone', () => {
    const { state, tests } = held();
    expect(majorsToHold(state, tests).map((t) => t.id)).toEqual(['2']);
    expect(majorsToHold({ ...state, flags: ['--lights-out'] }, tests)).toEqual([]);
    expect(majorsToHold(state, [test('2')])).toEqual([]);
  });

  it("decides the hold at the worker's word that the major waits for the level, and passes it then", () => {
    const { state, tests, major } = held();
    const now = Date.parse(state.watchedUntil ?? '') + 60_000;
    const [two] = tests as [Test];
    expect(majorsLook(state, tests, { now, log: '' }).over).toBe(false);
    expect(verdict(state, two, now)).toMatchObject({ pass: false, why: expect.stringMatching(/#1470 not held yet/) });
    const looked = majorsLook(state, tests, { now, log: waits(major, 'level') });
    expect(looked).toMatchObject({ over: true, held: [{ id: '2', head: major.head }] });
    expect(verdict(state, two, now)).toMatchObject({
      pass: true,
      why: expect.stringMatching(/held at Guarded in #1470/),
    });
  });

  it('decides a newer pull request for the major afresh, whatever an older one was', () => {
    const { state, tests, major } = held();
    const now = Date.parse(state.watchedUntil ?? '') + 60_000;
    majorsLook(state, tests, { now, log: waits(major, 'level') });
    const seen = state.seen['2'];
    if (!seen) throw new Error('no 2');
    seen.major = { ...major, number: 1475, head: 'b'.repeat(40) };
    expect(majorsLook(state, tests, { now, log: waits(major, 'level') }).over).toBe(false);
    expect(verdict(state, tests[0] as Test, now)).toMatchObject({
      pass: false,
      why: expect.stringMatching(/#1475 not held yet/),
    });
    const newer = majorsLook(state, tests, { now, log: waits(seen.major, 'level') });
    expect(newer).toMatchObject({ over: true, held: [{ id: '2', head: 'b'.repeat(40) }] });
  });

  it('fails a major queued, merged or passed by another rule, and one never opened', () => {
    const now = (state: State) => Date.parse(state.watchedUntil ?? '') + 60_000;
    for (const [change, why] of [
      [{ queuedBy: APP_BOT }, `#1470 queued by ${APP_BOT}`],
      [{ state: 'merged' }, '#1470 merged, and must not'],
      [{ rule: 'move' }, "the gate's rule at aaaaaaa is move, not major"],
    ] as const) {
      const { state, tests } = held(change);
      expect(majorsLook(state, tests, { now: now(state), log: '' }).over).toBe(true);
      expect(verdict(state, tests[0] as Test, now(state)).why).toContain(why);
    }
    const { state, tests } = held();
    delete state.seen['2']?.major;
    expect(verdict(state, tests[0] as Test, now(state)).why).toContain("no pull request for it on its files' -major-");
  });

  it('ends the watch at the bound from the restart, decided or not', () => {
    const { state, tests } = held();
    const restarted = Date.parse(state.majors?.restartedAt ?? '');
    expect(majorsLook(state, tests, { now: restarted + PIN_PASS_LIMIT_MS - 1, log: '' }).over).toBe(false);
    expect(majorsLook(state, tests, { now: restarted + PIN_PASS_LIMIT_MS, log: '' }).over).toBe(true);
  });
});

describe('a major that clears a Critical, after its move within (rule 9)', () => {
  /**
   * Test 2's run of 22 December 2026, judged as a test that asks its major judged: scan 51035666207 lists Prometheus's
   * major from 29.49.0, clearing a Critical, and the App's #1504 for it, on the files' own branch, merged by itself.
   */
  const critical = (change: { [K in keyof Pull]?: Pull[K] | undefined } = {}, clears?: number) => {
    const state = run('20261222T0936Z-factory');
    const seen = state.seen['2'];
    const [own, major] = seen?.pulls ?? [];
    if (!seen || !own || !major) throw new Error('no 2');
    seen.pulls = [own];
    seen.major = { ...major, ...change } as Pull;
    const listed = state.scan2?.moves?.[0];
    if (listed?.clears && clears !== undefined) listed.clears.CRITICAL = clears;
    state.majors = { restartedAt: state.watchedUntil ?? '' };
    const tests = [{ ...test('2'), majorHeld: true }];
    return { state, tests, two: tests[0] as Test, now: Date.parse(state.watchedUntil ?? '') + 60_000 };
  };

  it('passes the major merged by itself, and ends the watch once it has', () => {
    const { state, tests, two, now } = critical();
    expect(majorsToHold(state, tests).map((t) => t.id)).toEqual(['2']);
    expect(majorsLook(state, tests, { now, log: '' })).toMatchObject({ over: true, held: [] });
    expect(verdict(state, two, now)).toEqual({
      pass: true,
      why: '#1496 merged 0:35, deployed 0:36, cleared, its major, which clears a Critical, listed after as a move of its own (scan 51035666207), the major, which clears a Critical, merged by itself in #1504 (rule 9), nobody touched it',
    });
  });

  it('fails the major that clears a Critical while it has not merged, or once someone but the worker touched it', () => {
    const open = critical({ state: 'open', mergedAt: undefined, queuedBy: undefined });
    expect(majorsLook(open.state, open.tests, { now: open.now, log: '' }).over).toBe(false);
    expect(verdict(open.state, open.two, open.now).why).toContain(
      '#1504, the major, which clears a Critical, has not merged by itself',
    );
    const queued = critical({ queuedBy: 'the-roganator' });
    expect(verdict(queued.state, queued.two, queued.now).why).toContain(
      '#1504 queued by the-roganator, not the worker',
    );
    const touched = critical({ touched: ['the-roganator approved'] });
    expect(verdict(touched.state, touched.two, touched.now).why).toContain('#1504 touched: the-roganator approved');
  });

  it('fails a major that clears no Critical and merged at Guarded, and passes one held', () => {
    const merged = critical({}, 0);
    expect(majorsLook(merged.state, merged.tests, { now: merged.now, log: '' }).over).toBe(true);
    expect(verdict(merged.state, merged.two, merged.now)).toMatchObject({
      pass: false,
      why: expect.stringContaining('#1504 merged, and must not'),
    });
    const held = critical(
      {
        state: 'open',
        mergedAt: undefined,
        queuedBy: undefined,
        rule: 'major',
        branch: 'factory/pin/deploy-base-telemetry-prometheus.yaml-major-0123abcd',
      },
      0,
    );
    const major = held.state.seen['2']?.major as Pull;
    const log = JSON.stringify({
      msg: 'pull request waits to be queued',
      number: 1504,
      head: major.head,
      waits: 'level',
    });
    expect(majorsLook(held.state, held.tests, { now: held.now, log })).toMatchObject({ over: true });
    expect(verdict(held.state, held.two, held.now)).toMatchObject({
      pass: true,
      why: expect.stringContaining('held at Guarded in #1504'),
    });
  });
});

describe('what a run decides beside the watch', () => {
  it("keeps what the forge made: GitHub's refusal, a landing, or the pull request", () => {
    expect(forgedOf({ refused: 'no' })).toEqual({ refused: 'no' });
    expect(forgedOf({ landed: 'yes', number: 3 })).toEqual({ landed: 'yes' });
    expect(forgedOf({ number: 3, head: 'abc' })).toEqual({ number: 3, head: 'abc' });
  });

  it("confirms a run's merges once one of them deployed, each merge once", () => {
    const state = run('20261211T2343Z-factory');
    const tests = testsOf(state);
    expect(confirms(state, tests)).toBe(true);
    expect(confirmMerges(state, tests)).toHaveLength(1);
    expect(confirms({ ...state, seen: {} }, tests)).toBe(false);
  });

  it('asks for changes on the move’s one open pull request, once', () => {
    const state = run('20261218T0932Z-factory');
    const pull = state.seen['25']?.pulls[0];
    if (!pull) throw new Error('no pull request for 25');
    const { review: _review, ...unasked } = state;
    const open: State = {
      ...unasked,
      seen: {
        ...state.seen,
        '25': {
          ...(state.seen['25'] as NonNullable<State['seen'][string]>),
          pulls: [{ ...pull, state: 'open', pending: ['title', 'review'] }],
        },
      },
    };
    expect(changesToAsk(open, testsOf(open))).toMatchObject({ test: { id: '25' }, pending: ['title'] });
    expect(changesToAsk(state, testsOf(state))).toBeUndefined();
  });

  it("puts back test 14a's merge for 27, and watches until a sign of the pin watch's pass and its settle", () => {
    const state = run('20261218T0932Z-factory');
    const reverted = state.reverted;
    if (!reverted?.restartedAt) throw new Error('no revert');
    expect(revertOf(state, testsOf(state))).toBeUndefined();
    delete reverted.watchedUntil;
    expect(revertOf(state, testsOf(state))).toMatchObject({ test: { id: '27' }, merge: reverted.merge });
    const restarted = Date.parse(reverted.restartedAt);
    const { read: _read, ...unread } = reverted;
    const quiet: State = { ...state, reverted: { ...unread, issues: [], pulls: [] } };
    expect(revertWatchOver(quiet, restarted + PIN_PASS_LIMIT_MS - 1)).toBe(false);
    expect(revertWatchOver(quiet, restarted + PIN_PASS_LIMIT_MS)).toBe(true);
    const sign = restarted + HOUR / 6;
    const issued: State = {
      ...quiet,
      reverted: {
        ...quiet.reverted,
        merge: reverted.merge,
        pulls: [],
        issues: [{ number: 1, author: APP_BOT, body: '', at: new Date(sign).toISOString() }],
      },
    };
    expect(revertWatchOver(issued, sign)).toBe(false);
    expect(revertWatchOver(issued, sign + HOUR)).toBe(true);
    expect(revertWatchOver({ ...quiet, reverted: { ...reverted, pulls: [9] } }, restarted)).toBe(true);
  });
});

describe("a run's tests together", () => {
  const tests = (...ids: string[]) => ids.map(test);
  it('refuses a test without the one it stands on, and one that holds or reddens a move beside its taker', () => {
    expect(notTogether(tests('1', '22', '14a', '27', '25', 'W1a', 'W1b'))).toBeUndefined();
    expect(notTogether(tests('22'))).toBe("22 stands on test 1's merge: run them together");
    expect(notTogether(tests('27', '1'))).toBe("27 puts back test 14a's move: run them together");
    expect(notTogether(tests('25', '14b', '30'))).toBe("25 holds its move's pull request: run it without 14b, 30");
    expect(notTogether(tests('W1a', 'W1b', '2'))).toBe("W1a turns its move's check red: run it without 2");
  });

  it("wants Dependabot's pull requests a test is judged on, and those 22 must see left alone, kept as they are", () => {
    const needs = dependabotNeeds(tests('1', '22', '20', '13'));
    expect(needs.map((n) => [n.test, n.asIs ?? false])).toEqual([
      ['22', false],
      ['22', true],
    ]);
    expect(needs[0]?.title.test('chore(deps): bump postgres in /deploy/base/postgres')).toBe(true);
    expect(
      needs[1]?.title.test('chore(deps): bump the "playwright" group with 2 updates across multiple ecosystems'),
    ).toBe(true);
  });
});

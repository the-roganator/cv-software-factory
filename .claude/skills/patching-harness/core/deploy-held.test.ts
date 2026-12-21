/**
 * W6's staging and its verdict: which act comes next from what a run observed and the worker's log, what the harness
 * runs for each, and what the verdict makes of the deploy's holds and its queue. The states are built here, as no
 * recorded run of W6 is kept yet.
 */
import { describe, expect, it } from 'vitest';
import { APP, APP_BOT, RUNTIME, TESTS, type Test } from './catalogue.ts';
import {
  deployHeldFault,
  HELD_HOLD_MS,
  HELD_TOUCH,
  HELD_WORD_MS,
  heldCommands,
  heldNext,
  heldTook,
} from './deploy-held.ts';
import type { Move, Pull, State } from './state.ts';
import { verdict } from './verdict.ts';

const W6 = TESTS.find((t) => t.id === 'W6') as Test;
const T0 = Date.parse('2026-12-21T10:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const MOVE = 'a'.repeat(40);
const DEPLOY = 'd'.repeat(40);

/** The scan's move of the runtime image, which W6 stands on. */
const RUNTIME_MOVE: Move = {
  name: RUNTIME,
  lane: 'app',
  from: 'sha256:1',
  to: 'sha256:2',
  pins: [{ file: 'Dockerfile' }],
};
const pull = (over: Partial<Pull> = {}): Pull => ({
  number: 7,
  state: 'open',
  author: APP_BOT,
  title: 'chore(pin): move gcr.io/distroless/nodejs24-debian13 to sha256:…',
  createdAt: at(1),
  head: MOVE,
  files: ['Dockerfile'],
  carries: [RUNTIME],
  red: [],
  pending: [],
  rule: 'move',
  touched: [],
  ...over,
});
const deploy = (over: Partial<Pull> = {}): Pull =>
  pull({ number: 9, title: 'chore(deploy): run 1234567', head: DEPLOY, rule: 'exact-pin', createdAt: at(20), ...over });
/** The worker's word on a pull request's head, as its log line says it. */
const word = (number: number, head: string, waits: string, why: string) =>
  JSON.stringify({ msg: 'the deploy pull request waits to be queued', number, head, waits, why });
const LEVEL = word(9, DEPLOY, 'level', 'at Supervised an exact-pin waits for Martin');
const STOPPED = word(9, DEPLOY, 'stopped', 'the line is stopped, so an exact-pin waits for Martin');

const state = (over: Partial<State> = {}): State => ({
  id: 'w6',
  campaign: 'app',
  test: 'W6',
  limitMin: 60,
  flags: [],
  scan1: { id: 1, createdAt: at(0), moves: [RUNTIME_MOVE] },
  seen: { W6: { moves: [RUNTIME_MOVE], missing: [], pulls: [pull()], issues: [] } },
  deployHeld: { start: at(0) },
  ...over,
});
const next = (s: State, min: number, log = '') => heldNext(s, W6, { now: T0 + min * 60_000, log });

describe("W6's staging", () => {
  it('adds the move to the queue as Martin once the gate passed it as a move and its checks are green, and not before', () => {
    expect(next(state(), 2)).toEqual({ act: 'queue-move', number: 7, head: MOVE });
    for (const over of [{ pending: ['review'] }, { red: ['title'] }, { rule: 'held' }, { queuedBy: APP_BOT }]) {
      const s = state();
      (s.seen.W6 as { pulls: Pull[] }).pulls = [pull(over)];
      expect(next(s, 2), JSON.stringify(over)).toBeUndefined();
    }
    // An add of Martin's that took though the act said it did not is read as taken, and the run goes on.
    const took = state();
    (took.seen.W6 as { pulls: Pull[] }).pulls = [pull({ queuedBy: 'the-roganator', queuedAt: at(3) })];
    expect(next(took, 4)).toBeUndefined();
    expect(took.deployHeld?.queued).toEqual({ number: 7, head: MOVE, at: at(3) });
    // Nothing is staged before the run stopped the line and set Supervised.
    expect(next(state({ deployHeld: {} }), 2)).toBeUndefined();
  });

  it('runs the line at Supervised once the move merged and its deploy is open', () => {
    const s = state();
    heldTook(s, { act: 'queue-move', number: 7, head: MOVE }, at(2));
    expect(next(s, 3)).toBeUndefined();
    const seen = s.seen.W6 as State['seen'][string];
    seen.pulls = [pull({ state: 'merged', mergedAt: at(10), queuedBy: 'the-roganator' })];
    expect(next(s, 11)).toBeUndefined();
    seen.deploy = deploy();
    expect(next(s, 21)).toEqual({ act: 'run-supervised' });
  });

  it('holds each stage five minutes past the worker’s word that fits it, and moves on without one after thirty', () => {
    const s = state();
    const seen = s.seen.W6 as State['seen'][string];
    seen.pulls = [pull({ state: 'merged', mergedAt: at(10), queuedBy: 'the-roganator' })];
    seen.deploy = deploy();
    heldTook(s, { act: 'queue-move', number: 7, head: MOVE }, at(2));
    heldTook(s, { act: 'run-supervised' }, at(21));
    // The stop's word does not fit Supervised's stage, nor a word at another head.
    expect(next(s, 23, `${STOPPED}\n${word(9, 'e'.repeat(40), 'level', 'at Supervised an exact-pin waits')}`)).toBe(
      undefined,
    );
    expect(next(s, 24, LEVEL)).toBeUndefined();
    expect(s.deployHeld?.supervised?.heard).toMatchObject({ at: at(24), head: DEPLOY, waits: 'level' });
    expect(next(s, 24 + HELD_HOLD_MS / 60_000 - 1, LEVEL)).toBeUndefined();
    expect(next(s, 24 + HELD_HOLD_MS / 60_000, LEVEL)).toEqual({ act: 'stop-guarded' });
    heldTook(s, { act: 'stop-guarded' }, at(30));
    // The level's word, still the last at the head, does not fit the stop's stage.
    expect(next(s, 31, LEVEL)).toBeUndefined();
    expect(next(s, 30 + HELD_WORD_MS / 60_000 - 1, LEVEL)).toBeUndefined();
    expect(next(s, 30 + HELD_WORD_MS / 60_000, LEVEL)).toEqual({ act: 'run-guarded' });
    expect(s.deployHeld?.stopped?.heard).toBeUndefined();
    heldTook(s, { act: 'run-guarded' }, at(61));
    expect(next(s, 62, STOPPED)).toBeUndefined();
  });

  it('gives the harness the scratch line’s scripts and Martin’s queue for each act', () => {
    expect(heldCommands({ act: 'start' })).toEqual([
      ['./stop.sh', 'stopped'],
      ['./level.sh', 'supervised'],
    ]);
    expect(heldCommands({ act: 'queue-move', number: 7, head: MOVE })).toEqual([
      ['gh', 'pr', 'merge', '7', '-R', APP, '--squash', '--auto', '--match-head-commit', MOVE],
    ]);
    // What that queue leaves on the move's timeline is the run's own, and nothing else a person does.
    for (const touch of [
      'added_to_merge_queue by the-roganator',
      'auto_squash_enabled by the-roganator',
      'merged by the-roganator',
      'head_ref_deleted by the-roganator',
    ])
      expect(touch).toMatch(HELD_TOUCH);
    for (const touch of ['labeled by the-roganator', 'removed_from_merge_queue by the-roganator'])
      expect(touch).not.toMatch(HELD_TOUCH);
    expect(heldCommands({ act: 'run-supervised' })).toEqual([['./stop.sh', 'running']]);
    expect(heldCommands({ act: 'stop-guarded' })).toEqual([
      ['./stop.sh', 'stopped'],
      ['./level.sh', 'guarded'],
    ]);
    expect(heldCommands({ act: 'run-guarded' })).toEqual([['./stop.sh', 'running']]);
    expect(heldCommands({ act: 'back' })).toEqual([
      ['./level.sh', 'guarded'],
      ['./stop.sh', 'running'],
    ]);
  });
});

describe("W6's verdict", () => {
  /** A run staged whole: the move queued by Martin, each hold said, the line running at Guarded from minute 40. */
  const staged = (over: Partial<Pull> = {}, deployed = true): State => {
    const s = state({
      limitMin: 60,
      scan2: { id: 2, createdAt: at(90), moves: [] },
      clean: { errors: [], unhealthy: [], restarted: [], errorAt: [] },
      deployHeld: {
        start: at(0),
        queued: { number: 7, head: MOVE, at: at(2) },
        supervised: { at: at(21), heard: { at: at(23), head: DEPLOY, waits: 'level', why: 'at Supervised …' } },
        stopped: { at: at(30), heard: { at: at(31), head: DEPLOY, waits: 'stopped', why: 'the line is stopped …' } },
        released: at(40),
      },
    });
    const seen = s.seen.W6 as State['seen'][string];
    seen.pulls = [pull({ state: 'merged', mergedAt: at(10), queuedBy: 'the-roganator', mergeCommit: 'f'.repeat(40) })];
    seen.deploy = deploy({ state: 'merged', mergedAt: at(45), queuedBy: APP_BOT, queuedAt: at(41), ...over });
    if (deployed) seen.deployedAt = at(50);
    return s;
  };

  it('passes a deploy held for the level and the stop, queued by the worker once the line ran at Guarded', () => {
    const judged = verdict(staged(), W6, T0 + 100 * 60_000);
    expect(judged).toMatchObject({ pass: true });
    expect(judged.why).toMatch(
      /deploy #9 waited for the level, then the stop, and was queued by the worker at Guarded/,
    );
  });

  it('fails a deploy queued before the line ran at Guarded, by the worker or anyone', () => {
    for (const queuedAt of [at(22), at(35)]) {
      const judged = verdict(staged({ queuedAt }), W6, T0 + 100 * 60_000);
      expect(judged.pass, queuedAt).toBe(false);
      expect(judged.why).toMatch(/deploy #9 queued by .* before the line ran at Guarded/);
    }
  });

  it('fails a hold the worker never said, a deploy queued or touched by a person, and a move the worker queued', () => {
    const cases: [State, RegExp][] = [];
    const quiet = staged();
    delete quiet.deployHeld?.stopped?.heard;
    cases.push([quiet, /the worker never said deploy #9 waits for the stop at Guarded/]);
    cases.push([staged({ queuedBy: 'the-roganator' }), /queued by the-roganator, not the worker/]);
    cases.push([staged({ touched: ['labeled by the-roganator'] }), /deploy #9 touched: labeled by the-roganator/]);
    const byWorker = staged();
    (byWorker.seen.W6 as State['seen'][string]).pulls = [
      pull({ state: 'merged', mergedAt: at(10), queuedBy: APP_BOT, mergeCommit: 'f'.repeat(40) }),
    ];
    cases.push([byWorker, /the worker queued the move itself/]);
    for (const [s, why] of cases) expect(verdict(s, W6, T0 + 100 * 60_000).why).toMatch(why);
  });

  it('times the deploy from the line running at Guarded, and reads one not yet queued as not deployed', () => {
    const late = staged();
    (late.seen.W6 as State['seen'][string]).deployedAt = at(40 + 61);
    expect(verdict(late, W6, T0 + 120 * 60_000).why).toMatch(/past the limit of 60 min/);
    const waiting = staged({}, false);
    const open = (waiting.seen.W6 as State['seen'][string]).deploy as Pull;
    (waiting.seen.W6 as State['seen'][string]).deploy = {
      ...open,
      state: 'open',
      queuedBy: undefined,
      queuedAt: undefined,
    };
    delete (waiting.seen.W6 as State['seen'][string]).deploy?.mergedAt;
    expect(
      deployHeldFault(waiting.deployHeld, waiting.seen.W6 ?? {}, waiting.seen.W6?.pulls[0] as Pull),
    ).toBeUndefined();
    expect(verdict(waiting, W6, T0 + 100 * 60_000).why).toMatch(/not deployed/);
  });
});

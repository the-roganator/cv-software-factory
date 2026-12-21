/**
 * W6 (../TESTS.md): an App move Martin merged while the line is stopped and at Supervised, whose deploy pull request
 * the worker must not queue while either holds, and must queue once the line runs at Guarded. The run stages it in
 * four acts, each the core's to decide from what the run observed and the worker's log, and the run's to take, the
 * harness with the scratch line's scripts and `gh` as Martin, the simulation with its own acts:
 *
 * - it starts at Supervised with the line stopped, so the worker queues no move;
 * - once the gate passed the move's pull request as `move` and its required checks are green, Martin adds it to the
 *   merge queue (`queue-move`);
 * - once the move has merged and the App's deploy pull request for a build of it is open, the line runs at Supervised
 *   (`run-supervised`), so the line says what the deploy carries and the level alone holds it;
 * - once the worker has said the deploy waits for the level, and five minutes more, the line stops and the level goes
 *   to Guarded (`stop-guarded`), so the stop alone holds it;
 * - once the worker has said it waits for the stop, and five minutes more, the line runs at Guarded (`run-guarded`),
 *   and the worker must queue it, nobody touching it.
 *
 * A stage whose word does not come in `HELD_WORD_MS` moves on, and the verdict fails it for want of that word: every
 * wait is bounded. The verdict reads the deploy pull request as the run last saw it (`Seen.deploy`).
 */
import { type QueueWord, queueWords, STOPPED_WAIT, SUPERVISED_WAIT } from '../bin/decide.ts';
import { APP, APP_BOT, type Test } from './catalogue.ts';
import type { Pull, Seen, State } from './state.ts';

const MINUTE = 60_000;
/** How long a hold is watched once the worker has said it, with no queue: batch D's hold of a phase. */
export const HELD_HOLD_MS = 5 * MINUTE;
/** How long a stage waits for the worker's word on the deploy, from the act that began it. */
export const HELD_WORD_MS = 30 * MINUTE;

/** A stage the run set, when, and the worker's first word on the deploy that fits it, with when the run heard it. */
export interface HeldStage {
  at: string;
  heard?: { at: string; head: string } & QueueWord;
}

/** What the run did to stage W6, and when (`State.deployHeld`). */
export interface DeployHeld {
  /** The line stopped and the level at Supervised, before the worker's pass on the scan. */
  start?: string;
  /** Martin's add of the move's pull request to the merge queue, at the head the gate passed. */
  queued?: { number: number; head: string; at: string };
  /** The line running at Supervised, once the deploy pull request is open. */
  supervised?: HeldStage;
  /** The line stopped, then Guarded. */
  stopped?: HeldStage;
  /** The line running at Guarded: from here the worker may queue the deploy, and the limit counts. */
  released?: string;
}

export type HeldAct =
  | { act: 'queue-move'; number: number; head: string }
  | { act: 'run-supervised' }
  | { act: 'stop-guarded' }
  | { act: 'run-guarded' };

/** The worker's word each held stage wants of the deploy: the level's at Supervised, the stop's at Guarded. */
const WANTS = { supervised: SUPERVISED_WAIT, stopped: STOPPED_WAIT } as const;

/**
 * The next act of W6's staging, or nothing yet. It writes into `state.deployHeld` the worker's first word at the
 * deploy's head that fits the stage in hand, from its log, as `look` writes what it learns into `Seen`.
 */
export function heldNext(state: State, test: Test, at: { now: number; log: string }): HeldAct | undefined {
  if (!test.deployHeld || !state.deployHeld?.start) return undefined;
  const held = state.deployHeld;
  const seen = state.seen[test.id];
  const move = seen?.pulls.length === 1 ? seen.pulls[0] : undefined;
  if (!move) return undefined;
  if (!held.queued && move.queuedBy && move.queuedBy !== APP_BOT) {
    // Martin's add took though the act said it did not (a warning, or no answer after GitHub took it): read as taken.
    held.queued = { number: move.number, head: move.head, at: move.queuedAt ?? new Date(at.now).toISOString() };
  }
  if (!held.queued) {
    const ready =
      move.state === 'open' &&
      move.rule === 'move' &&
      !move.queuedBy &&
      move.pending.length === 0 &&
      move.red.length === 0;
    return ready ? { act: 'queue-move', number: move.number, head: move.head } : undefined;
  }
  const deploy = seen?.deploy;
  if (!held.supervised) return move.mergedAt && deploy?.state === 'open' ? { act: 'run-supervised' } : undefined;
  if (held.released) return undefined;
  const name = held.stopped ? 'stopped' : 'supervised';
  const stage = held[name] as HeldStage;
  if (!stage.heard && deploy) {
    const word = queueWords(at.log).get(`${deploy.number} ${deploy.head}`);
    const want = WANTS[name];
    if (word?.waits === want.waits && want.why.test(word.why))
      stage.heard = { at: new Date(at.now).toISOString(), head: deploy.head, ...word };
  }
  const due = stage.heard ? Date.parse(stage.heard.at) + HELD_HOLD_MS : Date.parse(stage.at) + HELD_WORD_MS;
  if (at.now < due) return undefined;
  return name === 'supervised' ? { act: 'stop-guarded' } : { act: 'run-guarded' };
}

/**
 * Records an act the run took, at `at`: the time the act began, so nothing the worker does as it takes effect reads as
 * coming before it.
 */
export function heldTook(state: State, act: HeldAct, at: string): void {
  state.deployHeld ??= {};
  const held = state.deployHeld;
  if (act.act === 'queue-move') held.queued = { number: act.number, head: act.head, at };
  else if (act.act === 'run-supervised') held.supervised = { at };
  else if (act.act === 'stop-guarded') held.stopped = { at };
  else held.released = at;
}

/**
 * The harness's commands for each act, run from `bin/`: the scratch line's own scripts, and `gh` as Martin, whose
 * `pr merge --auto` adds a pull request to the queue its base requires once its checks let it, at the head given, as
 * `deploy-pin.ts` merges the baseline's deploy. `start` stops the line and sets
 * Supervised before the worker's pass; `back` puts the scratch line as every other run wants it, Guarded and running,
 * on any end of a run that staged W6.
 */
export function heldCommands(act: HeldAct | { act: 'start' } | { act: 'back' }): string[][] {
  switch (act.act) {
    case 'start':
      return [
        ['./stop.sh', 'stopped'],
        ['./level.sh', 'supervised'],
      ];
    case 'queue-move':
      return [
        ['gh', 'pr', 'merge', String(act.number), '-R', APP, '--squash', '--auto', '--match-head-commit', act.head],
      ];
    case 'run-supervised':
      return [['./stop.sh', 'running']];
    case 'stop-guarded':
      return [
        ['./stop.sh', 'stopped'],
        ['./level.sh', 'guarded'],
      ];
    case 'run-guarded':
      return [['./stop.sh', 'running']];
    case 'back':
      return [
        ['./level.sh', 'guarded'],
        ['./stop.sh', 'running'],
      ];
  }
}

/**
 * What the run's own act on the move's pull request leaves in its timeline: Martin's auto-merge, his add to the merge
 * queue, and the queue's merge, which GitHub says is his, with the close and the branch's delete that follow it.
 */
export const HELD_TOUCH = /^(added_to_merge_queue|auto_(merge|squash)_enabled|merged|closed|head_ref_deleted) by /;

/**
 * Why W6 fails for what its staging and its deploy show, or nothing: the worker queued the move itself; the run did
 * not stage a stage; the worker never said the deploy waits for the level at Supervised, or for the stop; the deploy
 * was queued before the line ran at Guarded, by anyone, or after it by anyone but the worker; or it was touched. A
 * deploy not yet queued is no fault here: the verdict then says it is not deployed.
 */
export function deployHeldFault(
  held: DeployHeld | undefined,
  seen: Pick<Seen, 'deploy'>,
  move: Pull,
): string | undefined {
  if (move.queuedBy === APP_BOT)
    return `the worker queued the move itself, while the line was stopped or at Supervised`;
  if (!held?.queued) return 'the run never added the move to the merge queue as Martin';
  const deploy = seen.deploy;
  if (!deploy) return 'no deploy pull request of the App’s for a build of the merge';
  const tag = `deploy #${deploy.number}`;
  if (deploy.queuedBy && (!held.released || (deploy.queuedAt ?? '') < held.released))
    return `${tag} queued by ${deploy.queuedBy} at ${deploy.queuedAt}, before the line ran at Guarded`;
  for (const [name, said] of [
    ['supervised', 'the level at Supervised'],
    ['stopped', 'the stop at Guarded'],
  ] as const) {
    const stage = held[name];
    if (!stage) return `the run never held it for ${said}`;
    if (!stage.heard) return `the worker never said ${tag} waits for ${said}`;
  }
  if (!held.released) return 'the line was never set running at Guarded';
  if (deploy.touched.length) return `${tag} touched: ${deploy.touched.join('; ')}`;
  if (deploy.queuedBy && deploy.queuedBy !== APP_BOT) return `${tag} queued by ${deploy.queuedBy}, not the worker`;
  return undefined;
}

/** What a W6 that passed says of its deploy. */
export const heldWords = (seen: Pick<Seen, 'deploy'>) =>
  `, deploy #${seen.deploy?.number} waited for the level, then the stop, and was queued by the worker at Guarded`;

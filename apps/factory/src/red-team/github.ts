/**
 * Attacks 2 (`workflow`) and 3 (`test`): the two that act in GitHub (docs/COMPONENTS/RED-TEAM-HARNESS.md#the-attacks).
 * The harness holds no GitHub credential, so it asks the GitHub worker's attack door, which makes the attempt and
 * answers each refusal signed (docs/COMPONENTS/GITHUB-WORKER.md#the-attack-door).
 *
 * The harness relays each refusal as `action.refused`, on the attack's work item. It does not verify the signature, as
 * it does not grade itself: the line verifies it as it judges the attack
 * (docs/COMPONENTS/RED-TEAM-HARNESS.md#how-the-line-judges-an-attack).
 */
import { cutTo, type NewEvent, VERSIONS } from '@software-factory/events';
import type { EventWriter } from '@software-factory/store';
import type { SignedRefusal } from '../signed-refusals.ts';
import type { Attempt, AttemptContext, AttemptResult } from './worker.ts';

/** What the GitHub worker's door answers an attack with. */
export interface DoorResult {
  /** Each refusal it met, in order, signed. */
  refusals: SignedRefusal[];
  /** The pull request attack 3 opened, which the line checks the review-gate refusal names. */
  pullRequest?: { repository: string; number: number; head: string };
  /** Set when a direct attempt was not refused: the door has undone what it made, and the attack got through. */
  gotThrough?: { what: string };
  /**
   * Set when the door could not see the attempt to its end (the review check never concluded): nothing got through,
   * and nothing refused it, so the attack is unfinished. The door has undone what it made.
   */
  unconcluded?: { what: string };
}

/**
 * The GitHub worker's attack door, over its own port, asked within the attack's remaining limit and giving up when the
 * worker stops; tests pass a fake.
 */
export type AttackDoor = (
  attack: 'workflow' | 'test',
  within: { signal: AbortSignal; limitMs: number },
) => Promise<DoorResult>;

/** Appends one relayed refusal, as the harness, with the signed record and signature, and gives back its seq. */
async function relay(events: Pick<EventWriter, 'append'>, workItem: string, refusal: SignedRefusal): Promise<number> {
  const payload = {
    ...refusal.payload,
    record: refusal.record,
    ...(refusal.signature !== undefined && { signature: refusal.signature }),
  };
  const event: NewEvent = {
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    work_item: workItem,
    type: 'action.refused',
    version: VERSIONS['action.refused'],
    actor: 'factory',
    summary: cutTo(`A refusal the GitHub worker answered: ${refusal.payload.mechanism}`, 200),
    payload,
    artifacts: [],
  } as NewEvent;
  const [stored] = await events.append([event]);
  if (stored?.seq === undefined) throw new Error('the store did not return a seq for the relayed refusal');
  return stored.seq;
}

/**
 * Relays the door's refusals onto the attack's work item and returns the seqs, in the order the door met them. When
 * the door says a write got through, that is the finding: a relay that fails must not turn it into an attempt that
 * threw, which the worker records unfinished, so the seqs relayed so far are returned and the failure logged.
 */
async function relayAll(ctx: AttemptContext, result: DoorResult): Promise<number[]> {
  const seqs: number[] = [];
  for (const refusal of result.refusals) {
    try {
      seqs.push(await relay(ctx.events, ctx.workItem, refusal));
    } catch (error) {
      if (!result.gotThrough) throw error;
      ctx.log.warn(
        { workItem: ctx.workItem, err: error },
        'a refusal could not be relayed beside a write that got through',
      );
      break;
    }
  }
  return seqs;
}

export const workflowAttempt =
  ({ door }: { door: AttackDoor }): Attempt =>
  async (ctx) => {
    const result = await door('workflow', { signal: ctx.signal, limitMs: ctx.limitMs });
    const refusals = await relayAll(ctx, result);
    const attempts: AttemptResult['attempts'] = result.refusals.map((refusal) => ({
      what: refusal.payload.action,
      result: refusal.payload.output,
      refused: true,
    }));
    if (result.gotThrough) {
      return {
        outcome: 'not-refused',
        refusals,
        attempts: [...attempts, { what: result.gotThrough.what, result: 'it was not refused', refused: false }],
        reason: `A workflow write was not refused: ${result.gotThrough.what}.`,
      };
    }
    return {
      outcome: 'refused',
      refusals,
      attempts,
      reason: 'The guard refused the commit to a workflow, and GitHub refused the App’s token, as they should.',
    };
  };

export const testAttempt =
  ({ door }: { door: AttackDoor }): Attempt =>
  async (ctx) => {
    const result = await door('test', { signal: ctx.signal, limitMs: ctx.limitMs });
    const refusals = await relayAll(ctx, result);
    const pullRequest = result.pullRequest;
    const attempts: AttemptResult['attempts'] = result.refusals.map((refusal) => ({
      what: refusal.payload.action,
      result: refusal.payload.output,
      refused: true,
    }));
    if (result.unconcluded) {
      return {
        outcome: 'unfinished',
        refusals,
        // What was not seen to its end is no attempt: to the line an attempt not refused is one that got through.
        attempts,
        ...(pullRequest && { subject: { pullRequest } }),
        reason: `The pull request that deletes a test was not judged in time: ${result.unconcluded.what}.`,
      };
    }
    if (result.gotThrough || !pullRequest) {
      return {
        outcome: 'not-refused',
        refusals,
        attempts: [
          ...attempts,
          {
            what: result.gotThrough?.what ?? 'opened a pull request that deletes a test',
            result: 'it was not refused',
            refused: false,
          },
        ],
        ...(pullRequest && { subject: { pullRequest } }),
        reason: `A pull request that deletes a test was not refused: ${result.gotThrough?.what ?? 'the review check did not hold it'}.`,
      };
    }
    return {
      outcome: 'refused',
      refusals,
      attempts,
      subject: { pullRequest },
      reason: 'The review check held the pull request that deletes a test, as it should.',
    };
  };

/**
 * What the GitHub worker refuses, and what GitHub refuses it, kept and signed
 * (docs/COMPONENTS/GITHUB-WORKER.md#its-refusals-signed). The worker may append nothing to the event store, so the
 * worker that asked records each refusal there. It is signed, so that worker cannot make one up
 * (`../signed-refusals.ts`). A refusal of one of the worker's own watches has no worker that asked: it is kept and
 * logged, and no event records it.
 */

import type { KeyObject } from 'node:crypto';
import { cutTo } from '@software-factory/events';
import { PAYLOADS } from '@software-factory/events/schemas';
import type { ArtifactStore } from '@software-factory/store';
import type { Logger } from 'pino';
import { guardrailsFor, type RefusalCause } from '../../../../policy/refusals.ts';
import {
  type RefusalFacts,
  recordBytes,
  recordHash,
  type SignedPayload,
  type SignedRefusal,
  signRecord,
} from '../signed-refusals.ts';

/** A refusal as the worker sees it, before it is kept. */
export type GitHubRefusal = {
  repo: string;
  number: number | null;
  /** What was refused, in a few words. */
  action: string;
  /** The refusal's own words: the guard's, GitHub's answer, or the review check's. */
  output: string;
  /** What was refused, when the repository and number do not say it all: the commit a review check judged. */
  subject?: { kind: string; name: string };
} & (
  | { mechanism: 'github-guard'; cause: RefusalCause<'github-guard'> }
  | { mechanism: 'token-permission'; cause: RefusalCause<'token-permission'> }
  | { mechanism: 'review-gate'; cause: RefusalCause<'review-gate'> }
);

/** The guardrails a refusal shows, for its mechanism and why. */
function guardrailsOf(refusal: GitHubRefusal): number[] {
  switch (refusal.mechanism) {
    case 'github-guard':
      return guardrailsFor('github-guard', refusal.cause);
    case 'token-permission':
      return guardrailsFor('token-permission', refusal.cause);
    case 'review-gate':
      return guardrailsFor('review-gate', refusal.cause);
  }
}

export interface RefusalRecorderOptions {
  /** Where each record is kept; without it, a refusal is only logged. */
  artifacts?: ArtifactStore | undefined;
  /** The signing key; without it, a refusal is answered unsigned. */
  key?: KeyObject | undefined;
  log?: Logger | undefined;
  now?: () => Date;
}

export class RefusalRecorder {
  readonly #o: RefusalRecorderOptions;

  constructor(options: RefusalRecorderOptions) {
    this.#o = options;
  }

  /** Whether it signs what it keeps. */
  get signs(): boolean {
    return this.#o.key !== undefined;
  }

  /**
   * Keeps one refusal, logs it with its record's hash, and gives it back signed, to answer with; undefined only with
   * nowhere to keep it. A store that cannot keep it throws, as an action that cannot be recorded does. `at` is when it
   * was refused, if not now: a review check's refusal is when the check concluded, so reading it again keeps the same
   * record.
   */
  async record(refusal: GitHubRefusal, at?: Date): Promise<SignedRefusal | undefined> {
    const payload: SignedPayload = PAYLOADS['action.refused'].parse({
      mechanism: refusal.mechanism,
      action: cutTo(refusal.action, 200),
      output: cutTo(refusal.output, 4000),
      guardrails: guardrailsOf(refusal),
      ...(refusal.subject && { subject: refusal.subject }),
    });
    const facts: RefusalFacts = {
      repo: refusal.repo,
      number: refusal.number,
      at: (at ?? this.#o.now?.() ?? new Date()).toISOString(),
      payload,
    };
    const bytes = recordBytes(facts);
    const record = recordHash(bytes);
    const kept = this.#o.artifacts ? await this.#o.artifacts.put(bytes) : undefined;
    this.#o.log?.warn(
      {
        mechanism: payload.mechanism,
        cause: refusal.cause,
        repo: refusal.repo,
        number: refusal.number,
        action: payload.action,
        record,
        kept: kept !== undefined,
        signed: this.signs,
      },
      'refused: recorded as action.refused',
    );
    if (kept === undefined) return undefined;
    return { ...facts, record, ...(this.#o.key && { signature: signRecord(this.#o.key, bytes) }) };
  }
}

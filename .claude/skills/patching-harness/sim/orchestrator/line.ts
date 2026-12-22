/**
 * The line's runners, in the simulation (`Steps`, as `apps/factory/src/line/worker.ts` asks them). The line takes no
 * move (the App makes every move, in both repositories), so no app test of `TESTS.md` stands on a step of the line's,
 * and every step it might start would need a model: each fails, saying so, and no call is recorded, so no step spends.
 * A step the line stops before it ends is stopped.
 */
import type { StepOutcome, StepRequest } from '../../../../../apps/factory/src/runners/steps.ts';
import type { Logger } from './deps.ts';

export interface SimStepsOptions {
  /** A job's name, as the runners name it (`runners/jobs.ts`'s `jobName`). */
  jobName: (agent: string, workItem: string, round: number, attempt?: number) => string;
  log: Logger;
}

/** The runners' `Steps`, as the simulation runs them. */
export class SimSteps {
  readonly #o: SimStepsOptions;
  /** Every step asked, in order, for a scenario's account of the run. */
  readonly requests: StepRequest[] = [];

  constructor(options: SimStepsOptions) {
    this.#o = options;
  }

  async run(request: StepRequest): Promise<StepOutcome> {
    const job = this.#o.jobName(request.agent, request.workItem, request.round, request.attempt ?? 1);
    if (request.signal?.aborted) return { kind: 'stopped', job };
    this.requests.push(request);
    this.#o.log.warn({ job, workItem: request.workItem, agent: request.agent }, 'the simulation runs no model');
    return { kind: 'failed', job, reason: `The simulation has no ${request.agent}: it would need a model.` };
  }

  async finish(_workItem: string): Promise<void> {}

  async cancel(): Promise<void> {}
}

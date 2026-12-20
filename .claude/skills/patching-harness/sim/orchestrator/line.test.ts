import { describe, expect, it } from 'vitest';
import type { StepRequest } from '../../../../../apps/factory/src/runners/steps.ts';
import { pino } from './deps.ts';
import { SimSteps } from './line.ts';

const steps = () =>
  new SimSteps({ jobName: (agent, item, round) => `${agent}-${item}-${round}`, log: pino({ level: 'silent' }) });
const request = (extra: Partial<StepRequest> = {}) =>
  ({
    agent: 'coder',
    workItem: '7',
    round: 1,
    repository: 'o/r',
    commit: 'c',
    prompt: 'p',
    maxTurns: 1,
    ...extra,
  }) as StepRequest;

describe("the simulation's runners", () => {
  it('fail every step, which would need a model, and record it', async () => {
    const s = steps();
    expect(await s.run(request())).toEqual({
      kind: 'failed',
      job: 'coder-7-1',
      reason: 'The simulation has no coder: it would need a model.',
    });
    expect(s.requests).toHaveLength(1);
  });

  it('stop a step the line stopped before it began', async () => {
    const stop = new AbortController();
    stop.abort();
    expect(await steps().run(request({ signal: stop.signal }))).toEqual({ kind: 'stopped', job: 'coder-7-1' });
  });
});

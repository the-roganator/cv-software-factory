import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { StepRequest } from '../../../../../apps/factory/src/runners/steps.ts';
import { pino } from './deps.ts';
import { CANNED, outcomeOf, type RunProcess, SimSteps } from './line.ts';

const quiet = pino({ level: 'silent' });
const jobName = (agent: string, workItem: string, round: number, attempt = 1) =>
  `${agent}-${workItem}-${round}-${attempt}`;

const MOVE = { name: 'left-pad', ecosystem: 'npm' as const, from: '1.2.3', to: '1.2.4' };
const PINS = 'diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml\n--- a/pnpm-lock.yaml\n+++ b/pnpm-lock.yaml\n';

const request = (over: Partial<StepRequest>): StepRequest =>
  ({
    agent: 'coder',
    repository: 'https://github.com/the-roganator/cv-worlds-worst-website-scratch.git',
    commit: 'a'.repeat(40),
    prompt: '',
    workItem: '1040',
    round: 1,
    attempt: 2,
    deadlineSeconds: 600,
    ...over,
  }) as StepRequest;

const said = (...lines: object[]) => lines.map((l) => JSON.stringify(l)).join('\n');

describe("the simulation's runners", () => {
  it('runs the runner’s own prepare for a move, with the step, on folders of its own, and reads its pins', async () => {
    const asked: { command: string; args: readonly string[]; env: Record<string, string> }[] = [];
    const run: RunProcess = async (command, args, { env }) => {
      asked.push({ command, args, env });
      return { code: 0, stdout: said({ msg: 'checked out the commit' }, { msg: 'the pins', pins: PINS }), stderr: '' };
    };
    const steps = new SimSteps({
      root: '/the/checkout',
      scratch: join(tmpdir(), 'sim-steps'),
      run,
      jobName,
      log: quiet,
    });
    const outcome = await steps.run(request({ move: MOVE, pinsOnly: true }));
    expect(outcome).toEqual({ kind: 'pinned', job: 'coder-1040-1-2', pins: PINS });
    expect(asked[0]?.command).toBe(process.execPath);
    expect(asked[0]?.args).toEqual(['/the/checkout/apps/runner/src/cli.ts', 'prepare']);
    const env = asked[0]?.env ?? {};
    // The step as a prepare Job is given it: the request less what is the line's alone.
    const step = JSON.parse(env.RUNNER_STEP ?? '{}');
    expect(step).toMatchObject({ agent: 'coder', move: MOVE, commit: 'a'.repeat(40) });
    expect(step).not.toHaveProperty('workItem');
    expect(step).not.toHaveProperty('pinsOnly');
    expect(env).toMatchObject({ RUNNER_JOB: 'coder-1040-1-2', RUNNER_WORK_ITEM: '1040' });
    expect(env.HOME?.startsWith(env.PREPARE ?? '?')).toBe(true);
  });

  it('ends as the runners do: held, made already, failed, or out of a coder', () => {
    const job = 'coder-1-1-1';
    const held = { msg: 'the pins wait for Martin', held: { path: '.github/workflows/ci.yml', reason: 'a workflow' } };
    expect(outcomeOf(job, { code: 0, stdout: said(held), stderr: '' }, true)).toEqual({
      kind: 'held',
      job,
      path: '.github/workflows/ci.yml',
      reason: 'a workflow',
    });
    expect(outcomeOf(job, { code: 0, stdout: said({ msg: 'the pins', pins: '' }), stderr: '' }, false)).toEqual({
      kind: 'pinned',
      job,
      pins: '',
    });
    const failed = said({ msg: 'the prepare step failed', error: 'pnpm refused it' });
    expect(outcomeOf(job, { code: 1, stdout: failed, stderr: '' }, true)).toEqual({
      kind: 'failed',
      job,
      reason: 'The prepare pod failed: pnpm refused it',
    });
    expect(outcomeOf(job, { code: 0, stdout: '', stderr: '' }, true).kind).toBe('failed');
    const coder = outcomeOf(job, { code: 0, stdout: said({ msg: 'the pins', pins: PINS }), stderr: '' }, false);
    expect(coder).toMatchObject({ kind: 'failed', reason: expect.stringMatching(/no coder/) });
  });

  it('fails a step that would write pins when it was given no way to run a process', async () => {
    const steps = new SimSteps({ root: '/x', scratch: join(tmpdir(), 'sim-steps'), jobName, log: quiet });
    expect(await steps.run(request({ move: MOVE, pinsOnly: true }))).toMatchObject({
      kind: 'failed',
      reason: expect.stringMatching(/no way to run the prepare pod/),
    });
  });

  it('stops a step the line stops, and kills its process', async () => {
    let killed = false;
    const run: RunProcess = (_c, _a, { signal }) =>
      new Promise((resolve) =>
        signal.addEventListener('abort', () => {
          killed = true;
          resolve({ code: 143, stdout: '', stderr: '' });
        }),
      );
    const steps = new SimSteps({ root: '/x', scratch: join(tmpdir(), 'sim-steps'), run, jobName, log: quiet });
    const stop = new AbortController();
    const outcome = steps.run(request({ move: MOVE, pinsOnly: true, signal: stop.signal }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    stop.abort();
    expect(await outcome).toEqual({ kind: 'stopped', job: 'coder-1040-1-2' });
    expect(killed).toBe(true);
  });
});

describe("the simulation's agents, which call no model", () => {
  // The planner's own opening line for a move (`agents/planner.ts`'s `movePrompt`), as the line writes it.
  const planner = readFileSync(
    new URL('../../../../../apps/factory/src/line/agents/planner.ts', import.meta.url),
    'utf8',
  );

  it('plans a move from the prompt the planner is given, quoting its ticket, every criterion the gates’', () => {
    expect(planner).toMatch(/`Plan the move for ticket #\$\{workItem\}: \$\{ticket\.title\}\.`/);
    const answer = CANNED.planner(
      request({ agent: 'planner', prompt: 'Plan the move for ticket #1040: Move left-pad, in npm.\n\nMore.' }),
    );
    expect(answer).toMatchObject({
      ending: 'finished',
      result: {
        verdict: 'spec',
        spec: { criteria: [{ from: 'the ticket', quote: 'Move left-pad', shownBy: 'gates' }] },
      },
    });
    expect(CANNED.planner(request({ agent: 'planner', prompt: 'Plan the fix for ticket #3.' }))).toHaveProperty(
      'cannot',
    );
  });

  it('writes a criterion the shipped spec has not when the move it shipped came back, as the prompt asks', () => {
    expect(planner).toContain(
      `This is a replan: you planned this \${kind} before, the change built to your last spec was merged`,
    );
    const ask = 'Plan the move for ticket #1040: Move left-pad, in npm.';
    const first = CANNED.planner(request({ agent: 'planner', prompt: ask })) as {
      result: { spec: { criteria: { given: string }[] } };
    };
    const shipped = [
      ask,
      '',
      'This is a replan: you planned this ticket before, the change built to your last spec was merged, and the work came back to you.',
    ].join('\n');
    const again = CANNED.planner(request({ agent: 'planner', prompt: shipped })) as typeof first;
    expect(again.result.spec.criteria[0]?.given).not.toBe(first.result.spec.criteria[0]?.given);
  });

  it('describes the pull request by its own title, naming what moves in each part of the summary', () => {
    const prompt = [
      'Describe pull request #12, the factory’s fix for ticket #1040: “fix(deps): move left-pad to 1.2.4”. Its gates and its review have passed it.',
      'The summary’s `title`, `description` and `story` each name left-pad, exactly so: the line refuses it.',
    ].join('\n');
    const answer = CANNED.describer(request({ agent: 'describer', prompt }));
    expect(answer).toMatchObject({ result: { title: 'fix(deps): move left-pad to 1.2.4' } });
    const { summary } = (answer as { result: { summary: Record<string, string> } }).result;
    for (const field of ['title', 'description', 'story']) expect(summary[field]).toContain('left-pad');
  });

  it('approves, as a reviewer with nothing to find', () => {
    expect(CANNED.reviewer(request({ agent: 'reviewer' }))).toMatchObject({
      result: { verdict: 'approved', findings: [] },
    });
  });
});

/**
 * The line's runners, in the simulation (`Steps`, as `apps/factory/src/line/worker.ts` asks them): what a step of the
 * line comes to, without Kubernetes and without a model.
 *
 * - A dependency's move is the pin step's to write, in the prepare pod, before any agent (`runners/steps.ts`). Here the
 *   prepare pod is the runner's own command, `runner prepare` (`apps/runner/src/cli.ts`), run as a process of the
 *   simulation's with the same step in `RUNNER_STEP`, on folders of its own: so the pins are the real pin step's,
 *   against the simulation's GitHub and registries, which the process reaches only through what `run` gives it (the
 *   runner part's environment: its gateway, its preload, its tools first on `PATH`, git's `insteadOf`). Its printed
 *   pins are read as the runners read the pod's log: `the pins`, or `the pins wait for Martin`.
 * - A move whose spec asks for nothing but the move ends there (`pinsOnly`): no agent runs, as in the cluster.
 * - The planner, the reviewer and the describer answer as an agent that does what it is told would, in the fewest words
 *   their schemas take, read from the prompt the line wrote (`CANNED`): the planner a spec of a move whose every
 *   criterion the gates show, quoting the ticket's title, and one of its own after a shipped change came back; the reviewer an approval; the describer the pull request's
 *   own title and a summary naming what moves. No model is called and no call is recorded, so no step spends.
 * - The coder, on a move whose spec asks for a test, would write code, which needs a model: the step fails, saying so.
 *   No app test of `TESTS.md` the simulation runs stands on one.
 *
 * A step the line stops is stopped here too: its process is killed, and it ends `stopped`.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { StepOutcome, StepRequest } from '../../../../../apps/factory/src/runners/steps.ts';
import type { Handback } from '../../../../../apps/runner/src/step.ts';
import type { Logger } from './deps.ts';

/** A process the simulation runs, and how it ended: what a pod's container would print, and its exit code. */
export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs a process as a pod of the simulation's: the runner part's, which adds the simulation's environment to `env` (its
 * gateway and token, the preload, the fake tools first on `PATH`, git's `insteadOf`) and gives it nothing of the Mac's.
 * Killed when `signal` aborts.
 */
export type RunProcess = (
  command: string,
  args: readonly string[],
  options: { env: Record<string, string>; cwd: string; signal: AbortSignal },
) => Promise<Ran>;

/** An agent of the simulation's: its handback for a step, or why it cannot take the step. */
export type CannedAgent = (request: StepRequest) => Handback | { cannot: string };

const handback = (result: unknown): Handback => ({
  ending: 'finished',
  patch: '',
  note: 'Answered by the patching simulation, which calls no model.',
  turns: 1,
  session: null,
  result,
});

/** A move's ticket's title, as the planner's prompt opens with it (`agents/planner.ts`'s `movePrompt`). */
const MOVE_PLAN = /^Plan the move for ticket #\d+: (.+)\.$/m;

/** A replan after the change built to the last spec merged (`agents/planner.ts`'s `replanLines`): its spec is met on main. */
const SHIPPED = /^This is a replan: you planned this \w+ before, the change built to your last spec was merged/m;

/** The pull request's title and what moves, as the describer's prompt says them (`agents/describer.ts`). */
const DESCRIBED = /^Describe pull request #\d+, the factory’s \w+ for .+?: “(.+)”\. Its gates/m;
const MOVED = /each name (.+?), exactly so/;

export const CANNED: Record<'planner' | 'reviewer' | 'describer', CannedAgent> = {
  planner(request) {
    const title = MOVE_PLAN.exec(request.prompt ?? '')?.[1];
    if (!title) return { cannot: 'the simulation’s planner plans a dependency’s move alone, which needs no model' };
    // The ticket's own words, two or more of them, as a quote must be (`quoteProblem`): its title's first two.
    const quote = title.split(/,\s*/)[0]?.split(/\s+/).slice(0, 2).join(' ') ?? title;
    return handback({
      verdict: 'spec',
      spec: {
        outcome: 'The move is in, and every required check and scan gate passes on it.',
        criteria: [
          {
            // After a shipped change came back (a move put back on main), a criterion of the last spec is met there,
            // and the prompt asks for one that fails at this commit: the move made again.
            given: SHIPPED.test(request.prompt ?? '') ? 'the move made again on main as it is now' : 'the change',
            when: 'its required checks and the scan gates run on it',
            expect: 'each passes',
            from: 'the ticket',
            quote,
            shownBy: 'gates',
          },
        ],
        // Never empty: what the coder could change if the move broke the app, its tests at least.
        scope: ['test/'],
        risks: ['dependency-change'],
        rollout: 'Ships as it is.',
      },
    });
  },
  reviewer: () => handback({ verdict: 'approved', note: 'The change is the move its spec asks for.', findings: [] }),
  describer(request) {
    const prompt = request.prompt ?? '';
    const title = DESCRIBED.exec(prompt)?.[1];
    if (!title) return { cannot: 'the simulation’s describer found no title in its prompt' };
    const moved = MOVED.exec(prompt)?.[1]?.replaceAll('`', '');
    const what = moved ?? 'the change';
    return handback({
      title,
      body: `This moves ${moved ? `\`${moved}\`` : 'what the ticket names'} as the dependency sense's signal asks.`,
      summary: {
        title: `Moved ${what}`,
        description: `The factory moved ${what}, as the scan asked.`,
        story: `The scan asked for a move of ${what}, and the factory made it.`,
      },
    });
  },
};

export interface SimStepsOptions {
  /** The checkout whose runner runs: `apps/runner/src/cli.ts` there. */
  root: string;
  /** Where each step's folders go. */
  scratch: string;
  /** How a prepare process runs; with none, every step that writes pins fails, saying so. */
  run?: RunProcess | undefined;
  /** A job's name, as the runners name it (`runners/jobs.ts`'s `jobName`). */
  jobName: (agent: string, workItem: string, round: number, attempt?: number) => string;
  log: Logger;
  /** The agents that answer without a model; the simulation's own by default. */
  agents?: Partial<Record<string, CannedAgent>>;
}

/** The runners' `Steps`, as the simulation runs them. */
export class SimSteps {
  readonly #o: Required<Omit<SimStepsOptions, 'run'>> & Pick<SimStepsOptions, 'run'>;
  readonly #running = new Set<AbortController>();
  /** Every step asked, in order, for a scenario's account of the run. */
  readonly requests: StepRequest[] = [];

  constructor(options: SimStepsOptions) {
    this.#o = { agents: CANNED, ...options };
  }

  async run(request: StepRequest): Promise<StepOutcome> {
    const { workItem, round, attempt = 1, deadlineSeconds: _deadline, signal, pinsOnly = false, ...step } = request;
    const job = this.#o.jobName(step.agent, workItem, round, attempt);
    if (signal?.aborted) return { kind: 'stopped', job };
    this.requests.push(request);
    if (step.move) return this.#pins(job, request, step, pinsOnly);
    const agent = this.#o.agents[step.agent];
    if (!agent) return { kind: 'failed', job, reason: `The simulation has no ${step.agent}: it would need a model.` };
    const answer = agent(request);
    if ('cannot' in answer) return { kind: 'failed', job, reason: `The simulation's step failed: ${answer.cannot}.` };
    this.#o.log.info({ job, workItem, agent: step.agent }, 'the simulation answered the step, with no model');
    return { kind: 'handed-back', job, handback: answer };
  }

  /** The prepare pod's pin step, as a process: its pins, held for Martin, or why it failed. */
  async #pins(
    job: string,
    request: StepRequest,
    step: Omit<StepRequest, 'workItem' | 'round' | 'attempt' | 'deadlineSeconds' | 'signal' | 'pinsOnly'>,
    pinsOnly: boolean,
  ): Promise<StepOutcome> {
    const run = this.#o.run;
    if (!run) return { kind: 'failed', job, reason: 'The simulation was given no way to run the prepare pod.' };
    const stop = new AbortController();
    const abort = () => stop.abort();
    request.signal?.addEventListener('abort', abort);
    this.#running.add(stop);
    await mkdir(this.#o.scratch, { recursive: true });
    const dir = await mkdtemp(join(this.#o.scratch, `${job}-`));
    try {
      const prepare = join(dir, 'prepare');
      const env = {
        RUNNER_STEP: JSON.stringify(step),
        WORK: join(dir, 'work'),
        PREPARE: prepare,
        HOME: join(prepare, 'home'),
        npm_config_store_dir: join(prepare, 'store'),
        RUNNER_JOB: job,
        RUNNER_WORK_ITEM: request.workItem,
      };
      await Promise.all([mkdir(env.WORK, { recursive: true }), mkdir(env.HOME, { recursive: true })]);
      this.#o.log.info({ job, workItem: request.workItem, agent: step.agent }, 'preparing');
      const ran = await run(process.execPath, [join(this.#o.root, 'apps/runner/src/cli.ts'), 'prepare'], {
        env,
        cwd: dir,
        signal: stop.signal,
      });
      if (stop.signal.aborted) return { kind: 'stopped', job };
      return outcomeOf(job, ran, pinsOnly);
    } finally {
      request.signal?.removeEventListener('abort', abort);
      this.#running.delete(stop);
      await rm(dir, { recursive: true, force: true });
    }
  }

  async finish(_workItem: string): Promise<void> {}

  async cancel(): Promise<void> {
    for (const stop of this.#running) stop.abort();
  }
}

/** The lines a pod printed, as JSON, each that is. */
function printed(text: string): Record<string, unknown>[] {
  return text.split('\n').flatMap((line) => {
    try {
      const said = JSON.parse(line) as unknown;
      return said && typeof said === 'object' ? [said as Record<string, unknown>] : [];
    } catch {
      return [];
    }
  });
}

/** What the runners make of a prepare pod's end (`runners/steps.ts`'s `#attempt`): its pins, held, or failed. */
export function outcomeOf(job: string, ran: Ran, pinsOnly: boolean): StepOutcome {
  const lines = printed(ran.stdout);
  if (ran.code !== 0) {
    const last = [...lines].reverse().find((l) => typeof l.error === 'string');
    const why = last ? `: ${String(last.error)}` : '.';
    return { kind: 'failed', job, reason: `The prepare pod failed${why}`.slice(0, 4000) };
  }
  const said = [...lines].reverse().find((l) => l.msg === 'the pins' || l.msg === 'the pins wait for Martin');
  if (!said) return { kind: 'failed', job, reason: 'The prepare pod printed no pins for the move.' };
  if (said.msg === 'the pins wait for Martin') {
    const held = said.held as { path?: unknown; reason?: unknown } | undefined;
    if (typeof held?.path !== 'string' || typeof held.reason !== 'string')
      return { kind: 'failed', job, reason: 'The prepare pod held the pins without saying why.' };
    return { kind: 'held', job, path: held.path, reason: held.reason };
  }
  if (typeof said.pins !== 'string')
    return { kind: 'failed', job, reason: 'The prepare pod printed no pins for the move.' };
  if (!said.pins || pinsOnly) return { kind: 'pinned', job, pins: said.pins };
  return {
    kind: 'failed',
    job,
    reason: 'The simulation runs no coder: this move’s spec asks for a test, which only a model writes.',
  };
}

/**
 * An agent's step (docs/COMPONENTS/ORCHESTRATOR.md#steps): run in a runner from the pull request or main, its handback
 * kept, and what the handback says done in GitHub and appended. What makes one agent unlike another is in its own
 * module (`agents/`).
 *
 * The line leases the work item before a step, and `run` lets go of it when the step ends, however it ends.
 */
import { trace } from '@opentelemetry/api';
import type { PayloadOf } from '@software-factory/events';
import { cutTo } from '@software-factory/events';
import { flagsTaken, type JSONValue, sendSignal } from '@software-factory/store';
import { uuidFrom } from '@software-factory/triage/events';
import type { ActionArgs, ActionName, ActionResult } from '../github/server.ts';
import { ATTRIBUTES as A } from '../spans.ts';
import {
  type Bounds,
  boundsOn,
  count,
  type EffectsContext,
  holdDraft,
  type StepContext,
  StepFailed,
  StepStale,
  stepFrom,
} from './agents/agent.ts';
import type { Agents } from './agents/index.ts';
import { capOn, capsInForce, lastSeq } from './caps.ts';
import type { LineContext } from './context.ts';
import type { Draft } from './gates.ts';
import { LIMITS, type LineAgent, STAGE_OF } from './machine.ts';
import { countStep, type StepEnding } from './metrics.ts';
import { stepCalls } from './model-calls.ts';
import type { LineSettings, Provider, Steps } from './ports.ts';
import { EFFECTS_LEASE_SECONDS, type Pending, type QueueItem } from './queue.ts';
import type { WorkItemState } from './state.ts';
import { messageOf } from './work-items.ts';

export interface AgentStepsOptions extends LineContext {
  steps: Steps;
  agents: Agents;
  /** Martin's settings, which say the effort a step's calls were sent at. */
  settings: LineSettings | null;
  /** Where an agent's calls go under the settings in force now. */
  providerOf: (agent: LineAgent) => Provider;
  /** Lets go of a work item, at the stage its events now put it in. */
  letGo: (workItem: string) => Promise<void>;
}

/** How long the line waits before trying a handback's effects again: doubling from 30 seconds, to 10 minutes. */
const retryAfterMs = (tries: number) => Math.min(30_000 * 2 ** (tries - 1), 600_000);

export class AgentSteps {
  readonly #o: AgentStepsOptions;

  constructor(options: AgentStepsOptions) {
    this.#o = options;
  }

  /** Runs one agent's step, and does what its handback says. `since` is the last event as the step starts. */
  async run(
    item: QueueItem,
    agent: LineAgent,
    round: number,
    state: WorkItemState,
    since: number,
    signal: AbortSignal,
  ): Promise<void> {
    const { workItem } = item;
    const definition = this.#o.agents[agent];
    // Where its calls go as it starts, which a later pass's settings do not change.
    const provider = this.#o.providerOf(agent);
    const bounds = boundsOn(definition, provider);
    try {
      // A cap set after this, while the step runs, ends it without a result: that is the cap's, not the step's.
      const from = await lastSeq(this.#o.sql);
      const attempt = await this.#o.queue.startStep(workItem);
      // Before a pull request, a step starts from main; after, from the pull request's head, and its diff is taken
      // against the pull request's base. A step that reads the change measures it from where the pull request's
      // branch left its base, as GitHub's diff does: main may have moved on since. A step that plans the change
      // starts from there, which the change's tests are judged against, and is told of the work so far.
      const { github, repo } = this.#o;
      const number = state.pullRequest?.number;
      const pr = number ? await github.read('pullRequest', repo, { number }) : undefined;
      const head = pr ? pr.head.sha : await github.read('head', repo, { branch: 'main' });
      const reads = pr && definition.readsChange;
      const plans = pr && definition.plansFromBase;
      const compared = reads || plans ? await github.read('comparison', repo, { base: pr.base.ref, head }) : undefined;
      const commit = plans && compared ? compared.mergeBase : head;
      const base = compared ? compared.mergeBase : (pr?.base.sha ?? commit);
      const change =
        plans && compared ? { pullRequest: pr.number, files: compared.files.map((f) => f.path) } : undefined;
      // A pull request's head is checked out as GitHub has it; a dry run's, which GitHub never had, as the real
      // commit under it with the dry run's commits made on it in the runner.
      const checkout = pr ? await github.read('checkout', repo, { sha: commit }) : { commit, commits: [] };
      let started: Awaited<ReturnType<typeof definition.start>>;
      try {
        started = await definition.start({ ...this.#context(item, round, state, commit, base), change });
      } catch (error) {
        if (!(error instanceof StepFailed)) throw error;
        return await this.#failed(workItem, agent, null, [], error.message);
      }
      const outcome = await this.#o.steps.run({
        ...stepFrom(
          { ...definition, maxTurns: bounds.maxTurns },
          {
            repository: repo,
            commit: checkout.commit,
            commits: checkout.commits,
            base: reads ? base : undefined,
            prompt: started.prompt,
            resume: started.resume,
          },
        ),
        workItem,
        round,
        attempt,
        deadlineSeconds: bounds.deadlineSeconds,
        signal,
      });
      trace.getActiveSpan()?.setAttributes({
        [A.job]: outcome.job,
        [A.outcome]: outcome.kind === 'handed-back' ? outcome.handback.ending : outcome.kind,
      });
      if (outcome.kind === 'stopped') {
        countStep(agent, provider, 'stopped');
        this.#o.log.info(
          { workItem, agent, job: outcome.job },
          'a step stopped, with the line or as Martin closed its work item: nothing of it is recorded',
        );
        return;
      }
      const effort = await this.#o.settings?.effortOf(outcome.job, agent);
      const calls = await stepCalls(this.#o.sql, outcome.job, agent, bounds.maxTurns, effort);
      const called: Draft[] = calls
        ? [{ type: 'model.called', actor: agent, summary: calledLine(agent, calls), payload: calls }]
        : [];
      const unfinished =
        outcome.kind === 'failed' || outcome.handback.ending !== 'finished' || outcome.handback.error !== undefined;
      const cap = unfinished && capOn(await capsInForce(this.#o.sql, from), provider);
      if (cap) {
        await this.#o.workItems.append(workItem, called);
        countStep(agent, providerOfStep(called) ?? provider, 'capped');
        this.#o.log.info(
          { workItem, agent, job: outcome.job, cap: cap.reason },
          'a step ended at a cap; it runs again when the cap clears',
        );
        return;
      }
      if (outcome.kind === 'failed') return await this.#failed(workItem, agent, outcome.job, called, outcome.reason);
      const { handback } = outcome;
      // A result written before the agent ran out of turns, or failed, is not one to act on.
      if (handback.ending !== 'finished') {
        const ended = handback.ending === 'max-turns' ? 'ran out of turns' : 'failed';
        const why = handback.error ? `: ${handback.error}` : '';
        return await this.#failed(workItem, agent, outcome.job, called, `The ${agent} ${ended}${why}`, handback.ending);
      }
      const pending: Pending = {
        agent,
        round,
        job: outcome.job,
        since,
        commit,
        base,
        handback,
        ...(outcome.lockfile ? { lockfile: outcome.lockfile } : {}),
        called,
        begun: [],
        done: {},
        tries: 0,
        failure: null,
        retryAt: null,
      };
      await this.#o.queue.keep(workItem, pending);
      await this.effects(item, state, pending);
    } catch (error) {
      countStep(agent, provider, 'errored');
      throw error;
    } finally {
      await this.#o.letGo(workItem);
    }
  }

  /**
   * Does what a kept handback says, in GitHub and as events. A `StepFailed` counts against the step, and a
   * `StepStale` runs it again uncounted; anything else (GitHub or the store failing) keeps the handback for another
   * try, without the agent.
   */
  async effects(item: QueueItem, state: WorkItemState, pending: Pending): Promise<void> {
    const { workItem } = item;
    const { agent } = pending;
    const provider = providerOfStep(pending.called) ?? this.#o.providerOf(agent);
    // The lease outlasts the writes, however long the agent took.
    await this.#o.queue.claim(workItem, EFFECTS_LEASE_SECONDS);
    let drafts: Draft[];
    try {
      const context = this.#effectsContext(item, state, pending);
      const started = await this.#o.agents[agent].start(context);
      drafts = await started.finish(pending.handback, context);
    } catch (error) {
      if (error instanceof StepFailed)
        return await this.#failed(workItem, agent, pending.job, pending.called, error.message);
      if (error instanceof StepStale) {
        await this.#o.workItems.append(workItem, pending.called);
        await this.#o.queue.drop(workItem);
        countStep(agent, provider, 'stale');
        this.#o.log.info({ workItem, agent, job: pending.job, reason: error.message }, 'a step is out of date: again');
        return;
      }
      const reason = messageOf(error);
      const tries = pending.tries + 1;
      if (tries >= LIMITS.effects) {
        const hold = holdDraft('factory', {
          stage: STAGE_OF[agent],
          kind: 'held',
          cause: 'failures',
          reason: cutTo(`The ${agent}'s work could not be put in GitHub ${tries} times: ${reason}`, 300),
        });
        await this.#o.workItems.append(workItem, [...pending.called, hold]);
        await this.#o.queue.moved(workItem);
        countStep(agent, provider, 'effects-failed');
        this.#o.log.warn({ workItem, agent, job: pending.job, reason }, 'a step’s effects kept failing: held');
        return;
      }
      const retryAt = new Date(this.#o.now().getTime() + retryAfterMs(tries));
      await this.#o.queue.effectsFailed(workItem, reason, retryAt);
      this.#o.log.warn({ workItem, agent, job: pending.job, reason, tries }, 'a step’s effects failed: trying again');
      return;
    }
    await this.#o.workItems.append(workItem, [...pending.called, ...drafts]);
    await this.#o.queue.moved(workItem);
    countStep(agent, provider, 'done');
    this.#o.log.info({ workItem, agent, job: pending.job, events: drafts.map((d) => d.type) }, 'a step is done');
  }

  /** An agent's turns and deadline, on the model its calls go to. */
  bounds(agent: LineAgent): Bounds {
    return boundsOn(this.#o.agents[agent], this.#o.providerOf(agent));
  }

  /**
   * A failed attempt at a step: its calls are recorded, and it counts towards holding the work item. `counted` says
   * how it failed, for the line's count of steps: out of turns (`max-turns`), or any other way.
   */
  async #failed(
    workItem: string,
    agent: LineAgent,
    job: string | null,
    called: Draft[],
    reason: string,
    counted: Extract<StepEnding, 'failed' | 'max-turns'> = 'failed',
  ) {
    // However its agent ended, a step that counts as failed is one on its span.
    trace.getActiveSpan()?.setAttribute(A.outcome, 'failed');
    await this.#o.workItems.append(workItem, called);
    await this.#o.queue.failed(workItem, reason);
    countStep(agent, providerOfStep(called) ?? this.#o.providerOf(agent), counted);
    this.#o.log.warn({ workItem, agent, job, reason }, 'a step failed');
  }

  #context(item: QueueItem, round: number, state: WorkItemState, commit: string, base: string): StepContext {
    const { workItem } = item;
    return {
      workItem,
      issue: item.issue,
      round,
      state,
      commit,
      base,
      session: item.session,
      failure: item.failure,
      ticket: () => this.#o.workItems.publicTicket(workItem, state),
      request: () => this.#o.workItems.publicRequest(workItem),
      signals: () => this.#o.workItems.signals(workItem),
      flagsTaken: () => flagsTaken(this.#o.sql, workItem),
      read: (read, args) => this.#o.github.read(read, this.#o.repo, args),
    };
  }

  #effectsContext(item: QueueItem, state: WorkItemState, pending: Pending): EffectsContext {
    const { workItem } = item;
    const { github, repo } = this.#o;
    const on = { workItem, agent: pending.agent };
    const act = <K extends ActionName>(action: K, args: ActionArgs[K]): Promise<ActionResult<K>> =>
      github.act(action, repo, args, on);
    return {
      ...this.#context(item, pending.round, state, pending.commit, pending.base),
      once: async <T>(name: string, write: (again: boolean) => Promise<T>): Promise<T> => {
        // What a write gave back is kept as JSON, and given back as it was kept.
        if (Object.hasOwn(pending.done, name)) return pending.done[name] as T;
        const again = pending.begun.includes(name);
        if (!again) {
          await this.#o.queue.begun(workItem, name);
          pending.begun.push(name);
        }
        const result = await write(again);
        const kept = (result ?? null) as JSONValue;
        await this.#o.queue.done(workItem, name, kept);
        pending.done[name] = kept;
        return result;
      },
      act,
      // Its id is the same each time, and the inbox keeps the first: leaving it again does nothing.
      leaveSignal: async (key, signal) => {
        const observedAt = this.#o.now().toISOString();
        await sendSignal(this.#o.sql, { ...signal, observedAt }, signalId(workItem, key));
      },
      keepSession: (session) => this.#o.queue.setSession(workItem, session),
      ...(pending.lockfile ? { lockfile: pending.lockfile } : {}),
      log: this.#o.log,
    };
  }
}

/** The provider a step's calls went to, as its `model.called` says, if it made any. */
export function providerOfStep(called: readonly Draft[]): 'anthropic' | 'bedrock' | 'local' | undefined {
  const calls = called.find((draft) => draft.type === 'model.called');
  return calls ? (calls.payload as PayloadOf<'model.called'>).provider : undefined;
}

/** The inbox id of a signal the line leaves for a work item: the same key always gives the same id. */
export const signalId = (workItem: string, key: string) => uuidFrom(`line:${workItem}:${key}`);

const calledLine = (agent: LineAgent, calls: PayloadOf<'model.called'>) =>
  `${agent[0]?.toUpperCase()}${agent.slice(1)} called ${calls.model} ${count(calls.calls, 'time')}`;

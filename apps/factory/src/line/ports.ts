/**
 * What the line reaches outside its own store: the runners, the GitHub worker and Martin's settings, each as the line
 * uses it, so a test gives it a stand-in.
 */
import type { Effort, NewEvent } from '@software-factory/events';
import type {
  ActingFor,
  ActionArgs,
  ActionName,
  ActionResult,
  ReadArgs,
  ReadName,
  ReadResult,
} from '../github/server.ts';
import type { StepOutcome, StepRequest } from '../runners/steps.ts';
import type { LineAgent } from './machine.ts';

/** The runners, as the line uses them (`runners/steps.ts`). */
export interface Steps {
  run(request: StepRequest): Promise<StepOutcome>;
  finish(workItem: string): Promise<void>;
  cancel(): Promise<void>;
}

/** The GitHub worker, as the line uses it (`github/worker-client.ts`). */
export interface GitHubPort {
  /** `on` names the work item, and the agent, the action is for, for the worker's log of it. */
  act<K extends ActionName>(action: K, repo: string, args: ActionArgs[K], on?: ActingFor): Promise<ActionResult<K>>;
  read<K extends ReadName>(read: K, repo: string, args: ReadArgs[K]): Promise<ReadResult<K>>;
}

/** Where an agent's calls go. */
export type Provider = 'anthropic' | 'bedrock' | 'local';

/** Martin's settings, as the line reads them (`../settings.ts`): checked against policy, as the gateway checks them. */
export interface LineSettings {
  /** Where each agent's calls go now, and a work item's cap now. */
  now(): Promise<{ providerOf: (agent: LineAgent) => Provider; workItemLimitUsd: number }>;
  /** The effort a job's calls were sent at, if its agent was on Claude: the settings the gateway read for it. */
  effortOf(job: string, agent: LineAgent): Promise<Effort | undefined>;
  /**
   * Appends a spend hold only while the cap in force still holds the work item, read as the hold is appended, so a
   * save that raises the cap meanwhile is not missed; false, and nothing appended, when it no longer does.
   */
  holdForSpend?(hold: NewEvent, spentUsd: number): Promise<boolean>;
}

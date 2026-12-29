/**
 * The spans the factory starts itself, and the names of their attributes, so a work item can be followed through the
 * line, its runner's calls to the gateway, and the GitHub worker, in one trace
 * (docs/COMPONENTS/TELEMETRY.md#the-factorys-own-traces).
 *
 * The names are those the gateway's metrics, its `model call` log line and the store already use, in snake case, so a
 * dashboard reads a span, a series and a row alike.
 */
import { type Attributes, type Span, SpanStatusCode, trace } from '@opentelemetry/api';

export const ATTRIBUTES = {
  /** The work item, as the event store names it (`1001`). */
  workItem: 'work_item',
  /** The work items a release carries, or would. */
  workItems: 'work_items',
  /** The step's Kubernetes job, as its token names it (`coder-1001-1-3`). */
  job: 'job',
  /** The line's agent (`planner`, `coder`, `reviewer`, `describer`). */
  agent: 'agent',
  /** A release, as its events name it. */
  release: 'release',
  /** Whether what the span did was a dry run's (`LINE_MODE=dry-run`). */
  dryRun: 'dry_run',
  /**
   * How it ended. A step: `finished`, `max-turns`, `failed` or `stopped`. A look: `cleared`, `persists`, `unsure`,
   * `wait` or `hold`. A model call: `answered`, `replayed`, `refused` or `failed`, as `gateway_calls_total` counts it.
   */
  outcome: 'outcome',
  /** Why a model call was refused or failed. */
  reason: 'reason',
  /** Where the gateway sent a call: `anthropic` or `local`. */
  provider: 'provider',
  /** The model policy chose for the call, whatever the runner asked for. */
  model: 'model',
  inputTokens: 'input_tokens',
  outputTokens: 'output_tokens',
  cacheReadTokens: 'cache_read_tokens',
  cacheWriteTokens: 'cache_write_tokens',
  /** What the call cost, in US dollars: nothing for a replay. */
  costUsd: 'cost_usd',
} as const;

export const tracer = trace.getTracer('@software-factory/factory');

/**
 * Runs `work` inside a new span, as the active one, so what it calls is the span's children. A throw marks the span an
 * error; the span ends when `work` does.
 */
export function inSpan<T>(name: string, attributes: Attributes, work: (span: Span) => Promise<T>): Promise<T> {
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await work(span);
    } catch (error) {
      span.recordException(error as Error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: (error as Error)?.message });
      throw error;
    } finally {
      span.end();
    }
  });
}

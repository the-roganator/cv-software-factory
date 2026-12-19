/**
 * Whether the runner can run a workflow as GitHub would, checked before it runs anything of it: every expression
 * parses (no function or context the runner lacks), every step's shell is one it has, every action a step uses is one
 * it does natively with inputs that action has, and no job that runs for real asks for a container or services. A
 * stubbed job's steps are never run, so only what decides whether it runs and what it is called is checked of it.
 *
 * The runner checks each workflow it starts, and the drift test checks every workflow of the repository, so a change
 * to a workflow that the runner cannot follow fails on the Mac, naming the file, the line and the construct.
 */
import { ACTIONS, actionName } from './actions/index.ts';
import { type Where, WorkflowError } from './errors.ts';
import { parse, templates } from './expressions.ts';
import { shellCommand } from './steps.ts';
import { STUBBED, type StubRule, stubRule } from './stubs.ts';
import type { Located, Workflow } from './workflow.ts';

/** Every problem the runner has with a workflow; none when it can run it. */
export function problems(workflow: Workflow, stubbed: StubRule[] = STUBBED): WorkflowError[] {
  const out: WorkflowError[] = [];
  const attempt = (check: () => void) => {
    try {
      check();
    } catch (error) {
      if (error instanceof WorkflowError) out.push(error);
      else throw error;
    }
  };
  const text = (located: Located<unknown> | undefined) => {
    if (!located) return;
    walk(located.value, located.where);
  };
  const walk = (raw: unknown, where: Where) => {
    if (typeof raw === 'string') {
      attempt(() => {
        for (const source of templates(raw, where)) parse(source, where);
      });
    } else if (Array.isArray(raw)) for (const item of raw) walk(item, where);
    else if (raw && typeof raw === 'object') for (const item of Object.values(raw)) walk(item, where);
  };
  const condition = (located: Located<string> | undefined) => {
    if (!located) return;
    if (located.value.includes('${{')) text(located);
    else attempt(() => parse(located.value, located.where));
  };

  text(workflow.runName);
  if (workflow.concurrency) {
    text(workflow.concurrency.group);
    text(workflow.concurrency.cancelInProgress);
  }
  for (const value of Object.values(workflow.env)) text(value);
  for (const value of Object.values(workflow.on.get('workflow_call')?.outputs ?? {})) text(value);
  for (const job of workflow.jobs) {
    condition(job.if);
    text(job.name);
    text(job.runsOn);
    if (job.strategy) {
      text(job.strategy.matrix);
      text(job.strategy.failFast);
      text(job.strategy.maxParallel);
    }
    if (job.concurrency) {
      text(job.concurrency.group);
      text(job.concurrency.cancelInProgress);
    }
    if (stubRule(workflow.file, job.id, stubbed)) continue;
    text(job.environment);
    text(job.timeoutMinutes);
    text(job.continueOnError);
    for (const value of Object.values(job.outputs)) text(value);
    for (const value of Object.values(job.env)) text(value);
    for (const value of Object.values(job.with)) text(value);
    if (job.secrets && job.secrets !== 'inherit') for (const value of Object.values(job.secrets)) text(value);
    if (job.uses) {
      const uses = job.uses;
      if (!/^(\.\/|[^/\s]+\/[^/\s]+\/)\.github\/workflows\/[^@]+\.ya?ml(@\S+)?$/.test(uses.value)) {
        out.push(new WorkflowError(uses.where, `\`uses: ${uses.value}\` is no reusable workflow the runner can read`));
      }
      continue;
    }
    for (const unsupported of job.unsupported) {
      out.push(
        new WorkflowError(unsupported.where, `job \`${job.id}\`'s \`${unsupported.value}\` is not done by the runner`),
      );
    }
    for (const step of job.steps) {
      condition(step.if);
      text(step.name);
      text(step.run);
      text(step.workingDirectory);
      text(step.continueOnError);
      text(step.timeoutMinutes);
      for (const value of Object.values(step.env)) text(value);
      for (const value of Object.values(step.with)) text(value);
      if (step.run) {
        const shell = step.shell ?? job.defaults.shell ?? workflow.defaults.shell;
        attempt(() => shellCommand(shell?.value, shell?.where ?? step.where));
      }
      if (step.uses) {
        const uses = step.uses;
        const action = ACTIONS[actionName(uses.value)];
        if (!action) {
          out.push(new WorkflowError(uses.where, `the action \`${uses.value}\` is not one the runner does`));
          continue;
        }
        for (const [input, value] of Object.entries(step.with)) {
          if (!accepts(action.inputs, input)) {
            out.push(new WorkflowError(value.where, `the action \`${uses.value}\` has no input \`${input}\``));
          }
        }
      }
    }
  }
  return out;
}

/** Whether an action has an input: by name, or by a prefix its list ends with `*` (`permission-*`). */
export function accepts(inputs: string[], input: string): boolean {
  return inputs.some((name) => name === input || (name.endsWith('*') && input.startsWith(name.slice(0, -1))));
}

/** Throws the first problem the runner has with a workflow. */
export function assertSupported(workflow: Workflow, stubbed: StubRule[] = STUBBED) {
  const [first] = problems(workflow, stubbed);
  if (first) throw first;
}

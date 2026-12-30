/**
 * The planner: turns a ticket, or an improvement Martin asked for, into a spec the coder can be held to. Or it rejects
 * the work, or asks Martin a question, and the work item holds for him (docs/COMPONENTS/PLANNER.md).
 *
 * On a ticket it stops at a diagnosis: the coder reproduces the defect, by writing a failing test first. Anything else
 * it notices goes to triage as a finding (`findingSignal`), never into the spec.
 */
import type { InboxSignal, PayloadOf } from '@software-factory/events';
import type { Contradicted } from '../../gates/contradicts.ts';
import { testsIn } from '../../gates/tests.ts';
import { askedOf, count, defineAgent, type EffectsContext, holdDraft, StepFailed } from './agent.ts';
import { routeOf } from './evidence.ts';
import { asksMartin, type PlannerInput, plannerPrompt, sourcesOf } from './planner-prompt.ts';
import { type PlannerFinding, type PlannerResult, plannerResult } from './planner-result.ts';

/**
 * A spec with the tag that says it changes an existing test's assertions, if it names a test it contradicts and the
 * planner did not tag it so. The line adds it: the tag follows from the list, whatever the planner wrote.
 */
export function tagged(spec: PayloadOf<'spec.written'>): PayloadOf<'spec.written'> {
  if (!spec.contradicts?.length || spec.risks.includes('test-loosening')) return spec;
  return { ...spec, risks: ['test-loosening', ...spec.risks] };
}

/**
 * The tests a spec names that are not in their files at the commit, as test integrity will read the base: each file
 * read through the GitHub worker. A file it cannot read as text is left to the gate, which reports an entry that
 * names no test in the base; a file that is not there names no test at all.
 */
export async function missingTests(
  contradicts: readonly Contradicted[],
  read: (path: string) => Promise<{ found: false } | { found: true; text: string | null }>,
): Promise<string[]> {
  const files = [...new Set(contradicts.map((entry) => entry.file))];
  const reads = await Promise.all(files.map(async (file) => [file, await read(file)] as const));
  const missing: string[] = [];
  for (const [file, at] of reads) {
    if (at.found && at.text === null) continue;
    const names = new Set(at.found && at.text !== null ? testsIn(at.text).map((t) => t.name) : []);
    for (const entry of contradicts) {
      if (entry.file !== file || names.has(entry.test)) continue;
      missing.push(at.found ? `${file} has no test named “${entry.test}”` : `there is no file ${file}`);
    }
  }
  return missing;
}

/** Refuses a spec that names a test its file does not have at the step's commit. */
async function checkContradicted(spec: PayloadOf<'spec.written'>, context: EffectsContext): Promise<void> {
  if (!spec.contradicts?.length) return;
  const missing = await missingTests(spec.contradicts, (path) => context.read('file', { ref: context.commit, path }));
  if (missing.length) {
    const said = missing.slice(0, 3).join('; ');
    throw new StepFailed(
      `The planner’s spec names tests it contradicts that are not there at ${context.commit.slice(0, 7)}: ${said}. Name each by its file and its full name, as the file has it`,
    );
  }
}

/**
 * A planner's finding as a signal for triage's inbox: its own source, with its words where a report's are, which no
 * public view and no generative agent reads. It names the ticket being planned and the commit the planner read.
 */
export function findingSignal(
  found: PlannerFinding,
  workItem: string,
  commit: string,
): Omit<InboxSignal, 'observedAt'> {
  return {
    sense: 'planner',
    check: `planning ticket #${workItem}`,
    route: routeOf(found.route),
    version: commit,
    report: { page: routeOf(found.page), text: found.text },
    planning: workItem,
    artifacts: [],
  };
}

export const planner = defineAgent<PlannerInput, PlannerResult>({
  agent: 'planner',
  maxTurns: 30,
  deadlineSeconds: 15 * 60,
  plansFromBase: true,
  input: async ({ workItem, state, commit, failure, ticket, request, signals, read, flagsTaken, change }) => ({
    workItem,
    asked: await askedOf({ state, ticket, request }),
    signals: await signals(),
    protectedPaths: await read('protectedPaths', { ref: commit }),
    answers: state.answers,
    persisted: state.persisted,
    reopened: state.reopened.filter((r) => !r.dryRun),
    failure,
    // Martin approved its last question with no answer: none will come (`machine.ts`).
    ...(state.unanswered ? { unanswered: true } : {}),
    // Martin's words there are public only shared, so a question asks nothing of the report (`machine.ts`).
    ...(state.firstSense === 'report' ? { aboutReport: true } : {}),
    ...(state.request ? { flagsTaken: await flagsTaken() } : {}),
    ...(state.lastSpec ? { lastSpec: state.lastSpec, ...(state.shipped ? { shipped: true } : {}) } : {}),
    ...(state.replan ? { replan: state.replan } : {}),
    ...(change ? { change: { ...change, commit } } : {}),
  }),
  schema: (input) =>
    plannerResult(
      input.protectedPaths,
      sourcesOf(input),
      input.asked.kind === 'request' ? { flagsTaken: input.flagsTaken ?? [], keeps: input.lastSpec?.flag } : undefined,
      asksMartin(input),
      input.shipped ? input.lastSpec : undefined,
    ),
  prompt: plannerPrompt,
  apply: async (planned, _handback, _input, context) => {
    // A spec that names a test its file does not have is refused before it leaves anything, as one the schema refuses.
    if (planned.verdict === 'spec') await checkContradicted(planned.spec, context);
    // A finding is known by where it is and what it says, so the same one handed back by a later plan, after a
    // question or a replan, is not left again.
    for (const found of planned.findings) {
      const key = `finding ${found.route} ${found.page} ${found.text}`;
      await context.leaveSignal(key, findingSignal(found, context.workItem, context.commit));
    }
    const dropped = planned.dropped ?? [];
    // Once for the handback, though its effects are tried again after GitHub or the store fails.
    if (dropped.length) {
      await context.once('log dropped findings', async () => {
        context.log.warn({ workItem: context.workItem, dropped }, 'the planner handed back findings that do not fit');
      });
    }
    const left = [
      ...(planned.findings.length ? [`${count(planned.findings.length, 'finding')} left for triage`] : []),
      ...(dropped.length ? [`${count(dropped.length, 'finding')} that did not fit left out`] : []),
    ]
      .map((part) => `; ${part}`)
      .join('');
    switch (planned.verdict) {
      case 'spec': {
        const spec = tagged(planned.spec);
        const summary = `Spec written: ${count(spec.criteria.length, 'criterion', 'criteria')}, ${count(spec.scope.length, 'path')} in scope${left}`;
        return [{ type: 'spec.written', actor: 'planner', summary, payload: spec }];
      }
      case 'reject':
        return [
          holdDraft('planner', { stage: 'plan', kind: 'held', cause: 'ticket-rejected', reason: planned.reason }),
        ];
      case 'question':
        return [
          holdDraft('planner', {
            stage: 'plan',
            kind: 'question',
            cause: 'question',
            reason: 'The planner needs an answer to write the spec',
            question: planned.question,
          }),
        ];
    }
  },
});

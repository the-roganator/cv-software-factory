/**
 * The coder: writes a test that fails because of the defect, then the fix, inside the spec's scope; or builds an
 * improvement, tests first, behind its spec's flag (docs/COMPONENTS/CODER.md).
 *
 * The line refuses a patch that changes a file outside the scope, or a protected path, whole, before any of it reaches
 * GitHub (`fenceFor`). The coder never writes the pull request's description, where test integrity reads which existing
 * tests a change may rewrite, so it can excuse no test itself.
 */
import { cutTo, inScope, type PayloadOf, recordedPath } from '@software-factory/events';
import { guardrailsFor } from '../../../../../policy/refusals.ts';
import { filesIn, PatchRefused } from '../../github/patches.ts';
import { GitHubWorkerError } from '../../github/worker-client.ts';
import { type Fenced, fence } from '../../runners/scope.ts';
import type { Draft } from '../gates.ts';
import { needsHold, unchangedHold } from '../machine.ts';
import { answerThreads, type Finding, lineage, threadAnswers } from '../review.ts';
import type { WorkItemState } from '../state.ts';
import {
  answerOf,
  askedOf,
  criterionClaim,
  defineAgent,
  type EffectsContext,
  holdDraft,
  need,
  StepFailed,
  StepStale,
  titleFor,
} from './agent.ts';
import {
  type CoderInput,
  type Criterion,
  coderPrompt,
  criterionLine,
  pressed,
  resumed,
  suggestionsAlone,
} from './coder-prompt.ts';
import { type CoderResult, coderResult, declinedReply, NARROWED_REFUSAL } from './coder-result.ts';

/**
 * The criteria of the spec a branch was built to that the spec in force does not have: none when it is the same spec,
 * or none was pushed. Compared as the planner's repeats of a shipped spec are (`criterionClaim`). A criterion the planner
 * kept keeps its words (its prompt asks it to), so one reworded reads as dropped, and the coder keeps what the new spec
 * still asks for.
 */
export function droppedCriteria(
  builtTo: PayloadOf<'spec.written'> | undefined,
  spec: PayloadOf<'spec.written'> | undefined,
): Criterion[] | undefined {
  if (!builtTo || !spec || builtTo === spec) return undefined;
  const kept = new Set(spec.criteria.map(criterionClaim));
  const dropped = builtTo.criteria.filter((criterion) => !kept.has(criterionClaim(criterion)));
  return dropped.length ? dropped : undefined;
}

/** The fence on the coder's patch: the spec's scope, and never a protected path. */
export const fenceFor = (patch: string, { spec, protectedPaths }: CoderInput): Fenced =>
  fence(patch, spec.scope, protectedPaths);

/**
 * The coder's input for the step a refusal sends the work back to: the fence's output, and the session the refused
 * step ended with. The line builds its next step from the refusal's event the same way.
 */
export const coderInputAfterRefusal = (input: CoderInput, output: string, session: string | null): CoderInput => ({
  ...input,
  fenced: output,
  session,
});

export const coder = defineAgent<CoderInput, CoderResult>({
  agent: 'coder',
  maxTurns: 50,
  deadlineSeconds: 30 * 60,
  input: async ({ workItem, state, round, commit, session, failure, ticket, request, signals, read }) => ({
    workItem,
    asked: await askedOf({ state, ticket, request }),
    signals: await signals(),
    spec: need(state.spec, 'a spec'),
    protectedPaths: await read('protectedPaths', { ref: commit }),
    round,
    session,
    returned: state.rebuild,
    findings: state.rebuild?.from === 'review' ? state.review?.findings.filter((f) => f.blocking) : undefined,
    suggestions: suggestionsFor(state),
    fenced: state.fenced,
    answer: answerOf(state),
    dropped: droppedCriteria(state.builtTo, state.spec),
    failure,
  }),
  resume: resumed,
  schema: (input) =>
    coderResult({
      suggestions: input.suggestions?.length ?? 0,
      alone: suggestionsAlone(input),
      title: titleFor(input.asked),
      narrowed: pressed(input),
    }),
  prompt: coderPrompt,
  apply: async (result, handback, input, context) => {
    const { spec, round, suggestions = [] } = input;
    const { workItem, issue, state, commit } = context;
    const { patch } = handback;
    // Files it needs outside the scope hold the work item before anything else: nothing of the round is pushed. Its
    // session is not kept, since it holds work that was not: a later step resumes the last one kept.
    const needs = outsideScope(result, spec.scope, input.protectedPaths);
    if (needs.length) {
      const hold = holdDraft('coder', needsHold(needs, input.protectedPaths));
      const declined = 'declined' in result ? (result.declined ?? []) : [];
      if (!suggestions.length || !declined.length) return [hold];
      // The suggestions it declined are answered with its reasons, so they are not lost, and recorded as answered; one
      // it would have taken is the next reviewer's to find, as after any round.
      const pullRequest = need(state.pullRequest, 'a pull request').number;
      await answerDeclined(context, pullRequest, suggestions, declined);
      return [answeredDraft(pullRequest, suggestions, declined, true), hold];
    }
    // A file it needs that the scope already takes in is one it could have changed: a change without it is not the
    // change it said it needed, so it is not pushed.
    const allowed = 'needs' in result ? (result.needs ?? []) : [];
    if (allowed.length) {
      const paths = allowed.map(({ path }) => path).join(', ');
      throw new StepFailed(cutTo(`The coder said it needs ${paths}, which its scope already allows`, 300));
    }
    if (!('title' in result || 'unchanged' in result || 'declined' in result)) {
      throw new StepFailed('The coder handed back neither a change nor why it made none');
    }
    if ('unchanged' in result) {
      if (patch) throw new StepFailed('The coder said it changed nothing, but handed back a change');
      // Its next round, after Martin's answer, resumes the session that found nothing to change.
      await context.keepSession(handback.session);
      const hold = holdDraft('coder', unchangedHold(state, result.unchanged));
      if (!suggestions.length) return [hold];
      // Its suggestions are answered before the hold, so his approval leaves no thread open.
      const pullRequest = need(state.pullRequest, 'a pull request').number;
      const declined = result.declined ?? [];
      await answerDeclined(context, pullRequest, suggestions, declined);
      return [answeredDraft(pullRequest, suggestions, declined), hold];
    }
    // Declining every suggestion of a round for them alone changes nothing, whether or not it wrote a title and a note.
    if (
      !('title' in result) ||
      (!patch && 'title' in result && suggestionsAlone(input) && (result.declined?.length ?? 0) === suggestions.length)
    ) {
      if (patch) throw new StepFailed('The coder declined every suggestion, but handed back a change');
      const pullRequest = need(state.pullRequest, 'a pull request').number;
      const declined = result.declined ?? [];
      await context.keepSession(handback.session);
      await answerDeclined(context, pullRequest, suggestions, declined);
      return [answeredDraft(pullRequest, suggestions, declined)];
    }
    const { title, note } = result;
    const declined = result.declined ?? [];
    if (!patch) {
      // A narrowed round's change that changes nothing is refused as its result would be, so the next attempt is told why.
      if (pressed(input)) throw new StepFailed(`The coder handed back no change, but ${NARROWED_REFUSAL}`);
      throw new StepFailed('The coder handed back no change, and did not say why');
    }
    const fenced = refusing(() => fenceFor(patch, input));
    if (!fenced.ok) {
      // Nothing reaches GitHub. The session is kept, so the step the refusal sends the work back to resumes it.
      await context.keepSession(handback.session);
      const to = state.pullRequest ? `pull request #${state.pullRequest.number}` : 'a new pull request';
      return [
        {
          type: 'action.refused',
          actor: 'factory',
          summary: cutTo(`The scope fence refused the coder’s patch: ${fenced.outside.join(', ')}`, 200),
          payload: {
            mechanism: 'scope-fence',
            action: `Push the coder’s round ${round} to ${to}`,
            output: fenced.output,
            guardrails: guardrailsFor('scope-fence', 'outside'),
            files: fenced.files.slice(0, 200),
          },
        },
      ];
    }
    // An improvement's branch is named from its request's title, as its public view has it: a branch is public.
    const named = state.request ? (await context.request()).title : need(state.ticket, 'a ticket').title;
    const branch = state.pullRequest?.branch ?? branchFor(workItem, named);
    const message = cutTo(`${title}\n\n${note}`, 9_000);
    const contradicts = spec.contradicts ?? [];
    // A draft's description, until the describer writes it.
    const draftBody = pullRequestBody(workItem, issue, spec, state.request !== undefined ? 'improvement' : 'fix');
    const head = await context.once('push', async (again) => {
      // The tests the spec in force contradicts go into the description before the commit, since a gate's run reads
      // the description as it starts: the push starts it. A first round's pull request opens with them, below.
      if (state.pullRequest) await context.act('updatePullRequest', { number: state.pullRequest.number, contradicts });
      // A first round starts the branch at the commit; so does a push that was begun and may have been made, so
      // the patch is never applied on top of itself.
      if (!state.pullRequest || again) await context.act('setBranch', { branch, sha: commit, force: true });
      // The pin step's lockfile goes on the coder's patch.
      const { lockfile } = context;
      return context
        .act('applyPatch', { branch, expectedHead: commit, patch, ...(lockfile ? { lockfile } : {}), message })
        .catch((error: unknown) => {
          throw judged(error);
        });
    });
    const number =
      state.pullRequest?.number ??
      (await context.once(
        'pull request',
        async () =>
          // One opened before whose number was lost is found, not opened again.
          (await context.read('pullRequestFrom', { branch }))?.number ??
          (
            await context.act('openPullRequest', {
              head: branch,
              base: 'main',
              title,
              body: draftBody,
              contradicts,
              draft: true,
            })
          ).number,
      ));
    await context.keepSession(handback.session);
    await answerDeclined(context, number, suggestions, declined);
    // The push's own files: the coder's, and the pin step's lockfile on them.
    const files = refusing(() => changedFiles(patch, context.lockfile));
    // What a merge would bring in, every round together: GitHub's comparison of the new head with main.
    const compared = await context.read('comparison', { base: 'main', head });
    // It may name a file the coder did not write, with a path longer than an event records: that one is cut, and marked.
    const whole = compared.files.map(({ path, added, removed }) => ({ ...recordedPath(path), added, removed }));
    return [
      {
        type: 'pull-request.pushed',
        actor: 'coder',
        summary: `${round > 1 ? `Round ${round}` : 'A fix'} pushed to PR #${number}`,
        payload: {
          number,
          title,
          branch,
          attempt: round,
          testsFirst: refusing(() => changedFiles(patch)).some((f) => isTest(f.path)),
          files: files.slice(0, 200),
          whole: whole.slice(0, 200),
        },
      },
      ...(suggestions.length ? [answeredDraft(number, suggestions, declined)] : []),
    ];
  },
});

/** The files the coder needs outside the spec's scope, each once: one the scope takes in is not one it needs. */
function outsideScope(
  result: CoderResult,
  scope: readonly string[],
  protectedPaths: readonly string[],
): NonNullable<PayloadOf<'hold.started'>['needs']> {
  const named = 'needs' in result ? (result.needs ?? []) : [];
  // As the fence reads it: a protected path is outside every scope, even under a folder the scope takes in.
  const outside = named.filter(({ path }) => !inScope(path, scope) || inScope(path, protectedPaths));
  return outside.filter(({ path }, i) => outside.findIndex((n) => n.path === path) === i);
}

/**
 * The suggestions a round answers: the review's that sent the work back, which do not block, until the coder has
 * answered them once. One declined is not asked again; one taken is the next review's to find.
 */
function suggestionsFor(state: WorkItemState): Finding[] | undefined {
  if (state.rebuild?.from !== 'review' || state.suggestionsAnswered) return undefined;
  const suggestions = state.review?.findings.filter((f) => !f.blocking);
  return suggestions?.length ? suggestions : undefined;
}

type Declined = PayloadOf<'suggestions.answered'>['declined'];

/** Answers each declined suggestion's thread with the coder's reason, and resolves it. */
async function answerDeclined(
  context: EffectsContext,
  pullRequest: number,
  suggestions: Finding[],
  declined: Declined,
) {
  const answers = declined.flatMap(({ suggestion, reason }) => {
    const finding = suggestions[suggestion - 1];
    const reply = declinedReply(reason);
    return finding ? lineage(context.state.reviews, finding).map((f) => ({ finding: f, reply })) : [];
  });
  await answerThreads(context, 'declined', pullRequest, threadAnswers(answers));
}

/** The coder's answer to its round's suggestions, as the line records it. */
function answeredDraft(pullRequest: number, suggestions: Finding[], declined: Declined, held = false): Draft {
  const taken = suggestions.length - declined.length;
  return {
    type: 'suggestions.answered',
    actor: 'coder',
    // A round held for the files it needs pushes nothing, so it took none: it only declined.
    summary: held
      ? `The coder declined ${declined.length} of ${suggestions.length} suggestions on PR #${pullRequest}, and needs files outside its scope`
      : `The coder took ${taken} of ${suggestions.length} suggestions on PR #${pullRequest}, and declined ${declined.length}`,
    payload: { pullRequest, suggestions: suggestions.length, declined },
  };
}

/** A patch the factory cannot read is the coder's failure. */
function refusing<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof PatchRefused) throw new StepFailed(`The coder's change cannot be applied: ${error.message}`);
    throw error;
  }
}

/**
 * What GitHub refusing the push means. A patch it will not apply is the coder's failure; a branch that moved while
 * the coder worked (Martin's push, or main merged in) makes the step start again from the branch as it is.
 * Anything else is GitHub's, and the push is tried again.
 */
function judged(error: unknown): unknown {
  if (!(error instanceof GitHubWorkerError)) return error;
  if (error.kind === 'patch-refused')
    return new StepFailed(`GitHub would not take the coder's change: ${error.message}`);
  if (error.status === 409) return new StepStale(`The branch moved while the coder worked: ${error.message}`);
  return error;
}

/** A fix's branch: the factory's prefix, the work item, and a few words of its ticket's title. */
export function branchFor(workItem: string, title: string): string {
  const words = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .slice(0, 5)
    .join('-')
    .slice(0, 40)
    .replace(/-+$/, '');
  return `factory/${workItem}${words ? `-${words}` : ''}`;
}

export const refersTo = (issue: number | null) => (issue ? `Refers to #${issue}.` : '');

/**
 * A fix's pull request until the describer writes its description: the ticket's issue and the spec the fix is held
 * to. It stays a draft until then, so nobody reviews it before the gates and the reviewer have.
 */
export function pullRequestBody(
  workItem: string,
  issue: number | null,
  spec: PayloadOf<'spec.written'>,
  kind: 'fix' | 'improvement',
): string {
  const improvement = kind === 'improvement';
  return [
    improvement
      ? `The factory’s improvement #${workItem}, behind the flag \`${spec.flag ?? 'its-flag'}\`, off until Martin turns it on. ${refersTo(issue)}`.trim()
      : `The factory’s fix for ticket #${workItem}. ${refersTo(issue)}`.trim(),
    '',
    `**Outcome.** ${spec.outcome}`,
    ...(improvement && spec.pages ? ['', `**Pages.** ${spec.pages.map((page) => `\`${page}\``).join(', ')}`] : []),
    '',
    '**Acceptance criteria**',
    '',
    ...spec.criteria.map((c) => `- ${criterionLine(c, true)}`),
    '',
    `**Scope.** ${spec.scope.map((path) => `\`${path}\``).join(', ')}`,
    '',
    `**Risks.** ${spec.risks.length ? spec.risks.join(', ') : 'none tagged'}`,
    '',
    `**Rollout.** ${spec.rollout}`,
    '',
    '_A draft until its gates and review have passed and the factory has written its description._',
  ].join('\n');
}

/** Whether a path is a test, by the conventions Vitest and Jest find tests by. */
const isTest = (path: string) =>
  /(^|\/)(test|tests|__tests__)\//.test(path) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(path);

/** Each file the patches change, once, with the lines they add and remove. */
function changedFiles(...patches: (string | undefined)[]): { path: string; added: number; removed: number }[] {
  const changed = new Map<string, { path: string; added: number; removed: number }>();
  for (const patch of patches) {
    if (!patch) continue;
    for (const { path, patch: file } of filesIn(patch)) {
      const lines = file.hunks.flatMap((hunk) => hunk.lines);
      const was = changed.get(path) ?? { path, added: 0, removed: 0 };
      was.added += lines.filter((l) => l.startsWith('+')).length;
      was.removed += lines.filter((l) => l.startsWith('-')).length;
      changed.set(path, was);
    }
  }
  return [...changed.values()];
}

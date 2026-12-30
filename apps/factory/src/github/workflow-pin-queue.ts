/**
 * The workflow pin queue: in the app's repository, adds Dependabot's bump of the commit the factory's workflows are
 * called at to the merge queue, once the review gate passed its head as an exact pin. It is the one pull request the
 * worker queues that the factory did not open.
 *
 * When it is added or left for Martin is in docs/COMPONENTS/APPROVAL-ROUTING.md#the-workers-part. How the watch does it
 * is in docs/COMPONENTS/GITHUB-WORKER.md#the-workflow-pin-queue.
 */
import type { Logger } from 'pino';
import type { Actions } from './actions.ts';
import { DEPENDABOT_ACTIONS_PREFIX, dependabotActionsBranch } from './branches.ts';
import type { GitHub } from './client.ts';
import { DEPENDABOT_USER, WORKFLOW_PIN_REPOS } from './issues.ts';
import type { LevelReader } from './level.ts';
import { listedReviews, REVIEW_RUNS, type ReviewVerdict, reviewCheckOf, reviewRunsPath, verdictOf } from './merging.ts';
import type { Watch } from './poller.ts';
import type { PullStates } from './pull-states.ts';
import { type DeployQueueDependencies, openPulls, queueOne, queueState, settleGone } from './queue-one.ts';
import type { QueuePull, QueueWait } from './queue-waits.ts';
import type { RefusalRecorder } from './refusals.ts';

/**
 * The workflow pin queue's: what it reads, the enqueue and nothing else it could do to Dependabot's pull request, and
 * the level and the line's stop in force. It keeps no record of heads: no watch of the worker's writes Dependabot's
 * branch.
 */
export interface WorkflowPinQueueDependencies {
  github: GitHub;
  /**
   * The checks, the conflict and the queue. The gate's verdict the watch reads itself, from the review App's check on
   * the head GitHub lists (`merging.ts`): `reviewVerdict` keeps and signs the gate's hold as a refusal of a merge the
   * factory asked for, and of Dependabot's pull request, most of which the gate holds for Martin, it asked for none.
   */
  reads: Omit<DeployQueueDependencies['reads'], 'reviewVerdict'>;
  /** The enqueue; in a dry run (`dryRun`), the watch asks for none. */
  actions: Pick<Actions, 'enqueuePullRequest' | 'dryRun'>;
  recorder?: RefusalRecorder | undefined;
  level: LevelReader;
  pulls?: PullStates | undefined;
  log: Logger;
}

/**
 * Whether a pull request is one of Dependabot's the worker may queue in a repository, by what GitHub's list shows of
 * it: Dependabot's, from one of its GitHub Actions branches of that repository into main, not a draft. That it moves
 * the factory's workflows' commit and nothing else is not read here: it is the gate's verdict (`exact-pin`).
 */
export function workflowPinPullWait(repo: string, pull: QueuePull): QueueWait | undefined {
  const not = (why: string): QueueWait => ({ waits: 'not-a-workflow-pin', why });
  if (pull.user?.id !== DEPENDABOT_USER) return not('Dependabot did not open it');
  if (pull.head.repo?.full_name !== repo) return not(`it is not from a branch of ${repo}`);
  if (!dependabotActionsBranch(pull.head.ref))
    return not(`${pull.head.ref} is not one of Dependabot's branches under ${DEPENDABOT_ACTIONS_PREFIX}`);
  if (pull.base.ref !== 'main') return not(`it is into ${pull.base.ref}, not main`);
  if (pull.draft) return not('it is a draft');
  return undefined;
}

/**
 * What a required check that failed on Dependabot's head waits for: the worker writes nothing to Dependabot's branch,
 * so nothing of its own makes a new head for the checks to run on.
 */
export const THEIRS =
  "the factory writes nothing to Dependabot's branch, so it waits for Martin to run the check again, or for " +
  "Dependabot's next rebase of it (`@dependabot rebase`, or main moving on)";

/**
 * Watches Dependabot's open pull requests for GitHub Actions in a repository that calls the factory's workflows, and
 * adds each to the merge queue once the gate passed its head as an exact pin, the autonomy level queues one and its
 * checks are green. Only a pull request Dependabot opened from a `dependabot/github_actions/` branch is read further:
 * one from a fork, into another branch or a draft waits, and says why; every other open pull request, Dependabot's of
 * another ecosystem among them, is not looked at. One of third-party actions, or of them and the factory's together,
 * is read, and waits on the gate's rule, which is never `exact-pin` for it: that pull request is Martin's.
 *
 * It does to Dependabot's pull request the one thing the worker's guard lets through, the enqueue, which the guard
 * lets through for this watch alone: no commit, comment or label. In a dry run it does nothing at all.
 */
export function workflowPinQueueWatch(deps: WorkflowPinQueueDependencies, repo: string): Watch {
  if (!WORKFLOW_PIN_REPOS.includes(repo)) throw new Error(`The worker does not queue ${repo}'s workflow pins.`);
  const { github } = deps;
  /** The head GitHub's list gave each pull request this pass: the head its verdict is read at, and it is queued at. */
  const listed = new Map<number, string>();
  /** The review App's verdict on a pull request at the head listed, and nothing kept of a hold. */
  const reviewVerdict = async (_repo: string, number: number): Promise<ReviewVerdict> => {
    const head = listed.get(number) ?? '';
    const { body } = await github.poll(repo, reviewRunsPath(repo, head), REVIEW_RUNS);
    const check = reviewCheckOf(listedReviews(body), head);
    return { number, head, check, ...verdictOf(number, head, check) };
  };
  // What the queue is given: no comment and no commit to make, and no head of its own to vouch for.
  const queue: DeployQueueDependencies = {
    github,
    // Each read named and called on the reads themselves: they are an object of a class, whose methods a spread
    // would leave behind.
    reads: {
      checkRuns: (where, sha) => deps.reads.checkRuns(where, sha),
      requiredChecks: (where, branch) => deps.reads.requiredChecks(where, branch),
      mergeability: (where, number) => deps.reads.mergeability(where, number),
      mergeQueue: (where, number) => deps.reads.mergeQueue(where, number),
      reviewVerdict,
    },
    // Said in this call alone: the guard adds Dependabot's pull request for this watch, and for no worker that asks.
    actions: {
      enqueuePullRequest: (where, number, head) =>
        deps.actions.enqueuePullRequest(where, number, head, 'workflow-pin-watch'),
    },
    recorder: deps.recorder,
    heads: { has: () => false },
    pulls: deps.pulls,
    log: deps.log,
  };
  const state = queueState(queue, repo, 'workflow pin', 'workflow-queue');

  return async () => {
    // A dry run queues nothing, and says nothing of what it would have.
    if (deps.actions.dryRun) return state.passed(new Set());
    const pulls = await openPulls(deps, repo, 'workflow pin');
    const candidates = pulls.filter(
      (p) => p.user?.id === DEPENDABOT_USER && p.head.ref.startsWith(DEPENDABOT_ACTIONS_PREFIX),
    );
    state.keep(new Set(candidates.map((p) => p.number)));
    listed.clear();
    for (const pull of candidates) {
      const { number } = pull;
      const head = pull.head.sha;
      listed.set(number, head);
      const attempt = state.attempt(number, head);
      if (attempt.done) continue;
      const notOne = workflowPinPullWait(repo, pull);
      if (notOne) {
        state.note(number, head, {}, true);
        state.wait(number, head, notOne);
        continue;
      }
      // One pull request that cannot be read (closed since the list, an answer that does not parse) holds only itself.
      await queueOne(queue, state, repo, 'workflow pin', pull, ['exact-pin'], attempt, {
        level: deps.level,
        theirs: THEIRS,
      }).catch((error: unknown) => {
        deps.log.warn(
          { repo, number, head, err: error },
          'could not read the workflow pin pull request: tries again next pass',
        );
      });
    }
    state.passed(new Set(candidates.map((p) => p.number)));
    await settleGone({ github, pulls: deps.pulls, log: deps.log }, repo, pulls);
  };
}

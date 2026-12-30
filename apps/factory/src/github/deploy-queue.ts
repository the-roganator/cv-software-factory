/**
 * The deploy queue: adds the deploy watch's pull request to the merge queue once the review gate passed its head as an
 * exact pin, the app's only when all it deploys is moves of the App's (`movesOnlyWait`).
 *
 * When it is added, written again or left for Martin is in docs/COMPONENTS/APPROVAL-ROUTING.md#the-workers-part. How
 * the watch does it is in docs/COMPONENTS/GITHUB-WORKER.md#the-deploy-queue.
 *
 * A dry run adds none: its deploy watch writes no commit to GitHub for the queue to know as the watch's own.
 */
import { z } from 'zod';
import { FACTORY_REPOSITORY } from '../repositories.ts';
import type { GitHub } from './client.ts';
import { type DeployTarget, deployLabel, QUEUED_DEPLOYS } from './deploy-targets.ts';
import { deployCommit, isDeployTitle, lineCarries, titleRuns } from './deploy-words.ts';
import { range } from './deploys.ts';
import { APP_USER } from './issues.ts';
import { namedBy } from './made.ts';
import { listedReviews, REVIEW_RUNS, reviewCheckOf, reviewRunsPath, verdictOf } from './merging.ts';
import { pinPullWait } from './pin-queue.ts';
import type { Watch } from './poller.ts';
import { type DeployQueueDependencies, queueOne, queueState } from './queue-one.ts';
import { headWait, MOVE_RULES, PULLS, type QueuePull, type QueueWait, verdictWait } from './queue-waits.ts';

/** Whether a pull request is the deploy watch's own for a target: the App's, from its branch into main, labelled. */
export function deployPullWait(target: DeployTarget, pull: QueuePull): QueueWait | undefined {
  const not = (why: string): QueueWait => ({ waits: 'not-a-deploy', why });
  if (pull.user?.id !== APP_USER) return not('the App did not open it');
  if (pull.head.repo?.full_name !== target.repo || pull.head.ref !== target.branch) {
    return not(`it is not from ${target.repo}'s ${target.branch}`);
  }
  if (pull.base.ref !== 'main') return not(`it is into ${pull.base.ref}, not main`);
  if (pull.draft) return not('it is a draft');
  if (!pull.labels.some((l) => l.name === deployLabel(target))) return not(`it has no ${deployLabel(target)} label`);
  if (!isDeployTitle(target, pull.title)) return not('its title is not a deploy of the profile');
  return undefined;
}

/** A pull request GitHub lists for a commit of main's: the one it was squash-merged as, and what it said. */
const MERGED_PULLS = z.array(
  PULLS.element.extend({
    body: z.string().nullable().optional(),
    merged_at: z.string().nullable().optional(),
    merge_commit_sha: z.string().nullable().optional(),
  }),
);
const COMMIT_MESSAGE = z.object({ message: z.string() });

/** What a commit of main's is to the app's deploy: one the worker deploys by itself, or why not, and whether that is final. */
export type Judgement = { move: boolean } | { why: string; final: boolean };

/**
 * Whether a commit of a repository's main is one the worker deploys by itself: the squash of the deploy watch's own
 * pull request, which the gate passed as an exact pin, or of a move of the App's, as the pin queue reads its own
 * (`pinPullWait`), carrying the scan's mark of the moves it makes (`namedBy`), and passed by the gate as a move; each at
 * the head it merged at. Anything else, the line's fix, a release or Martin's own, is not. A refusal is final only once
 * GitHub has said whose merge it is and the gate's verdict there: until then it may yet be read otherwise.
 */
async function judgeCommit(github: GitHub, target: DeployTarget, sha: string, message: string): Promise<Judgement> {
  const { repo } = target;
  const short = sha.slice(0, 7);
  const pulls = await github.read(repo, `/repos/${repo}/commits/${sha}/pulls`, MERGED_PULLS);
  const pull = pulls.find((p) => p.merged_at && p.merge_commit_sha === sha && p.base.ref === 'main');
  if (!pull) return { why: `${short} is no pull request's merge yet`, final: false };
  const deploy = pull.head.ref === target.branch && deployPullWait(target, pull) === undefined && deployCommit(message);
  const notOne = deploy ? undefined : pinPullWait(repo, pull);
  if (notOne) return { why: `${short} is #${pull.number}, not a move of the App's: ${notOne.why}`, final: true };
  if (!deploy && !namedBy(pull.body)) return { why: `${short} is #${pull.number}, which names no move`, final: true };
  const head = pull.head.sha;
  const runs = await github.read(repo, reviewRunsPath(repo, head), REVIEW_RUNS);
  const judged = { head, ...verdictOf(pull.number, head, reviewCheckOf(listedReviews(runs), head)) };
  const gate = verdictWait(judged, head, deploy ? ['exact-pin'] : MOVE_RULES);
  if (gate)
    return { why: `${short} is #${pull.number}, which the gate did not pass: ${gate.why}`, final: !!judged.judged };
  return { move: !deploy };
}

/**
 * Whether the app's deploy pull request deploys only moves of the App's (`judgeCommit`), at the head the queue would add:
 * every commit from the one deployed to the one it runs, as the deploy watch last proposed them (`DeployProposals`),
 * and its head's own commit saying it runs that one. A range not read whole, or one whose ends are not known, waits;
 * so does one that deploys nothing but the watch's own deploys. What a merged commit is never changes, so each is kept
 * once it is known (`known`).
 *
 * The line counts from what the app runs, the last release promoted, where the pin on main after a rollback is the
 * version that rolled back: so the deploy waits, too, until the line has said of the commit it runs that it carries
 * none of the line's work items (`describeDeploy`, `lineCarries`), a fix that rolled back among them.
 */
export async function movesOnlyWait(
  deps: Pick<DeployQueueDependencies, 'github' | 'proposals'>,
  target: DeployTarget,
  pull: QueuePull,
  known: Map<string, Judgement>,
): Promise<QueueWait | undefined> {
  const { github, proposals } = deps;
  const { repo } = target;
  const wait = (why: string): QueueWait => ({ waits: 'carries', why });
  const proposal = proposals?.get(repo, target.branch);
  const [pin] = target.pins;
  if (!pin || target.pins.length !== 1) return wait('it deploys more than one pin file');
  if (proposal?.number !== pull.number) return wait('the deploy watch has not said what it runs');
  if (!proposal.pinned) return wait('no commit is deployed now to compare it with');
  const head = await github.read(repo, `/repos/${repo}/git/commits/${pull.head.sha}`, COMMIT_MESSAGE);
  if (!titleRuns(target, head.message.split('\n')[0] ?? '', { pin, commit: proposal.commit })) {
    return wait(`its head does not run ${proposal.commit.slice(0, 7)}`);
  }
  const line = lineCarries(pull.body);
  if (line?.commit !== proposal.commit) return wait('the line has not said what it carries');
  if (line.count) return wait(`it carries ${line.count} of the line’s work items: the line deploys it`);
  const why = await carriesOther(github, target, proposal.pinned, proposal.commit, known);
  return why === undefined ? undefined : wait(why);
}

/**
 * Why a deploy of `pinned...commit` carries anything but moves of the App's and the watch's own deploys
 * (`judgeCommit`), or undefined when it carries only those, one move at least: what decides whether the worker adds the
 * app's deploy, and whether its deploy watch writes its commit again over another head (`deploys.ts`'s `onlyMoves`).
 */
export async function carriesOther(
  github: GitHub,
  target: DeployTarget,
  pinned: string,
  commit: string,
  known: Map<string, Judgement>,
): Promise<string | undefined> {
  const { total, commits } = await range(github, target.repo, pinned, commit);
  if (commits.length < total) return `it deploys ${total} commits, more than are read`;
  let moves = 0;
  for (const { sha, commit: made } of commits) {
    const judged = known.get(sha) ?? (await judgeCommit(github, target, sha, made.message));
    if (!('why' in judged) || judged.final) known.set(sha, judged);
    if ('why' in judged) return judged.why;
    if (judged.move) moves++;
  }
  return moves ? undefined : 'it deploys no move';
}

/** Watches one deploy's open pull request, and adds it to the merge queue once the gate and its checks pass it. */
export function deployQueueWatch(deps: DeployQueueDependencies, target: DeployTarget): Watch {
  const { github } = deps;
  const { repo } = target;
  if (!QUEUED_DEPLOYS.includes(target)) throw new Error(`The worker does not queue ${repo}'s ${target.branch}.`);
  const state = queueState(deps, repo, 'deploy');
  // The app's carries only moves of the App's, or it is not the worker's to add, and is added only as the level and
  // the line's stop allow an exact pin: the factory's runs only what Martin already merged, or what the worker merged
  // within his level.
  const known = new Map<string, Judgement>();
  const app = repo !== FACTORY_REPOSITORY;
  const level = app ? deps.level : undefined;
  if (app && !level) throw new Error(`The worker queues ${repo}'s ${target.branch} only with the level to read.`);
  const carries = app ? (pull: QueuePull) => movesOnlyWait(deps, target, pull, known) : undefined;

  return async () => {
    const [owner] = repo.split('/');
    const { body: pulls } = await github.poll(
      repo,
      `/repos/${repo}/pulls?state=open&per_page=10&head=${owner}:${encodeURIComponent(target.branch)}`,
      PULLS,
    );
    // The deploy watch's own, if GitHub lists another from the same branch into another base beside it.
    const pull = pulls.find((p) => deployPullWait(target, p) === undefined) ?? pulls[0];
    state.keep(new Set(pull ? [pull.number] : []));
    if (!pull) return;
    const attempt = state.attempt(pull.number, pull.head.sha);
    if (attempt.done) return;
    const notOne = deployPullWait(target, pull) ?? headWait(deps.heads, repo, pull, 'not-a-deploy');
    if (notOne) return state.wait(pull.number, pull.head.sha, notOne);
    // Read before anything else of the head, so a deploy that is the line's is never written again or said of here.
    const moves = await carries?.(pull);
    if (moves) return state.wait(pull.number, pull.head.sha, moves);
    await queueOne(deps, state, repo, 'deploy', pull, ['exact-pin'], attempt, level ? { level } : {});
  };
}

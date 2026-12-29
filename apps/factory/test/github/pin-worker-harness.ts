/**
 * One worker over one fake repository (`FakeRepo`), as service.ts wires it: the real pin watch, the real pin queue, and
 * the real HTTP door (`createWorkerServer`) over the live actions and their guards, with `pinHeads`. The gate's verdict
 * and the required checks are stubbed as passing at whatever head a pull request has: what is under test is what the
 * queue and the door add to the gate, not the gate.
 *
 * What GitHub keeps is the repository's, so a second worker over it is this one restarted: the clock, which each pass
 * of the watch moves on an hour and `wait` by as long as a test says, the label events, the times a pull request closed
 * and merged (each of which a test may set), and, with `queue`, the merge queue.
 *
 * A test may set `lag`: the head GitHub's list of open pull requests names for a branch (a list that has not caught up
 * with a push). `lagging.all`: the gate's verdict, the mergeability and the queue's read name that lagging head too.
 * `realEnqueue`: the enqueue is the worker's own action (`LiveActions.enqueuePullRequest`), and GitHub's mutation takes
 * it only at the head the branch is at. `race.afterWrite`: called after each write the worker sends, as another client
 * racing it would act.
 *
 * With `pulls`, the queue says what it decides of each head there and the watch reads it, as in service.ts; `level`,
 * `rule`, `reviews` and `removed` are then what the queue reads of the level, the gate, Martin's reviews and, in place
 * of the repository's own, the merge queue's record of a removal.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateRule } from '@software-factory/events';
import { DiskArtifacts } from '@software-factory/store';
import { listenLocal } from '@software-factory/testing';
import { APP_LOGIN, LiveActions } from '../../src/github/actions.ts';
import { WatchedHeads } from '../../src/github/branches.ts';
import { GitHubError } from '../../src/github/client.ts';
import {
  checksFailed,
  type DeployQueueDependencies,
  type LabelEvents,
  pinHeadsOf,
  pinQueueWatch,
} from '../../src/github/deploy-queue.ts';
import { APP_USER, IssueGuard, MARTIN, openedBy } from '../../src/github/issues.ts';
import type { Merging } from '../../src/github/level.ts';
import type { MergeQueue } from '../../src/github/merging.ts';
import { PASS_MS, type PinScope, pinWatch } from '../../src/github/pins.ts';
import type { PullStates } from '../../src/github/pull-states.ts';
import { LiveReads, type PullRequestState, type Reads } from '../../src/github/reads.ts';
import { RefusalRecorder } from '../../src/github/refusals.ts';
import type { Moves } from '../../src/github/scanning.ts';
import { createWorkerServer } from '../../src/github/server.ts';
import { client, quiet, type Route, type Sent } from './fake.ts';
import { FACTORY, type FakeRepo } from './pins-harness.ts';

export const REQUIRED = ['lint, types, tests', 'image builds', 'platform', 'review'];
export { MARTIN };

export interface Options {
  realEnqueue?: boolean;
  /**
   * Each enqueue goes into the repository's merge queue, as `realEnqueue`'s always does, so the pull request reads as
   * queued until it leaves. Without it, an enqueue is only listed (`enqueued`), and a restarted worker makes it again.
   */
  queue?: boolean;
  /**
   * How each required check concluded at a head (`null` while it runs); without it, every one passed. A failed one
   * has the queue write the watch's commit again through the live action (`commitAgain`).
   */
  conclusion?: (head: string, check: string) => string | null;
  /** The required checks GitHub never started at a head, `review` among them: none without it. */
  absent?: (head: string) => readonly string[];
  /** What the gate waits to read at a head, its verdict pending: nothing without it. */
  pending?: (head: string) => string | undefined;
  /** When the gate's last run at a head ended: not said without it. */
  judgedAt?: () => string;
  /** The app that posted each required check's run: GitHub Actions without it. */
  app?: string;
  /** Where the queue says what it decides of each head, and the watch reads it. */
  pulls?: PullStates;
  /** The level and the stop the queue reads: Guarded and running without it. */
  level?: () => Merging;
  /** The rule the gate judged a head by: `move` without it. */
  rule?: (number: number) => GateRule;
  /** The merge queue's record of the pull request's last removal: the repository's without it. */
  removed?: () => MergeQueue['removed'];
  /** The reviews GitHub lists of each pull request, oldest first: none without it. */
  reviews?: (number: number) => { user: { id: number }; state: string }[];
}

export async function worker(
  repo: FakeRepo,
  only: PinScope,
  today: () => Moves,
  closing: (() => void)[] = [],
  options: Options = {},
) {
  /** The head GitHub's list names for a branch, when it lags the branch. */
  const lag = new Map<string, string>();
  const lagging = { all: false };
  /** Called after each write the worker sent GitHub. */
  const race: { afterWrite?: (sent: Sent) => void } = {};
  /** How often each pull request's events were read. */
  const eventReads = new Map<number, number>();
  /**
   * `events`, set to make the next read of a pull request's events fail. `after`, set to make one request of the worker's
   * answer 502, that many after now, however often it is sent again, until `after` is unset; with `lost`, GitHub does
   * what it asks first. `failed` is the request, once it was sent.
   */
  const failing: { events: boolean; after?: number | undefined; lost: boolean; failed?: string | undefined } = {
    events: false,
    lost: false,
  };
  const orFails = (route: Route): Route => ({
    ...route,
    answer: (request) => {
      if (failing.after === undefined) return route.answer(request);
      const asked = `${request.method} ${request.path} ${JSON.stringify(request.body ?? '')}`;
      if (failing.after-- === 0) failing.failed = asked;
      if (failing.failed !== asked) return route.answer(request);
      if (failing.lost) route.answer(request);
      return { status: 502, body: { message: 'Bad Gateway' } };
    },
  });
  const headOf = (branch: string) => repo.refs.get(branch) ?? 'c'.repeat(40);
  const sent: Sent[] = [];
  const listed: Route[] = [
    {
      method: 'GET',
      path: /\/pulls\?state=open&per_page=100&sort=created&direction=asc&page=\d+$/,
      answer: ({ path }) => ({
        body: path.endsWith('page=1')
          ? repo.pulls
              .filter((p) => p.state === 'open')
              .map((p) => ({
                number: p.number,
                title: p.title,
                body: p.body,
                draft: false,
                user: { id: p.user === APP_LOGIN ? APP_USER : 1 },
                labels: p.labels.map((name) => ({ name })),
                head: { ref: p.head, sha: lag.get(p.head) ?? headOf(p.head), repo: { full_name: p.from ?? FACTORY } },
                base: { ref: 'main' },
              }))
          : [],
      }),
    },
    {
      method: 'GET',
      path: /\/issues\/\d+\/events\?per_page=100&page=\d+$/,
      answer: ({ path }) => {
        const [, number, page] = /issues\/(\d+)\/events\?per_page=100&page=(\d+)/.exec(path) ?? [];
        if (failing.events) return { status: 502, body: { message: 'Bad Gateway' } };
        eventReads.set(Number(number), (eventReads.get(Number(number)) ?? 0) + 1);
        return { body: page === '1' ? repo.labelEvents(Number(number)) : [] };
      },
    },
    {
      method: 'GET',
      path: /\/pulls\/\d+\/reviews\?per_page=100&page=\d+$/,
      answer: ({ path }) => ({
        body: path.endsWith('page=1') ? (options.reviews?.(Number(/pulls\/(\d+)/.exec(path)?.[1])) ?? []) : [],
      }),
    },
    { method: 'POST', path: `/repos/${FACTORY}/check-runs`, answer: () => ({ status: 201, body: { id: 9001 } }) },
    { method: 'PATCH', path: new RegExp(`^/repos/${FACTORY}/check-runs/\\d+$`), answer: () => ({ body: {} }) },
  ];
  const repoRoutes = repo.routes();
  const inRepo = repoRoutes.find((r) => r.method === 'POST' && r.path === '/graphql') as Route;
  /** What GitHub's own enqueue took: the pull request's id and the head it was taken at. */
  const taken: { id: string; head: string }[] = [];
  const graphql: Route = {
    ...inRepo,
    answer: (request) => {
      const answer = inRepo.answer(request);
      const { query, variables } = request.body as { query: string; variables: { input: Record<string, string> } };
      if (query.includes('enqueuePullRequest(') && !(answer.body as { errors?: unknown }).errors)
        taken.push({ id: variables.input.pullRequestId as string, head: variables.input.expectedHeadOid as string });
      return answer;
    },
  };
  const hooked = [...listed, graphql, ...repoRoutes].map(
    (route): Route => ({
      ...route,
      answer: (request) => {
        const answer = route.answer(request);
        if (request.method !== 'GET') race.afterWrite?.(request);
        return answer;
      },
    }),
  );
  // A pull request as the enqueue's own guard reads it, from the branch as it is.
  const single: Route = {
    method: 'GET',
    path: new RegExp(`^/repos/${FACTORY}/pulls/\\d+$`),
    answer: ({ path }) => {
      const p = repo.pulls.find((each) => each.number === Number(path.split('/').at(-1)));
      if (!p) return { status: 404, body: { message: 'Not Found' } };
      return {
        body: {
          number: p.number,
          title: p.title,
          state: p.state,
          body: p.body,
          draft: false,
          merged_at: p.merged_at,
          node_id: `PR_${p.number}`,
          mergeable: p.mergeable && !repo.conflicts(p.number),
          user: { login: p.user, id: p.user === APP_LOGIN ? APP_USER : 1 },
          labels: p.labels.map((name) => ({ name })),
          // With `lagAll`, this read lags too: only GitHub's own mutation then knows where the branch is.
          head: {
            ref: p.head,
            sha: (lagging.all ? lag.get(p.head) : undefined) ?? headOf(p.head),
            repo: { full_name: p.from ?? FACTORY },
          },
          base: { ref: 'main' },
        },
      };
    },
  };
  const { github } = client([single, ...hooked].map(orFails), sent, { sleep: async () => {} });
  const artifacts = new DiskArtifacts(mkdtempSync(join(tmpdir(), 'redteam5-')));
  const recorder = new RefusalRecorder({ artifacts, log: quiet });
  const guard = new IssueGuard({ openedBy: openedBy(github), recorder });
  const actions = new LiveActions(github, { guard });
  // One record of the watch's commits for both, as service.ts gives it.
  const heads = new WatchedHeads();
  const watch = pinWatch(
    {
      github,
      reads: {
        moves: async () => today(),
      },
      actions,
      recorder,
      heads,
      log: quiet,
      now: () => repo.now,
      only,
      pulls: options.pulls,
      level: async () => options.level?.() ?? ({ autonomy: 'guarded', stopped: false } as const),
      failed: (...asked) => checksFailed(queueReads)(...asked),
    },
    FACTORY,
  );
  const head = (number: number) => {
    const branch = repo.pulls.find((p) => p.number === number)?.head ?? '';
    return (lagging.all ? lag.get(branch) : undefined) ?? headOf(branch);
  };
  /** Each enqueue the queue made: the pull request and the head GitHub would take it at. */
  const enqueued: { number: number; head: string }[] = [];
  // The queue as GitHub gives it, read apart from what the worker is seen to send (`sent`).
  const live = new LiveReads(client(repo.routes()).github);
  const queueReads: DeployQueueDependencies['reads'] = {
    reviewVerdict: async (_repo, number) => {
      const at = head(number);
      const none = options.absent?.(at).includes('review');
      const pending = options.pending?.(at);
      const judged = pending
        ? { number, head: at, rule: 'held' as const, tags: [], pending }
        : { number, head: at, rule: options.rule?.(number) ?? 'move', tags: [] };
      return {
        number,
        head: at,
        check: options.judgedAt
          ? {
              id: 1,
              status: 'completed',
              conclusion: 'failure',
              title: null,
              summary: null,
              completedAt: options.judgedAt(),
              url: null,
            }
          : null,
        verdict: null,
        judged: none ? null : judged,
        problem: none ? 'none' : null,
      };
    },
    checkRuns: async (_repo, sha) =>
      REQUIRED.filter((name) => name !== 'review' && !options.absent?.(sha).includes(name)).map((name, i) => ({
        id: i + 1,
        name,
        ...(options.conclusion
          ? {
              status: options.conclusion(sha, name) === null ? 'in_progress' : 'completed',
              conclusion: options.conclusion(sha, name),
            }
          : { status: 'completed', conclusion: 'success' }),
        app: options.app ?? 'github-actions',
        startedAt: null,
        completedAt: null,
        title: null,
      })),
    requiredChecks: async () => REQUIRED,
    mergeability: async (_repo, number) => ({
      number,
      head: head(number),
      conflicts: repo.conflicts(number),
      state: 'clean',
    }),
    mergeQueue: async (_repo, number) => {
      const queue = await live.mergeQueue(FACTORY, number);
      return { ...queue, head: head(number), removed: options.removed?.() ?? queue.removed };
    },
  };
  /** Set to make the next enqueue fail as a failure that may pass (a 502). */
  const failEnqueue = { times: 0 };
  const queue = pinQueueWatch(
    {
      github,
      reads: queueReads,
      actions: {
        enqueuePullRequest: async (_repo: string, number: number, at: string) => {
          if (options.realEnqueue) {
            const entry = await actions.enqueuePullRequest(FACTORY, number, at);
            enqueued.push({ number, head: at });
            return entry;
          }
          if (failEnqueue.times > 0) {
            failEnqueue.times -= 1;
            throw new GitHubError('server', 'GraphQL answered 502', 502);
          }
          enqueued.push({ number, head: at });
          if (options.queue && !repo.enqueue(number, at))
            throw new GitHubError('conflict', 'GitHub did not take it at this head', 422);
          return { position: 1, state: 'QUEUED' };
        },
        comment: (repo: string, number: number, body: string) => actions.comment(repo, number, body),
        commitAgain: (...asked) => actions.commitAgain(...asked),
      },
      heads,
      level: async () => options.level?.() ?? ({ autonomy: 'guarded', stopped: false } as const),
      log: quiet,
      now: () => repo.now,
      pulls: options.pulls,
    },
    FACTORY,
    only,
  );

  // The door, as service.ts wires it.
  const doorReads = {
    pullRequest: async (_repo: string, number: number): Promise<PullRequestState> => {
      const pull = repo.pulls.find((p) => p.number === number);
      if (!pull) throw new GitHubError('not-found', `#${number} is not a pull request.`, 404);
      return { head: { ref: pull.head, sha: repo.refs.get(pull.head) } } as PullRequestState;
    },
    requiredChecks: async () => REQUIRED,
  } as unknown as Reads;
  const server = createWorkerServer({
    actions,
    reads: doorReads,
    repositories: [FACTORY],
    health: () => ({}),
    recorder,
    pinHeads: pinHeadsOf(github),
    log: quiet,
  });
  const { url } = await listenLocal(server);
  closing.push(() => server.close());

  /** One action asked of the door, as any pod sends it. */
  const ask = async (action: string, body: Record<string, unknown>) => {
    const response = await fetch(`${url}/v1/actions/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo: FACTORY, ...body }),
    });
    const answer = (await response.json()) as { error?: string; message?: string; result?: unknown };
    return { status: response.status, error: answer.error, message: answer.message, result: answer.result };
  };

  return {
    repo,
    heads,
    lag,
    lagging,
    race,
    taken,
    sent,
    events: repo.events,
    times: repo.times,
    eventReads,
    failing,
    failEnqueue,
    enqueued,
    ask,
    wait: (ms: number) => repo.tick(ms),
    watchOnly: async () => {
      repo.tick(PASS_MS);
      await watch();
    },
    queueOnly: async () => {
      await queue();
    },
    pass: async () => {
      repo.tick(PASS_MS);
      await watch();
      await queue();
    },
  };
}

/** A pull request's `pin` label events: the App's label, then Martin's taking it off. */
/** Martin's hold: the App's label, and his taking it off, at a time GitHub gives when a test says. */
export const heldByMartin = (at?: string): LabelEvents => [
  { event: 'labeled', actor: { id: APP_USER }, label: { name: 'pin' } },
  { event: 'unlabeled', actor: { id: MARTIN }, label: { name: 'pin' }, ...(at ? { created_at: at } : {}) },
];
export const labelledByApp = (): LabelEvents => [{ event: 'labeled', actor: { id: APP_USER }, label: { name: 'pin' } }];

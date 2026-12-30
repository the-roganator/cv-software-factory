/**
 * The worker adds the app's local deploy pull request to the merge queue when every commit it deploys since the one
 * deployed is a move of the App's (or the deploy watch's own deploy), merged and passed by the gate as a move, and the
 * gate passed the deploy's head as an exact pin, and the level and the line's stop allow an exact pin: anything else in
 * it is the line's or Martin's. A fake GitHub for the
 * pull request, its head's commit, the range and each commit's pull request; fake reads for the rest.
 */
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { type Judged, verdictBlock } from '../../../../policy/review-verdict.ts';
import type { DeployProposal } from '../../src/github/deploy-proposals.ts';
import { deployQueueWatch, movesOnlyWait } from '../../src/github/deploy-queue.ts';
import { DEPLOYS, type DeployTarget } from '../../src/github/deploy-targets.ts';
import { carriesSection, deployTitle } from '../../src/github/deploy-words.ts';
import { APP_USER } from '../../src/github/issues.ts';
import type { Merging } from '../../src/github/level.ts';
import { namedMark } from '../../src/github/made.ts';
import { type MergeQueue, REVIEW_APP, type ReviewVerdict, reviewRunsPath } from '../../src/github/merging.ts';
import type { DeployQueueDependencies } from '../../src/github/queue-one.ts';
import type { QueuePull } from '../../src/github/queue-waits.ts';
import type { CheckRun } from '../../src/github/reads.ts';
import { client, quiet } from './fake.ts';

const APP = DEPLOYS.find((t) => t.repo !== DEPLOYS[0]?.repo) as DeployTarget;
const REPO = APP.repo;
const [PIN] = APP.pins as [DeployTarget['pins'][number]];
const HEAD = 'a'.repeat(40);
const PINNED = '1'.repeat(40);
const BUILT = '2'.repeat(40);
const NUMBER = 5;
const REQUIRED = ['lint, types, tests', 'review'];

const proposal: DeployProposal = { number: NUMBER, commit: BUILT, pinned: PINNED, digests: [] };
/** What the line said the deploy carries: none of its work items, of the commit it runs. */
const NONE_CARRIED = `Runs the app.\n\n${carriesSection([], 0, BUILT)}`;
const pull: QueuePull = {
  number: NUMBER,
  title: deployTitle(APP, [{ pin: PIN, commit: BUILT }]),
  draft: false,
  user: { id: APP_USER },
  labels: [{ name: 'deploy: local' }],
  head: { ref: APP.branch, sha: HEAD, repo: { full_name: REPO } },
  base: { ref: 'main' },
  body: NONE_CARRIED,
};

/** A commit of main's, squash-merged from a pull request: an App move's, unless told otherwise. */
interface Merged {
  sha: string;
  number: number;
  user?: number;
  ref?: string;
  body?: string;
  title?: string;
  /** The gate's rule at its head. */
  rule?: Judged['rule'];
}

const move = (sha: string, number: number, over: Partial<Merged> = {}): Merged => ({
  sha,
  number,
  ref: 'factory/pin/package.json-pnpm-lock.yaml',
  body: `The scan's moves.\n\n${namedMark(1234, ['vite'])}`,
  title: 'chore(pin): move vite',
  rule: 'move',
  ...over,
});

const verdict = (rule: Judged['rule'] = 'exact-pin'): ReviewVerdict => ({
  number: NUMBER,
  head: HEAD,
  check: null,
  verdict: null,
  judged: { number: NUMBER, head: HEAD, rule, tags: [] },
  problem: null,
});

const green = (): CheckRun[] => [
  {
    id: 1,
    name: 'lint, types, tests',
    status: 'completed',
    conclusion: 'success',
    app: 'github-actions',
    startedAt: null,
    completedAt: null,
    title: null,
  },
];

const queue = (over: Partial<MergeQueue> = {}): MergeQueue => ({
  number: NUMBER,
  head: HEAD,
  state: 'open',
  queued: null,
  added: null,
  removed: null,
  checks: [],
  ...over,
});

/** The worker's queue of the app's deploy, against main's commits since the one deployed. */
function harness(
  commits: Merged[],
  o: {
    verdict?: ReviewVerdict;
    queued?: MergeQueue;
    unlinked?: () => boolean;
    level?: Merging;
    log?: DeployQueueDependencies['log'];
    /** The deploy pull request's body, where the line says what it carries. */
    body?: string | null;
    /** What the deploy watch last proposed, and the first line of the head's commit. */
    proposal?: DeployProposal | null;
    message?: string;
  } = {},
) {
  const open = { ...pull, body: o.body === undefined ? NONE_CARRIED : o.body };
  const pulls = (c: Merged) => [
    {
      number: c.number,
      title: c.title ?? 'x',
      draft: false,
      user: { id: c.user ?? APP_USER },
      labels: [{ name: c.ref === APP.branch ? 'deploy: local' : 'pin' }],
      head: { ref: c.ref ?? 'fix/thing', sha: `${c.sha.slice(0, 39)}f`, repo: { full_name: REPO } },
      base: { ref: 'main' },
      body: c.body ?? null,
      merged_at: '2026-12-20T10:00:00Z',
      merge_commit_sha: c.sha,
    },
  ];
  const review = (c: Merged) => {
    const head = `${c.sha.slice(0, 39)}f`;
    const rule = c.rule ?? 'held';
    return {
      check_runs: [
        {
          id: 1,
          name: 'review',
          head_sha: head,
          status: 'completed',
          conclusion: rule === 'held' ? 'failure' : 'success',
          app: { id: REVIEW_APP },
          output: {
            title: 't',
            summary: verdictBlock({ version: 1, commit: head, judged: [{ number: c.number, head, rule, tags: [] }] }),
          },
        },
      ],
    };
  };
  const { github } = client([
    {
      method: 'GET',
      path: `/repos/${REPO}/pulls?state=open&per_page=10&head=${REPO.split('/')[0]}:deploy%2Flocal`,
      answer: () => ({ body: [open] }),
    },
    {
      method: 'GET',
      path: `/repos/${REPO}/git/commits/${HEAD}`,
      answer: () => ({ body: { message: o.message ?? pull.title } }),
    },
    {
      method: 'GET',
      path: `/repos/${REPO}/compare/${PINNED}...${BUILT}?per_page=100&page=1`,
      answer: () => ({
        body: {
          total_commits: commits.length,
          commits: commits.map((c) => ({ sha: c.sha, commit: { message: `${c.title ?? 'x'} (#${c.number})` } })),
        },
      }),
    },
    ...commits.flatMap((c) => [
      {
        method: 'GET',
        path: `/repos/${REPO}/commits/${c.sha}/pulls`,
        answer: () => ({ body: o.unlinked?.() ? [] : pulls(c) }),
      },
      {
        method: 'GET',
        path: reviewRunsPath(REPO, `${c.sha.slice(0, 39)}f`),
        answer: () => ({ body: review(c) }),
      },
    ]),
  ]);
  const enqueued: [number, string][] = [];
  const deps: DeployQueueDependencies = {
    github,
    reads: {
      reviewVerdict: async () => o.verdict ?? verdict(),
      checkRuns: async () => green(),
      requiredChecks: async () => REQUIRED,
      mergeability: async (_repo, number) => ({ number, head: HEAD, conflicts: false, state: 'clean' }),
      mergeQueue: async () => o.queued ?? queue(),
    },
    actions: {
      enqueuePullRequest: async (_repo, number, head) => {
        enqueued.push([number, head]);
        return { position: 1, state: 'QUEUED' };
      },
    },
    heads: { has: (_repo, branch, sha) => branch === APP.branch && sha === HEAD },
    proposals: {
      get: (repo, branch) =>
        repo === REPO && branch === APP.branch ? (o.proposal === undefined ? proposal : o.proposal) : null,
    },
    level: async () => o.level ?? { autonomy: 'guarded', stopped: false },
    log: o.log ?? quiet,
  };
  return { pass: deployQueueWatch(deps, APP), enqueued, deps };
}

const MOVES = [
  move('3'.repeat(40), 11),
  // The deploy watch's own deploy, merged between: it moves only the deploy's pin.
  {
    sha: '4'.repeat(40),
    number: 12,
    ref: APP.branch,
    title: 'chore(deploy): run 1111111 on the local cluster',
    rule: 'exact-pin',
  } as Merged,
  move('5'.repeat(40), 13, { rule: 'major' }),
];

describe("the worker's queue of the app's deploy", () => {
  it('adds it when every commit it deploys is a move of the App’s, as the level and the line’s stop allow an exact pin', async () => {
    const levels: [Merging, boolean][] = [
      [{ autonomy: 'guarded', stopped: false }, true],
      [{ autonomy: 'lights-out', stopped: false }, true],
      [{ autonomy: 'supervised', stopped: false }, false],
      [{ autonomy: 'guarded', stopped: true }, false],
      [{ autonomy: 'lights-out', stopped: true }, false],
    ];
    for (const [level, adds] of levels) {
      const { pass, enqueued } = harness(MOVES, { level });
      await pass();
      expect(enqueued, JSON.stringify(level)).toEqual(adds ? [[NUMBER, HEAD]] : []);
    }
  });

  it('is built only with the level and the stop to read', () => {
    const { github } = client([]);
    const deps = { github, reads: {} as never, actions: {} as never, heads: { has: () => false }, log: quiet };
    expect(() => deployQueueWatch(deps, APP)).toThrow(/level/);
  });

  it('waits when one commit it deploys is not a move of the App’s: the line’s fix, or a pull request the gate held', async () => {
    for (const other of [
      { sha: '6'.repeat(40), number: 14, user: 6206459, ref: 'fix/1335', title: 'fix(api): a fix' },
      move('6'.repeat(40), 14, { rule: 'held' }),
      move('6'.repeat(40), 14, { body: 'no mark' }),
      move('6'.repeat(40), 14, { ref: 'fix/1335' }),
    ]) {
      const { pass, enqueued } = harness([...MOVES, other]);
      await pass();
      expect(enqueued, JSON.stringify(other)).toEqual([]);
    }
  });

  it('waits when a merge from the deploy branch is not a deploy the gate passed as an exact pin', async () => {
    const [first, deploy, last] = MOVES as [Merged, Merged, Merged];
    for (const other of [
      { ...deploy, rule: 'held' as const },
      { ...deploy, title: 'feat(api): anything' },
    ]) {
      const { pass, enqueued } = harness([first, other, last]);
      await pass();
      expect(enqueued, JSON.stringify(other)).toEqual([]);
    }
  });

  it('reads again a commit GitHub has not yet linked to its pull request, and adds it once it has', async () => {
    let linked = false;
    const { pass, enqueued } = harness(MOVES, { unlinked: () => !linked });
    await pass();
    expect(enqueued).toEqual([]);
    linked = true;
    await pass();
    expect(enqueued).toEqual([[NUMBER, HEAD]]);
  });

  it('waits when the gate’s rule for its head is anything but exact-pin', async () => {
    for (const rule of ['held', 'move', 'major', 'martin-approved-head'] as const) {
      const { pass, enqueued } = harness(MOVES, { verdict: verdict(rule) });
      await pass();
      expect(enqueued, rule).toEqual([]);
    }
  });

  it('waits when the line says it carries a work item of the line’s, though the range from the pinned commit is moves alone', async () => {
    // After a rollback main pins the version that rolled back, and the app runs the last promoted one: the line counts
    // from that, and names the fix the deploy would release again.
    const carry = { workItem: '1335', title: 'A fix that rolled back', issue: 16, pullRequest: 17 };
    for (const body of [
      `Runs the app.\n\n${carriesSection([carry], 0, BUILT)}`,
      `Runs the app.\n\n${carriesSection([], 2, BUILT)}`,
    ]) {
      const { pass, enqueued } = harness(MOVES, { body });
      await pass();
      expect(enqueued, body).toEqual([]);
    }
  });

  it('waits until the line has said what it carries, of the commit it runs', async () => {
    for (const body of [
      null,
      'Runs the app.',
      // The section the watch kept from an older build, or one with no commit.
      `Runs the app.\n\n${carriesSection([], 0, PINNED)}`,
      `Runs the app.\n\n${carriesSection([])}`,
    ]) {
      const { pass, enqueued } = harness(MOVES, { body });
      await pass();
      expect(enqueued, String(body)).toEqual([]);
    }
    // A body GitHub keeps with a web edit's line endings says what it said.
    const { pass, enqueued } = harness(MOVES, { body: NONE_CARRIED.replaceAll('\n', '\r\n') });
    await pass();
    expect(enqueued).toEqual([[NUMBER, HEAD]]);
  });

  it('says, while the line acts on chosen work items and so says nothing of the deploy, that the line has not said what it carries', async () => {
    // At Just one the line never describes the deploy (line/worker.ts's `#deploy`), so its body has no mark of the
    // line's: the deploy waits for Martin, and the worker says why, once a head.
    const lines: { msg: string; waits?: string; why?: string }[] = [];
    const log = pino({ level: 'info' }, { write: (line: string) => void lines.push(JSON.parse(line)) });
    const { pass, enqueued } = harness(MOVES, { body: 'Runs the app.', log });
    await pass();
    await pass();
    expect(enqueued).toEqual([]);
    expect(lines).toMatchObject([
      {
        msg: 'the deploy pull request waits to be queued',
        number: NUMBER,
        head: HEAD,
        waits: 'carries',
        why: 'the line has not said what it carries',
      },
    ]);
  });

  it('waits when the deploy watch has not said what it runs, or what runs now, or its head runs another commit', async () => {
    const cases: [Parameters<typeof harness>[1], string][] = [
      [{ proposal: null }, 'the deploy watch has not said what it runs'],
      [{ proposal: { ...proposal, number: NUMBER + 1 } }, 'the deploy watch has not said what it runs'],
      [{ proposal: { ...proposal, pinned: null } }, 'no commit is deployed now to compare it with'],
      [{ message: deployTitle(APP, [{ pin: PIN, commit: PINNED }]) }, `its head does not run ${BUILT.slice(0, 7)}`],
    ];
    for (const [o, why] of cases) {
      const { pass, enqueued, deps } = harness(MOVES, o);
      await pass();
      expect(enqueued, why).toEqual([]);
      expect(await movesOnlyWait(deps, APP, pull, new Map()), why).toEqual({ waits: 'carries', why });
    }
  });

  it('waits for a deploy of more than one pin file, which has no one range', async () => {
    const { deps } = harness(MOVES);
    const two = { ...APP, pins: [PIN, { ...PIN, file: 'deploy/overlays/local/other/kustomization.yaml' }] };
    expect(await movesOnlyWait(deps, two, pull, new Map())).toEqual({
      waits: 'carries',
      why: 'it deploys more than one pin file',
    });
  });

  it('does not add it again once Martin took it out at its head', async () => {
    const out = queue({
      removed: {
        at: '2026-12-20T11:00:00Z',
        by: 'the-roganator',
        reason: 'manual',
        commit: null,
        failures: 0,
        person: true,
        atHead: true,
      },
    });
    const { pass, enqueued } = harness(MOVES, { queued: out });
    await pass();
    await pass();
    expect(enqueued).toEqual([]);
  });
});

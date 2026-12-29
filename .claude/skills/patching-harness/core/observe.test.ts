/**
 * `observe` through a Reader double: GitHub and the cluster as a recorded run saw them, answered from a table of the
 * reads the look makes, give the `Seen` that run recorded. A read the table does not hold fails the test, so the look
 * makes no read but these, and the simulation's Reader need answer no other for these tests.
 */
// biome-ignore-all lint/suspicious/noExplicitAny: GitHub's JSON, as a double gives it
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { APP_BOT, FACTORY, REVIEW_APP, TESTS, type Test } from './catalogue.ts';
import { observer, pinMoves, type Reader } from './observe.ts';
import type { Cluster, Move, Pull, Seen, State } from './state.ts';

const recorded: State = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures', 'runs', '20261218T0932Z-factory.json'), 'utf8'),
);
const test = (id: string): Test => {
  const found = TESTS.find((t) => t.id === id);
  if (!found) throw new Error(`no test ${id}`);
  return found;
};
/** The time the double gives: every `deployedAt` and `issuedAt` a look writes is this. */
const NOW = Date.parse('2026-12-18T10:20:00.000Z');
const REQUIRED = ['lint', 'types', 'tests', 'title'];

/** How GitHub lists and gives a pull request the run recorded. */
const listed = (pull: Pull) => ({
  number: pull.number,
  title: pull.title,
  user: { login: pull.author },
  state: pull.mergedAt ? 'closed' : pull.state,
  created_at: pull.createdAt,
  updated_at: pull.mergedAt ?? pull.createdAt,
  closed_at: pull.mergedAt ?? null,
  merged_at: pull.mergedAt ?? null,
  merge_commit_sha: pull.mergeCommit ?? null,
  head: { ref: pull.branch, sha: pull.head },
  body: null,
});
/** The reads of one pull request: its files, its head's checks with the gate's verdict, and its timeline. */
const reads = (pull: Pull): Record<string, unknown> => ({
  [`pulls/${pull.number}`]: listed(pull),
  [`pulls/${pull.number}/files?per_page=100`]: pull.files.map((filename) => ({ filename })),
  [`commits/${pull.head}/check-runs?per_page=100`]: {
    check_runs: [
      ...REQUIRED.map((name, i) => ({ id: i + 1, name, status: 'completed', conclusion: 'success' })),
      {
        id: 99,
        name: 'review',
        app: { id: REVIEW_APP },
        status: 'completed',
        conclusion: 'success',
        output: {
          title: pull.gateWords,
          summary: `<!-- review-verdict v1\n${JSON.stringify({ judged: [{ number: pull.number, rule: pull.rule }] })}\n-->`,
        },
      },
    ],
  },
  [`issues/${pull.number}/timeline?per_page=100`]: [
    { event: 'added_to_merge_queue', actor: { login: pull.queuedBy, type: 'Bot' }, created_at: pull.queuedAt },
    { event: 'merged', actor: { login: pull.queuedBy, type: 'Bot' }, created_at: pull.mergedAt },
  ],
  [`actions/runs?head_sha=${pull.head}&per_page=100`]: { workflow_runs: [] },
});

/** The factory copy as the run saw it at the end of its watch, for tests 1, 2 and N6. */
function picture(later: Pull[] = []): { reader: Reader; asked: string[] } {
  const seen = recorded.seen;
  const pulls = [...[seen['1'], seen['2']].map((s) => s?.pulls[0] as Pull), ...later];
  const issue = seen.N6?.issues[0];
  const moved = seen['1']?.moves[0]?.to ?? '';
  const answers: Record<string, unknown> = {
    'pulls?state=all&sort=created&direction=desc&per_page=100': pulls.map(listed),
    'pulls?state=open&per_page=100': [],
    [`issues?state=all&since=${recorded.resetAt}&per_page=100`]: [
      {
        number: issue,
        title: `Move ${seen.N6?.moves[0]?.name} to v0.21.1`,
        user: { login: APP_BOT },
        created_at: '2026-12-18T09:52:40Z',
      },
    ],
    rulesets: [{ id: 1 }],
    'rulesets/1': {
      rules: [
        {
          type: 'required_status_checks',
          parameters: { required_status_checks: [...REQUIRED, 'review'].map((context) => ({ context })) },
        },
      ],
    },
    ...Object.assign({}, ...pulls.map(reads)),
  };
  const cluster: Cluster = {
    apps: new Map([
      ['root', { sync: 'Synced', health: 'Healthy', revision: 'later', charts: new Map() }],
      [
        'prometheus',
        { sync: 'Synced', health: 'Healthy', revision: 'later', charts: new Map([['prometheus', '29.49.0']]) },
      ],
    ]),
    pods: [
      {
        name: 'factory/postgres-0',
        ready: true,
        phase: 'Running',
        images: [`postgres@${/sha256:[0-9a-f]{64}/.exec(moved)?.[0]}`],
        restarts: 0,
        waiting: [],
      },
    ],
  };
  const asked: string[] = [];
  const read = async (repo: string, path: string): Promise<any> => {
    expect(repo).toBe(FACTORY);
    asked.push(path);
    if (!(path in answers)) throw new Error(`the double holds no answer for ${path}`);
    return structuredClone(answers[path]);
  };
  const reader: Reader = {
    api: read,
    firstPage: read,
    graphql: async (_repo, query) => {
      throw new Error(`the double holds no answer for ${query.slice(0, 40)}`);
    },
    file: async (_repo, path) => {
      throw new Error(`the double holds no file ${path}`);
    },
    main: async () => 'later',
    past: async (_repo, commit, later) => later === 'later' || later === commit,
    openAlertsAt: async () => 0,
    cluster: async () => cluster,
    appRollout: async () => ({}),
    refresh: async () => {},
    now: () => NOW,
  };
  return { reader, asked };
}

/** What the run recorded of a test, its times the double's. */
const as = (seen: Seen | undefined): Seen => {
  const kept = structuredClone(seen) as Seen;
  if (kept.deployedAt) kept.deployedAt = new Date(NOW).toISOString();
  if (kept.issuedAt) kept.issuedAt = new Date(NOW).toISOString();
  // The recorded words are the first 260 characters, which may end at a space.
  for (const pull of kept.pulls) if (pull.gateWords) pull.gateWords = pull.gateWords.trimEnd();
  return kept;
};

describe('observe through a Reader', () => {
  it('reads the Seen the run recorded, for a deployed image, a deployed chart and an issue', async () => {
    const { reader } = picture();
    const state: State = { ...structuredClone(recorded), seen: {} };
    await observer(reader).observe(state, [test('1'), test('2'), test('N6')]);
    expect(state.seen['1']).toEqual(as(recorded.seen['1']));
    expect(state.seen['2']).toEqual(as(recorded.seen['2']));
    expect(state.seen.N6).toEqual(as(recorded.seen.N6));
  });

  it("reads a merged pull request once, and GitHub's lists again on every look", async () => {
    const { reader, asked } = picture();
    const watch = observer(reader);
    const state: State = { ...structuredClone(recorded), seen: {} };
    await watch.observe(state, [test('1')]);
    const first = asked.length;
    await watch.observe(state, [test('1')]);
    expect(asked.slice(first)).toEqual([
      'pulls?state=all&sort=created&direction=desc&per_page=100',
      'pulls?state=open&per_page=100',
      `issues?state=all&since=${recorded.resetAt}&per_page=100`,
    ]);
    expect(watch.probeFailed).toBe(false);
  });

  it("keeps a move within its major to its pull requests up to its first merge, the major's after it apart", async () => {
    // As on 22 December 2026: Prometheus's major cleared a Critical, so the App opened it on the files' own branch,
    // and it merged by itself at Guarded (rule 9). It is no second pull request of test 2's.
    const own = recorded.seen['2']?.pulls[0] as Pull;
    const at = (minutes: number) => new Date(Date.parse(own.mergedAt ?? '') + minutes * 60_000).toISOString();
    const major: Pull = {
      ...own,
      number: own.number + 20,
      title: 'chore(pin): move prometheus to 31.3.1',
      head: 'b'.repeat(40),
      createdAt: at(30),
      mergedAt: at(45),
      queuedAt: at(40),
    };
    const { reader } = picture([major]);
    const state: State = { ...structuredClone(recorded), seen: {} };
    await observer(reader).observe(state, [test('2')]);
    expect(state.seen['2']?.pulls.map((p) => p.number)).toEqual([own.number]);
  });

  it('finds the scan that listed a major merged before the confirming scan, by the scans between the two', async () => {
    const own = recorded.seen['2']?.pulls[0] as Pull;
    const at = (minutes: number) => new Date(Date.parse(own.mergedAt ?? '') + minutes * 60_000).toISOString();
    const major: Pull = {
      ...own,
      number: own.number + 20,
      title: 'chore(pin): move prometheus to 31.3.1',
      head: 'b'.repeat(40),
      createdAt: at(30),
      mergedAt: at(45),
      queuedAt: at(40),
    };
    const { reader } = picture([major]);
    const next = {
      ...(recorded.seen['2']?.moves[0] as Move),
      from: '29.49.0',
      to: 'chart prometheus 31.3.1 (a major)',
      major: true,
    };
    const scans: Record<number, { minutes: number; head: string; moves: Move[] }> = {
      1: { minutes: -5, head: 'before', moves: [next] },
      2: { minutes: 5, head: 'later', moves: [next] },
      3: { minutes: 10, head: 'other', moves: [next] },
      4: { minutes: 15, head: 'later', moves: [] },
      5: { minutes: 35, head: 'later', moves: [next] },
    };
    const withRuns: Reader = {
      ...reader,
      firstPage: async (repo: string, path: string): Promise<any> =>
        path.startsWith('actions/workflows/vulnerabilities.yml/runs')
          ? {
              workflow_runs: Object.entries(scans).map(([id, scan]) => ({
                id: Number(id),
                event: 'push',
                status: 'completed',
                conclusion: 'success',
                created_at: at(scan.minutes),
                head_sha: scan.head,
              })),
            }
          : reader.firstPage(repo, path),
    };
    const look = async (confirming: { minutes: number; moves: Move[] }) => {
      const state: State = { ...structuredClone(recorded), seen: {} };
      const watch = observer(withRuns);
      await watch.observe(state, [test('2')]);
      state.scan2 = { id: 9, createdAt: at(confirming.minutes), moves: confirming.moves };
      delete state.scan3;
      const read: number[] = [];
      await watch.mergedMajors(state, [test('2')], async (_repo, id) => {
        read.push(id);
        return { moves: scans[id]?.moves };
      });
      return { read, seen: state.seen['2'] };
    };
    const found = await look({ minutes: 60, moves: [] });
    expect(found.read).toEqual([4, 2]);
    expect(found.seen?.majorScan?.id).toBe(2);
    expect(found.seen?.major?.number).toBe(major.number);
    // One the confirming scan lists needs no other, and one merged after that scan is no reason it was not listed.
    expect(await look({ minutes: 60, moves: [next] })).toMatchObject({ read: [] });
    const after = await look({ minutes: 40, moves: [] });
    expect(after.read).toEqual([]);
    expect(after.seen?.majorScan).toBeUndefined();
  });

  it('says a merge is not deployed while no pod runs its digest', async () => {
    const { reader } = picture();
    const empty = { ...reader, cluster: async () => ({ ...(await reader.cluster()), pods: [] }) };
    const state: State = { ...structuredClone(recorded), seen: {} };
    await observer(empty).observe(state, [test('1')]);
    expect(state.seen['1']?.deployedAt).toBeUndefined();
    expect(state.seen['1']?.notDeployed).toBe('no ready pod runs postgres at sha256:35e905948140');
  });
});

describe("a pin pull request's moves", () => {
  const mark = (run: string, names: string[]) =>
    `<!-- factory: pin-moves ${run}${encodeURIComponent(JSON.stringify(names))} -->`;
  it('reads the mark the App writes after the run, a lockfile move by its mark, and the older mark too', () => {
    const title = 'chore(pin): move 2 packages in pnpm-lock.yaml';
    expect(pinMoves({ title, body: mark('1000118 ', ['0a1b2c3d4e5f', 'node']) })).toEqual(['0a1b2c3d4e5f', 'node']);
    expect(pinMoves({ title, body: mark('', ['postgres']) })).toEqual(['postgres']);
    expect(pinMoves({ title: 'chore(pin): move postgres to 18.7', body: '' })).toEqual(['postgres']);
  });
});

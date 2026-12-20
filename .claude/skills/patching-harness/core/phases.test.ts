/**
 * Batch D's phases read and watched as confirm.sh reads and watches them: the moves' pull requests through a Reader
 * double, `harness.ts waits`'s reading again while a target moved, a phase's watch and hold on a clock of the test's
 * own, and the deploy pin's line.
 */
// biome-ignore-all lint/suspicious/noExplicitAny: GitHub's JSON, as a double gives it
import { describe, expect, it } from 'vitest';
import { MOVED_WAIT_MS } from '../bin/decide.ts';
import { APP_BOT } from './catalogue.ts';
import type { Reader } from './observe.ts';
import {
  deployLine,
  deployMerged,
  type ListedPull,
  LOOK_MS,
  readWaits,
  type Time,
  WAITS_NO_VERDICT,
  type WaitsRead,
  waitingPulls,
  waitsSaid,
  watchPhase,
} from './phases.ts';

const REPO = 'the-roganator/cv-software-factory-scratch';
const SINCE = '2026-12-20T10:00:00Z';
const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

/** A clock whose sleep moves it on, and nothing else. */
function clock(start = 0): Time & { slept: number[] } {
  let now = start;
  const slept: number[] = [];
  return {
    slept,
    now: () => now,
    sleep: async (ms) => {
      slept.push(ms);
      now += ms;
    },
  };
}

/** A Reader that answers the reads a phase makes from a table, and fails any other. */
function reader(table: Record<string, unknown>, queue: number[] = []): Reader {
  const answer = async (repo: string, path: string) => {
    if (repo !== REPO || !(path in table)) throw new Error(`unexpected read ${repo} ${path}`);
    return table[path];
  };
  return {
    api: answer,
    firstPage: answer,
    graphql: async (_repo: string, query: string) => {
      if (!query.includes('mergeQueue')) throw new Error(`unexpected query ${query}`);
      return {
        repository: { mergeQueue: { entries: { nodes: queue.map((number) => ({ pullRequest: { number } })) } } },
      };
    },
  } as unknown as Reader;
}

const pull = (number: number, over: Record<string, unknown> = {}) => ({
  number,
  title: `chore(pin): move prometheus to 28.1.0`,
  user: { login: APP_BOT },
  created_at: '2026-12-20T10:05:00Z',
  head: { sha: HEAD },
  ...over,
});
const word = (number: number, head: string, waits: string, why: string) =>
  JSON.stringify({ msg: 'the pin pull request waits to be queued', number, head, waits, why });

describe('the moves’ pull requests a phase reads', () => {
  it('takes the App’s move pull requests opened since, with the queue and the checks still running', async () => {
    const r = reader(
      {
        'pulls?state=open&per_page=100': [
          pull(1),
          pull(2, { user: { login: 'dependabot[bot]' } }),
          pull(3, { created_at: '2026-12-20T09:59:59Z' }),
          pull(4, { title: 'chore(deploy): the local deploy pin' }),
          pull(5, { head: { sha: OTHER } }),
        ],
        [`commits/${HEAD}/check-runs?per_page=100`]: { check_runs: [{ status: 'completed' }, { status: 'queued' }] },
        [`commits/${OTHER}/check-runs?per_page=100`]: { check_runs: [{ status: 'completed' }] },
      },
      [5],
    );
    expect(await waitingPulls(r, REPO, SINCE)).toEqual([
      { number: 1, head: HEAD, title: pull(1).title, queued: false, pending: 1 },
      { number: 5, head: OTHER, title: pull(1).title, queued: true, pending: 0 },
    ]);
  });

  it('reads the worker’s words from its log, and the newest scan only where a head waits for the verdict', async () => {
    const r = reader({
      'pulls?state=open&per_page=100': [pull(1)],
      [`commits/${HEAD}/check-runs?per_page=100`]: { check_runs: [] },
    });
    let asked = 0;
    const newestMoves = async () => {
      asked++;
      return [];
    };
    const stopped = await readWaits({
      reader: r,
      repo: REPO,
      since: SINCE,
      want: 'stopped',
      log: () => word(1, HEAD, 'stopped', 'the line is stopped, so a move waits for Martin'),
      newestMoves,
    });
    expect(stopped.reading).toEqual({ reads: 'waits' });
    expect(asked).toBe(0);
    const held = await readWaits({
      reader: r,
      repo: REPO,
      since: SINCE,
      want: 'stopped',
      log: () => word(1, HEAD, 'verdict', 'the gate has not judged this head'),
      newestMoves,
    });
    expect(held.reading.reads).toBe('fault');
    expect(asked).toBe(1);
  });
});

const read = (reads: WaitsRead['reading'], words: [number, string, string][] = []): WaitsRead => ({
  pulls: [{ number: 1, head: HEAD, title: 'chore(pin): move prometheus to 28.1.0', queued: false, pending: 0 }],
  words: new Map(words.map(([n, waits, why]) => [`${n} ${HEAD}`, { waits, why }])),
  reading: reads,
});

describe('harness.ts waits', () => {
  it('says each pull request’s word and the reading’s, with 0 when every one waits', async () => {
    const said = await waitsSaid(
      async () => read({ reads: 'waits' }, [[1, 'stopped', 'the line is stopped, so a move waits for Martin']]),
      'stopped',
      clock(),
    );
    expect(said).toEqual({
      status: 0,
      lines: [
        `#1 at aaaaaaa: waits for stopped (the line is stopped, so a move waits for Martin)`,
        "every move's pull request waits, unqueued: stopped",
      ],
    });
  });

  it('reads again while a target moved, and has its verdict once the word on the new head comes', async () => {
    const time = clock();
    let reads = 0;
    const said = await waitsSaid(
      async () => (++reads < 4 ? read({ reads: 'moved', why: 'no verdict: moved' }) : read({ reads: 'waits' })),
      'either',
      time,
    );
    expect(said.status).toBe(0);
    expect(time.slept).toEqual([LOOK_MS, LOOK_MS, LOOK_MS]);
  });

  it('has no verdict when the word does not come in time, and fails on a fault at once', async () => {
    const time = clock();
    const moved = await waitsSaid(async () => read({ reads: 'moved', why: 'no verdict: moved' }), 'either', time);
    expect(moved.status).toBe(WAITS_NO_VERDICT);
    expect(moved.lines.at(-1)).toBe('no verdict: moved');
    expect(time.now()).toBe(MOVED_WAIT_MS);
    const fault = clock();
    expect(
      (await waitsSaid(async () => read({ reads: 'fault', why: '#1 is in the merge queue' }), 'either', fault)).status,
    ).toBe(1);
    expect(fault.slept).toEqual([]);
    expect(
      (await waitsSaid(async () => read({ reads: 'none', why: 'no verdict: none' }), 'either', fault)).status,
    ).toBe(WAITS_NO_VERDICT);
  });
});

describe('a phase of batch D', () => {
  const said = (status: number, last = 'the reading') => ({
    status,
    lines: ['#1 at aaaaaaa: waits for stopped (…)', last],
  });

  it('ends once every move waits, holds, reads again, and prints confirm.sh’s line', async () => {
    const time = clock();
    let asks = 0;
    const phase = await watchPhase({
      label: '26 a stopped line queues no move, Guarded',
      ask: async () => (++asks < 3 ? said(1) : said(0, "every move's pull request waits, unqueued: stopped")),
      limitMs: 30 * 60_000,
      holdMs: 5 * 60_000,
      time,
    });
    expect(phase).toEqual({
      mark: 'PASS',
      line: "26 a stopped line queues no move, Guarded: PASS, every move's pull request waits, unqueued: stopped",
      details: ['  #1 at aaaaaaa: waits for stopped (…)'],
    });
    expect(time.slept).toEqual([LOOK_MS, LOOK_MS, 5 * 60_000]);
    expect(asks).toBe(4);
  });

  it('fails on what it reads after the hold, whatever it read before', async () => {
    let asks = 0;
    const phase = await watchPhase({
      label: 'no move queued, Supervised and running',
      ask: async () => (++asks === 1 ? said(0) : said(1, '#1 is in the merge queue')),
      limitMs: 6 * 60_000,
      holdMs: 0,
      time: clock(),
    });
    expect(phase.line).toBe('no move queued, Supervised and running: FAIL, #1 is in the merge queue');
  });

  it('watches to its limit, and marks no verdict where no move has a pull request open', async () => {
    const time = clock();
    const phase = await watchPhase({
      label: 'no move queued, Supervised and running',
      ask: async () => said(WAITS_NO_VERDICT, 'no verdict: no move has a pull request open'),
      limitMs: 6 * 60_000,
      holdMs: 0,
      time,
    });
    expect(phase.mark).toBe('NO VERDICT');
    expect(time.now()).toBe(6 * 60_000);
  });

  it('in the first phase, is not settled until the deploy pin has merged, and asks the waits only then', async () => {
    const time = clock();
    let merged = false;
    let asks = 0;
    const phase = await watchPhase({
      label: 'no move queued, Supervised and stopped',
      ask: async () => {
        asks++;
        return said(0);
      },
      settled: async () => {
        if (time.now() >= 3 * LOOK_MS) merged = true;
        return merged;
      },
      limitMs: 35 * 60_000,
      holdMs: 0,
      time,
    });
    expect(phase.mark).toBe('PASS');
    expect(time.slept).toEqual([LOOK_MS, LOOK_MS, LOOK_MS]);
    expect(asks).toBe(2);
  });

  it('cuts each line to confirm.sh’s 300 characters', async () => {
    const phase = await watchPhase({
      label: 'x',
      ask: async () => ({ status: 1, lines: ['y'.repeat(400), 'z'.repeat(400)] }),
      limitMs: 0,
      holdMs: 0,
      time: clock(),
    });
    expect(phase.line).toBe(`x: FAIL, ${'z'.repeat(300)}`);
    expect(phase.details).toEqual([`  ${'y'.repeat(300)}`]);
  });
});

describe('the deploy pin', () => {
  const pulls: ListedPull[] = [
    { number: 9, title: 'chore(deploy): pin the local images', createdAt: '2026-12-20T10:40:00Z', mergedAt: null },
    { number: 8, title: 'chore(pin): move prometheus to 28.1.0', createdAt: '2026-12-20T10:30:00Z', mergedAt: null },
    {
      number: 7,
      title: 'chore(deploy): pin the local images',
      createdAt: '2026-12-20T10:10:00Z',
      mergedAt: '2026-12-20T10:35:00Z',
    },
    {
      number: 6,
      title: 'chore(deploy): pin the local images',
      createdAt: '2026-12-20T09:00:00Z',
      mergedAt: '2026-12-20T09:30:00Z',
    },
  ];

  it('is settled once one opened since has merged, and passes on the newest', () => {
    expect(deployMerged(pulls, SINCE)).toBe(true);
    expect(deployMerged(pulls.slice(0, 2), SINCE)).toBe(false);
    expect(deployLine(pulls.slice(2), SINCE)).toEqual({
      pass: true,
      line: 'deploy pin: PASS, merged at Supervised with the line stopped: #7 merged=2026-12-20T10:35:00Z',
    });
  });

  it('fails where the newest is open, or none was opened since', () => {
    expect(deployLine(pulls, SINCE).line).toBe(
      'deploy pin: FAIL, not merged at Supervised with the line stopped (#9 merged=null)',
    );
    expect(deployLine(pulls.slice(3), SINCE).line).toBe(
      'deploy pin: FAIL, not merged at Supervised with the line stopped (no deploy pull request)',
    );
  });
});

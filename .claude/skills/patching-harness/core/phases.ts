/**
 * Batch D's three phases (TESTS.md 26 and "By autonomy level"), as `confirm.sh` watches them and both runs read them:
 * whether every move's pull request the App opened since a time waits as a phase wants (`harness.ts waits`, decide.ts's
 * `waitsReading`), how a phase is watched until it settles and then held (confirm.sh's `phase` and `d_settled`), and
 * the deploy pin's line. The harness reads the scratch copy with `gh` and the scratch cluster's worker's log with
 * `kubectl`, the simulation its own fakes: each through a `Reader`, a log and a clock handed in, so both read by the
 * same rules and print the same lines.
 */
// biome-ignore-all lint/suspicious/noExplicitAny: it reads GitHub's JSON as each gives it, untyped, as observe does
import {
  type ListedMove,
  MOVED_WAIT_MS,
  type QueueWord,
  queueWords,
  VERDICT_WAIT,
  type WaitingPull,
  waitsReading,
} from '../bin/decide.ts';
import { APP_BOT } from './catalogue.ts';
import type { Reader } from './observe.ts';

/** What a phase wants of every move's pull request: the stop's word, the level's at Supervised, or either. */
export type Want = 'stopped' | 'supervised' | 'either';
export type Reading = ReturnType<typeof waitsReading>;

/** How often a phase, and a reading that waits for a moved target's new head, looks again: confirm.sh's `sleep 20`. */
export const LOOK_MS = 20_000;
/** The longest line of `harness.ts waits` a phase keeps, as confirm.sh's `cut -c1-300` keeps it. */
const LINE = 300;

/** The clock a phase is watched by: the real one for the harness, the virtual one for the simulation. */
export interface Time {
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** One reading of the moves' pull requests, as `harness.ts waits` makes it. */
export interface WaitsRead {
  pulls: WaitingPull[];
  words: Map<string, QueueWord>;
  reading: Reading;
}

/**
 * Every move's pull request the App opened since `since` and still open, as a phase reads it: its newest head and
 * title, whether it is in the merge queue, and how many of its head's checks still run.
 */
export async function waitingPulls(reader: Reader, repo: string, since: string): Promise<WaitingPull[]> {
  const open = (await reader.api<any[]>(repo, 'pulls?state=open&per_page=100')).filter(
    (p) => p.user.login === APP_BOT && p.created_at >= since && p.title.startsWith('chore(pin): '),
  );
  const queue: number[] =
    (
      await reader.graphql(
        repo,
        'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { mergeQueue(branch: "main") { entries(first: 50) { nodes { pullRequest { number } } } } } }',
      )
    ).repository.mergeQueue?.entries.nodes.map((n: any) => n.pullRequest.number) ?? [];
  const pulls: WaitingPull[] = [];
  for (const p of open) {
    const runs = (await reader.api<any>(repo, `commits/${p.head.sha}/check-runs?per_page=100`)).check_runs ?? [];
    pulls.push({
      number: p.number,
      head: p.head.sha,
      title: p.title,
      queued: queue.includes(p.number),
      pending: runs.filter((run: any) => run.status !== 'completed').length,
    });
  }
  return pulls;
}

/**
 * One reading: the pull requests, the worker's last word at each head from its log (since the time a phase counts its
 * words from), and `waitsReading` of them. The newest scan's moves are asked for only where the worker says a head
 * waits for the gate's verdict, as whether its target moved on is then the question (decide.ts's `movedUnder`).
 */
export async function readWaits(o: {
  reader: Reader;
  repo: string;
  since: string;
  want: Want;
  /** The worker's log from the time its words count, one JSON line a line. */
  log: () => string | Promise<string>;
  /** The newest finished scan's moves, or nothing where none left a `moves.json`. */
  newestMoves: () => Promise<readonly Pick<ListedMove, 'name' | 'to'>[] | undefined>;
}): Promise<WaitsRead> {
  const pulls = await waitingPulls(o.reader, o.repo, o.since);
  const words = queueWords(await o.log());
  const held = pulls.some((p) => words.get(`${p.number} ${p.head}`)?.waits === VERDICT_WAIT);
  return { pulls, words, reading: waitsReading(pulls, words, o.want, held ? await o.newestMoves() : undefined) };
}

/** `harness.ts waits`'s exit status for a phase with no verdict, which confirm.sh's `phase` marks so. */
export const WAITS_NO_VERDICT = 3;

/**
 * `harness.ts waits`: a reading, made again every `LOOK_MS` while the only pull requests that do not wait are those a
 * target moved under, for `MOVED_WAIT_MS` at most (the worker's word on the head for the new target may yet come), and
 * then said. Its lines, a pull request a line and the reading's word last, and its exit status: 0 when every one waits,
 * 1 for a fault, and `WAITS_NO_VERDICT` for a target moved with no word in time, or no move's pull request open.
 */
export async function waitsSaid(
  read: () => Promise<WaitsRead>,
  want: Want,
  time: Time,
): Promise<{ status: 0 | 1 | typeof WAITS_NO_VERDICT; lines: string[] }> {
  const until = time.now() + MOVED_WAIT_MS;
  let { pulls, words, reading } = await read();
  while (reading.reads === 'moved' && time.now() < until) {
    await time.sleep(LOOK_MS);
    ({ pulls, words, reading } = await read());
  }
  const lines = pulls.map((p) => {
    const word = words.get(`${p.number} ${p.head}`);
    return `#${p.number} at ${p.head.slice(0, 7)}: ${word ? `waits for ${word.waits} (${word.why})` : 'no word yet'}`;
  });
  lines.push(reading.reads === 'waits' ? `every move's pull request waits, unqueued: ${want}` : reading.why);
  return { status: reading.reads === 'waits' ? 0 : reading.reads === 'fault' ? 1 : WAITS_NO_VERDICT, lines };
}

/** A phase's line, confirm.sh's: `<label>: PASS|FAIL|NO VERDICT, <the reading's word>`, then each pull request's. */
export interface PhaseSaid {
  mark: 'PASS' | 'FAIL' | 'NO VERDICT';
  line: string;
  /** What the worker said of each pull request, indented as confirm.sh indents it. */
  details: string[];
}

/**
 * A phase of batch D, watched as confirm.sh watches one (its `phase`, and `d_settled` for the first): every `LOOK_MS`
 * until every move's pull request waits as the phase wants and `settled` holds too where it is given (the first
 * phase's: the deploy pin's pull request has merged), or `limitMs` has passed; then `holdMs` more, in which none may be
 * queued; then read once more, and marked by what that reading says: PASS when every one waits, NO VERDICT when no
 * move has a pull request open or the only ones that do not wait had their target move during the run, FAIL else.
 */
export async function watchPhase(o: {
  label: string;
  /** One `harness.ts waits` of the phase's want. */
  ask: () => Promise<{ status: number; lines: string[] }>;
  limitMs: number;
  holdMs: number;
  /** What must hold beside the waits for the watch to end early, asked first. */
  settled?: () => Promise<boolean>;
  time: Time;
}): Promise<PhaseSaid> {
  const until = o.time.now() + o.limitMs;
  for (;;) {
    if ((!o.settled || (await o.settled())) && (await o.ask()).status === 0) break;
    if (o.time.now() >= until) break;
    await o.time.sleep(LOOK_MS);
  }
  if (o.holdMs) await o.time.sleep(o.holdMs);
  const said = await o.ask();
  const mark = said.status === 0 ? 'PASS' : said.status === WAITS_NO_VERDICT ? 'NO VERDICT' : 'FAIL';
  const cut = said.lines.map((l) => l.slice(0, LINE));
  return { mark, line: `${o.label}: ${mark}, ${cut.at(-1) ?? ''}`, details: cut.slice(0, -1).map((l) => `  ${l}`) };
}

/** A pull request as `gh pr list` gives it to the deploy pin's reading. */
export interface ListedPull {
  number: number;
  title: string;
  createdAt: string;
  mergedAt: string | null;
}

/** The local deploy pin's pull requests the App opened after `since`, newest first, as `gh pr list --state all` lists them. */
export function deployPulls(pulls: readonly ListedPull[], since: string): ListedPull[] {
  return pulls
    .filter((p) => p.createdAt > since && p.title.startsWith('chore(deploy): '))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.number - a.number);
}

/** Whether a deploy pin's pull request opened after `since` has merged: the first phase's `settled`. */
export function deployMerged(pulls: readonly ListedPull[], since: string): boolean {
  return deployPulls(pulls, since).some((p) => p.mergedAt);
}

/**
 * The deploy pin's line, confirm.sh's: PASS where the newest deploy pull request opened after `since` has merged, at
 * Supervised with the line stopped, as neither governs it; FAIL where it has not, or none was opened.
 */
export function deployLine(pulls: readonly ListedPull[], since: string): { pass: boolean; line: string } {
  const newest = deployPulls(pulls, since)[0];
  const said = newest ? `#${newest.number} merged=${newest.mergedAt ?? 'null'}` : '';
  return newest?.mergedAt
    ? { pass: true, line: `deploy pin: PASS, merged at Supervised with the line stopped: ${said}` }
    : {
        pass: false,
        line: `deploy pin: FAIL, not merged at Supervised with the line stopped (${said || 'no deploy pull request'})`,
      };
}

/** The pull requests of a repository as the deploy pin's reading lists them: the newest twenty, any state. */
export async function listedPulls(reader: Reader, repo: string): Promise<ListedPull[]> {
  const pulls = await reader.firstPage<any[]>(repo, 'pulls?state=all&sort=created&direction=desc&per_page=20');
  return pulls.map((p) => ({
    number: p.number,
    title: p.title,
    createdAt: p.created_at,
    mergedAt: p.merged_at ?? null,
  }));
}

/** The three phases' limits and holds, as confirm.sh gives them. */
export const PHASES = {
  /** Supervised and stopped: watched until the deploy pin has merged and every move waits, 35 minutes at most. */
  stopped: { label: 'no move queued, Supervised and stopped', want: 'either', limitMs: 35 * 60_000, holdMs: 0 },
  /** 26: Guarded and still stopped, the worker restarted: thirty minutes for its words, then five more held. */
  guarded: {
    label: '26 a stopped line queues no move, Guarded',
    want: 'stopped',
    limitMs: 30 * 60_000,
    holdMs: 5 * 60_000,
  },
  /** Supervised and the line running: each waits for the level, six minutes at most. */
  running: { label: 'no move queued, Supervised and running', want: 'supervised', limitMs: 6 * 60_000, holdMs: 0 },
} as const satisfies Record<string, { label: string; want: Want; limitMs: number; holdMs: number }>;

/**
 * Why a pull request is not added to the merge queue now, as the worker's queues judge a head: whose commit it is, the
 * review gate's verdict, the checks main requires, and the line's stop and the autonomy level
 * (docs/COMPONENTS/APPROVAL-ROUTING.md#the-workers-part). What is done about each wait is in `queue-one.ts`.
 */
import type { Autonomy } from '@software-factory/events';
import { z } from 'zod';
import { APP_LOGIN } from './actions.ts';
import type { WatchedHeads } from './branches.ts';
import { type Merging, mergingWait } from './level.ts';
import { REVIEW_CHECK, type ReviewVerdict } from './merging.ts';
import { SCAN_SETTLES } from './pin-branch.ts';
import { type CheckRun, finished, outcomeOf, type Reads } from './reads.ts';

export const PULLS = z.array(
  z.object({
    number: z.number().int().positive(),
    title: z.string(),
    draft: z.boolean().optional(),
    user: z.object({ id: z.number().int() }).nullable(),
    labels: z.array(z.object({ name: z.string() })),
    head: z.object({ ref: z.string(), sha: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
    base: z.object({ ref: z.string() }),
    body: z.string().nullable().optional(),
  }),
);
/** A pull request as the queue reads it from GitHub's list: a deploy's or a pin move's. */
export type QueuePull = z.infer<typeof PULLS>[number];

/** Why a pull request is not added to the queue now, in a few words, or undefined when it may be. */
export type QueueWait =
  | { waits: 'not-a-deploy'; why: string }
  | { waits: 'carries'; why: string }
  | { waits: 'not-a-pin'; why: string }
  | { waits: 'not-a-workflow-pin'; why: string }
  | { waits: 'verdict'; why: string }
  | { waits: 'checks'; why: string }
  | { waits: 'stopped'; why: string }
  | { waits: 'level'; why: string }
  | { waits: 'failed'; why: string }
  | { waits: 'conflict'; why: string };

/**
 * Whether a pull request's head is the commit its watch wrote to its branch: the positive check every queue makes
 * before it reads anything more. A head at any other commit, whoever put it there, is not the watch's.
 */
export function headWait(
  heads: Pick<WatchedHeads, 'has'>,
  repo: string,
  pull: QueuePull,
  waits: 'not-a-deploy' | 'not-a-pin',
): QueueWait | undefined {
  if (heads.has(repo, pull.head.ref, pull.head.sha)) return undefined;
  return { waits, why: `its head is not the commit the watch wrote to ${pull.head.ref}` };
}

/**
 * The gate's rules a pull request the worker queues may pass by: a deploy pin's (`exact-pin`), and a move's (`move`, or
 * `major` for one that crosses a major and clears no Critical), which the level then decides (`ENQUEUES`).
 */
export type QueueRule = 'exact-pin' | 'move' | 'major';

/** The rules a pin move may pass by: which of them the worker queues is the level's (`levelWait`). */
export const MOVE_RULES: readonly QueueRule[] = ['move', 'major'];

/** Whether the gate passed a head by one of the rules: its own verdict on that head, by one of them, and not pending. */
export function verdictWait(
  verdict: Pick<ReviewVerdict, 'head' | 'judged' | 'problem'>,
  head: string,
  rules: readonly QueueRule[],
): QueueWait | undefined {
  const { judged } = verdict;
  if (verdict.head !== head || judged?.head !== head) {
    return { waits: 'verdict', why: verdict.problem ?? 'the gate has not judged this head' };
  }
  if (judged.pending !== undefined) return { waits: 'verdict', why: `the gate waits: ${judged.pending}` };
  if (!(rules as readonly string[]).includes(judged.rule)) {
    return { waits: 'verdict', why: `the gate's rule is ${judged.rule}, not ${rules.join(' or ')}` };
  }
  return undefined;
}

const LEVEL_NAME: Record<Autonomy, string> = {
  supervised: 'Supervised',
  guarded: 'Guarded',
  'lights-out': 'Lights-out',
};

/**
 * Whether the line's stop and the autonomy level in force let the worker queue a pull request the gate passed by a
 * rule (`enqueues`, as the line asks it): the stop's wait first, then the level's.
 */
export function levelWait(merging: Merging, rule: QueueRule): QueueWait | undefined {
  const waits = mergingWait(merging, rule);
  const a = /^[aeiou]/.test(rule) ? 'an' : 'a';
  if (waits === 'stopped') return { waits, why: `the line is stopped, so ${a} ${rule} waits for Martin` };
  if (waits === 'level') return { waits, why: `at ${LEVEL_NAME[merging.autonomy]} ${a} ${rule} waits for Martin` };
  return undefined;
}

/** The factory's App as GitHub names it on its check runs: its runs never pass a deploy's checks. */
const FACTORY_APP = APP_LOGIN.replace(/\[bot\]$/, '');

/**
 * How the checks main requires stand on a head, by each one's latest run there: the review gate's is read as its
 * verdict, not here, and the factory's App's own runs count for nothing.
 */
export function checksWait(runs: readonly CheckRun[], required: readonly string[]): QueueWait | undefined {
  // No required check read is no check passed: a ruleset that could not be read, or moved, queues nothing.
  if (!required.length) return { waits: 'checks', why: "main's rulesets name no required check" };
  const latest = latestRequired(runs, required);
  const failed = latest.filter(failedRun).map((run) => run.name);
  if (failed.length) return { waits: 'failed', why: `failed: ${failed.join(', ')}` };
  const names = required.filter((name) => name !== REVIEW_CHECK);
  const running = names.filter((name) => {
    const run = latest.find((each) => each.name === name);
    return !run || !finished(run);
  });
  if (running.length) return { waits: 'checks', why: `waiting for ${running.join(', ')}` };
  return undefined;
}

/**
 * How long after a head was written a required check it has no run of, or the gate's verdict, is waited for before the
 * head is written again (`writeAgain`); a verdict left pending, from when the gate last ended there. GitHub Actions may never start, and the gate may end unable to read what it
 * judges by; nothing else runs either again. Of 160 pull requests of the App's in December 2026 the slowest first run
 * began in a minute, and the slowest verdict came in sixteen.
 */
export const UNANSWERED_MS = 60 * 60_000;

/**
 * The required checks that have not answered at a head: one with no run there, and the gate's, not judged or pending,
 * but for a verdict only a newer scan settles, which no other run of the gate would give sooner.
 */
export function unanswered(
  verdict: Pick<ReviewVerdict, 'head' | 'judged'>,
  head: string,
  runs: readonly CheckRun[],
  required: readonly string[],
): string[] {
  const { judged } = verdict;
  const ran = new Set(latestRequired(runs, required).map((run) => run.name));
  const pending = judged?.pending;
  const waits = verdict.head === head && (judged?.head !== head || (pending && !pending.endsWith(SCAN_SETTLES)));
  return required.filter((name) => (name === REVIEW_CHECK ? waits : !ran.has(name)));
}

/** Whether a required check has failed at a head, or not answered, as they are now: what the pin watch asks before it writes a head out of its check runs again. */
export const checksFailed =
  (reads: Pick<Reads, 'checkRuns' | 'requiredChecks' | 'reviewVerdict'>) =>
  async (repo: string, number: number, head: string): Promise<boolean> => {
    const [verdict, runs, required] = await Promise.all([
      reads.reviewVerdict(repo, number),
      reads.checkRuns(repo, head),
      reads.requiredChecks(repo, 'main'),
    ]);
    return checksWait(runs, required)?.waits === 'failed' || unanswered(verdict, head, runs, required).length > 0;
  };

/** The latest run of each check main requires but the gate's, as `checksWait` reads them: the App's own count for nothing. */
export function latestRequired(runs: readonly CheckRun[], required: readonly string[]): CheckRun[] {
  const latest = new Map<string, CheckRun>();
  for (const run of [...runs].sort((a, b) => a.id - b.id)) if (run.app !== FACTORY_APP) latest.set(run.name, run);
  return required.flatMap((name) => (name === REVIEW_CHECK ? [] : (latest.get(name) ?? [])));
}

export const failedRun = (run: CheckRun): boolean => finished(run) && outcomeOf(run.conclusion) === 'failure';

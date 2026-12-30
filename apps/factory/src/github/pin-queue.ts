/**
 * The pin queue: adds the pin watch's pull requests to the merge queue, each once the review gate passed its head as a
 * move the autonomy level queues and nobody but the App ever took its `pin` label off, which is how Martin holds one.
 *
 * When each is added, written again or left for Martin is in docs/COMPONENTS/APPROVAL-ROUTING.md#the-workers-part. How
 * the watch does it is in docs/COMPONENTS/GITHUB-WORKER.md#the-deploy-queue.
 *
 * A dry run adds none: its pin watch writes no commit to GitHub for the queue to know as the watch's own.
 */
import { z } from 'zod';
import { BranchRefused, pinBranch } from './branches.ts';
import type { GitHub } from './client.ts';
import { APP_USER } from './issues.ts';
import type { LevelReader } from './level.ts';
import { namedBy } from './made.ts';
import { otherBranch } from './pin-branch.ts';
import { guardPinBranch } from './pin-guard.ts';
import { PIN_LABEL, PIN_REPOS, type PinScope } from './pins.ts';
import type { Watch } from './poller.ts';
import { closedPins } from './pull-states.ts';
import { type DeployQueueDependencies, OPEN_PAGES, openPulls, queueOne, queueState, settleGone } from './queue-one.ts';
import { headWait, MOVE_RULES, type QueuePull, type QueueWait } from './queue-waits.ts';

/** The pin queue's: the queue's, and the line's stop and the level in force, which decide which moves it adds (`level.ts`). */
export interface PinQueueDependencies extends DeployQueueDependencies {
  level: LevelReader;
}

/**
 * Whether a pull request is the pin watch's own in a repository, by what GitHub's list shows of it: the App's, from
 * `factory/pin/<files>` of that repository into main, not a draft, labelled `pin`. Who labelled it is read apart
 * (`labelWait`), from its events.
 */
export function pinPullWait(repo: string, pull: QueuePull): QueueWait | undefined {
  const not = (why: string): QueueWait => ({ waits: 'not-a-pin', why });
  if (pull.user?.id !== APP_USER) return not('the App did not open it');
  if (pull.head.repo?.full_name !== repo) return not(`it is not from a branch of ${repo}`);
  try {
    guardPinBranch(pull.head.ref);
  } catch (error) {
    if (error instanceof BranchRefused) return not(`${pull.head.ref} is not a pin move's branch`);
    throw error;
  }
  if (pull.base.ref !== 'main') return not(`it is into ${pull.base.ref}, not main`);
  if (pull.draft) return not('it is a draft');
  if (!pull.labels.some((l) => l.name === PIN_LABEL)) return not(`it has no ${PIN_LABEL} label`);
  return undefined;
}

const LABEL_EVENTS = z.array(
  z.object({
    event: z.string(),
    actor: z.object({ id: z.number().int() }).nullable(),
    label: z.object({ name: z.string() }).optional(),
    created_at: z.string().optional(),
  }),
);
export type LabelEvents = z.infer<typeof LABEL_EVENTS>;

/** How many pages of a pull request's events are read before it is held as one that cannot be read whole. */
const EVENT_PAGES = 5;

/**
 * Whether only the App ever gave a pull request the `pin` label or took it off, by its events: given at least once,
 * and never by anyone else, so a label someone else put back after the App's was taken off is no pin's; and never
 * taken off by anyone else, so Martin holds a pin move by taking its label off, though the pin watch puts it back; and
 * never reopened by the App. A pull request whose events run past `EVENT_PAGES` pages is not read whole, and waits.
 */
export function labelWait(events: LabelEvents, whole: boolean): QueueWait | undefined {
  const not = (why: string): QueueWait => ({ waits: 'not-a-pin', why });
  if (!whole) return not('its events run past what is read');
  const labelled = events.filter((e) => e.event === 'labeled' && e.label?.name === PIN_LABEL);
  if (!labelled.length) return not(`nobody labelled it ${PIN_LABEL}`);
  if (labelled.some((e) => e.actor?.id !== APP_USER)) return not(`someone but the App labelled it ${PIN_LABEL}`);
  if (heldByLabel(events)) return not(`someone but the App took its ${PIN_LABEL} label off`);
  // The pin watch never reopens a pull request: one the App reopened was closed, by Martin or the watch, and opened
  // again by a worker that asked, so it is not the watch's to queue.
  if (events.some((e) => e.event === 'reopened' && e.actor?.id === APP_USER)) return not('the App reopened it');
  return undefined;
}

/**
 * Whether anyone but the App ever took the `pin` label off a pull request, by its events: Martin's hold of it. Anyone's
 * hand holds, not his alone: a hold only ever keeps a move for Martin, so it fails closed, and what passes a pull
 * request is the gate's verdict, which has its own rule for who may.
 */
function heldByLabel(events: LabelEvents): boolean {
  return events.some((e) => e.event === 'unlabeled' && e.label?.name === PIN_LABEL && e.actor?.id !== APP_USER);
}

/** When anyone but the App last took the `pin` label off, by GitHub's times, or undefined when it gives none. */
const heldSince = (events: LabelEvents): string | undefined =>
  events
    .filter((e) => e.event === 'unlabeled' && e.label?.name === PIN_LABEL && e.actor?.id !== APP_USER)
    .map((e) => e.created_at)
    .filter((t) => t !== undefined)
    .sort()
    .at(-1);

const MATCHING_REFS = z.array(z.object({ ref: z.string(), object: z.object({ sha: z.string() }) }));

/** The commits the pin watch's branches (`factory/pin/…`, `factory/pin-next/…`) point at in a repository. */
export const pinHeadsOf =
  (github: GitHub) =>
  async (repo: string): Promise<string[]> => {
    const refs: z.infer<typeof MATCHING_REFS> = [];
    for (let page = 1; ; page++) {
      const { body } = await github.poll(
        repo,
        `/repos/${repo}/git/matching-refs/heads/factory/pin?per_page=100&page=${page}`,
        MATCHING_REFS,
      );
      refs.push(...body);
      if (body.length < 100) break;
      // Past what is read, a head may be missed: no branch is set until the pin branches are fewer.
      if (page === OPEN_PAGES) throw new Error(`More pin branches are in ${repo} than the door reads.`);
    }
    return refs.filter((ref) => pinBranch(ref.ref.replace(/^refs\/heads\//, ''))).map((ref) => ref.object.sha);
  };

const CLOSED = z.array(
  z.object({
    number: z.number().int().positive(),
    title: z.string(),
    user: z.object({ id: z.number().int() }).nullable(),
    body: z.string().nullable().optional(),
    head: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
    merged_at: z.string().nullable().optional(),
    closed_at: z.string().nullable().optional(),
  }),
);

/**
 * Watches the pin watch's open pull requests in a repository, and adds each to the merge queue once the gate passed
 * its head as a move the autonomy level queues and its checks are green. Only what the watch wrote is queued: the
 * watch commits only the moves it is told to take (`PIN_WATCH_ONLY`), and a head it did not write, one left open from
 * an earlier setting or opened by hand on a pin branch among them, waits (`headWait`); told none (`only`), it reads
 * nothing. A pull request on a pin branch or labelled `pin` that is not the pin watch's own waits, and says why; every
 * other open pull request is not read further.
 */
export function pinQueueWatch(deps: PinQueueDependencies, repo: string, only: PinScope = []): Watch {
  const { github } = deps;
  if (!PIN_REPOS.includes(repo)) throw new Error(`The worker does not queue ${repo}'s pin moves.`);
  const state = queueState(deps, repo, 'pin', 'pin-queue');

  /** Every event of a pull request, page by page, up to `EVENT_PAGES`; whole only when no event lies past them. */
  const eventsOf = async (number: number): Promise<{ events: LabelEvents; whole: boolean }> => {
    const events: LabelEvents = [];
    for (let page = 1; ; page++) {
      const { body } = await github.poll(
        repo,
        `/repos/${repo}/issues/${number}/events?per_page=100&page=${page}`,
        LABEL_EVENTS,
      );
      if (page > EVENT_PAGES) return { events, whole: body.length === 0 };
      events.push(...body);
      if (body.length < 100) return { events, whole: true };
    }
  };

  /**
   * Martin's hold of a move, kept as the pin watch closes its pull request and opens another at any target: an unmerged
   * pull request of the App's whose `pin` label anyone but the App took off, from the same branch, or from the files'
   * other, closed or still open, and naming one of these moves. A merge since ends it: any from the same branch, or for
   * one from the other, any that names a move both of them name. One that cannot be read whole holds too, saying so, as
   * do more than `OPEN_PAGES` pages.
   */
  const heldBefore = async (pull: QueuePull, open: readonly QueuePull[]): Promise<QueueWait | undefined> => {
    const { pulls, whole } = await closedPins(github, repo, pull.head.ref, CLOSED, OPEN_PAGES);
    const not = (why: string): QueueWait => ({ waits: 'not-a-pin', why });
    if (!whole) return not('more of its branch’s pull requests are closed than the queue reads');
    pulls.push(...open.filter((p) => p.head.ref === otherBranch(pull.head.ref)));
    const own = (c: (typeof pulls)[number]) => c.head.ref === pull.head.ref;
    const named = (c: Pick<QueuePull, 'body'>) => namedBy(c.body)?.names ?? [];
    for (const c of pulls) {
      const held = named(c).filter((name) => named(pull).includes(name));
      if (c.merged_at || c.user?.id !== APP_USER || !(own(c) || held.length)) continue;
      // Read each pass (a conditional request): he may take the label off a closed one, or put it back, at any time.
      const { events, whole: read } = await eventsOf(c.number);
      if (!read) return not(`#${c.number}, of this move, runs past what is read`);
      if (!heldByLabel(events)) continue;
      // By when he took it off, which may be after it closed; else by when it closed, or by which was opened first.
      const since = heldSince(events) ?? c.closed_at ?? undefined;
      const ends = (m: typeof c) => m.merged_at && (since !== undefined ? since < m.merged_at : c.number < m.number);
      if (pulls.some((m) => ends(m) && (own(c) ? own(m) : named(m).some((name) => held.includes(name))))) continue;
      return not(
        `Martin held this move on #${c.number} by taking its ${PIN_LABEL} label off, and nothing merged since`,
      );
    }
    return undefined;
  };

  return async () => {
    // Told no move, it queues none: its pass is made, with nothing to say.
    if (only !== '*' && only.length === 0) return state.passed(new Set());
    const pulls = await openPulls(deps, repo, 'pin');
    const candidates = pulls.filter((p) => pinBranch(p.head.ref) || p.labels.some((l) => l.name === PIN_LABEL));
    state.keep(new Set(candidates.map((p) => p.number)));
    for (const pull of candidates) {
      const { number } = pull;
      const head = pull.head.sha;
      const attempt = state.attempt(number, head);
      if (attempt.done) continue;
      const notPin = pinPullWait(repo, pull);
      const notOne = notPin ?? headWait(deps.heads, repo, pull, 'not-a-pin');
      if (notOne) {
        // Of what is no pin move of the watch's nothing is said; of one at a head it does not know as its own, that.
        state.note(number, head, notPin ? {} : { hold: 'unrecognised' }, true);
        state.wait(number, head, notOne);
        continue;
      }
      // Who labelled it is read last, once the gate and the checks pass it: its events are the dearest read.
      const labelled = async () => {
        const { events, whole } = await eventsOf(number);
        return labelWait(events, whole) ?? (await heldBefore(pull, pulls));
      };
      // One pull request that cannot be read (closed since the list, an answer that does not parse) holds only itself.
      await queueOne(deps, state, repo, 'pin', pull, MOVE_RULES, attempt, {
        confirm: labelled,
        level: deps.level,
      }).catch((error: unknown) => {
        deps.log.warn({ repo, number, head, err: error }, 'could not read the pin pull request: tries again next pass');
      });
    }
    state.passed(new Set(candidates.map((p) => p.number)));
    await settleGone(deps, repo, pulls);
  };
}

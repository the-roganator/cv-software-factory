/**
 * The pins that are merely behind: each one the scan lists with no finding on it that a newer release would clear, and
 * the release it would move to, once that release has waited. moves.ts makes each a routine move, after the findings'
 * moves, and the same lanes, pull requests and gate carry it, so nothing is left on an old version for want of an
 * advisory.
 *
 * A function of the targets the scan read, the kinds of pin made over the run's answers (kinds/kinds.ts), the records
 * the last state kept, the policy and the time. The kinds are those a finding's fix read (deadlines.ts's
 * `installable`), so a repository's tags, a digest and a chart's index are asked once a run, and each pin is named by
 * the rule a finding on it is named by: a routine move and a finding's move of one pin have one name, one `from` and
 * one branch.
 *
 * - **Which release a pin is behind** is its kind's to say (`Updates.behind`): an image's (kinds/image.ts), a
 *   chart's (kinds/chart.ts), k3s's (kinds/k3s.ts) and a package's (kinds/package.ts).
 * - **Whether that release has waited** is one rule for them all (kinds/ledger.ts): its days, a major's, the day each
 *   is counted from, an image's content, and a move that stands once listed.
 * - **Never listed**: what mise pins (a tool, Node itself, k3d's images), since the toolchain moves only when someone
 *   upgrades it or for a finding, though an image's move still brings the Node it runs; an image of ours, whose
 *   digest is `build.yml`'s, pinned by the deploy pull requests; a pin with no tag; anything
 *   `policy/vulnerabilities.ts` leaves alone (`ROUTINE.leave`); and a pin a finding's move has that day.
 * - **It never fails the run.** A lookup that fails costs that pin's routine move for the day, and keeps the records
 *   the last run had for it, with one warning for each source, which never names a lockfile's package: the log is
 *   public.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import type { Left, Waits } from '../../../../policy/vulnerabilities.ts';
import { targetText } from './fixes.ts';
import { firstLine, pool } from './kinds/answers.ts';
import type { Kinds } from './kinds/kinds.ts';
import { ledger, type Seen } from './kinds/ledger.ts';
import { type Behind, isRoutine, type Move, pinKey, type RoutineWait } from './moves.ts';
import type { ReadTarget } from './scan.ts';
import type { StateRoutine } from './state.ts';

export type { Seen } from './kinds/ledger.ts';

/** What the listing is made from. */
export interface Asked {
  repository: string;
  targets: ReadTarget[];
  /** The kinds of pin, made over the run's answers, which the findings' fixes were read from (`installable`). */
  kinds: Pick<Kinds, 'updating'>;
  /** The waits and what is left alone, or none, and then nothing is listed. */
  policy: Policy | undefined;
  /** The records the last state kept (`State.routine`): when each target was first seen. */
  last?: StateRoutine[] | undefined;
  /** When the scan first saw each content any record of the last state has a day for (state.ts's `sightings`). */
  seen?: Map<string, number> | undefined;
  /** The pins a finding's move has (moves.ts's `pinsOf`): none of them is looked up. */
  taken?: Set<string> | undefined;
  now: number;
  log?: ((line: string) => void) | undefined;
}

/** What the listing reads of policy/vulnerabilities.ts: the table of waits, and what is left alone (`ROUTINE.leave`). */
export interface Policy {
  waits: Waits;
  leave: Left[];
}

export interface Listing {
  /** Each pin that is behind and whose release has waited. */
  behind: Behind[];
  /** Each release considered, listed or still waiting, with the day it was first seen. */
  records: Seen[];
  /**
   * Each image whose tag has waited its days and whose content has not waited its own: the
   * first of its digests to come due, and when. Absent where there is none.
   */
  waits?: RoutineWait[] | undefined;
  /** The pins read, by what became of them: listed, waiting for a release's day, up to date, or left alone. */
  counts: { pins: number; listed: number; waiting: number; current: number; left: number; unread: number };
}

/**
 * The entry that leaves a package, or an image by its repository's name, alone in a repository: every move of it, or
 * with `major` only its majors.
 */
export function leftAlone(
  policy: Pick<Policy, 'leave'>,
  repository: string,
  what: { package: string } | { image: string },
  major: boolean,
) {
  return policy.leave.find(
    (entry) =>
      (entry.repository === 'all' || entry.repository === repository) &&
      ('image' in what ? entry.image === what.image : entry.package === what.package) &&
      (!entry.major || major),
  );
}

/**
 * The day's pins that are behind, each with the release it moves to, and the record of each release considered. It
 * throws nothing a lookup can cause: a fault costs that pin's move, and is said once for its source.
 */
export async function routine(asked: Asked): Promise<Listing> {
  const { repository, policy, now } = asked;
  const log = asked.log ?? (() => {});
  const counts = { pins: 0, listed: 0, waiting: 0, current: 0, left: 0, unread: 0 };
  if (!policy) return { behind: [], records: [], counts };
  const { pins, left } = asked.kinds.updating(asked.targets);
  counts.left = left;
  counts.pins = pins.length + left;
  const book = ledger({
    waits: policy.waits,
    now,
    last: asked.last,
    seen: asked.seen,
    left: (what, major) => leftAlone(policy, repository, what, major) !== undefined,
  });
  // A fault, by its source: said once, with how many pins it cost, and never with a lockfile's package.
  const faults = new Map<string, { pins: number; why: string }>();
  await pool(
    pins.map(({ pin, source, quiet, behind }) => async () => {
      // A pin a finding's move has is not looked up, and its records stand.
      if (asked.taken?.has(pinKey(pin))) {
        counts.current++;
        book.unread(pin);
        return;
      }
      try {
        counts[await behind(book.page(pin))]++;
      } catch (error) {
        counts.unread++;
        book.unread(pin);
        const fault = faults.get(source) ?? { pins: 0, why: quiet ? '' : (firstLine(error) ?? '') };
        fault.pins++;
        faults.set(source, fault);
      }
    }),
  );
  for (const [source, fault] of [...faults].sort(([a], [b]) => (a < b ? -1 : 1)))
    log(
      `::warning::${source} could not be read for ${fault.pins} ${fault.pins === 1 ? 'pin' : 'pins'}${fault.why ? ` (${fault.why})` : ''}: no routine move is listed for ${fault.pins === 1 ? 'it' : 'them'} today.`,
    );
  return { ...book.listing(), counts };
}

/**
 * The state's records of the day's routine listing: each release's, with its move's place in the list where it has
 * one, and its major where the move is one. Every routine move listed has its record, a lockfile's or not.
 */
export function recorded(records: Seen[], list: Move[]): StateRoutine[] {
  return records.map((record) => {
    const at = list.findIndex(
      (move) =>
        isRoutine(move) &&
        move.name === record.name &&
        move.from === record.from &&
        move.to !== undefined &&
        targetText(move.to) === record.to,
    );
    return at < 0 ? record : { move: at + 1, ...record, ...(list[at]?.major ? { major: true } : {}) };
  });
}

/** What the log says of the listing: counts alone. */
export function summary(listing: Listing, policy: Policy | undefined, lookups: { made: number; kept: number }) {
  if (!policy) return "Routine moves: main's policy/vulnerabilities.ts sets no wait for them, so none is listed.";
  const { counts } = listing;
  return `Routine moves: ${counts.pins} pins read, ${counts.listed} behind and listed, ${counts.waiting} waiting for a release to be ${policy.waits.other} days old (a major's first ${policy.waits.major}), ${counts.left} left alone, ${counts.unread} not read. Lookups: ${lookups.made} made, ${lookups.kept} of them answered from the day's.`;
}

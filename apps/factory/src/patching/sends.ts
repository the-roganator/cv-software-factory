/**
 * What the dependency sense sends triage (milestone 7, task 35): one `dependency` signal for each of the app's moves in
 * the lane `line` that has a target, which triage makes a ticket of. A move with no target sends nothing, and nor does
 * any other lane's: those are the GitHub worker's or Martin's. A move a finding asks for is a vulnerable dependency's,
 * with the scan's findings as its evidence; a routine update (`isRoutine`), a pin merely behind, is an outdated
 * dependency's, and carries no evidence: the scan found nothing on it.
 *
 * A pure function of the read, the same read always giving the same signals under the same ids. **The same send** is
 * one move of one repository from one run of the scan: its id is derived from those three (`sendId`), so a sense
 * restarted on the same day, as every deploy of the `factory` image restarts it, sends each again under the same id, and
 * the inbox keeps the first. The inbox's id alone cannot say so for long: triage's hourly prune deletes a counted signal
 * three days after it arrived (each sense's newest apart), so
 * triage says it too, counting a signal that says what its ticket's last said once more at most, and appending nothing
 * (`moveSays`). A new run of the scan is a new send, which counts on the ticket, or joins it when its target or findings
 * changed.
 *
 * A lockfile's move is sent by its package, which the read takes from the scan's state (`withheld`), in the `npm`
 * ecosystem, and only it: the public views withhold the name of an `npm` move. An image's move is `docker`, and Node's
 * own binary `node`. An advisory's text never reaches a signal: only the fixed fields the scan's state holds, each
 * checked against the signal's own shape, and a finding that does not fit is counted with the rest, never sent.
 */
import { type AsksNothing, asksNothing, type InboxSignal } from '@software-factory/events';
import { validateSignal } from '@software-factory/events/schemas';
import { uuidFrom } from '@software-factory/triage/events';
import { kindOf } from '../github/made.ts';
import type { MoveFinding, Moves, ReadMove } from '../github/scanning.ts';
import { compareVersions } from '../vulnerabilities/deadlines.ts';
import { isRoutine } from '../vulnerabilities/moves.ts';
import type { Severity } from '../vulnerabilities/sarif.ts';
import { type Move, moveOf } from './move-of.ts';

/** A signal for the inbox, with the id that makes a send the same send. */
export interface Send {
  id: string;
  signal: InboxSignal;
}

type Scan = Extract<NonNullable<InboxSignal['evidence']>[number], { kind: 'scan' }>;
type Rating = Scan['findings'][number]['severity']['scanner'];

/** The most findings a signal names, worst first: the rest are counted (`signal.received`'s scan evidence). */
const MOST_FINDINGS = 8;
/** The most pins a signal's move names. */
const MOST_PINS = 40;

const RATING: Record<Severity, Rating> = {
  CRITICAL: 'critical',
  HIGH: 'high',
  MEDIUM: 'medium',
  LOW: 'low',
  UNKNOWN: 'unknown',
};
const ORDER: Rating[] = ['critical', 'high', 'medium', 'low', 'unknown'];

/** The id of a move's send: its repository, the scan's run and the move's name and ecosystem. */
export const sendId = (repository: string, run: number, move: Pick<Move, 'name' | 'ecosystem'>) =>
  uuidFrom(`dependency:${repository}:${run}:${move.ecosystem}:${move.name}`);

/**
 * Each advisory in each package once, however many pins the scan found it at (a lockfile's and an image's are two
 * findings of one advisory): at its worst rating, with every version that fixes it.
 */
function oncePerAdvisory(findings: MoveFinding[]): MoveFinding[] {
  const once = new Map<string, MoveFinding>();
  for (const finding of findings) {
    const key = JSON.stringify([finding.advisory, finding.package]);
    const same = once.get(key);
    if (!same) {
      once.set(key, finding);
      continue;
    }
    const worse = ORDER.indexOf(RATING[finding.severity]) < ORDER.indexOf(RATING[same.severity]) ? finding : same;
    const fixed = [same.fixed, finding.fixed].filter(Boolean).join(', ');
    once.set(key, { ...same, severity: worse.severity, fixed: fixed || undefined });
  }
  return [...once.values()];
}

/**
 * The scan's evidence of a move: its findings, each advisory once a package (`oncePerAdvisory`), worst first, at most
 * eight, and the rest, the move leaves among them. A finding whose fixed versions do not fit the signal's shape is sent
 * without them (`unfixed`), never dropped for them; one that does not fit even so is counted with the rest (`misfits`).
 */
function scanOf(
  reads: ReadMove[],
  fits: (finding: Scan['findings'][number]) => boolean,
): { evidence: Scan; misfits: number; unfixed: number } {
  const rest = Object.fromEntries(ORDER.map((r) => [r, 0])) as Scan['rest'];
  const findings: Scan['findings'] = [];
  let misfits = 0;
  let unfixed = 0;
  const sorted = oncePerAdvisory(reads.flatMap((read) => read.findings)).sort(
    (a, b) => ORDER.indexOf(RATING[a.severity]) - ORDER.indexOf(RATING[b.severity]),
  );
  for (const finding of sorted) {
    let made = findingOf(finding);
    if (made.fixed && !fits(made)) {
      const { fixed: _, ...without } = made;
      if (fits(without)) {
        made = without;
        unfixed++;
      }
    }
    const fit = fits(made);
    if (!fit) misfits++;
    if (findings.length < MOST_FINDINGS && fit) findings.push(made);
    else rest[made.severity.scanner] += 1;
  }
  for (const read of reads)
    for (const [rating, count] of Object.entries(read.leaves))
      rest[RATING[rating as Severity] ?? 'unknown'] += count as number;
  return { evidence: { kind: 'scan', findings, rest }, misfits, unfixed };
}

/** A finding's fixed versions, each once, lowest first: the same versions read in another order say the same. */
const fixedOf = (fixed: string) =>
  [...new Set(fixed.split(', ').filter(Boolean))]
    .sort((a, b) => compareVersions(a, b) || (a < b ? -1 : a > b ? 1 : 0))
    .join(', ');

/**
 * A finding as a signal names it: of the advisory only what its alert says, its id, package, rating and the versions
 * that fix it. The move's target is the move's `to`, never a finding's `fixed`: for an image they differ.
 */
function findingOf(finding: MoveFinding): Scan['findings'][number] {
  const fixed = finding.fixed && fixedOf(finding.fixed);
  return {
    advisory: finding.advisory,
    package: finding.package,
    severity: { scanner: RATING[finding.severity] ?? 'unknown' },
    ...(fixed && { fixed }),
  };
}

/** Why the scan's own pin step did not make a move, for each kind of refusal that asks nothing of anyone. */
const DEFERRED: Record<AsksNothing, string> = {
  young: 'holds it until what it resolves has waited its days',
  resolved: 'found pnpm takes a release past the one it waited for, which a later scan lists once it has waited',
  unanswered: 'was given no answer by a registry it asked',
};

/**
 * The moves the scan's own pin step refused for a kind that asks nothing of anyone (`ASKS_NOTHING`, by
 * github/made.ts's `kindOf`), by their place, each with its kind: a release, or something it brings, still inside the
 * days the step holds it to; a routine update pnpm resolves past its target; a registry that did not answer. The
 * line's pin step, as of the same scan, would refuse each the same, or meet a registry a later scan may find answers,
 * and a step that fails so ends as a hold for Martin with nothing he can do. So none is sent while it stands: a later
 * scan's step makes it, and it is sent then. A fix among them is still told of by its deadline, which the alerts read
 * from the day and not from a signal (line/patching-alerts.ts).
 */
function deferredIn(moves: Moves): Map<number, AsksNothing> {
  const deferred = new Map<number, AsksNothing>();
  for (const group of moves.made?.groups ?? [])
    for (const refused of group.refused) {
      const kind = kindOf(refused);
      if (asksNothing(kind)) deferred.set(refused.move, kind);
    }
  return deferred;
}

/** Distinct words, joined by a comma: two moves of one name in one signal. */
const joined = (words: string[]) => [...new Set(words)].join(',');

/** What one repository's read sends, and what it could not, each with why, for the sense to say. */
export interface Sends {
  sends: Send[];
  skipped: string[];
}

/**
 * The signals one repository's read sends: its moves in the lane `line` with a target, one for each name and
 * ecosystem, as triage keeps one ticket for each. A name the scan moves from two versions or tags, as two moves, is
 * one signal with both: their versions joined, their pins and findings together. A name whose moves are all routine
 * updates is an outdated dependency's signal, with no evidence; with a finding's move among them it is a vulnerable
 * dependency's, the findings its evidence. A move that cannot be sent, a pin with no line, and a finding that does not
 * fit the signal's shape are each said, never dropped unsaid. Nor is a move the scan's pin step refused for a kind
 * that asks nothing of anyone sent (`deferredIn`).
 */
export function sendsOf(moves: Moves, observedAt: string): Sends {
  const skipped: string[] = [];
  const byName = new Map<string, { move: Move; reads: ReadMove[] }>();
  const deferred = deferredIn(moves);
  for (const read of moves.moves) {
    if (read.lane !== 'line') continue;
    const kind = deferred.get(read.index);
    if (kind) {
      skipped.push(`move ${read.index}: the scan's pin step ${DEFERRED[kind]}, sent once a scan makes it`);
      continue;
    }
    const made = moveOf(moves.repository, read);
    if (typeof made === 'string') {
      skipped.push(`move ${read.index}: ${made}`);
      continue;
    }
    const key = `${made.ecosystem} ${made.name}`;
    const same = byName.get(key);
    if (!same) byName.set(key, { move: made, reads: [read] });
    else {
      same.move = {
        ...same.move,
        from: joined([...same.move.from.split(','), made.from]),
        to: joined([...same.move.to.split(','), made.to]),
        pins: [...same.move.pins, ...made.pins],
      };
      same.reads.push(read);
    }
  }
  const sends: Send[] = [];
  const none = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
  for (const { move, reads } of byName.values()) {
    const where = `move ${reads.map((r) => r.index).join(' and ')}`;
    // A pin an alert gave no line names none a signal can carry.
    const pins = move.pins.filter((pin) => pin.line >= 1).slice(0, MOST_PINS);
    const lineless = move.pins.filter((pin) => pin.line < 1).length;
    if (lineless) skipped.push(`${where}: ${lineless} pins with no line, not sent`);
    // Every move of the name a routine update: no finding asks for it, and the signal says so.
    const routine = reads.every((read) => isRoutine(read));
    const base = {
      sense: 'dependency',
      check: 'the vulnerability scan',
      version: moves.run.headSha,
      symptom: routine ? 'outdated-dependency' : 'vulnerable-dependency',
      move: { ...move, pins },
      observedAt,
      artifacts: [],
    } satisfies InboxSignal;
    if (routine) {
      const whole = validateSignal(base);
      if (whole.ok) sends.push({ id: sendId(moves.repository, moves.run.id, move), signal: base });
      else skipped.push(`${where}: does not fit a signal (${whole.problems.join('; ')})`);
      continue;
    }
    const signalWith = (findings: Scan['findings']): InboxSignal => ({
      ...base,
      evidence: [{ kind: 'scan', findings, rest: none }],
    });
    // With no finding the evidence alone is refused, as it holds one at least: any other problem is the move's own.
    const bare = validateSignal(signalWith([]));
    const problems = bare.ok ? [] : bare.problems.filter((p) => !p.startsWith('evidence.0.findings'));
    if (problems.length) {
      skipped.push(`${where}: does not fit a signal (${problems.join('; ')})`);
      continue;
    }
    const scan = scanOf(reads, (finding) => validateSignal(signalWith([finding])).ok);
    if (scan.unfixed)
      skipped.push(`${where}: ${scan.unfixed} findings whose fixed versions do not fit a signal, sent without them`);
    if (scan.misfits)
      skipped.push(`${where}: ${scan.misfits} findings that do not fit a signal, counted with the rest`);
    if (!scan.evidence.findings.length) {
      skipped.push(`${where}: no finding that fits a signal`);
      continue;
    }
    sends.push({ id: sendId(moves.repository, moves.run.id, move), signal: { ...base, evidence: [scan.evidence] } });
  }
  return { sends, skipped };
}

/**
 * The day's findings grouped into moves: a finding is evidence, a move is the unit of work, the pin that moves and
 * everything moving it clears. A pure function of the results deadlines.ts judged and the pins routine.ts found
 * behind, so the same results and pins always give the same moves, and anything that reads the alerts' messages
 * (fixes.ts) can group the findings' moves again the same way.
 *
 * A move is one pin's name and what it pins now: every result with a fix there is one move, wherever it is pinned, to
 * the furthest target (fixes.ts) any of them needs, and a line no longer built is a move apart; so one image in three
 * Dockerfiles is one move of three pins, and a package in two versions one move. A chart's images are the chart's own: two charts that run one image are two moves.
 *
 * The furthest target is one within the pin's major, where any result has a fix there (`withinMajor`): a result only
 * a major clears is then one the move leaves, and the major is listed on a later day, once the pin has moved; until
 * then the move's deadline is the earliest of both, so what waits for the major is still alerted on. Where no result
 * has a fix within the major, the move is the major; and so it is for a chart where the move within the major would
 * leave for the major something worse than anything it clears (a High left where only Mediums and Lows are cleared).
 *
 * A pin that is merely behind, with no finding (routine.ts's `Behind`), is a routine move: it clears nothing, has no
 * deadline and no results, and is listed after the findings' moves, by name, a lockfile's last in an order that says
 * nothing of its package, so a finding's move keeps the place it would have with none listed. One pin is one move: a pin a finding's move has gets no routine move that day. Routine
 * is worked out (`isRoutine`), never a field.
 *
 * A move says how many days the scan held its target before it listed the move (`days`, `heldFor`): the days
 * deadlines.ts held the release that fixes its results, or routine.ts the release a pin is behind, carried here and
 * written in `moves.json`, so the pin step is given them wherever the move is made and nothing works them out again.
 *
 * Its lane says who moves it, worked out, never chosen, in this order:
 *
 * - `none`: nothing to move to (a line no longer built);
 * - `line`: the app's, which its line moves, an image's under `deploy/` among them;
 * - `cluster`: k3s, which only the cluster's own command applies;
 * - `issue`: what no pull request of the App's can write: a workflow's pin, with a finding or none; and a fix of a
 *   package whose bump waits for a bench run (`BENCHED`, policy/vulnerabilities.ts) that clears no Critical, marked
 *   `bench`: an issue of its own with its deadline, never a part of the lockfile's shared pull request. One that
 *   clears a Critical is a move like any other;
 * - `worker`: every other pin, which the GitHub worker moves: a chart among them, at one Application or several, or
 *   at the Makefile (Argo CD's); and every package of the lockfile, what mise pins (k3d, a tool's release), and an image that brings another pin with
 *   it (Node, or Playwright's library: the pin step's `moveImage`), which the pin step makes in the scan's run for the
 *   worker to commit (github/made.ts).
 *
 * Every move with a fix is the App's, made by the line or the worker: none waits for Dependabot, whose pull request
 * for the same pin closes itself once `main` has moved. No lane says a move waits for Martin. A major is in the lane it
 * would be in without its major: the review gate names it (`major`), and the autonomy level decides whether it is
 * queued (`ENQUEUES`, `policy/line.ts`).
 *
 * `moves.json`, the scan's artifact, is `MovesFile`: what the log prints, no more. A lockfile's move is "a package in
 * `pnpm-lock.yaml`", with neither its versions nor its lines, which name the package in a public lockfile; the alerts
 * hold the rest.
 *
 * A fix that exists and is no move today is in `waiting` (`Waiting`), beside the moves, with why: its target's content
 * has not waited its days (`content`), or no release read is better than the pin (`no-better`); and so is a routine
 * update of an image whose tag has waited and whose content has not. One that waits for its content names the move
 * the pin will have, by the moves' own rule (`withinMajor`): the furthest target within its major, where any result
 * that waits has one there and none worse waits for a chart's major, and what only a major clears is what it leaves.
 * A reader that takes "no move lists it" to mean "fixed" or "gone" reads `waiting` first.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */

import { createHash } from 'node:crypto';
import { APP_REPOSITORY } from '../repositories.ts';
import { dayText, type Target, targetText } from './fixes.ts';
import type { Kind } from './inventory.ts';
import { type Finding, fingerprint, SEVERITIES, type Severity } from './sarif.ts';
import { compareTags, compareVersions, majorOf } from './versions.ts';

/** The app's repository, whose moves its line makes. */
export const APP = APP_REPOSITORY;

/** The shape of `moves.json`: a reader refuses a version it does not know. */
export const MOVES_VERSION = 1;

export type Lane = 'line' | 'worker' | 'cluster' | 'issue' | 'none';
export const LANES: Lane[] = ['line', 'worker', 'cluster', 'issue', 'none'];

/** A pin a move writes: its file and line. */
export interface Pin {
  file: string;
  line: number;
}

/** One result as moves are made from it: what deadlines.ts judged, and the pin that moving it writes. */
export interface Judged {
  finding: Finding;
  severity: Severity;
  excepted: boolean;
  /** Its deadline, where it has one. */
  due?: number | undefined;
  firstSeenToday: boolean;
  /** The kind of item the pin is: an image's, a chart's, a lockfile's… */
  kind: Kind;
  /** What moves: an image's repository, a chart's name, a package, `node`, `k3s`, a tool. */
  name: string;
  /** Where the pin is written. */
  pin: Pin;
  /** What it pins now: a tag, a version, a chart's or k3s's release. */
  from: string;
  /**
   * The days the scan held its fix before it was one (deadlines.ts's `waited`): those of the release that fixes it,
   * by the worst finding that release is the fix of, or of a further release it came in with. A routine update's
   * days where it has no fix, which no move reads. None for a fix kept from an earlier scan that today's lookup did not
   * find: this scan did not judge its wait, and its move says no days, which its reader works out as for an older file.
   */
  days: number | undefined;
}

export type Counts = Record<Severity, number>;

export interface Move {
  repository: string;
  name: string;
  /** Every pin it writes, in order of file and line. */
  pins: Pin[];
  from: string;
  /** What fixes it (fixes.ts), or none for a line no longer built. */
  to?: Target | undefined;
  major: boolean;
  /** The results it clears, and the results on the same pin it leaves, by severity; the excepted left out. */
  clears: Counts;
  leaves: Counts;
  /**
   * Of what it leaves, the results only a major clears (`withinMajor`), where it leaves any: the rest of what it
   * leaves has no fix, or is another move's.
   */
  forMajor?: Counts | undefined;
  /**
   * Its earliest deadline: among those it clears, and those it leaves that only a major clears (`forMajor`), which
   * are in no move until this one has merged, so the pin's urgency is never hidden behind a move within its major.
   */
  deadline?: number | undefined;
  /** How many of those it clears are new today. */
  newToday: number;
  lane: Lane;
  /** Whether it is a lockfile's: printed as "a package in <file>". */
  lockfile: boolean;
  /** Set for a fix that waits for Martin's bench run (`Context.benched`): its lane is `issue`. */
  bench?: true | undefined;
  /**
   * The days the scan held its target before it listed the move (`heldFor`): what deadlines.ts and routine.ts held
   * the release for, taken from them and worked out nowhere else, and written with the move: whoever makes the move
   * reads it. None where a result it clears has no days of this scan's (`Judged.days`): its reader works them out.
   */
  days: number | undefined;
  /** The results it clears, by their fingerprints (sarif.ts): never printed. */
  results: string[];
}

/** What the lanes are worked out from, besides the results. */
export interface Context {
  repository: string;
  /** Whether it is the app's repository, whose moves its line makes. */
  app: boolean;
  now: number;
  /**
   * The packages whose bump merges only after a bench run (`BENCHED`, policy/vulnerabilities.ts): a fix of one that
   * clears no Critical is lane `issue`. Absent, none is.
   */
  benched?: readonly string[] | undefined;
}

const zero = (): Counts => Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Counts;
const total = (counts: Counts) => SEVERITIES.reduce((sum, s) => sum + counts[s], 0);

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The pin a result's group is keyed by: its name and what it pins now. */
export const pinKey = (each: Pick<Judged, 'name' | 'from' | 'kind'>) =>
  JSON.stringify([each.kind === 'lockfile' ? 'npm' : '', each.name, each.from]);

/** A move's lane, worked out from what it is: see the module's comment for the order. */
export function laneOf(move: Pick<Move, 'to' | 'pins'>, kinds: Set<Kind>, context: Context): Lane {
  const target = move.to;
  if (!target || target.kind === 'unbuilt') return 'none';
  if (context.app) return 'line';
  if (target.kind === 'k3s' || kinds.has('k3s') || kinds.has('k3s-release')) return 'cluster';
  // A workflow's pin no pull request of the App's writes.
  if (move.pins.some((pin) => pin.file.startsWith('.github/workflows/'))) return 'issue';
  return 'worker';
}

/** Whether a move crosses a major: a chart's marked so, or a version whose major no copy now pinned has. */
export function isMajor(target: Target, from: string) {
  if (target.kind === 'chart') return target.major;
  if (target.kind !== 'version') return false;
  const pinnedMajors = new Set(from.split(', ').map(majorOf));
  return target.versions.some((version) => !pinnedMajors.has(majorOf(version)));
}

/** A target's version, for telling which of two on one pin is further. */
const versionOf = (target: Target) => {
  switch (target.kind) {
    case 'version':
      return target.versions.at(-1) ?? '';
    case 'image':
      return target.tag;
    case 'chart':
    case 'tool':
      return target.version;
    case 'k3s':
      return target.release;
    case 'unbuilt':
      return '';
  }
};

/** Which of two versions is later (versions.ts); two that compare the same, by their text, so the order is whole. */
const later = (a: string, b: string) => compareVersions(a, b) || order(a, b);

/**
 * Which of two targets of one pin is further. An image's tag and k3s's release are tags, whose ending orders them
 * (`+k3s2` after `+k3s1`); a chart's and a tool's are versions, where a pre-release is before its release.
 */
const further = (a: Target, b: Target) => {
  const tags = (target: Target) => target.kind === 'image' || target.kind === 'k3s';
  const compare = tags(a) && tags(b) ? compareTags : compareVersions;
  return compare(versionOf(a), versionOf(b)) || order(versionOf(a), versionOf(b));
};

/** A result's place among the severities, the worst first; and the worst place of a list, or none for an empty one. */
const rank = (each: Judged) => SEVERITIES.indexOf(each.severity);
const worst = (list: Judged[]) => Math.min(...list.map(rank));

/**
 * The results of one pin that its move clears. Where any has a fix within the pin's major, those alone: one only a
 * major clears (a chart's next major, a package's version on a major no copy is at) is left, and its major is a later
 * day's move, once the pin has moved. Where none has, all of them, and the move is the major.
 *
 * A chart's move is the major, too, where the move within the major would leave something worse than it clears: the
 * worst severity among the results only the chart's major clears is strictly worse than the worst among those with a
 * fix within the major (a High left where Mediums and Lows are cleared, a Critical left where the worst cleared is a
 * High). The move then clears them all. Only the worst of each side is compared, never how many: a High cleared and
 * a High left is the move within the major. A result with no fix is on neither side, and an excepted one is none of
 * the group: both callers leave it out before they group.
 *
 * A package's move is never preferred to its major so. Its target is a version for each line a copy is on
 * (`furthest`), and the pin step moves each copy to the target on its own line and leaves a target no copy is on the
 * line of (`movePackage`, apps/runner/src/pins.ts): a major for one copy would need a target that says which copy it
 * is for, and a copy only a parent's range brings crosses no major without an override. A package's major is listed
 * once its copy has moved within its major, or at once where it has no fix there.
 */
export function withinMajor<T>(
  group: T[],
  /** One of the group as it was judged, and its target: a result's fix, or what one that waits is held for. */
  of: (one: T) => { each: Judged; target: Target | undefined } = (one) => {
    const each = one as Judged;
    return { each, target: each.finding.fix?.target };
  },
): T[] {
  const crosses = (one: T) => {
    const { each, target } = of(one);
    if (target?.kind === 'chart') return target.major;
    return target?.kind === 'version' && each.kind === 'lockfile' && isMajor(target, each.from);
  };
  const within = group.filter((each) => !crosses(each));
  if (!within.length) return group;
  const judged = (list: T[]) => list.map((one) => of(one).each);
  const forChartsMajor = group.filter((one) => crosses(one) && of(one).target?.kind === 'chart');
  return worst(judged(forChartsMajor)) < worst(judged(within)) ? group : within;
}

/**
 * The furthest of the targets one pin's results need: moving there is the move. A pin's own target (an image, a chart, a
 * k3s release, a tool) is preferred to a bare version, which is Node's own fix in an image: the image's newer tag brings
 * it. Versions alone are joined, the highest on each major, so a package in two versions keeps a fix for each copy.
 * The targets are those of the results the move clears (`withinMajor`).
 */
export function furthest(targets: Target[]): Target | undefined {
  const pinned = targets.filter((target) => target.kind !== 'version');
  if (pinned.length) return [...pinned].sort(further).at(-1);
  const byMajor = new Map<string, string>();
  for (const target of targets)
    if (target.kind === 'version')
      for (const version of target.versions) {
        const major = majorOf(version) ?? version;
        const seen = byMajor.get(major);
        if (seen === undefined || later(version, seen) > 0) byMajor.set(major, version);
      }
  if (!byMajor.size) return undefined;
  return { kind: 'version', versions: [...byMajor.values()].sort(later) };
}

/**
 * The days the scan held a move's target before the move was listed, from the results it clears: those of the results
 * whose own fix the target is, since a result a nearer release fixes waited that release's days and not the target's.
 * So a Critical an older version fixes gives a move to a newer one, which a Medium needs, the Medium's days, and a
 * Critical only the newer version fixes gives it a Critical's. A package at two versions is one move with a target for
 * each copy, held apart: the fewest of them, as the pin step is given one number, and a copy's fix that waited fewer
 * must not be refused for the other's.
 */
export function heldFor(members: Pick<Judged, 'finding' | 'days'>[], target: Target): number | undefined {
  const text = targetText(target);
  const own = members.filter((each) => {
    const fix = each.finding.fix?.target;
    if (!fix) return false;
    if (fix.kind === 'version' && target.kind === 'version')
      return fix.versions.some((version) => target.versions.includes(version));
    return targetText(fix) === text;
  });
  // The target is one of its results' fixes, or joined from them: there is always one.
  const days = (own.length ? own : members).map((each) => each.days);
  // A result whose fix this scan did not judge (one kept from an earlier scan) leaves the move's days to its reader.
  return days.every((each) => each !== undefined) ? Math.min(...days) : undefined;
}

/** A pin that is merely behind: what a routine move is made from (routine.ts finds them). */
export interface Behind {
  /** The kind of item the pin is, as a finding on it would have it. */
  kind: Kind;
  name: string;
  pins: Pin[];
  from: string;
  to: Target;
  /**
   * Set for a package's release its manifest's range does not admit: the move is a major whatever its numbers (below
   * 1.0 a new minor is outside a caret range), since the pin step writes the manifest for it.
   */
  outside?: boolean | undefined;
  /**
   * The days the scan held the release before it listed it (routine.ts): a routine update's, and a major's where the
   * move waited for its major's first release.
   */
  days: number;
}

/**
 * Whether a move is routine: it clears nothing and has somewhere to go. Every move made from findings clears at least
 * one result, a line no longer built among them, so the counts alone tell; the lane is asked too, and not `to`, because
 * `moves.json` writes a lockfile's `to` as empty: one test reads a `Move` and a `PublicMove` alike.
 */
export const isRoutine = (move: Pick<Move | PublicMove, 'clears' | 'lane'>) =>
  total(move.clears) === 0 && move.lane !== 'none';

/** The pins the moves given write, as `pinKey` names them: where no routine move is made. */
export const pinsOf = (list: Move[]) =>
  new Set(list.map((move) => pinKey({ kind: move.lockfile ? 'lockfile' : 'third-party', ...move })));

/**
 * The day's moves, from the judged results: the most urgent first (earliest deadline, then most Critical, then name);
 * then a routine move for each pin that is behind and has none, by name.
 */
export function moves(results: Judged[], context: Context, behind: Behind[] = []): Move[] {
  const open = results.filter((each) => !each.excepted);
  const groups = new Map<string, Judged[]>();
  for (const each of open) {
    const target = each.finding.fix?.target;
    if (!target) continue;
    // One pin is one move, to the furthest target any of its results needs within its major, or to the major where
    // none has a fix within it or a chart's would leave worse than it clears; a line no longer built is a move apart.
    const key = JSON.stringify([pinKey(each), target.kind === 'unbuilt']);
    const group = groups.get(key);
    if (group) group.push(each);
    else groups.set(key, [each]);
  }
  // What each pin has with no move, or another one: what a move on it leaves.
  const byPin = new Map<string, Judged[]>();
  for (const each of open) {
    const key = pinKey(each);
    const list = byPin.get(key);
    if (list) list.push(each);
    else byPin.set(key, [each]);
  }
  const out: Move[] = [];
  for (const group of groups.values()) {
    const members = withinMajor(group);
    const first = members[0];
    const target = furthest(members.flatMap((each) => (each.finding.fix ? [each.finding.fix.target] : [])));
    if (!first || !target) continue;
    const pins = new Map<string, Pin>();
    for (const each of members) pins.set(`${each.pin.file}:${each.pin.line}`, each.pin);
    const clears = zero();
    for (const each of members) clears[each.severity]++;
    const leaves = zero();
    for (const each of byPin.get(pinKey(first)) ?? []) if (!members.includes(each)) leaves[each.severity]++;
    const forMajor = zero();
    for (const each of group) if (!members.includes(each)) forMajor[each.severity]++;
    // The whole group's: what a move within the major leaves for the major is due all the same, and is in no other move.
    const dues = group.flatMap((each) => (each.due === undefined ? [] : [each.due]));
    const move: Move = {
      repository: context.repository,
      name: first.name,
      pins: [...pins.values()].sort((a, b) => order(a.file, b.file) || a.line - b.line),
      from: first.from,
      to: target,
      major: isMajor(target, first.from),
      clears,
      leaves,
      ...(total(forMajor) ? { forMajor } : {}),
      deadline: dues.length ? Math.min(...dues) : undefined,
      newToday: members.filter((each) => each.firstSeenToday).length,
      lane: 'none',
      lockfile: first.kind === 'lockfile',
      days: heldFor(members, target),
      results: members.map((each) => fingerprint(each.finding)),
    };
    move.lane = laneOf(move, new Set(members.map((each) => each.kind)), context);
    // A benched package's fix waits for the bench run, as an issue of its own, unless it clears a Critical.
    if (move.lockfile && context.benched?.includes(move.name) && move.lane !== 'none' && clears.CRITICAL === 0) {
      move.lane = 'issue';
      move.bench = true;
    }
    out.push(move);
  }
  out.sort(
    (a, b) =>
      (a.deadline ?? Number.POSITIVE_INFINITY) - (b.deadline ?? Number.POSITIVE_INFINITY) ||
      b.clears.CRITICAL - a.clears.CRITICAL ||
      b.clears.HIGH - a.clears.HIGH ||
      order(a.name, b.name) ||
      order(a.from, b.from),
  );
  const taken = pinsOf(out);
  const routine: Move[] = [];
  for (const each of behind) {
    const key = pinKey(each);
    if (taken.has(key)) continue;
    taken.add(key);
    // What the pin has, with no fix the scan can date: the move is not known to clear it.
    const leaves = zero();
    for (const left of byPin.get(key) ?? []) leaves[left.severity]++;
    const move: Move = {
      repository: context.repository,
      name: each.name,
      pins: [...each.pins].sort((a, b) => order(a.file, b.file) || a.line - b.line),
      from: each.from,
      to: each.to,
      major: isMajor(each.to, each.from) || each.outside === true,
      clears: zero(),
      leaves,
      deadline: undefined,
      newToday: 0,
      lane: 'none',
      lockfile: each.kind === 'lockfile',
      days: each.days,
      results: [],
    };
    move.lane = laneOf(move, new Set([each.kind]), context);
    if (move.lane !== 'none') routine.push(move);
  }
  // By name; then the lockfile's, whose names moves.json withholds, in an order that says nothing of them: by a
  // hash of each one's repository, files, name and version, so a hidden name has no place among the names printed.
  const hidden = (move: Move) =>
    createHash('sha256')
      .update(JSON.stringify([move.repository, move.pins.map((pin) => pin.file), move.name, move.from]))
      .digest('hex');
  const places = new Map(routine.map((move) => [move, move.lockfile ? hidden(move) : '']));
  routine.sort(
    (a, b) =>
      Number(a.lockfile) - Number(b.lockfile) ||
      order(places.get(a) ?? '', places.get(b) ?? '') ||
      order(a.name, b.name) ||
      order(a.from, b.from),
  );
  return [...out, ...routine];
}

/** Why a pin with somewhere to go has no move today: see `Waiting`. */
export type WaitingWhy = 'content' | 'no-better';

/** One result with no fix today, and why (deadlines.ts's `assess`): what `waiting` is made from. */
export interface Held {
  why: WaitingWhy;
  /** For `content`: the first of its targets to come due, and when. */
  to?: Target | undefined;
  until?: number | undefined;
}

/** A routine update of an image whose tag has waited its days and whose content has not (routine.ts). */
export interface RoutineWait {
  kind: Kind;
  name: string;
  pins: Pin[];
  from: string;
  to: Target;
  until: number;
}

/** A pin that waits, before it is printed: `Waiting`, with the results that wait, by their fingerprints. */
export interface Wait {
  name: string;
  pins: Pin[];
  from: string;
  why: WaitingWhy;
  to?: Target | undefined;
  until?: number | undefined;
  clears: Counts;
  leaves: Counts;
  deadline?: number | undefined;
  routine: boolean;
  /** The results that wait, those its move would leave among them (sarif.ts's `fingerprint`): never printed. */
  results: string[];
}

/**
 * The day's pins that wait: each pin whose results have a fix that is no move today, once for each reason, the most
 * urgent first as the moves are; then each routine update that waits for its content, by name. The excepted are left
 * out, as of a move, and a lockfile's, which neither reason holds, is never named. `held` is by the results' index.
 *
 * One that waits for its content says the move the pin will have, by the rule a move is made by: the furthest target
 * of the results held within its major, where any is (`withinMajor`, `furthest`), when that target comes due, and
 * those results as what it clears. A result only a major clears waits with them, as what the move leaves: it keeps
 * its place in the entry and its deadline, and is counted apart. Where none is held within the major, or a chart's
 * major is held for something worse than anything held within it, the major, which clears them all.
 */
export function waiting(results: Judged[], held: (Held | undefined)[], routine: RoutineWait[] = []): Wait[] {
  const groups = new Map<string, { each: Judged; held: Held }[]>();
  for (const [index, each] of results.entries()) {
    const its = held[index];
    if (!its || each.excepted || each.kind === 'lockfile') continue;
    const key = JSON.stringify([pinKey(each), its.why]);
    const group = groups.get(key);
    if (group) group.push({ each, held: its });
    else groups.set(key, [{ each, held: its }]);
  }
  const out: Wait[] = [];
  for (const group of groups.values()) {
    const [first] = group;
    if (!first) continue;
    const pins = new Map<string, Pin>();
    for (const { each } of group) pins.set(`${each.pin.file}:${each.pin.line}`, each.pin);
    const members = withinMajor(group, (one) => ({ each: one.each, target: one.held.to }));
    const clears = zero();
    const leaves = zero();
    for (const one of group) (members.includes(one) ? clears : leaves)[one.each.severity]++;
    // The whole group's, as a move's is: what waits for the major is due all the same.
    const dues = group.flatMap(({ each }) => (each.due === undefined ? [] : [each.due]));
    // The target its move takes, and when that one comes due: the latest of them all, where it is joined from several.
    const to = furthest(members.flatMap((one) => (one.held.to ? [one.held.to] : [])));
    const untilOf = (list: typeof members) =>
      list.flatMap((one) => (one.held.until === undefined ? [] : [one.held.until]));
    const its = to ? untilOf(members.filter((one) => one.held.to && targetText(one.held.to) === targetText(to))) : [];
    const all = untilOf(members);
    const until = its.length ? Math.min(...its) : all.length ? Math.max(...all) : undefined;
    out.push({
      name: first.each.name,
      pins: [...pins.values()].sort((a, b) => order(a.file, b.file) || a.line - b.line),
      from: first.each.from,
      why: first.held.why,
      ...(first.held.why === 'content' ? { to, until } : {}),
      clears,
      leaves,
      deadline: dues.length ? Math.min(...dues) : undefined,
      routine: false,
      results: group.map(({ each }) => fingerprint(each.finding)),
    });
  }
  out.sort(
    (a, b) =>
      (a.deadline ?? Number.POSITIVE_INFINITY) - (b.deadline ?? Number.POSITIVE_INFINITY) ||
      b.clears.CRITICAL - a.clears.CRITICAL ||
      b.clears.HIGH - a.clears.HIGH ||
      order(a.name, b.name) ||
      order(a.from, b.from) ||
      order(a.why, b.why),
  );
  const behind = new Map<string, Wait>();
  for (const each of routine) {
    if (each.kind === 'lockfile') continue;
    const key = pinKey(each);
    if (behind.has(key)) continue;
    behind.set(key, {
      name: each.name,
      pins: [...each.pins].sort((a, b) => order(a.file, b.file) || a.line - b.line),
      from: each.from,
      why: 'content',
      to: each.to,
      until: each.until,
      clears: zero(),
      leaves: zero(),
      deadline: undefined,
      routine: true,
      results: [],
    });
  }
  return [...out, ...[...behind.values()].sort((a, b) => order(a.name, b.name) || order(a.from, b.from))];
}

/**
 * A pin that has somewhere to go and no move today, as the log, the step summary and `moves.json` give it: a fix that
 * exists and is not listed, or a routine update that is not. Named as a move names its pin; never a lockfile's, whose
 * package would be withheld, and never a result's fingerprint, as of a move.
 */
export interface Waiting {
  name: string;
  pins: Pin[];
  from: string;
  lockfile: false;
  /**
   * `content`: its target has not waited its days (policy/vulnerabilities.ts's `WAITS`): an image's digest or a
   * chart's version since the scan first saw it, a tool's, Node's or k3s's release since it was published.
   * `no-better`: no release read has fewer findings than the pin, worst severity first, though
   * one no longer has a finding of it.
   */
  why: WaitingWhy;
  /**
   * For `content`: fixes.ts's text of the target its move will take, the furthest within the pin's major where any
   * result that waits has a fix there and none worse waits for a chart's major (`withinMajor`), and when that target
   * comes due, UTC to the second, the slack of a daily scan taken off (state.ts's `waitMs`). Content pushed again
   * before then waits its own day, and the move lists at the newest that has waited.
   */
  to?: string | undefined;
  until?: string | undefined;
  /** The results that move would clear, by severity. All zero for a routine update's. */
  clears: Counts;
  /**
   * The results that wait with them and that move would leave, by severity: those only a major clears, where the
   * move is within the major. Written only where there is one.
   */
  leaves?: Counts | undefined;
  /** Their earliest deadline, where any has one: UTC, to the second. */
  deadline?: string | undefined;
  /** Set for a routine update's wait: no finding asks for it. */
  routine?: true | undefined;
}

/** A pin that waits with nothing in it the log may not print. */
export function publicWaiting(wait: Wait): Waiting {
  return {
    name: wait.name,
    pins: wait.pins,
    from: wait.from,
    lockfile: false,
    why: wait.why,
    ...(wait.to ? { to: targetText(wait.to) } : {}),
    ...(wait.until === undefined ? {} : { until: dayText(wait.until) }),
    clears: wait.clears,
    ...(total(wait.leaves) ? { leaves: wait.leaves } : {}),
    ...(wait.deadline === undefined ? {} : { deadline: dayText(wait.deadline) }),
    ...(wait.routine ? { routine: true as const } : {}),
  };
}

/** A move as the log, the step summary and `moves.json` give it: a lockfile's named by its file alone. */
export interface PublicMove {
  repository: string;
  name: string;
  pins: Pin[];
  from: string;
  /** fixes.ts's text of the target, or empty for a lockfile's and for one with none. */
  to: string;
  major: boolean;
  clears: Counts;
  leaves: Counts;
  /** Of what it leaves, what only a major clears, where it leaves any. */
  forMajor?: Counts | undefined;
  /** UTC, to the second. */
  deadline?: string | undefined;
  newToday: number;
  lane: Lane;
  /** Whether it is a lockfile's, whose package, versions and lines are withheld: its name is "a package in <file>". */
  lockfile: boolean;
  /**
   * Set for a fix that waits for Martin's bench run (`factory line bench`): a package the policy lists as benched,
   * clearing no Critical, in lane `issue`. Optional under the same `MOVES_VERSION`, as `totals.open` is: a file with
   * no such move reads as it did.
   */
  bench?: true | undefined;
  /**
   * The days the scan held its target before it listed the move (`Move.days`): the wait it judged the release by, from
   * the table as `main` has it (policy/vulnerabilities.ts's `WAITS`). The one word for the move's wait: the pin step
   * holds the move to it, in the scan's run, at the review gate and on the line, and none of them works it out. Optional under the same `MOVES_VERSION`, as `bench` is: a file from a scan that
   * predates it reads as it did, and its reader gives the move the table's days by its findings (read-moves.ts's
   * `joined`).
   */
  days?: number | undefined;
}

/**
 * An image the scan read, whatever it found: every image target of the list, so what a cluster runs can be compared with
 * what was scanned. Public: references from public files, with no package, advisory or count.
 */
export interface ScannedImage {
  /** The item's kind (inventory.ts). */
  kind: Kind;
  /** The item as the list names it: an image's reference, a chart's Application, `k3s v1.37.2+k3s1`. */
  item: string;
  /** The image's reference as pinned or rendered, tag and digest as written. */
  image: string;
  /** Its index digest (or its one manifest's), then every platform manifest the index lists, `sha256:<64 hex>`. */
  digests: string[];
  /** The pin: the item's, or a values file's line for a chart's image one pins. */
  pin: Pin;
}

/** The day's counts, as deadlines.ts's verdict counts them for the log: never computed a second time. */
export interface DayCounts {
  /** Open results with no fix installable. */
  noFix: number;
  /** Results an exception in force excepts. */
  excepted: number;
  /** Open results past their deadline. */
  overdue: number;
  /** Open results due within a day. */
  dueWithinDay: number;
  /** New High or Critical today (first seen today) with a fix to install, and with none yet (none at all, or one inside its wait). */
  newHighWithFix: number;
  newHighWithoutFix: number;
}

const NO_COUNTS: DayCounts = {
  noFix: 0,
  excepted: 0,
  overdue: 0,
  dueWithinDay: 0,
  newHighWithFix: 0,
  newHighWithoutFix: 0,
};

/** The shape of `moves.json`. */
export interface MovesFile {
  version: typeof MOVES_VERSION;
  repository: string;
  /** When the scan judged them, UTC to the second. */
  judged: string;
  /** The run that made it (GITHUB_RUN_ID), which each of its results' messages names after its move's place. */
  run?: string | undefined;
  /**
   * How many results have a fix and are not excepted, how many moves, and the moves in each lane; and the day's counts
   * the scan's log prints (`DayCounts`), plain numbers, by no package or advisory; and every open result (not excepted)
   * by severity, as the log's line of deadlines gives them, fix or none. It is optional, under the same `MOVES_VERSION`,
   * so a file from a scan that predates it (the app's, at an older commit of the workflow) reads as it did; a reader
   * built before it refuses a file that has it, so the worker reads this repository's moves again once it is deployed.
   * `routine` is how many of the moves are routine, and `routineUnread` how many pins the routine listing could not
   * read that day (a registry that gave no answer): both are written by a scan that made a routine listing, zero
   * included, and neither by one that made none, so a reader takes "absent" as "this scan made no routine listing",
   * and a move no longer listed as made only where `routineUnread` is zero. Optional as `open` is.
   */
  totals: {
    fixed: number;
    moves: number;
    lanes: Record<Lane, number>;
    open?: Counts;
    routine?: number;
    routineUnread?: number;
  } & DayCounts;
  moves: PublicMove[];
  /**
   * Each pin with somewhere to go and no move today, and why (`Waiting`). Optional under the same `MOVES_VERSION`, as
   * `totals.open` is, and by the rule `totals.routine` keeps: written by every scan that judges what waits, an empty
   * list included, and by none that predates it, so a reader takes "absent" as "this scan does not say what waits",
   * and reads its moves as it did; and a pin no move lists as moved or fixed only where none here names it.
   */
  waiting?: Waiting[];
  /** Every image the scan read, in order of pin and reference. */
  scanned: ScannedImage[];
}

/** A move with nothing in it the log may not print. */
export function publicMove(move: Move): PublicMove {
  const lockfiles = [...new Set(move.pins.map((pin) => pin.file))];
  const hidden = move.lockfile;
  return {
    repository: move.repository,
    name: hidden ? `a package in ${lockfiles.map((file) => `\`${file}\``).join(' and ')}` : move.name,
    pins: hidden ? lockfiles.map((file) => ({ file, line: 0 })) : move.pins,
    from: hidden ? '' : move.from,
    to: hidden || !move.to ? '' : targetText(move.to),
    major: move.major,
    clears: move.clears,
    leaves: move.leaves,
    ...(move.forMajor ? { forMajor: move.forMajor } : {}),
    deadline: move.deadline === undefined ? undefined : dayText(move.deadline),
    newToday: move.newToday,
    lane: move.lane,
    lockfile: hidden,
    ...(move.bench ? { bench: true as const } : {}),
    days: move.days,
  };
}

export function movesFile(
  list: Move[],
  context: Pick<Context, 'repository' | 'now'>,
  run?: string,
  scanned: ScannedImage[] = [],
  day: DayCounts = NO_COUNTS,
  open?: Counts,
  /** The day's routine listing, where the scan made one: how many pins it could not read. */
  listing?: { unread: number },
  /** The day's pins that wait (`waiting`), from a scan that judged them: none is an empty list. */
  waits?: Wait[],
): MovesFile {
  const lanes = Object.fromEntries(LANES.map((lane) => [lane, list.filter((m) => m.lane === lane).length])) as Record<
    Lane,
    number
  >;
  const fixed = list.reduce((sum, m) => sum + total(m.clears), 0);
  const routine = list.filter(isRoutine).length;
  return {
    version: MOVES_VERSION,
    repository: context.repository,
    judged: dayText(context.now),
    ...(run ? { run } : {}),
    totals: {
      fixed,
      moves: list.length,
      lanes,
      ...(open ? { open: { ...open } } : {}),
      ...(listing || routine ? { routine } : {}),
      ...(listing ? { routineUnread: listing.unread } : {}),
      ...day,
    },
    moves: list.map(publicMove),
    ...(waits ? { waiting: waits.map(publicWaiting) } : {}),
    scanned: [...scanned].sort(
      (a, b) => order(a.pin.file, b.pin.file) || a.pin.line - b.pin.line || order(a.image, b.image),
    ),
  };
}

const short = (counts: Counts) =>
  SEVERITIES.filter((s) => counts[s])
    .map((s) => `${counts[s]} ${s.toLowerCase()}`)
    .join(', ') || 'nothing';

/** The table of moves, as the log and the step summary print it. */
export function table(file: MovesFile): string[] {
  const lanes = LANES.filter((lane) => file.totals.lanes[lane])
    .map((lane) => `${lane} ${file.totals.lanes[lane]}`)
    .join(', ');
  const lines = [
    `Moves: ${file.totals.fixed} results with a fix, in ${file.totals.moves} moves${file.totals.routine ? `, ${file.totals.routine} of them routine` : ''}${lanes ? ` (${lanes})` : ''}.`,
  ];
  if (file.moves.length) {
    lines.push(
      '',
      '| Move | From | To | Clears | Leaves | New today | Deadline | Lane |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
    );
    for (const move of file.moves)
      lines.push(
        `| ${move.name} | ${move.from || '–'} | ${move.to || '–'} | ${short(move.clears)} | ${short(move.leaves)} | ${move.newToday} | ${move.deadline ?? '–'} | ${move.lane} |`,
      );
  }
  if (file.waiting?.length) {
    lines.push('', `Waiting: ${file.waiting.length} with somewhere to go and no move today.`, '');
    for (const each of file.waiting) lines.push(`- ${waitingLine(each)}`);
  }
  return lines;
}

/** One pin that waits, in a line: what it is, why it has no move, and what waits with it. */
export function waitingLine(each: Waiting): string {
  const left = each.leaves && total(each.leaves) ? `, leaving ${short(each.leaves)} for a major` : '';
  const what = each.routine ? 'a routine update' : `a fix of ${short(each.clears)}${left}`;
  const due = each.deadline ? `, due ${each.deadline}` : '';
  return each.why === 'content'
    ? `${each.name} ${each.from}: ${what}${due}, to ${each.to ?? 'a release'}, has not waited its days: it lists from ${each.until ?? 'a later scan'}.`
    : `${each.name} ${each.from}: ${what}${due} is not listed: no release read is better than the pin.`;
}

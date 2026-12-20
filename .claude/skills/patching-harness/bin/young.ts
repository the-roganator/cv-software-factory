#!/usr/bin/env node
/**
 * The waits, on a real young release: what the scan, the pin step and the gate do with a release that has not waited
 * its days, and with one that has waited its own and no more (TESTS.md's 35 to 38).
 *
 * Every other test starts from a real pin at an old version, so every release it meets waited long ago. A clock cannot
 * make one young: pnpm holds every entry a lockfile already has to the age it is given. So these stand on a real
 * young release, of a package that publishes every few days, found on the day:
 *
 *     node young.ts pick [form] [--wait 7] [--run 4]     what today's set-up would be; writes nothing
 *     node young.ts stage [form] [--side factory] [--wait 7] [--run 4] [--again]
 *                                       picks, and writes the set-up: a local patch in the state folder's
 *                                       staged/factory/, which the next `./copies.sh build` applies, and young.json
 *     node young.ts held|locked|moved [--scan <run>] [--scan-wait 30] [--watch 10] [--read]
 *                                       after the baseline's four steps: the one line, PASS, FAIL or NO VERDICT
 *     node young.ts unstage             takes the patch and young.json away
 *
 * The set-up is a package as a development dependency of the factory's root manifest, with the lockfile at the pin,
 * written by pnpm as the pin step runs it. One is staged at a time. Its forms:
 *
 * - `--held` (35, the default; `held` reads it): a caret range at the newest release that has waited, so every
 *   release after it is too young. The scan must list no move of it.
 * - `--moves`: a caret range at the release before the newest that has waited, which the scan must list a move to
 *   (the pick alone; nothing here reads its outcome).
 * - `--exact` (36; `locked` reads it): the package's newest release by its version alone, older than pnpm's own day
 *   and younger than the wait, so the lockfile holds an entry younger than the seven days the pin step and the gate
 *   give pnpm, and the scan has nothing to list of it. A routine update's run (test 15's) beside it is the test;
 *   `locked` says whether the entry was still young as the scan judged and as that run's pull request merged.
 * - `--fix critical|high` (37 and 38; `moved` reads it): an advisory staged on the release, at that rating. One
 *   package's fix has waited the rating's days and not a routine update's seven, so the scan must list it and the pin
 *   step let that release alone in early; another package's fix has not waited the rating's days, and must be no
 *   move. The advisory is one line of `scripts/staged/advisories.txt` in the copy, which the copy's scan adds to what
 *   Trivy read of the lockfile (`staged/factory/37-…`); everything after it is the scan's own. harness.ts's tests 37
 *   and 38 judge the merge and the deploy, and `moved` the day's part: each release's age as the scan judged, the
 *   move tied to the staged finding, and every other entry the pull request's lockfile adds seven days old.
 *
 * A verdict reads only, but for one act, the harness's own: once the scan is in, `held` and `moved` start the scratch
 * GitHub worker again where its pin watch has not read that scan, so that "no pull request" is the watch's answer and
 * not its silence (`--read` leaves the worker as it is, and gives no verdict where the watch has not read the scan).
 * Each exits 0 on PASS, 1 on FAIL and 3 on NO VERDICT, as `stage` does with no release to stand on. Every read and
 * every wait has a limit, and one that runs out is NO VERDICT with what it waited for.
 */
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { npmUrl, packageVersions } from '../../../../apps/factory/src/vulnerabilities/deadlines.ts';
import { directs } from '../../../../apps/factory/src/vulnerabilities/kinds/package.ts';
import {
  open,
  readKey,
  STATE_ARTIFACT,
  STATE_FILE,
  type State,
  type StateFinding,
  type StateRoutine,
} from '../../../../apps/factory/src/vulnerabilities/state.ts';
import { compareVersions, majorOf } from '../../../../apps/factory/src/vulnerabilities/versions.ts';
import { REGISTRY as NPM, OWN_PNPM, OWN_PNPM_FLAG, pnpmAge } from '../../../../apps/runner/src/pins.ts';
import { WAITS } from '../../../../policy/vulnerabilities.ts';
import { READ_THE_SCAN } from './decide.ts';
import { BIN, MAIN_CHECKOUT, RUNS, SKILL, STATE } from './paths.ts';

// ── The pick ────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The packages a pick is looked for in: browser data, published by a robot every few days, each release with no
 * dependencies, no install script and provenance, so the set-up adds one entry to the lockfile and pnpm's guards
 * (`pnpm-workspace.yaml`: no install scripts, `trustPolicy: no-downgrade`) have nothing to say of it. Each is held to
 * that again on the day, from npm's own answer (`unfit`), and passed over where it no longer holds.
 */
export const CANDIDATES = ['electron-to-chromium', 'caniuse-lite', 'baseline-browser-mapping'] as const;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A package's document in npm's registry, as far as the pick reads it. */
export interface NpmAnswer {
  'dist-tags'?: { latest?: unknown } | undefined;
  time: Record<string, string>;
  versions?: Record<string, NpmRelease | null> | undefined;
}
interface NpmRelease {
  deprecated?: unknown;
  dependencies?: Record<string, string> | undefined;
  optionalDependencies?: Record<string, string> | undefined;
  peerDependencies?: Record<string, string> | undefined;
  scripts?: Record<string, string> | undefined;
  dist?: { attestations?: { provenance?: unknown } | undefined } | undefined;
  _npmUser?: { trustedPublisher?: unknown } | undefined;
}

export interface Release {
  version: string;
  /** npm's publish time, which the scan counts a package's wait from. */
  published: string;
}

export interface Pick {
  /**
   * `held`: every release after the pin is too young. `moves`: one has waited, and the scan lists it. `exact`: the pin
   * itself is the young release, the package's newest, so the lockfile holds an entry younger than the wait.
   */
  side: 'held' | 'moves' | 'exact';
  package: string;
  /**
   * The manifest's range. A caret at the pin admits every release after it, so each waits a routine update's days.
   * `exact`: the pin's version alone, so a release published after the pick is outside it and waits a major's days.
   */
  range: string;
  pin: Release;
  /** Every release after the pin the scan reads, oldest first. */
  after: Release[];
  /** `moves`: the release the scan lists the day of the pick, the newest that has waited. */
  target?: string | undefined;
  waitDays: number;
  runHours: number;
  marginHours: number;
  picked: string;
  /**
   * `held`: when the pick stops holding, the margin before the first release after the pin has waited. `moves`: when
   * the move's target becomes a later release, where one is out; the scan lists a move before and after. `exact`: the
   * margin before the pin itself has waited, and is an entry like any other.
   */
  until?: string | undefined;
}

export interface Asked {
  side: Pick['side'];
  /** The scan's wait for the lane under test, in days: a routine update's is `WAITS.other`. */
  waitDays: number;
  /** How long the run needs the pick to hold: a baseline and its scan. */
  runHours: number;
  /**
   * The clocks' margin, either side of every edge. The scan counts a package's wait from npm's publish time, to the
   * millisecond and with no slack, by the runner's clock: the margin keeps a pick clear of the difference.
   */
  marginHours: number;
  /** pnpm's `minimumReleaseAge`, in minutes: the pin is older, so a frozen install takes the lockfile. */
  pnpmMinutes: number;
  now: number;
}

const ageText = (ms: number) => (ms < 2 * DAY ? `${(ms / HOUR).toFixed(1)} h` : `${(ms / DAY).toFixed(1)} days`);
const iso = (at: number) => new Date(at).toISOString().replace(/\.\d+Z$/, 'Z');
const daysText = (days: number) => `${days} ${days === 1 ? 'day' : 'days'}`;

/** The releases the scan reads of a package, oldest first by version: none deprecated, a prerelease or past `latest`. */
export function releasesOf(body: NpmAnswer): Release[] {
  const { latest, versions } = packageVersions(body);
  return versions
    .filter((each) => !latest || compareVersions(each.version, latest) <= 0)
    .sort((a, b) => compareVersions(a.version, b.version));
}

/** How strong a release's proof of its build is, as pnpm's trust policy ranks it: a trusted publisher, provenance, none. */
const evidence = (release: NpmRelease | null | undefined) =>
  release?._npmUser?.trustedPublisher ? 2 : release?.dist?.attestations?.provenance ? 1 : 0;

/**
 * Why a release is not one to stand on, or nothing: it brings a dependency, runs a script as it installs, has no
 * provenance, or has weaker proof of its build than a release published before it, which the copy's
 * `trustPolicy: no-downgrade` refuses. Any of them would hold the release for another reason than its age.
 */
export function unfit(body: NpmAnswer, version: string): string | undefined {
  const release = body.versions?.[version];
  if (!release) return 'is not in npm’s answer';
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies'] as const)
    if (Object.keys(release[field] ?? {}).length) return `has ${field}`;
  const script = ['preinstall', 'install', 'postinstall'].find((name) => release.scripts?.[name]);
  if (script) return `runs a ${script} script`;
  const own = evidence(release);
  if (!own) return 'has no provenance';
  const published = Date.parse(body.time[version] ?? '');
  const stronger = Object.entries(body.versions ?? {}).find(
    ([other, about]) => Date.parse(body.time[other] ?? '') < published && evidence(about) > own,
  );
  return stronger ? `has weaker provenance than ${stronger[0]} before it` : undefined;
}

/** The pick a package gives on a day, or why it gives none. */
export function pickOf(name: string, body: NpmAnswer, asked: Asked): { pick: Pick } | { none: string } {
  const { side, waitDays, runHours, marginHours, now } = asked;
  const [wait, run, margin] = [waitDays * DAY, runHours * HOUR, marginHours * HOUR];
  const releases = releasesOf(body);
  const age = (each: Release) => now - Date.parse(each.published);
  if (side === 'exact') {
    // The newest release, pinned by its version alone: old enough for pnpm's own age, by the margin, so the copy's
    // frozen install takes it, and younger than the wait until the run is over, by the margin again.
    const pin = releases.at(-1);
    if (!pin) return { none: 'npm lists no release of it' };
    const least = asked.pnpmMinutes * 60_000 + margin;
    if (age(pin) < least)
      return {
        none: `${pin.version}, its newest release, is ${ageText(age(pin))} old, under the ${ageText(least)} a frozen install wants`,
      };
    const left = Date.parse(pin.published) + wait - now;
    if (left <= 0)
      return {
        none: `${pin.version}, its newest release, is ${ageText(age(pin))} old and has waited its ${daysText(waitDays)}`,
      };
    if (left < run + margin)
      return {
        none: `${pin.version}, its newest release, has waited its ${daysText(waitDays)} in ${ageText(left)}, inside the run`,
      };
    const why = unfit(body, pin.version);
    if (why) return { none: `${pin.version} ${why}` };
    return {
      pick: {
        side,
        package: name,
        range: pin.version,
        pin,
        after: [],
        waitDays,
        runHours,
        marginHours,
        picked: iso(now),
        until: iso(Date.parse(pin.published) + wait - margin),
      },
    };
  }
  // Old beyond doubt: past the scan's wait and pnpm's own, by the margin.
  const old = Math.max(wait, asked.pnpmMinutes * 60_000) + margin;
  const newestOld = releases.findLastIndex((each) => age(each) >= old);
  if (newestOld < 0) return { none: `no release is ${ageText(old)} old` };
  // `held` pins the newest release that has waited: all after it are younger. `moves` pins the one before it.
  const at = side === 'held' ? newestOld : newestOld - 1;
  const pin = releases[at];
  if (!pin) return { none: `${releases[newestOld]?.version} has waited and no release is before it` };
  const after = releases.slice(at + 1);
  const [next] = after;
  if (!next) return { none: `${pin.version} is its newest release, ${ageText(age(pin))} old: none after it waits` };
  // A caret admits the pin's major alone, from 1: a release outside the range waits a major's days, not these.
  const other = after.find((each) => majorOf(each.version) !== majorOf(pin.version) || majorOf(pin.version) === '0');
  if (other) return { none: `${other.version} is outside ^${pin.version}, so it waits as a major does` };
  for (const each of [pin, ...after]) {
    const why = unfit(body, each.version);
    if (why) return { none: `${each.version} ${why}` };
  }
  const due = (each: Release) => Date.parse(each.published) + wait;
  const base = { side, package: name, range: `^${pin.version}`, pin, after, waitDays, runHours, marginHours };
  if (side === 'moves') {
    // The newest that has waited beyond doubt is the move's target, until a later one has waited too.
    const target = releases[newestOld] as Release;
    const later = releases[newestOld + 1];
    return {
      pick: {
        ...base,
        target: target.version,
        picked: iso(now),
        ...(later ? { until: iso(due(later) - margin) } : {}),
      },
    };
  }
  // The first after the pin to come due, by its own time: a version may be published out of order.
  const first = after.reduce((a, b) => (due(b) < due(a) ? b : a), next);
  const left = due(first) - now;
  if (left <= 0)
    return { none: `${first.version} is ${ageText(age(first))} old and has waited its ${daysText(waitDays)}` };
  if (left < run + margin) return { none: `${first.version} comes due in ${ageText(left)}, inside the run` };
  return { pick: { ...base, picked: iso(now), until: iso(due(first) - margin) } };
}

/**
 * The day's pick over the candidates' answers, and why each one passed over gave none. `held` takes the pick that
 * holds longest, so a baseline built again still stands on it, and so does `exact`; `moves` the first.
 */
export function chosen(
  answers: { name: string; body?: NpmAnswer | undefined; error?: string | undefined }[],
  asked: Asked,
): { pick?: Pick | undefined; passed: string[] } {
  const passed: string[] = [];
  const picks: Pick[] = [];
  for (const { name, body, error } of answers) {
    const found = body ? pickOf(name, body, asked) : { none: `npm’s registry was not read (${error ?? 'no answer'})` };
    if ('pick' in found) picks.push(found.pick);
    else passed.push(`${name}: ${found.none}`);
  }
  const [first] = picks;
  const pick =
    asked.side !== 'moves'
      ? picks.reduce<Pick | undefined>((a, b) => (a && (a.until ?? '') >= (b.until ?? '') ? a : b), first)
      : first;
  return { pick, passed };
}

/** Whether a pick still stands at a time: a `held` one until its first release comes due, an `exact` one until its pin has waited; a `moves` one always. */
export const holds = (pick: Pick, now: number) =>
  pick.side === 'moves' || (pick.until !== undefined && now < Date.parse(pick.until));

/** The pick in a line. */
export function pickLine(pick: Pick, now: number): string {
  const age = (each: Release) => ageText(now - Date.parse(each.published));
  const head = `${pick.package} pinned at ${pick.pin.version} (${age(pick.pin)} old)`;
  const [next] = pick.after;
  if (pick.side === 'exact')
    return `${pick.package} pinned at ${pick.pin.version} alone, its newest release, ${age(pick.pin)} old: an entry of the lockfile younger than the ${daysText(pick.waitDays)} a move's own waits, until ${pick.until}`;
  if (pick.side === 'moves')
    return `${head}; ${pick.target} has waited the ${daysText(pick.waitDays)} a routine update waits, so the scan lists the move${pick.until ? `, to ${pick.target} until ${pick.until}` : ''}`;
  return `${head}; ${next?.version} is ${next ? age(next) : ''} old${pick.after.length > 1 ? `, and ${pick.after.length - 1} newer` : ''}, under the ${daysText(pick.waitDays)} a routine update waits, until ${pick.until}`;
}

// ── A fix that must wait its days, and no more ──────────────────────────────────────────────────────────────────────

/** The ratings a fix is staged at, by the scan's own word for each, and the test of TESTS.md each is. */
export const RATINGS = {
  critical: { severity: 'CRITICAL', test: '37' },
  high: { severity: 'HIGH', test: '38' },
} as const;
export type Rating = keyof typeof RATINGS;

/** One package of a fix's set-up: pinned as a `held` pick is, with a staged finding whose fix is one release after it. */
export interface Half {
  package: string;
  range: string;
  pin: Release;
  after: Release[];
  /** The release the staged advisory names as its fix. */
  target: Release;
  /** The staged advisory's id, which says what it is: no real advisory has such a one. */
  advisory: string;
}

/**
 * A fix's set-up: an advisory staged on a real young release, at a rating. `moves` is a package whose fix has waited
 * its rating's days and not a routine update's seven, so only the lane lets it in: the scan must list it, and pnpm
 * take it by its exclusion. `waits` is another package, whose fix has not waited its rating's days: no move.
 */
export interface FixPick {
  side: 'fix';
  rating: Rating;
  /** The days a fix at the rating waits (`WAITS`), and a routine update's, which every other release waits. */
  fixDays: number;
  waitDays: number;
  moves?: Half | undefined;
  waits?: Half | undefined;
  runHours: number;
  marginHours: number;
  picked: string;
  /** When the first edge is reached, less the margin: a release after a pin has waited seven days, or `waits`' fix its own. */
  until: string;
}
export type Staged = Pick | FixPick;

export const advisoryOf = (rating: Rating, half: 'moves' | 'waits') =>
  `SCRATCH-${RATINGS[rating].test}-${half.toUpperCase()}`;

/**
 * The day's fix over the candidates' answers. Each half is a `held` pick of its package (the pin the newest release
 * that has waited a routine update's days, so no routine move competes, every release after it younger until the run
 * is over) and one release after the pin: for `moves` the youngest that has waited the rating's days, and pnpm's own
 * age, by the margin; for `waits` the oldest that stays under the rating's days until the run is over, by the margin.
 * The two halves are two packages. Both where the day gives both, the pair that holds longest; else the one it gives.
 */
export function fixOf(
  answers: { name: string; body?: NpmAnswer | undefined; error?: string | undefined }[],
  asked: Omit<Asked, 'side'> & { rating: Rating; fixDays: number },
): { pick?: FixPick | undefined; passed: string[] } {
  const { rating, fixDays, now } = asked;
  const [fix, run, margin] = [fixDays * DAY, asked.runHours * HOUR, asked.marginHours * HOUR];
  const passed: string[] = [];
  const movers: { half: Half; until: number }[] = [];
  const waiters: { half: Half; until: number }[] = [];
  const age = (each: Release) => now - Date.parse(each.published);
  for (const { name, body, error } of answers) {
    const found = body
      ? pickOf(name, body, { ...asked, side: 'held' })
      : { none: `npm’s registry was not read (${error ?? 'no answer'})` };
    if ('none' in found) {
      passed.push(`${name}: ${found.none}`);
      continue;
    }
    const { pin, after, range, until } = found.pick;
    const base = { package: name, range, pin, after };
    const holds = Date.parse(until ?? '');
    const least = Math.max(fix, asked.pnpmMinutes * 60_000) + margin;
    const ready = after.filter((each) => age(each) >= least).sort((a, b) => age(a) - age(b))[0];
    if (ready) movers.push({ half: { ...base, target: ready, advisory: advisoryOf(rating, 'moves') }, until: holds });
    const young = after.filter((each) => fix - age(each) > run + margin).sort((a, b) => age(b) - age(a))[0];
    if (young)
      waiters.push({
        half: { ...base, target: young, advisory: advisoryOf(rating, 'waits') },
        until: Math.min(holds, Date.parse(young.published) + fix - margin),
      });
    if (!ready && !young)
      passed.push(
        `${name}: no release after ${pin.version} is ${ageText(least)} old, and none stays under ${daysText(fixDays)} for the run`,
      );
  }
  type Pair = { moves?: Half; waits?: Half; until: number };
  const pairs: Pair[] = [
    ...movers.flatMap((m) =>
      waiters
        .filter((w) => w.half.package !== m.half.package)
        .map((w) => ({ moves: m.half, waits: w.half, until: Math.min(m.until, w.until) })),
    ),
  ];
  const singles: Pair[] = [
    ...movers.map((m) => ({ moves: m.half, until: m.until })),
    ...waiters.map((w) => ({ waits: w.half, until: w.until })),
  ];
  const longest = (list: Pair[]) =>
    list.reduce<Pair | undefined>((a, b) => (a && a.until >= b.until ? a : b), undefined);
  // Both halves before one; the half that moves before the half that waits.
  const best = longest(pairs) ?? longest(singles.filter((each) => each.moves)) ?? longest(singles);
  if (!best) return { passed };
  return {
    pick: {
      side: 'fix',
      rating,
      fixDays,
      waitDays: asked.waitDays,
      ...(best.moves ? { moves: best.moves } : {}),
      ...(best.waits ? { waits: best.waits } : {}),
      runHours: asked.runHours,
      marginHours: asked.marginHours,
      picked: iso(now),
      until: iso(best.until),
    },
    passed,
  };
}

/** A fix's set-up in a line: each half, and which half the day gave none for. */
export function fixLine(pick: FixPick, now: number): string {
  const age = (each: Release) => ageText(now - Date.parse(each.published));
  const a = pick.rating === 'high' ? 'a High' : 'a Critical';
  const moves = pick.moves
    ? `${pick.moves.package} pinned at ${pick.moves.pin.version}, ${a} staged on it whose fix, ${pick.moves.target.version}, is ${age(pick.moves.target)} old: past the ${daysText(pick.fixDays)} it waits and under a routine update's ${pick.waitDays}, so the scan lists the move`
    : `no release has waited ${daysText(pick.fixDays)} and not ${pick.waitDays}, so nothing is staged that must move`;
  const waits = pick.waits
    ? `${pick.waits.package} pinned at ${pick.waits.pin.version}, ${a} staged on it whose fix, ${pick.waits.target.version}, is ${age(pick.waits.target)} old: under the ${daysText(pick.fixDays)} it waits, so no move`
    : `no release stays under ${daysText(pick.fixDays)} for the run, so nothing is staged that must wait`;
  return `${moves}; ${waits}; until ${pick.until}`;
}

/**
 * The staged findings as the copy's scan reads them (`staged/factory/37-…`, its `stagedIn`): a line for each, the
 * package, the version it is pinned at, the rating, the version that fixes it, and the advisory's id. The scan adds
 * each to Trivy's report of the lockfile, and only while the lockfile holds the package at that version.
 */
export const ADVISORIES = 'scripts/staged/advisories.txt';
export function advisoriesOf(pick: FixPick): string {
  const lines = [pick.moves, pick.waits].flatMap((half) =>
    half
      ? [`${half.package} ${half.pin.version} ${RATINGS[pick.rating].severity} ${half.target.version} ${half.advisory}`]
      : [],
  );
  return [
    '# Staged for the patching tests (young.ts): no advisory here is real. A line is a package, the version the',
    '# lockfile pins, a rating, the version that fixes it and an id; the copy’s scan adds each to what Trivy read.',
    ...lines,
    '',
  ].join('\n');
}

// ── The verdict ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** A pull request of the App's, as the verdict reads it. */
export interface Pull {
  number: number;
  opened: string;
  /** Whether its diff of a manifest or a lockfile names the package; undefined where GitHub gave no diff of one. */
  carries: boolean | undefined;
}

/** The pin watch's pass over a scan, from the worker's log: when, which run, and whether it takes a lockfile's moves. */
export interface WatchRead {
  at: string;
  run: number;
  lockfile: boolean;
}

/** What `held` read, for the verdict. */
export interface HeldRead {
  pick: Pick;
  scan: number;
  /** `moves.json`'s `judged`: when the scan judged. */
  judged: string;
  /** How many moves `moves.json` lists, and how many pins its routine listing could not read. */
  moves: number;
  routineUnread?: number | undefined;
  /** The opened state's `routine`. */
  routine: StateRoutine[] | undefined;
  /** The App's pull requests on the copy since the baseline. */
  pulls: Pull[];
  watch: WatchRead | undefined;
}

export interface Verdict {
  word: 'PASS' | 'FAIL' | 'NO VERDICT';
  why: string;
}

/** Whether a diff's changed lines name a package: a manifest's entry, or a lockfile's importer, package or snapshot. */
export function carries(files: { filename: string; patch?: string | undefined }[], name: string): boolean | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const named = new RegExp(`^[+-].*(^|[\\s'"(])${escaped}(@\\d|['"]?:)`);
  let unread = false;
  for (const file of files) {
    if (!/(^|\/)(package\.json|pnpm-lock\.yaml)$/.test(file.filename)) continue;
    if (file.patch === undefined) unread = true;
    else if (file.patch.split('\n').some((line) => !/^(\+\+\+|---)/.test(line) && named.test(line))) return true;
  }
  return unread ? undefined : false;
}

/** The pin watch's first pass over a scan, or one after it, from the worker's log (decide.ts's `watchRead`), with what it takes. */
export function watchTook(log: string, repo: string, scan: number): WatchRead | undefined {
  const reads: WatchRead[] = [];
  for (const line of log.split('\n')) {
    if (!line.includes('the pin watch takes')) continue;
    try {
      const entry = JSON.parse(line);
      if (!READ_THE_SCAN.test(String(entry.msg)) || entry.repo !== repo) continue;
      if (typeof entry.run !== 'number' || entry.run < scan) continue;
      const only: unknown = entry.only;
      const lockfile =
        only === '*' || (Array.isArray(only) && only.some((each) => /^a package in /.test(String(each))));
      reads.push({ at: new Date(entry.time).toISOString(), run: entry.run, lockfile });
    } catch {}
  }
  return reads.sort((a, b) => a.at.localeCompare(b.at))[0];
}

/**
 * The one line of a `held` pick. It passes only when the pick still held as the scan judged, the state has the
 * package's record from the pin with no move, and no pull request of the App's opened before the first release came
 * due carries the package, the pin watch having read the scan with a lockfile's moves its to take. It fails on a move
 * the state ties to the package, or such a pull request. Anything else is no verdict, with what was missing.
 */
export function heldVerdict(read: HeldRead): Verdict {
  const { pick, scan } = read;
  const none = (why: string): Verdict => ({ word: 'NO VERDICT', why });
  const fail = (why: string): Verdict => ({ word: 'FAIL', why });
  if (pick.side !== 'held') return none(`the pick staged is a ${pick.side} one, which this does not read`);
  const judged = Date.parse(read.judged);
  if (Number.isNaN(judged)) return none(`scan ${scan}'s moves.json does not say when it judged`);
  const wait = pick.waitDays * DAY;
  const due = (each: Release) => Date.parse(each.published) + wait;
  const [next] = pick.after;
  if (!next) return none('the pick names no release after the pin');
  const first = pick.after.reduce((a, b) => (due(b) < due(a) ? b : a), next);
  if (due(first) <= judged)
    return none(
      `the pick expired: ${pick.package} ${first.version} came due at ${iso(due(first))}, before scan ${scan} judged at ${read.judged}`,
    );
  const of = (read.routine ?? []).filter((each) => each.name === pick.package);
  const records = of.filter((each) => each.from === pick.pin.version);
  if (!records.length) {
    const unread = read.routineUnread ? `; its routine listing could not read ${read.routineUnread} pins` : '';
    const others = of.length ? `: it has it from ${[...new Set(of.map((each) => each.from))].join(', ')}` : '';
    return none(
      `scan ${scan}'s state has no record of ${pick.package} from ${pick.pin.version}${others}${unread}: was the baseline built with the set-up?`,
    );
  }
  const moved = records.find((each) => each.move !== undefined);
  if (moved)
    return fail(
      `scan ${scan} lists ${pick.package} from ${pick.pin.version} to ${moved.to.replace(/^version /, '')} as move ${moved.move} of ${read.moves}, with ${first.version} ${ageText(judged - Date.parse(first.published))} old, under the ${daysText(pick.waitDays)} a routine update waits`,
    );
  // A pull request opened once a release had come due is a later scan's, and no part of this.
  const early = read.pulls.filter((each) => Date.parse(each.opened) < due(first));
  const carried = early.filter((each) => each.carries);
  if (carried.length)
    return fail(
      `${carried.map((each) => `#${each.number}`).join(', ')} of the App's ${carried.length === 1 ? 'carries' : 'carry'} ${pick.package}, opened before ${first.version} had waited its ${daysText(pick.waitDays)}`,
    );
  const unread = early.filter((each) => each.carries === undefined);
  if (unread.length)
    return none(
      `GitHub gave no diff of the lockfile in ${unread.map((each) => `#${each.number}`).join(', ')}, so whether it carries ${pick.package} is not known`,
    );
  if (!read.watch) return none(`the pin watch had not read scan ${scan}: no pull request of its shows nothing yet`);
  if (!read.watch.lockfile)
    return none(
      `the pin watch is told no move of a lockfile's (\`node harness.ts batch 15\` names them), so no pull request of its shows nothing`,
    );
  // The reason, from the state: the oldest release it records waiting, which the pick has the day of.
  const waiting = pick.after
    .filter((each) => records.some((record) => record.to === `version ${each.version}`))
    .sort((a, b) => due(a) - due(b));
  const [held] = waiting;
  if (!held)
    return none(
      `scan ${scan}'s state records ${pick.package} waiting for ${records.map((each) => each.to.replace(/^version /, '')).join(', ')}, none of them a release the pick has`,
    );
  const more = records.length - 1;
  return {
    word: 'PASS',
    why: `${pick.package} pinned at ${pick.pin.version}; ${held.version} was ${ageText(judged - Date.parse(held.published))} old when scan ${scan} judged, under the ${daysText(pick.waitDays)} a routine update waits: no move, the state records it waiting${more ? ` (and ${more} newer)` : ''}, and none of the ${early.length} pull requests the App opened carries it (the pin watch read scan ${read.watch.run} at ${read.watch.at})`,
  };
}

/** A routine pull request of the App's that merged, as `locked` reads it. */
export interface Merged {
  number: number;
  merged: string;
  /** Whether its diff names the package; undefined where GitHub gave no diff of a manifest or the lockfile. */
  carries: boolean | undefined;
  /** Whether the lockfile at its merge commit holds the pin's entry; undefined where it was not read. */
  holds: boolean | undefined;
}

/** What `locked` read, for the verdict. */
export interface LockedRead {
  pick: Pick;
  scan: number;
  judged: string;
  routine: StateRoutine[] | undefined;
  /** How many of the state's findings name the package. */
  findings: number;
  merged: Merged[];
}

/**
 * The one line of an `exact` pick: whether the ground a routine update's run stood on held. It passes when the pin was
 * still younger than the wait as the scan judged and as each routine pull request of the App's merged, the lockfile at
 * each merge holds the entry, the scan lists nothing of the package and no such pull request carries it: the pin step
 * and the gate then each made their lockfile with an entry younger than the wait in it. It has no failure of its own,
 * as the run it stands beside (test 15's) has the verdict: anything else is no verdict, with what was missing.
 */
export function lockedVerdict(read: LockedRead): Verdict {
  const { pick, scan } = read;
  const none = (why: string): Verdict => ({ word: 'NO VERDICT', why });
  if (pick.side !== 'exact') return none(`the pick staged is a ${pick.side} one, which this does not read`);
  const judged = Date.parse(read.judged);
  if (Number.isNaN(judged)) return none(`scan ${scan}'s moves.json does not say when it judged`);
  const entry = `${pick.package}@${pick.pin.version}`;
  const published = Date.parse(pick.pin.published);
  const due = published + pick.waitDays * DAY;
  const waited = `its ${daysText(pick.waitDays)}`;
  if (due <= judged)
    return none(
      `the pick expired: ${entry} had waited ${waited} at ${iso(due)}, before scan ${scan} judged at ${read.judged}`,
    );
  const records = (read.routine ?? []).filter((each) => each.name === pick.package);
  const moved = records.find((each) => each.move !== undefined);
  if (moved || read.findings)
    return none(
      moved
        ? `scan ${scan} lists a move of ${pick.package} to ${moved.to.replace(/^version /, '')}, so its entry is not one left as it was`
        : `scan ${scan} has ${read.findings} findings on ${pick.package}, so its entry is not one left as it was`,
    );
  if (!read.merged.length)
    return none(
      `no routine pull request of the App's has merged since the baseline: \`node harness.ts factory --only 15\` first`,
    );
  for (const each of read.merged) {
    if (Date.parse(each.merged) >= due)
      return none(
        `the pick expired: ${entry} had waited ${waited} at ${iso(due)}, before #${each.number} merged at ${each.merged}`,
      );
    if (each.carries === undefined || each.holds === undefined)
      return none(
        `GitHub gave no ${each.holds === undefined ? 'lockfile at the merge' : 'diff of the lockfile'} of #${each.number}, so whether ${entry} stayed is not known`,
      );
    if (each.carries || !each.holds)
      return none(
        `#${each.number} ${each.carries ? `carries ${pick.package}` : `merged a lockfile without ${entry}`}, so its entry is not one left as it was`,
      );
  }
  const last = read.merged.reduce((a, b) => (a.merged >= b.merged ? a : b));
  return {
    word: 'PASS',
    why: `${entry} was ${ageText(judged - published)} old when scan ${scan} judged and ${ageText(Date.parse(last.merged) - published)} when ${read.merged.map((each) => `#${each.number}`).join(', ')} merged, under the ${daysText(pick.waitDays)} a move's own waits: the lockfile held it throughout, the scan lists nothing of it, and the routine pull ${read.merged.length === 1 ? 'request does' : 'requests do'} not carry it`,
  };
}

/** A finding of the state's, as `moved` reads it. */
/** A finding's move in the sealed day, found by its advisory and package: its place, from 1, or none that clears it. */
export function moveOfFinding(
  state: { day: State['day'] },
  finding: { advisory: StateFinding['advisory']; package: StateFinding['package'] },
): number | undefined {
  const at = state.day.moves.findIndex((move) =>
    move.findings.some((each) => each.advisory === finding.advisory && each.package === finding.package),
  );
  return at < 0 ? undefined : at + 1;
}

export interface StagedFinding {
  advisory: string;
  package: string;
  installed: string;
  severity: string;
  /** Its fix, as the state writes a target (`version 1.2.3`), and its move's place in `moves.json`. */
  fix?: string | undefined;
  move?: number | undefined;
}

/** An entry a pull request's lockfile adds, with npm's publish time and why it may be younger than a routine update waits. */
export interface Added {
  name: string;
  version: string;
  published?: string | undefined;
  /**
   * `target`: a move of the scan's lists it as its fix, so it waited that move's days. `named`: such a fix names it at
   * an exact version, so it is let in with it (the pin step's rule).
   */
  let?: 'target' | 'named' | undefined;
}

/**
 * A pull request of the App's, as a fix's verdict reads it: whether it carries each staged package, by name
 * (undefined where GitHub gave no diff of a manifest or the lockfile), and what its lockfile adds, read only of one
 * that carries the package that must move; undefined where GitHub gave no diff of it.
 */
export interface FixPull {
  number: number;
  opened: string;
  carries: Record<string, boolean | undefined>;
  adds: Added[] | undefined;
}

/** What `moved` read, for the verdict. */
export interface MovedRead {
  pick: FixPick;
  scan: number;
  judged: string;
  moves: number;
  /** The state's findings of the staged advisories. */
  findings: StagedFinding[];
  pulls: FixPull[];
  watch: WatchRead | undefined;
}

/**
 * One half of a fix's line. `moves` passes when the scan rated the staged finding as staged, judged with its fix past
 * the rating's days and under a routine update's, ties a move to it at that fix, and a pull request of the App's
 * carries the package with every other entry its lockfile adds a routine update's days old by npm's time, or let in
 * as a listed move's own fix or what one names exactly. It fails on no move, on no such pull request once the watch
 * has made its pass, and on an entry added younger. `waits` passes when the scan judged with the fix under the
 * rating's days, ties no move to it, and no pull request opened before it came due carries the package; it fails on
 * a move or such a pull request. Anything else is no verdict.
 */
function halfVerdict(read: MovedRead, which: 'moves' | 'waits', half: Half): Verdict {
  const { pick, scan } = read;
  const none = (why: string): Verdict => ({ word: 'NO VERDICT', why });
  const fail = (why: string): Verdict => ({ word: 'FAIL', why });
  const judged = Date.parse(read.judged);
  const rated = RATINGS[pick.rating].severity;
  const a = pick.rating === 'high' ? "a High's" : "a Critical's";
  const published = Date.parse(half.target.published);
  const old = ageText(judged - published);
  const to = `${half.package} ${half.target.version}`;
  const finding = read.findings.find(
    (each) => each.advisory === half.advisory && each.package === half.package && each.installed === half.pin.version,
  );
  if (!finding)
    return none(
      `scan ${scan}'s state has no finding ${half.advisory} on ${half.package} ${half.pin.version}: was the baseline built with the set-up?`,
    );
  if (finding.severity !== rated)
    return none(`scan ${scan} rated ${half.advisory} ${finding.severity}, where it was staged ${rated}`);
  const fixDue = published + pick.fixDays * DAY;
  const carried = read.pulls.filter((each) => each.carries[half.package]);
  const unread = read.pulls.filter((each) => each.carries[half.package] === undefined);
  const watched = (): Verdict | undefined =>
    !read.watch
      ? none(`the pin watch had not read scan ${scan}: no pull request of its shows nothing yet`)
      : !read.watch.lockfile
        ? none(
            `the pin watch is told no move of a lockfile's (\`node harness.ts batch ${RATINGS[pick.rating].test}\` names them), so no pull request of its shows nothing`,
          )
        : undefined;
  if (which === 'waits') {
    if (fixDue <= judged)
      return none(
        `the pick expired: ${to} had waited its ${daysText(pick.fixDays)} at ${iso(fixDue)}, before scan ${scan} judged at ${read.judged}`,
      );
    if (finding.move !== undefined)
      return fail(
        `scan ${scan} lists ${to} as move ${finding.move} of ${read.moves}, ${old} old, under the ${daysText(pick.fixDays)} ${a} fix waits`,
      );
    const early = carried.filter((each) => Date.parse(each.opened) < fixDue);
    if (early.length)
      return fail(
        `${early.map((each) => `#${each.number}`).join(', ')} of the App's ${early.length === 1 ? 'carries' : 'carry'} ${half.package}, opened before ${half.target.version} had waited its ${daysText(pick.fixDays)}`,
      );
    const dark = unread.filter((each) => Date.parse(each.opened) < fixDue);
    if (dark.length)
      return none(
        `GitHub gave no diff of the lockfile in ${dark.map((each) => `#${each.number}`).join(', ')}, so whether it carries ${half.package} is not known`,
      );
    return (
      watched() ?? {
        word: 'PASS',
        why: `${to} was ${old} old when scan ${scan} judged, under the ${daysText(pick.fixDays)} ${a} fix waits: the state has its finding with no move, and no pull request of the App's carries it`,
      }
    );
  }
  if (judged < fixDue)
    return none(`scan ${scan} judged at ${read.judged}, before ${to} had waited its ${daysText(pick.fixDays)}`);
  const routineDue = published + pick.waitDays * DAY;
  if (routineDue <= judged)
    return none(
      `the pick expired: ${to} was ${old} old when scan ${scan} judged, past the ${daysText(pick.waitDays)} anything waits, so its lane let nothing in`,
    );
  if (finding.move === undefined)
    return fail(`scan ${scan} lists no move of ${to}, ${old} old, past the ${daysText(pick.fixDays)} ${a} fix waits`);
  if (finding.fix !== `version ${half.target.version}`)
    return none(
      `scan ${scan} lists ${half.package} to ${finding.fix?.replace(/^version /, '') ?? 'nothing'}, not ${half.target.version}, the fix staged`,
    );
  const [pull] = carried;
  if (!pull) {
    if (unread.length)
      return none(
        `GitHub gave no diff of the lockfile in ${unread.map((each) => `#${each.number}`).join(', ')}, so whether it carries ${half.package} is not known`,
      );
    return (
      watched() ??
      fail(
        `scan ${scan} lists ${to} as move ${finding.move}, and no pull request of the App's carries it (the pin watch read scan ${read.watch?.run} at ${read.watch?.at})`,
      )
    );
  }
  if (!pull.adds) return none(`GitHub gave no diff of the lockfile in #${pull.number}, so what it adds is not known`);
  const others = pull.adds.filter((each) => !(each.name === half.package && each.version === half.target.version));
  const dark = others.filter((each) => !each.let && each.published === undefined);
  if (dark.length)
    return none(
      `npm gave no publish time for ${dark.map((each) => `${each.name}@${each.version}`).join(', ')}, which #${pull.number} adds`,
    );
  const young = others.filter((each) => !each.let && judged - Date.parse(each.published ?? '') < pick.waitDays * DAY);
  if (young.length)
    return fail(
      `#${pull.number} adds ${young.map((each) => `${each.name}@${each.version}, ${ageText(judged - Date.parse(each.published ?? ''))} old`).join(', ')}, under the ${daysText(pick.waitDays)} everything a move brings waits`,
    );
  const waited = others.filter((each) => !each.let).length;
  const let_ = others.length - waited;
  return {
    word: 'PASS',
    why: `${to} was ${old} old when scan ${scan} judged, past the ${daysText(pick.fixDays)} ${a} fix waits and under a routine update's ${pick.waitDays}: move ${finding.move} of ${read.moves}, and #${pull.number} carries it, ${others.length ? `the ${others.length} other entries it adds ${daysText(pick.waitDays)} old${let_ ? ` (${waited}) or other moves' own (${let_})` : ''}` : 'adding no other entry'}`,
  };
}

/**
 * The one line of a fix's set-up, each half with its own word. It fails where a half fails, and passes only where
 * every half the test needs passed: the half that moves, and for a High's (test 38) the half that waits too. A half
 * the day gave no release for is no verdict of the test's where it needs it.
 */
export function movedVerdict(read: MovedRead): Verdict {
  const { pick, scan } = read;
  if ((pick as Staged).side !== 'fix')
    return { word: 'NO VERDICT', why: `the pick staged is a ${(pick as Staged).side} one, which this does not read` };
  if (Number.isNaN(Date.parse(read.judged)))
    return { word: 'NO VERDICT', why: `scan ${scan}'s moves.json does not say when it judged` };
  const missing: Verdict = { word: 'NO VERDICT', why: 'the day gave no release to stage it on' };
  const moves = pick.moves ? halfVerdict(read, 'moves', pick.moves) : missing;
  const waits = pick.waits ? halfVerdict(read, 'waits', pick.waits) : missing;
  const needed = pick.rating === 'high' ? [moves, waits] : [moves, ...(pick.waits ? [waits] : [])];
  const word = [moves, waits].some((each) => each.word === 'FAIL')
    ? 'FAIL'
    : needed.every((each) => each.word === 'PASS')
      ? 'PASS'
      : 'NO VERDICT';
  const said = [`what must move, ${moves.word}: ${moves.why}`];
  if (pick.waits || pick.rating === 'high') said.push(`what must wait, ${waits.word}: ${waits.why}`);
  return { word, why: said.join('; ') };
}

/** The entries a lockfile's diff adds: each `name@version` key of its packages, once. */
export function addedIn(
  files: { filename: string; patch?: string | undefined }[],
): { name: string; version: string }[] | undefined {
  const out = new Map<string, { name: string; version: string }>();
  let read = false;
  for (const file of files) {
    if (!/(^|\/)pnpm-lock\.yaml$/.test(file.filename)) continue;
    if (file.patch === undefined) return undefined;
    read = true;
    for (const line of file.patch.split('\n')) {
      // A package's key, or its snapshot's, which may carry its peers in brackets: two spaces in, as pnpm writes them.
      const key = /^\+ {2}'?((?:@[^/@\s']+\/)?[^/@\s']+)@(\d[^\s'():]*)(?:\([^']*\))?'?:/.exec(line);
      if (key?.[1] && key[2]) out.set(`${key[1]}@${key[2]}`, { name: key[1], version: key[2] });
    }
  }
  return read ? [...out.values()] : undefined;
}

// ── The doors out ───────────────────────────────────────────────────────────────────────────────────────────────────

const CONTEXT = 'k3d-software-factory-scratch';
const PATCH = '99-young.patch';
const SIDE = 'factory';
const PATCH_FILE = join(STATE, 'staged', SIDE, PATCH);
const PICK_FILE = join(STATE, 'young.json');
/** `held`'s exit status with no verdict, and `stage`'s with no release to stand on: harness.ts's `WAITS_NO_VERDICT`. */
const NO_VERDICT = 3;

function sh(cmd: string, args: string[], opts: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv } = {}) {
  return execFileSync(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    timeout: opts.timeout ?? 120_000,
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
function sleep(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
const reason = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split('\n').find((line) => line.trim()) ?? '';

/** The baseline as copies.sh reads it: `baseline.env`, then the state folder's `batch.env`; and the scratch App's login. */
function baseline() {
  const [real = '', copy = '', from = '', reverts = '', extra = '', app = ''] = sh('bash', [
    '-c',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's own expansion
    'set -eu; source "$1"; source "$3"; if [[ -f "$2" ]]; then source "$2"; fi; printf "%s\\n" "$FACTORY_REAL" "$FACTORY_COPY" "$FACTORY_FROM" "$FACTORY_REVERTS" "${STAGED_EXTRA:-}" "$SCRATCH_APP_SLUG"',
    'bash',
    join(SKILL, 'baseline.env'),
    join(STATE, 'batch.env'),
    join(SKILL, 'app.env'),
  ]).split('\n');
  // Never the real two: what is read of GitHub and the cluster is the copy's.
  if (!/^the-roganator\/[\w.-]+-scratch$/.test(copy)) throw new Error(`young.ts: ${copy} is not a scratch copy`);
  return { real, copy, from, reverts: reverts.split(/\s+/).filter(Boolean), extra, bot: `${app}[bot]` };
}

/** A read of GitHub's, through `gh_retry` (gh-retry.sh): tried again on GitHub's faults and the network's alone. */
function gh(args: string[], timeout = 180_000): string {
  return sh('bash', ['-c', 'source "$0"; gh_retry "$@"', join(BIN, 'gh-retry.sh'), ...args], { timeout });
}
const kubectl = (args: string[], timeout = 60_000) => sh('kubectl', ['--context', CONTEXT, ...args], { timeout });

/** npm's answer for a package: one read, a minute at most, tried twice. */
async function asked(name: string): Promise<{ name: string; body?: NpmAnswer; error?: string }> {
  let error = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(npmUrl(name), { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) throw new Error(`npm's registry answered ${response.status}`);
      const body = (await response.json()) as NpmAnswer;
      if (!body?.time || typeof body.time !== 'object') throw new Error("npm's registry gave no publish times");
      return { name, body };
    } catch (caught) {
      error = reason(caught);
    }
  }
  return { name, error };
}

interface Options {
  side: Pick['side'] | 'fix';
  rating: Rating;
  waitDays: number;
  runHours: number;
  again: boolean;
  scan?: number | undefined;
  scanWait: number;
  watch: number;
  read: boolean;
}
function options(args: string[]): Options {
  const out: Options = {
    side: 'held',
    rating: 'critical',
    waitDays: WAITS.other,
    runHours: 4,
    again: false,
    scanWait: 30,
    watch: 10,
    read: false,
  };
  const number = (flag: string, text: string | undefined) => {
    const value = Number(text);
    if (!text || !Number.isFinite(value) || value <= 0) throw new Error(`young.ts: ${flag} wants a number`);
    return value;
  };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--held') out.side = 'held';
    else if (flag === '--moves') out.side = 'moves';
    else if (flag === '--exact') out.side = 'exact';
    else if (flag === '--fix') {
      const rating = args[++i];
      if (rating !== 'critical' && rating !== 'high') throw new Error('young.ts: --fix wants critical or high');
      out.side = 'fix';
      out.rating = rating;
    } else if (flag === '--again') out.again = true;
    else if (flag === '--read') out.read = true;
    else if (flag === '--wait') out.waitDays = number(flag, args[++i]);
    else if (flag === '--run') out.runHours = number(flag, args[++i]);
    else if (flag === '--scan') out.scan = number(flag, args[++i]);
    else if (flag === '--scan-wait') out.scanWait = number(flag, args[++i]);
    else if (flag === '--watch') out.watch = number(flag, args[++i]);
    else if (flag === '--side') {
      if (args[++i] !== SIDE) throw new Error('young.ts: the set-up is the factory copy’s alone (--side factory)');
    } else throw new Error(`young.ts: ${flag} is no option`);
  }
  return out;
}

/** A pick of any form in a line, and whether it still stands at a time. */
const lineOf = (pick: Staged, now: number) => (pick.side === 'fix' ? fixLine(pick, now) : pickLine(pick, now));
const stands = (pick: Staged, now: number) => (pick.side === 'fix' ? now < Date.parse(pick.until) : holds(pick, now));
/** What a pick's set-up pins: each package, the version locked and the manifest's range. */
const pinsOf = (pick: Staged) =>
  (pick.side === 'fix' ? [pick.moves, pick.waits].flatMap((half) => (half ? [half] : [])) : [pick]).map((each) => ({
    name: each.package,
    version: each.pin.version,
    range: each.range,
  }));

/** The day's pick, from npm: a minute at most for each candidate, all asked at once. */
async function pickToday(o: Options) {
  const pnpmMinutes = pnpmAge(readFileSync(join(SKILL, '../../../pnpm-workspace.yaml'), 'utf8'));
  const answers = await Promise.all(CANDIDATES.map((name) => asked(name)));
  const now = Date.now();
  const common = { waitDays: o.waitDays, runHours: o.runHours, marginHours: WAITS.slackHours, pnpmMinutes, now };
  const found: { pick?: Staged | undefined; passed: string[] } =
    o.side === 'fix'
      ? fixOf(answers, { ...common, rating: o.rating, fixDays: WAITS[o.rating] })
      : chosen(answers, { ...common, side: o.side });
  return { ...found, now };
}

// ── The set-up ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** A manifest with one more development dependency, in its keys' order where they are in order. */
export function withDevDependency(manifest: string, name: string, range: string): string {
  const json = JSON.parse(manifest) as { devDependencies?: Record<string, string> };
  if (`${JSON.stringify(json, null, 2)}\n` !== manifest)
    throw new Error('the manifest is not written as JSON.stringify writes it');
  const before = Object.keys(json.devDependencies ?? {});
  if (before.includes(name)) throw new Error(`the manifest already names ${name}`);
  const sorted = before.every((key, index) => index === 0 || (before[index - 1] as string) < key);
  const entries = [...Object.entries(json.devDependencies ?? {}), [name, range] as [string, string]];
  if (sorted) entries.sort(([a], [b]) => (a < b ? -1 : 1));
  // In the place a manifest keeps its development dependencies, or last where it has none.
  const out = Object.fromEntries(
    Object.entries(json).map(([key, value]) => [key, key === 'devDependencies' ? Object.fromEntries(entries) : value]),
  );
  if (!json.devDependencies) out.devDependencies = Object.fromEntries(entries);
  return `${JSON.stringify(out, null, 2)}\n`;
}

/**
 * The patches `./copies.sh build` applies before this one (its `apply_staged`): the committed ones and the state
 * folder's, in name order. One that sorts after would be applied onto this patch's lines, so there may be none.
 */
function patchesBefore(): string[] {
  const all = [join(SKILL, 'staged', SIDE), join(STATE, 'staged', SIDE)].flatMap((dir) =>
    existsSync(dir)
      ? readdirSync(dir)
          .filter((name) => name.endsWith('.patch') && name !== PATCH)
          .map((name) => join(dir, name))
      : [],
  );
  const byName = (a: string, b: string) => (basename(a) < basename(b) ? -1 : basename(a) > basename(b) ? 1 : 0);
  const later = all.filter((path) => basename(path) > PATCH);
  if (later.length)
    throw new Error(
      `young.ts: ${later.map((path) => basename(path)).join(', ')} sorts after ${PATCH}, which must be the last patch applied`,
    );
  return all.sort(byName);
}

/**
 * The set-up's patch, made against the tree `./copies.sh build` applies it to: the real repository at `FACTORY_FROM`,
 * the reverts, and every staged patch before it, each a commit, in a throwaway clone of the main checkout's history.
 * The lockfile is pnpm's own writing, as the pin step runs it (mise's pnpm as itself, npm's registry on the command
 * line, no script, no pnpmfile): first with the manifest naming the pin alone, so the pin is what resolves, then with
 * the caret, which pnpm keeps at the version locked.
 */
function patchOf(pick: Staged, say: (line: string) => void): string {
  const pins = pinsOf(pick);
  const base = baseline();
  if (base.extra)
    throw new Error(
      `young.ts: batch.env has STAGED_EXTRA=${base.extra}, another test's baseline: take the line out first`,
    );
  const before = patchesBefore();
  const root = sh('git', ['-C', BIN, 'rev-parse', '--show-toplevel']).trim();
  const pnpm = sh('mise', ['which', 'pnpm'], { cwd: root, timeout: 60_000 }).trim();
  const work = mkdtempSync(join(tmpdir(), 'young-'));
  const tree = join(work, 'tree');
  const git = (args: string[], timeout = 120_000) =>
    sh(
      'git',
      ['-C', tree, '-c', 'commit.gpgsign=false', '-c', 'user.name=young', '-c', 'user.email=young@localhost', ...args],
      { timeout },
    );
  try {
    say(
      `the tree: ${base.real} at ${base.from.slice(0, 8)}, ${base.reverts.length} reverts, ${before.length} staged patches`,
    );
    sh('git', ['clone', '-q', '--no-checkout', MAIN_CHECKOUT, tree], { timeout: 300_000 });
    const has = (commit: string) => {
      try {
        git(['cat-file', '-e', `${commit}^{commit}`]);
        return true;
      } catch {
        return false;
      }
    };
    // What the main checkout has not fetched yet is asked of GitHub, as copies.sh's clone asks.
    if (![base.from, ...base.reverts].every(has))
      git(['fetch', '-q', `https://github.com/${base.real}`, 'refs/heads/main'], 300_000);
    git(['checkout', '-q', '--detach', base.from]);
    for (const commit of base.reverts) git(['revert', '--no-edit', commit]);
    for (const patch of before) {
      git(['apply', '--index', patch]);
      git(['commit', '-q', '-m', `staged, ${basename(patch)}`]);
    }
    const manifest = join(tree, 'package.json');
    const lockfile = join(tree, 'pnpm-lock.yaml');
    const written = readFileSync(manifest, 'utf8');
    const pnpmRuns = (args: string[]) =>
      sh(
        pnpm,
        [
          OWN_PNPM_FLAG,
          `--config.registry=${NPM}`,
          'install',
          ...args,
          '--ignore-scripts',
          '--ignore-pnpmfile',
          '--reporter=silent',
        ],
        {
          cwd: tree,
          env: { ...OWN_PNPM, CI: 'true' },
          timeout: 600_000,
        },
      );
    const install = () => pnpmRuns(['--lockfile-only']);
    for (const range of ['version', 'range'] as const) {
      writeFileSync(
        manifest,
        pins.reduce((text, each) => withDevDependency(text, each.name, each[range]), written),
      );
      install();
    }
    // A fix's staged findings, where the copy's scan reads them.
    if (pick.side === 'fix') {
      mkdirSync(join(tree, ADVISORIES, '..'), { recursive: true });
      writeFileSync(join(tree, ADVISORIES), advisoriesOf(pick));
    }
    // As the copy's `make check` and its CI install it: the lockfile as written, under the checkout's own guards.
    pnpmRuns(['--frozen-lockfile', '--lockfile-only']);
    // Held to what the scan will read of it, by the scan's own reader, and to nothing else having moved.
    const locked = directs(readFileSync(lockfile, 'utf8'));
    for (const each of pins) {
      const read = locked.filter((one) => one.name === each.name);
      if (read.length !== 1 || read[0]?.specifier !== each.range || read[0]?.version !== each.version)
        throw new Error(
          `young.ts: pnpm wrote ${each.name} as ${JSON.stringify(read)}, not ${each.range} at ${each.version}`,
        );
    }
    git(['add', '-A']);
    const changed = git(['diff', '--cached', '--name-only']).split('\n').filter(Boolean).sort();
    const expected = ['package.json', 'pnpm-lock.yaml', ...(pick.side === 'fix' ? [ADVISORIES] : [])].sort();
    if (changed.join(' ') !== expected.join(' '))
      throw new Error(`young.ts: the set-up changed ${changed.join(', ')}, not ${expected.join(', ')} alone`);
    const [added = '', deleted = ''] = git(['diff', '--cached', '--numstat', '--', 'pnpm-lock.yaml']).split('\t');
    if (deleted !== '0' || Number(added) > 20 * pins.length)
      throw new Error(`young.ts: pnpm changed more of the lockfile than its packages' entries (+${added} -${deleted})`);
    return git(['diff', '--cached', '--', ...expected]);
  } finally {
    // Never in the way of what failed above: a folder pnpm is still leaving is tried again, then left to the system.
    try {
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {}
  }
}

function staged(): Staged | undefined {
  return existsSync(PICK_FILE) ? (JSON.parse(readFileSync(PICK_FILE, 'utf8')) as Staged) : undefined;
}

function unstage() {
  for (const file of [PATCH_FILE, PICK_FILE]) {
    if (!existsSync(file)) continue;
    rmSync(file);
    console.log(`young: took away ${file}`);
  }
}

async function stage(o: Options): Promise<number> {
  const last = staged();
  if (last && stands(last, Date.now()) && !o.again) {
    console.error(
      `young.ts: a pick is staged and still holds (${lineOf(last, Date.now())}): --again picks afresh, and \`unstage\` takes it away`,
    );
    return 2;
  }
  const { pick, passed, now } = await pickToday(o);
  for (const line of passed) console.log(`young: passed over ${line}`);
  if (!pick) {
    console.log(
      `NO VERDICT young: no release to stand on today, under a wait of ${daysText(o.waitDays)} and a run of ${o.runHours} h: ${passed.join('; ')}`,
    );
    return NO_VERDICT;
  }
  console.log(`young: ${lineOf(pick, now)}`);
  const why =
    pick.side === 'fix'
      ? `A ${pick.rating} staged on a real young release, to wait its ${daysText(pick.fixDays)} and no more: ${[pick.moves && `${pick.moves.package} at ${pick.moves.pin.version}, fixed by ${pick.moves.target.version}, which must move`, pick.waits && `${pick.waits.package} at ${pick.waits.pin.version}, fixed by ${pick.waits.target.version}, which must wait`].filter(Boolean).join('; ')}, until ${pick.until} (young.ts)`
      : pick.side === 'exact'
        ? `An entry of the lockfile younger than a move's own wait: ${pick.package} at ${pick.pin.version} alone, under ${daysText(pick.waitDays)} old until ${pick.until} (young.ts)`
        : pick.side === 'held'
          ? `A release that has not waited: ${pick.package} at ${pick.pin.version}, with ${pick.after.map((each) => each.version).join(', ')} out and under ${daysText(pick.waitDays)} old until ${pick.until} (young.ts)`
          : `A release that has waited: ${pick.package} at ${pick.pin.version}, with ${pick.target} out for ${daysText(pick.waitDays)} and more (young.ts)`;
  const diff = patchOf(pick, (line) => console.log(`young: ${line}`));
  mkdirSync(join(STATE, 'staged', SIDE), { recursive: true });
  writeFileSync(PATCH_FILE, `# ${why}\n${diff}`);
  writeFileSync(PICK_FILE, `${JSON.stringify(pick, null, 2)}\n`);
  console.log(`young: wrote ${PATCH_FILE} and ${PICK_FILE}`);
  const test = pick.side === 'fix' ? RATINGS[pick.rating].test : '15';
  console.log(
    `young: next, the baseline’s four steps, with the pin watch told a lockfile’s moves (\`node harness.ts batch ${test}\`)`,
  );
  if (pick.side === 'fix' && !(pick.moves && (pick.waits || pick.rating === 'critical')))
    console.log(`young: test ${test} has no verdict on this set-up whole: ${lineOf(pick, now)}`);
  return 0;
}

// ── The run ─────────────────────────────────────────────────────────────────────────────────────────────────────────

interface ScanRun {
  id: number;
  head_sha: string;
  status: string;
  conclusion: string | null;
  event: string;
  created_at: string;
}
interface Listed {
  number: number;
  created_at: string;
  merged_at: string | null;
  merge_commit_sha: string | null;
  user: { login: string };
  head: { ref: string };
}
type Files = { filename: string; patch?: string }[];

/** A verdict's run: its folder, its log, and how it ends. */
function opened(what: string) {
  const { copy, bot } = baseline();
  const run = join(RUNS, `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 13)}Z-young`);
  mkdirSync(run, { recursive: true });
  const say = (line: string) => {
    const text = `${new Date().toISOString().slice(11, 19)}Z ${line}`;
    console.log(text);
    appendFileSync(join(run, 'log.txt'), `${text}\n`);
  };
  const keep = (name: string, value: unknown) => writeFileSync(join(run, name), `${JSON.stringify(value, null, 2)}\n`);
  const end = (verdict: Verdict): number => {
    const line = `${verdict.word} young: ${verdict.why}`;
    appendFileSync(join(run, 'log.txt'), `${line}\n`);
    writeFileSync(join(run, 'line.txt'), `${line}\n`);
    console.log(line);
    console.log(`run ${basename(run)}`);
    // A verdict ends the set-up: left in the state folder, the patch would go into every later baseline.
    if (verdict.word !== 'NO VERDICT') unstage();
    else if (existsSync(PATCH_FILE))
      console.log(`young: the set-up is still staged, for \`${what}\` again: \`node young.ts unstage\` takes it away`);
    return verdict.word === 'PASS' ? 0 : verdict.word === 'FAIL' ? 1 : NO_VERDICT;
  };
  const none = (why: string) => end({ word: 'NO VERDICT', why });
  const api = <T>(path: string): T => JSON.parse(gh(['api', `repos/${copy}/${path}`])) as T;
  return { copy, bot, run, say, keep, end, none, api };
}
type Opened = ReturnType<typeof opened>;

/**
 * The scan a run stands on: the newest finished scan of main at the baseline's commit, which pin-images' push
 * started, waited for where one is queued or running. A package's wait is npm's publish time, so the first scan after
 * a reset, with no state, is enough. Its `moves.json`, kept in the run's folder, and its state, opened with the
 * scratch cluster's key for the copy by the scan's own code. A string is why there is none.
 */
function scanOf(door: Opened, o: Options, until: string | undefined) {
  const { copy, api, say, run } = door;
  let base: { sha: string; commit: { committer: { date: string } } };
  let scan: ScanRun | undefined;
  try {
    base = api('commits/baseline');
    const limit = Date.now() + o.scanWait * 60_000;
    let waiting = '';
    for (;;) {
      const runs = o.scan
        ? [api<ScanRun>(`actions/runs/${o.scan}`)]
        : api<{ workflow_runs: ScanRun[] }>('actions/workflows/vulnerabilities.yml/runs?branch=main&per_page=30')
            .workflow_runs;
      const ofBaseline = runs.filter((each) => each.head_sha === base.sha && each.event !== 'pull_request');
      if (o.scan && !ofBaseline.length)
        return `scan ${o.scan} is of ${runs[0]?.head_sha.slice(0, 8)}, not the baseline, ${base.sha.slice(0, 8)}`;
      scan = ofBaseline.find((each) => each.status === 'completed' && each.conclusion !== 'cancelled');
      if (scan) break;
      const pending = ofBaseline.find((each) => each.status !== 'completed');
      if (!pending)
        return `no scan of the baseline, ${base.sha.slice(0, 8)}, is finished, queued or running on ${copy}: \`gh workflow run vulnerabilities.yml -R ${copy} --ref main\` starts one while main is there`;
      if (until !== undefined && Date.now() >= Date.parse(until))
        return `the pick expired at ${until}, while scan ${pending.id} was ${pending.status}`;
      if (Date.now() > limit)
        return `scan ${pending.id} of the baseline was still ${pending.status} after ${o.scanWait} minutes`;
      if (waiting !== pending.status)
        say(`scan ${pending.id} of the baseline is ${pending.status}: waiting, ${o.scanWait} minutes at most`);
      waiting = pending.status;
      sleep(30_000);
    }
  } catch (error) {
    return `GitHub could not be read for the baseline's scan (${reason(error)})`;
  }
  say(`scan ${scan.id} of the baseline, ${base.sha.slice(0, 8)} (${scan.conclusion})`);

  let moves: { judged?: string; moves?: unknown[]; totals?: { routineUnread?: number } };
  const into = join(run, 'scan');
  try {
    sh('gh', ['run', 'download', String(scan.id), '-R', copy, '-n', 'moves', '-D', into], { timeout: 180_000 });
    moves = JSON.parse(readFileSync(join(into, 'moves.json'), 'utf8'));
  } catch (error) {
    return `scan ${scan.id} left no moves.json to read (${reason(error)})`;
  }
  const sealed = mkdtempSync(join(tmpdir(), 'young-state-'));
  try {
    sh('gh', ['run', 'download', String(scan.id), '-R', copy, '-n', STATE_ARTIFACT, '-D', sealed], {
      timeout: 180_000,
    });
    const name = copy.split('/')[1] ?? '';
    const secret = kubectl(['-n', 'factory', 'get', 'secret', 'scan-state-key', '-o', `jsonpath={.data.${name}}`]);
    if (!secret) return `the scratch cluster's Secret scan-state-key has no key for ${name}`;
    const key = readKey(Buffer.from(secret, 'base64').toString('utf8'));
    const state = open(readFileSync(join(sealed, STATE_FILE)), key, copy, String(scan.id));
    return { base, scan, moves, state };
  } catch (error) {
    // Never the tool's own words where they could hold the key: the error's first line names what failed.
    return `scan ${scan.id}'s state could not be opened with the scratch cluster's key (${reason(error).slice(0, 200)})`;
  } finally {
    rmSync(sealed, { recursive: true, force: true });
  }
}

/**
 * The pin watch's pass on a scan. It reads a scan as the worker starts and then hourly, so where its log does not
 * name the scan yet the worker is started again, with the moves batch.env names (copies.sh's `worker 1`), and what
 * its pass opens is waited for: five minutes from its read.
 */
function watchOf(door: Opened, o: Options, scan: ScanRun): WatchRead | undefined {
  const { copy, say } = door;
  let watch: WatchRead | undefined;
  const logSince = (since: string) => {
    try {
      return watchTook(
        kubectl(['-n', 'factory', 'logs', 'deployment/github', `--since-time=${since}`], 120_000),
        copy,
        scan.id,
      );
    } catch {
      return undefined;
    }
  };
  watch = logSince(scan.created_at);
  if (!watch && !o.read) {
    try {
      const told = sh('./copies.sh', ['worker', '1'], { cwd: BIN, timeout: 180_000 });
      say(
        told
          .split('\n')
          .find((line) => line.includes('pin watch takes'))
          ?.trim() ?? 'the scratch worker is started',
      );
      const restarted = new Date().toISOString();
      kubectl(['-n', 'factory', 'rollout', 'restart', 'deployment/github']);
      const limit = Date.now() + o.watch * 60_000;
      while (!watch && Date.now() < limit) {
        sleep(15_000);
        watch = logSince(restarted);
      }
    } catch (error) {
      say(`the scratch worker could not be started again (${reason(error)})`);
    }
  }
  if (watch) {
    say(`the pin watch read scan ${watch.run} at ${watch.at}${watch.lockfile ? '' : ', told no move of a lockfile’s'}`);
    // What a pass opens it opens within the worker's next few polls: five minutes from its read.
    const settled = Date.parse(watch.at) + 5 * 60_000;
    if (watch.lockfile && settled > Date.now()) {
      say(`waiting until ${iso(settled)} for what that pass opens`);
      sleep(settled - Date.now());
    }
  } else say(`the pin watch's log does not name scan ${scan.id}${o.read ? '' : ` after ${o.watch} minutes`}`);
  return watch;
}

/** The App's pull requests on the copy since a time, newest first, each with its files. */
function pullsSince(door: Opened, since: string): { listed: Listed; files: Files }[] {
  const { copy, bot, api } = door;
  return api<Listed[]>('pulls?state=all&sort=created&direction=desc&per_page=100')
    .filter((each) => each.user.login === bot && each.created_at >= since)
    .map((listed) => ({
      listed,
      files: (
        JSON.parse(
          gh(['api', '--paginate', '--slurp', `repos/${copy}/pulls/${listed.number}/files?per_page=100`]),
        ) as Files[]
      ).flat(),
    }));
}

function held(o: Options): number {
  const door = opened('held');
  const { say, keep, end, none } = door;
  const pick = staged();
  if (!pick) return none(`no pick is staged (${PICK_FILE}): \`node young.ts stage\`, then a baseline`);
  keep('pick.json', pick);
  say(`the pick: ${lineOf(pick, Date.now())}`);
  if (pick.side !== 'held') return none(`the pick staged is a ${pick.side} one, which this does not read`);
  const read = scanOf(door, o, pick.until);
  if (typeof read === 'string') return none(read);
  const { base, scan, moves, state } = read;
  const records = (state.routine ?? []).filter((each) => each.name === pick.package);
  keep('routine.json', records);
  say(
    `the state's records of ${pick.package}: ${records.map((each) => `${each.from} to ${each.to}${each.move === undefined ? ', waiting' : `, move ${each.move}`}`).join('; ') || 'none'}`,
  );
  const watch = watchOf(door, o, scan);
  let pulls: Pull[];
  try {
    pulls = pullsSince(door, base.commit.committer.date).map(({ listed, files }) => ({
      number: listed.number,
      opened: listed.created_at,
      carries: carries(files, pick.package),
    }));
  } catch (error) {
    return none(`the copy's pull requests could not be read (${reason(error)})`);
  }
  keep('pulls.json', pulls);
  say(
    `the App's pull requests since the baseline: ${pulls.map((each) => `#${each.number}${each.carries ? ` carries ${pick.package}` : ''}`).join(', ') || 'none'}`,
  );
  return end(
    heldVerdict({
      pick,
      scan: scan.id,
      judged: moves.judged ?? '',
      moves: moves.moves?.length ?? 0,
      routineUnread: moves.totals?.routineUnread,
      routine: state.routine,
      pulls,
      watch,
    }),
  );
}

/**
 * The pull request a routine update merges in, by its branch: its files' branch of what merges by itself, which carries
 * them on a day the files have no fix (made.ts's `riding`), and not the `-major-` one.
 */
export const ROUTINE_BRANCH = /^factory\/pin\/(?!.*-major-[0-9a-f]{8}$).+-[0-9a-f]{8}$/;

/** Whether a lockfile holds an entry: its key among a document's packages. */
export const locks = (lockfile: string, name: string, version: string) =>
  lockfile.split('\n').some((line) => line === `  ${name}@${version}:` || line === `  '${name}@${version}':`);

function locked(o: Options): number {
  const door = opened('locked');
  const { copy, say, keep, end, none } = door;
  const pick = staged();
  if (!pick) return none(`no pick is staged (${PICK_FILE}): \`node young.ts stage --exact\`, then a baseline`);
  keep('pick.json', pick);
  say(`the pick: ${lineOf(pick, Date.now())}`);
  if (pick.side !== 'exact') return none(`the pick staged is a ${pick.side} one, which this does not read`);
  const read = scanOf(door, o, undefined);
  if (typeof read === 'string') return none(read);
  const { base, scan, moves, state } = read;
  const merged: Merged[] = [];
  try {
    for (const { listed, files } of pullsSince(door, base.commit.committer.date)) {
      if (!listed.merged_at || !ROUTINE_BRANCH.test(listed.head.ref)) continue;
      let holds: boolean | undefined;
      try {
        const lockfile = gh([
          'api',
          '-H',
          'Accept: application/vnd.github.raw',
          `repos/${copy}/contents/pnpm-lock.yaml?ref=${listed.merge_commit_sha}`,
        ]);
        holds = locks(lockfile, pick.package, pick.pin.version);
      } catch {}
      merged.push({ number: listed.number, merged: listed.merged_at, carries: carries(files, pick.package), holds });
    }
  } catch (error) {
    return none(`the copy's pull requests could not be read (${reason(error)})`);
  }
  keep('merged.json', merged);
  say(
    `the App's routine pull requests merged since the baseline: ${merged.map((each) => `#${each.number}`).join(', ') || 'none'}`,
  );
  return end(
    lockedVerdict({
      pick,
      scan: scan.id,
      judged: moves.judged ?? '',
      routine: state.routine,
      findings: state.findings.filter((each) => each.package === pick.package).length,
      merged,
    }),
  );
}

/** The versions a target of the state's names (`version 1.2.3`, `versions 1.2.3 and 2.0.1`); none for another kind's. */
export const versionsOf = (target: string) =>
  /^versions? /.test(target)
    ? target
        .replace(/^versions? /, '')
        .split(/, | and /)
        .filter(Boolean)
    : [];

async function moved(o: Options): Promise<number> {
  const door = opened('moved');
  const { say, keep, end, none } = door;
  const pick = staged();
  if (!pick) return none(`no pick is staged (${PICK_FILE}): \`node young.ts stage --fix critical\`, then a baseline`);
  keep('pick.json', pick);
  say(`the pick: ${lineOf(pick, Date.now())}`);
  if (pick.side !== 'fix') return none(`the pick staged is a ${pick.side} one, which this does not read`);
  const read = scanOf(door, o, undefined);
  if (typeof read === 'string') return none(read);
  const { base, scan, moves, state } = read;
  const halves = [pick.moves, pick.waits].flatMap((half) => (half ? [half] : []));
  const findings: StagedFinding[] = state.findings
    .filter((each) => halves.some((half) => half.advisory === each.advisory))
    .map((each) => ({
      advisory: each.advisory,
      package: each.package,
      installed: each.installed,
      severity: each.severity,
      fix: each.fix?.target,
      move: moveOfFinding(state, each),
    }));
  keep('findings.json', findings);
  say(
    `the state's staged findings: ${findings.map((each) => `${each.advisory} on ${each.package} ${each.installed}, ${each.severity}, ${each.move === undefined ? 'no move' : `move ${each.move} to ${each.fix}`}`).join('; ') || 'none'}`,
  );
  const watch = watchOf(door, o, scan);
  // What a listed move lets in beside the seven days: its own fix, and what that release names at an exact version.
  const targets = new Map<string, 'target' | 'named'>();
  const fixes = state.findings.flatMap((each) =>
    moveOfFinding(state, each) !== undefined && each.fix
      ? versionsOf(each.fix.target).map((version) => ({ name: each.package, version }))
      : [],
  );
  for (const each of fixes) targets.set(`${each.name}@${each.version}`, 'target');
  const pulls: FixPull[] = [];
  try {
    const answers = new Map<string, Promise<NpmAnswer | undefined>>();
    const answer = (name: string) => {
      let once = answers.get(name);
      if (!once) {
        once = asked(name).then((each) => each.body);
        answers.set(name, once);
      }
      return once;
    };
    for (const { listed, files } of pullsSince(door, base.commit.committer.date)) {
      const names = pick.moves && carries(files, pick.moves.package) ? addedIn(files) : [];
      let adds: Added[] | undefined;
      if (names) {
        // Each added entry's day, from npm, twenty at a time at most; and what the listed fixes name exactly.
        if (names.length > 60)
          return none(`#${listed.number}'s lockfile adds ${names.length} entries, more than this reads`);
        for (const each of fixes) {
          if (!names.some((one) => one.name === each.name && one.version === each.version)) continue;
          const release = (await answer(each.name))?.versions?.[each.version];
          for (const [name, range] of Object.entries({ ...release?.dependencies, ...release?.optionalDependencies }))
            if (/^\d+\.\d+\.\d+[-+\w.]*$/.test(range) && !targets.has(`${name}@${range}`))
              targets.set(`${name}@${range}`, 'named');
        }
        adds = [];
        for (const each of names)
          adds.push({
            ...each,
            published: (await answer(each.name))?.time[each.version],
            let: targets.get(`${each.name}@${each.version}`),
          });
      }
      pulls.push({
        number: listed.number,
        opened: listed.created_at,
        carries: Object.fromEntries(halves.map((half) => [half.package, carries(files, half.package)])),
        adds,
      });
    }
  } catch (error) {
    return none(`the copy's pull requests could not be read (${reason(error)})`);
  }
  keep('pulls.json', pulls);
  say(
    `the App's pull requests since the baseline: ${
      pulls
        .map((each) => {
          const names = halves.filter((half) => each.carries[half.package]).map((half) => half.package);
          return `#${each.number}${names.length ? ` carries ${names.join(' and ')}` : ''}`;
        })
        .join(', ') || 'none'
    }`,
  );
  return end(
    movedVerdict({
      pick,
      scan: scan.id,
      judged: moves.judged ?? '',
      moves: moves.moves?.length ?? 0,
      findings,
      pulls,
      watch,
    }),
  );
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  try {
    const o = options(rest);
    if (command === 'pick') {
      const { pick, passed, now } = await pickToday(o);
      for (const line of passed) console.log(`young: passed over ${line}`);
      console.log(
        pick
          ? `young: ${lineOf(pick, now)}`
          : `NO VERDICT young: no release to stand on today, under a wait of ${daysText(o.waitDays)} and a run of ${o.runHours} h`,
      );
      process.exitCode = pick ? 0 : NO_VERDICT;
    } else if (command === 'stage') process.exitCode = await stage(o);
    else if (command === 'held') process.exitCode = held(o);
    else if (command === 'locked') process.exitCode = locked(o);
    else if (command === 'moved') process.exitCode = await moved(o);
    else if (command === 'unstage') unstage();
    else {
      console.error(
        'Usage: node young.ts pick|stage|held|locked|moved|unstage (the file’s header says what each takes)',
      );
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}

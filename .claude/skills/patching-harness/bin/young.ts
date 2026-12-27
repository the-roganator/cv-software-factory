/**
 * The waits, on a young release: the day's pick, and the verdict on what the scan, the pin step and the gate do with a
 * release that has not waited its days, and with one that has waited its own and no more (TESTS.md's 35 to 38). The
 * simulation picks and judges by these (`../sim/young.ts`, `../sim/scenarios/young.ts`).
 *
 * Every other test starts from a real pin at an old version, so every release it meets waited long ago. These stand on
 * a release of a package that publishes every few days, young at the time of the pick. The set-up is that package as a
 * development dependency of the factory's root manifest, with the lockfile at the pin. Its forms:
 *
 * - `held` (35, `heldVerdict`): a caret range at the newest release that has waited, so every release after it is too
 *   young. The scan must list no move of it.
 * - `exact` (36, `lockedVerdict`): the package's newest release by its version alone, older than pnpm's own day and
 *   younger than the wait, so the lockfile holds an entry younger than the seven days the pin step and the gate give
 *   pnpm, and the scan has nothing to list of it. A routine update's run (test 15's) beside it is the test; the verdict
 *   says whether the entry was still young as the scan judged and as that run's pull request merged.
 * - `fix` (37 and 38, `movedVerdict`): an advisory staged on two packages, at a Critical or a High. One package's fix
 *   has waited the seven days every release waits, whatever it clears, so the scan must list it and the pull request
 *   merge untouched; the other's has not, and must be no move, and for a Critical an issue of the App's must say when
 *   the App moves to it. The advisory is one line of `scripts/staged/advisories.txt`, which the copy's scan adds to
 *   what Trivy read of the lockfile (`staged/factory/37-…`); everything after it is the scan's own. The catalogue's 37
 *   and 38 judge the merge and the deploy, and the verdict here the day's part: each release's age as the scan judged,
 *   the move tied to the staged finding, every entry the pull request's lockfile adds seven days old, and the issue.
 * - `moves`: a caret range at the release before the newest that has waited, which the scan must list a move to: the
 *   first half of a `fix`.
 */
import { packageVersions } from '../../../../apps/factory/src/vulnerabilities/deadlines.ts';
import type { SealedMove } from '../../../../apps/factory/src/vulnerabilities/read-moves.ts';
import type { State, StateFinding } from '../../../../apps/factory/src/vulnerabilities/state.ts';
import { compareVersions, majorOf } from '../../../../apps/factory/src/vulnerabilities/versions.ts';
import { READ_THE_SCAN } from './decide.ts';

/**
 * The margin either side of every edge a pick stands on, in hours: the slack the scan takes off a sighting's wait
 * (state.ts's `SIGHTED_WAIT_MS`), so a pick is clear of the clocks' difference.
 */
export const SLACK_HOURS = 2;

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
   * The manifest's range: a caret at the pin, or for `exact` the pin's version alone. The scan's target is the newest
   * release on the pin's line that has waited, whatever the range, so the range changes only what pnpm writes.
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
  /** The scan's wait, in days: policy's `waitDays`, for every release. */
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
  // The pick keeps to the pin's major, from 1, so its every release is on the line the scan's target is read on.
  const other = after.find((each) => majorOf(each.version) !== majorOf(pin.version) || majorOf(pin.version) === '0');
  if (other) return { none: `${other.version} is outside ^${pin.version}, another line than the pin's` };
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

/** One package of a fix's set-up: pinned as a pick is, with a staged finding whose fix is one release after it. */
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
 * A fix's set-up: an advisory staged on two packages at a rating. `moves`' fix has waited the days every release
 * waits, so the scan must list it; `waits`' has not, and stays under them for the run: no move, and for a Critical
 * an issue of the App's that says when it moves.
 */
export interface FixPick {
  side: 'fix';
  rating: Rating;
  waitDays: number;
  moves: Half;
  waits: Half;
  runHours: number;
  marginHours: number;
  picked: string;
  /** When the first edge is reached, less the margin: a later release than `moves`' fix has waited, or `waits`' fix. */
  until: string;
}
export type Staged = Pick | FixPick;

export const advisoryOf = (rating: Rating, half: 'moves' | 'waits') =>
  `SCRATCH-${RATINGS[rating].test}-${half.toUpperCase()}`;

/**
 * The day's fix over the candidates' answers: two packages, the pair that holds longest. `moves` is a `moves` pick
 * (pinned before the newest release that has waited, which is its fix and the move's one target); `waits` a `held`
 * pick (every release after the pin younger until the run is over), its fix the first after the pin to come due.
 */
export function fixOf(
  answers: { name: string; body?: NpmAnswer | undefined; error?: string | undefined }[],
  asked: Omit<Asked, 'side'> & { rating: Rating },
): { pick?: FixPick | undefined; passed: string[] } {
  const { rating, now } = asked;
  const passed: string[] = [];
  const movers: { half: Half; until: number }[] = [];
  const waiters: { half: Half; until: number }[] = [];
  const halfOf = (pick: Pick, target: Release, half: 'moves' | 'waits'): Half => ({
    package: pick.package,
    range: pick.range,
    pin: pick.pin,
    after: pick.after,
    target,
    advisory: advisoryOf(rating, half),
  });
  for (const { name, body, error } of answers) {
    if (!body) {
      passed.push(`${name}: npm’s registry was not read (${error ?? 'no answer'})`);
      continue;
    }
    const moving = pickOf(name, body, { ...asked, side: 'moves' });
    const waiting = pickOf(name, body, { ...asked, side: 'held' });
    if ('pick' in moving)
      movers.push({
        half: halfOf(moving.pick, moving.pick.after[0] as Release, 'moves'),
        until: moving.pick.until ? Date.parse(moving.pick.until) : Number.POSITIVE_INFINITY,
      });
    if ('pick' in waiting) {
      const first = waiting.pick.after.reduce((a, b) => (Date.parse(b.published) < Date.parse(a.published) ? b : a));
      waiters.push({ half: halfOf(waiting.pick, first, 'waits'), until: Date.parse(waiting.pick.until ?? '') });
    }
    if ('none' in moving && 'none' in waiting) passed.push(`${name}: ${waiting.none}; ${moving.none}`);
  }
  const best = movers
    .flatMap((m) =>
      waiters
        .filter((w) => w.half.package !== m.half.package)
        .map((w) => ({ moves: m.half, waits: w.half, until: Math.min(m.until, w.until) })),
    )
    .reduce<{ moves: Half; waits: Half; until: number } | undefined>(
      (a, b) => (a && a.until >= b.until ? a : b),
      undefined,
    );
  if (!best) return { passed: [...passed, 'no two packages give a fix that has waited and one that has not'] };
  return {
    pick: {
      side: 'fix',
      rating,
      waitDays: asked.waitDays,
      moves: best.moves,
      waits: best.waits,
      runHours: asked.runHours,
      marginHours: asked.marginHours,
      picked: iso(now),
      until: iso(best.until),
    },
    passed,
  };
}

/** A fix's set-up in a line: each half. */
export function fixLine(pick: FixPick, now: number): string {
  const days = daysText(pick.waitDays);
  const said = (half: Half) =>
    `${half.package} pinned at ${half.pin.version}, ${pick.rating === 'high' ? 'a High' : 'a Critical'} staged on it whose fix, ${half.target.version}, is ${ageText(now - Date.parse(half.target.published))} old`;
  const issue = pick.rating === 'critical' ? ', and an issue says when the App moves to it' : '';
  return `${said(pick.moves)}: past the ${days} every release waits, so the scan lists the move; ${said(pick.waits)}: under the ${days}, so no move${issue}; until ${pick.until}`;
}

/**
 * The staged findings as the copy's scan reads them (`staged/factory/37-…`, its `stagedIn`): a line for each, the
 * package, the version it is pinned at, the rating, the version that fixes it, and the advisory's id. The scan adds
 * each to Trivy's report of the lockfile, and only while the lockfile holds the package at that version.
 */
export const ADVISORIES = 'scripts/staged/advisories.txt';
export function advisoriesOf(pick: FixPick): string {
  const lines = [pick.moves, pick.waits].map(
    (half) =>
      `${half.package} ${half.pin.version} ${RATINGS[pick.rating].severity} ${half.target.version} ${half.advisory}`,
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

/** A move of the sealed day's that moves a package: its place, from 1, and its versions. */
export interface Moved {
  place: number;
  from: string;
  to: string;
}

/**
 * The sealed day's moves of a package, by what a lockfile's move withholds. The scan keeps no record of a package's
 * release that waits (kinds/wait.ts's records are an image's and a chart's): a move, or none, is all there is to read.
 */
export function packageMoves(day: { moves: readonly SealedMove[] }, name: string): Moved[] {
  return day.moves.flatMap((move, at) =>
    move.withheld?.package === name
      ? [{ place: at + 1, from: move.withheld.from, to: move.withheld.to.replace(/^version /, '') }]
      : [],
  );
}

/**
 * The pins the scan's routine listing could not read of npm's registry, from its log's warning: the one sign left that
 * a package's routine update was not looked up, as the state keeps no record of one that waits.
 */
export const npmUnread = (log: string): number =>
  [...log.matchAll(/npm's registry could not be read for (\d+) pins?\b/g)].reduce((n, m) => n + Number(m[1]), 0);

/** What the verdict on a `held` pick is read from. */
export interface HeldRead {
  pick: Pick;
  scan: number;
  /** `moves.json`'s `judged`: when the scan judged. */
  judged: string;
  /** How many moves `moves.json` lists. */
  moves: number;
  /** How many pins the scan's log says npm's registry could not be read for (`npmUnread`); undefined, its log unread. */
  npmUnread: number | undefined;
  /** The sealed day's moves of the package (`packageMoves`). */
  moved: Moved[];
  /** Whether the baseline's lockfile holds the pin's entry; undefined where it was not read. */
  locked: boolean | undefined;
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
 * The one line of a `held` pick. It passes only when the pick still held as the scan judged, the baseline's lockfile
 * holds the pin, the sealed day has no move of the package, and no pull request of the App's opened before the first
 * release came due carries it, the pin watch having read the scan with a lockfile's moves its to take. It fails on a
 * move of the package in the day, or such a pull request. Anything else is no verdict, with what was missing.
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
  if (read.locked !== true)
    return none(
      read.locked === undefined
        ? `the baseline's lockfile could not be read for ${pick.package}@${pick.pin.version}`
        : `the baseline's lockfile has no ${pick.package}@${pick.pin.version}: was the baseline built with the set-up?`,
    );
  const [moved] = read.moved;
  if (moved)
    return fail(
      `scan ${scan} lists ${pick.package} from ${moved.from} to ${moved.to} as move ${moved.place} of ${read.moves}, with ${first.version} ${ageText(judged - Date.parse(first.published))} old, under the ${daysText(pick.waitDays)} a routine update waits`,
    );
  if (read.npmUnread !== 0)
    return none(
      read.npmUnread === undefined
        ? `scan ${scan}'s log could not be read, so whether npm answered it for ${pick.package} is not known`
        : `scan ${scan} could not read npm's registry for ${read.npmUnread} pins, so no move is no wait`,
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
    return none(`the pin watch is told no move of a lockfile's, so no pull request of its shows nothing`);
  const more = pick.after.length - 1;
  return {
    word: 'PASS',
    why: `${pick.package} pinned at ${pick.pin.version}; ${first.version} was ${ageText(judged - Date.parse(first.published))} old when scan ${scan} judged, under the ${daysText(pick.waitDays)} a routine update waits${more ? ` (and ${more} newer)` : ''}: no move of it in the sealed day, and none of the ${early.length} pull requests the App opened carries it (the pin watch read scan ${read.watch.run} at ${read.watch.at})`,
  };
}

/** A routine pull request of the App's that merged, as the verdict on an `exact` pick reads it. */
export interface Merged {
  number: number;
  merged: string;
  /** Whether its diff names the package; undefined where GitHub gave no diff of a manifest or the lockfile. */
  carries: boolean | undefined;
  /** Whether the lockfile at its merge commit holds the pin's entry; undefined where it was not read. */
  holds: boolean | undefined;
}

/** What the verdict on an `exact` pick is read from. */
export interface LockedRead {
  pick: Pick;
  scan: number;
  judged: string;
  /** The sealed day's moves of the package (`packageMoves`). */
  moved: Moved[];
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
  const [moved] = read.moved;
  if (moved || read.findings)
    return none(
      moved
        ? `scan ${scan} lists a move of ${pick.package} to ${moved.to}, so its entry is not one left as it was`
        : `scan ${scan} has ${read.findings} findings on ${pick.package}, so its entry is not one left as it was`,
    );
  if (!read.merged.length) return none(`no routine pull request of the App's has merged since the baseline`);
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

/** A finding of the state's, as the verdict on a fix reads it. */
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

/** An entry a pull request's lockfile adds, with npm's publish time. */
export interface Added {
  name: string;
  version: string;
  published?: string | undefined;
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

/** An issue of the App's on the copy, as a Critical's verdict reads it. */
export interface Issue {
  number: number;
  body: string;
}

/** What the verdict on a fix is read from. */
export interface MovedRead {
  pick: FixPick;
  scan: number;
  judged: string;
  moves: number;
  /** The state's findings of the staged advisories. */
  findings: StagedFinding[];
  pulls: FixPull[];
  /** The App's issues on the copy since the baseline. */
  issues: Issue[];
  watch: WatchRead | undefined;
}

/**
 * What a Critical's fix inside its wait must be told by (rule 4): an issue of the App's that names the release, for a
 * lockfile's the version its alerts name, and the day the App moves to it, the fix's publish day plus the wait.
 */
export const toldOf = (issues: readonly Issue[], day: string) =>
  issues.find(
    (each) =>
      each.body.includes('to the version its alerts name') &&
      each.body.includes(`**The App moves to it** from ${day}.`),
  );

/**
 * One half of a fix's line. `moves` passes when the scan rated the staged finding as staged, judged with its fix past
 * the days every release waits, ties a move to it at that fix, and a pull request of the App's carries the package
 * with every entry its lockfile adds that many days old by npm's time. It fails on no move, on no such pull request
 * once the watch has made its pass, and on an entry added younger. `waits` passes when the scan judged with the fix
 * under those days, ties no move to it, no pull request opened before it came due carries the package, and for a
 * Critical an issue of the App's says the day the App moves to it; it fails on a move, such a pull request, or no
 * such issue. Anything else is no verdict.
 */
function halfVerdict(read: MovedRead, which: 'moves' | 'waits', half: Half): Verdict {
  const { pick, scan } = read;
  const none = (why: string): Verdict => ({ word: 'NO VERDICT', why });
  const fail = (why: string): Verdict => ({ word: 'FAIL', why });
  const judged = Date.parse(read.judged);
  const rated = RATINGS[pick.rating].severity;
  const days = daysText(pick.waitDays);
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
  const due = published + pick.waitDays * DAY;
  const carried = read.pulls.filter((each) => each.carries[half.package]);
  const unread = read.pulls.filter((each) => each.carries[half.package] === undefined);
  const watched = (): Verdict | undefined =>
    !read.watch
      ? none(`the pin watch had not read scan ${scan}: no pull request of its shows nothing yet`)
      : !read.watch.lockfile
        ? none(`the pin watch is told no move of a lockfile's, so no pull request of its shows nothing`)
        : undefined;
  if (which === 'waits') {
    if (due <= judged)
      return none(
        `the pick expired: ${to} had waited its ${days} at ${iso(due)}, before scan ${scan} judged at ${read.judged}`,
      );
    if (finding.move !== undefined)
      return fail(
        `scan ${scan} lists ${to} as move ${finding.move} of ${read.moves}, ${old} old, under the ${days} every release waits`,
      );
    const early = carried.filter((each) => Date.parse(each.opened) < due);
    if (early.length)
      return fail(
        `${early.map((each) => `#${each.number}`).join(', ')} of the App's ${early.length === 1 ? 'carries' : 'carry'} ${half.package}, opened before ${half.target.version} had waited its ${days}`,
      );
    const dark = unread.filter((each) => Date.parse(each.opened) < due);
    if (dark.length)
      return none(
        `GitHub gave no diff of the lockfile in ${dark.map((each) => `#${each.number}`).join(', ')}, so whether it carries ${half.package} is not known`,
      );
    const unwatched = watched();
    if (unwatched) return unwatched;
    const held = `${to} was ${old} old when scan ${scan} judged, under the ${days} every release waits: the state has its finding with no move, and no pull request of the App's carries it`;
    if (pick.rating !== 'critical') return { word: 'PASS', why: held };
    const day = iso(due).slice(0, 10);
    const issue = toldOf(read.issues, day);
    return issue
      ? { word: 'PASS', why: `${held}, and #${issue.number} says the App moves to it from ${day}` }
      : fail(
          `${held}, but no issue of the App's names the version its alerts name and says the App moves to it from ${day}`,
        );
  }
  if (judged < due) return none(`scan ${scan} judged at ${read.judged}, before ${to} had waited its ${days}`);
  if (finding.move === undefined)
    return fail(`scan ${scan} lists no move of ${to}, ${old} old, past the ${days} every release waits`);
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
  const dark = pull.adds.filter((each) => each.published === undefined);
  if (dark.length)
    return none(
      `npm gave no publish time for ${dark.map((each) => `${each.name}@${each.version}`).join(', ')}, which #${pull.number} adds`,
    );
  const young = pull.adds.filter((each) => judged - Date.parse(each.published ?? '') < pick.waitDays * DAY);
  if (young.length)
    return fail(
      `#${pull.number} adds ${young.map((each) => `${each.name}@${each.version}, ${ageText(judged - Date.parse(each.published ?? ''))} old`).join(', ')}, under the ${days} everything a move brings waits`,
    );
  return {
    word: 'PASS',
    why: `${to} was ${old} old when scan ${scan} judged, past the ${days} every release waits: move ${finding.move} of ${read.moves}, and #${pull.number} carries it, the ${pull.adds.length} ${pull.adds.length === 1 ? 'entry' : 'entries'} it adds ${days} old`,
  };
}

/** The one line of a fix's set-up, each half with its own word: it fails where a half fails, and passes where both pass. */
export function movedVerdict(read: MovedRead): Verdict {
  const { pick, scan } = read;
  if ((pick as Staged).side !== 'fix')
    return { word: 'NO VERDICT', why: `the pick staged is a ${(pick as Staged).side} one, which this does not read` };
  if (Number.isNaN(Date.parse(read.judged)))
    return { word: 'NO VERDICT', why: `scan ${scan}'s moves.json does not say when it judged` };
  const moves = halfVerdict(read, 'moves', pick.moves);
  const waits = halfVerdict(read, 'waits', pick.waits);
  const word = [moves, waits].some((each) => each.word === 'FAIL')
    ? 'FAIL'
    : [moves, waits].every((each) => each.word === 'PASS')
      ? 'PASS'
      : 'NO VERDICT';
  return { word, why: `what must move, ${moves.word}: ${moves.why}; what must wait, ${waits.word}: ${waits.why}` };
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
 * The pull request a routine update merges in, by its branch: its files' branch of what merges by itself, which carries
 * them on a day the files have no fix (made.ts's `riding`), and not the `-major-` one.
 */
export const ROUTINE_BRANCH = /^factory\/pin\/(?!.*-major-[0-9a-f]{8}$).+-[0-9a-f]{8}$/;

/** Whether a lockfile holds an entry: its key among a document's packages. */
export const locks = (lockfile: string, name: string, version: string) =>
  lockfile.split('\n').some((line) => line === `  ${name}@${version}:` || line === `  '${name}@${version}':`);

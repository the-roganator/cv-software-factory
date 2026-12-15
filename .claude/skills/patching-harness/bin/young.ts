#!/usr/bin/env node
/**
 * A release that has not waited: the scan lists no routine update to a release younger than its wait, and says in its
 * state that the release waits.
 *
 * Every other test starts from a real pin at an old version, so every release it meets waited long ago. A clock cannot
 * make one young: pnpm holds every entry a lockfile already has to the age it is given. So this stands on a real
 * young release, of a package that publishes every few days, found on the day:
 *
 *     node young.ts pick [--wait 3] [--run 4] [--held|--moves]    what today's set-up would be; writes nothing
 *     node young.ts stage [--side factory] [--wait 3] [--run 4] [--held|--moves] [--again]
 *                                       picks, and writes the set-up: a local patch in the state folder's
 *                                       staged/factory/, which the next `./copies.sh build` applies, and young.json
 *     node young.ts held [--scan <run>] [--scan-wait 30] [--watch 10] [--read]
 *                                       after the baseline's four steps: the one line, PASS, FAIL or NO VERDICT
 *     node young.ts unstage             takes the patch and young.json away
 *
 * The set-up is the package as a development dependency of the factory's root manifest, in a caret range at the pin,
 * with the lockfile at the pin, written by pnpm as the pin step runs it. `--held` pins the newest release that has
 * waited, so every release after it is too young: the scan must list no move of it. `--moves` pins the release before
 * the newest that has waited: the scan must list a move to that one (the pick alone; nothing here reads its outcome).
 *
 * `held` reads only, but for one act, the harness's own: once the scan is in it starts the scratch GitHub worker again
 * where its pin watch has not read that scan, so that "no pull request" is the watch's answer and not its silence
 * (`--read` leaves the worker as it is, and gives no verdict where the watch has not read the scan). It
 * exits 0 on PASS, 1 on FAIL and 3 on NO VERDICT, as `stage` does with no release to stand on. Every read and every
 * wait has a limit, and one that runs out is NO VERDICT with what it waited for.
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
import { directs } from '../../../../apps/factory/src/vulnerabilities/routine.ts';
import {
  open,
  readKey,
  STATE_ARTIFACT,
  STATE_FILE,
  type StateRoutine,
} from '../../../../apps/factory/src/vulnerabilities/state.ts';
import { compareVersions, majorOf } from '../../../../apps/factory/src/vulnerabilities/versions.ts';
import { REGISTRY as NPM, OWN_PNPM, OWN_PNPM_FLAG, pnpmAge } from '../../../../apps/runner/src/pins.ts';
import { ROUTINE } from '../../../../policy/vulnerabilities.ts';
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
  /** `held`: every release after the pin is too young. `moves`: one has waited, and the scan lists it. */
  side: 'held' | 'moves';
  package: string;
  /** The manifest's range, a caret at the pin: it admits every release after it, so each waits a routine update's days. */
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
   * the move's target becomes a later release, where one is out; the scan lists a move before and after.
   */
  until?: string | undefined;
}

export interface Asked {
  side: Pick['side'];
  /** The scan's wait for the lane under test, in days: a routine update's is `ROUTINE.days`. */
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
 * holds longest, so a baseline built again still stands on it; `moves` the first.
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
    asked.side === 'held'
      ? picks.reduce<Pick | undefined>((a, b) => (a && (a.until ?? '') >= (b.until ?? '') ? a : b), first)
      : first;
  return { pick, passed };
}

/** Whether a pick still stands at a time: a `held` one until its first release comes due; a `moves` one always. */
export const holds = (pick: Pick, now: number) =>
  pick.side === 'moves' || (pick.until !== undefined && now < Date.parse(pick.until));

/** The pick in a line. */
export function pickLine(pick: Pick, now: number): string {
  const age = (each: Release) => ageText(now - Date.parse(each.published));
  const head = `${pick.package} pinned at ${pick.pin.version} (${age(pick.pin)} old)`;
  const [next] = pick.after;
  if (pick.side === 'moves')
    return `${head}; ${pick.target} has waited the ${daysText(pick.waitDays)} a routine update waits, so the scan lists the move${pick.until ? `, to ${pick.target} until ${pick.until}` : ''}`;
  return `${head}; ${next?.version} is ${next ? age(next) : ''} old${pick.after.length > 1 ? `, and ${pick.after.length - 1} newer` : ''}, under the ${daysText(pick.waitDays)} a routine update waits, until ${pick.until}`;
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
  side: Pick['side'];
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
    waitDays: ROUTINE.days,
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
    else if (flag === '--again') out.again = true;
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

/** The day's pick, from npm: a minute at most for each candidate, all asked at once. */
async function pickToday(o: Options) {
  const pnpmMinutes = pnpmAge(readFileSync(join(SKILL, '../../../pnpm-workspace.yaml'), 'utf8'));
  const answers = await Promise.all(CANDIDATES.map((name) => asked(name)));
  const now = Date.now();
  const found = chosen(answers, {
    side: o.side,
    waitDays: o.waitDays,
    runHours: o.runHours,
    marginHours: ROUTINE.slackHours,
    pnpmMinutes,
    now,
  });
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
function patchOf(pick: Pick, say: (line: string) => void): string {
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
    for (const range of [pick.pin.version, pick.range]) {
      writeFileSync(manifest, withDevDependency(written, pick.package, range));
      install();
    }
    // As the copy's `make check` and its CI install it: the lockfile as written, under the checkout's own guards.
    pnpmRuns(['--frozen-lockfile', '--lockfile-only']);
    // Held to what the scan will read of it, by the scan's own reader, and to nothing else having moved.
    const read = directs(readFileSync(lockfile, 'utf8')).filter((each) => each.name === pick.package);
    if (read.length !== 1 || read[0]?.specifier !== pick.range || read[0]?.version !== pick.pin.version)
      throw new Error(
        `young.ts: pnpm wrote ${pick.package} as ${JSON.stringify(read)}, not ${pick.range} at ${pick.pin.version}`,
      );
    const changed = git(['status', '--porcelain'])
      .split('\n')
      .filter(Boolean)
      .map((line) => line.slice(3))
      .sort();
    if (changed.join(' ') !== 'package.json pnpm-lock.yaml')
      throw new Error(`young.ts: the set-up changed ${changed.join(', ')}, not the manifest and the lockfile alone`);
    const [added = '', deleted = ''] = git(['diff', '--numstat', '--', 'pnpm-lock.yaml']).split('\t');
    if (deleted !== '0' || Number(added) > 20)
      throw new Error(`young.ts: pnpm changed more of the lockfile than one package's entries (+${added} -${deleted})`);
    return git(['diff', '--', 'package.json', 'pnpm-lock.yaml']);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function staged(): Pick | undefined {
  return existsSync(PICK_FILE) ? (JSON.parse(readFileSync(PICK_FILE, 'utf8')) as Pick) : undefined;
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
  if (last && holds(last, Date.now()) && !o.again) {
    console.error(
      `young.ts: a pick is staged and still holds (${pickLine(last, Date.now())}): --again picks afresh, and \`unstage\` takes it away`,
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
  console.log(`young: ${pickLine(pick, now)}`);
  const why =
    pick.side === 'held'
      ? `A release that has not waited: ${pick.package} at ${pick.pin.version}, with ${pick.after.map((each) => each.version).join(', ')} out and under ${daysText(pick.waitDays)} old until ${pick.until} (young.ts)`
      : `A release that has waited: ${pick.package} at ${pick.pin.version}, with ${pick.target} out for ${daysText(pick.waitDays)} and more (young.ts)`;
  const diff = patchOf(pick, (line) => console.log(`young: ${line}`));
  mkdirSync(join(STATE, 'staged', SIDE), { recursive: true });
  writeFileSync(PATCH_FILE, `# ${why}\n${diff}`);
  writeFileSync(PICK_FILE, `${JSON.stringify(pick, null, 2)}\n`);
  console.log(`young: wrote ${PATCH_FILE} and ${PICK_FILE}`);
  console.log(
    'young: next, the baseline’s four steps, with the pin watch told a lockfile’s moves (`node harness.ts batch 15`)',
  );
  return 0;
}

// ── The run ─────────────────────────────────────────────────────────────────────────────────────────────────────────

function held(o: Options): number {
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
      console.log(`young: the set-up is still staged, for \`held\` again: \`node young.ts unstage\` takes it away`);
    return verdict.word === 'PASS' ? 0 : verdict.word === 'FAIL' ? 1 : NO_VERDICT;
  };
  const none = (why: string) => end({ word: 'NO VERDICT', why });
  const api = <T>(path: string): T => JSON.parse(gh(['api', `repos/${copy}/${path}`])) as T;

  const pick = staged();
  if (!pick) return none(`no pick is staged (${PICK_FILE}): \`node young.ts stage\`, then a baseline`);
  keep('pick.json', pick);
  say(`the pick: ${pickLine(pick, Date.now())}`);
  if (pick.side !== 'held')
    return end(heldVerdict({ pick, scan: 0, judged: '', moves: 0, routine: [], pulls: [], watch: undefined }));

  // The scan the run stands on: the newest finished scan of main at the baseline's commit, which pin-images' push
  // started. A package's wait is npm's publish time, so the first scan after a reset, with no state, is enough.
  interface Run {
    id: number;
    head_sha: string;
    status: string;
    conclusion: string | null;
    event: string;
    created_at: string;
  }
  let base: { sha: string; commit: { committer: { date: string } } };
  let scan: Run | undefined;
  try {
    base = api('commits/baseline');
    const limit = Date.now() + o.scanWait * 60_000;
    let waiting = '';
    for (;;) {
      const runs = o.scan
        ? [api<Run>(`actions/runs/${o.scan}`)]
        : api<{ workflow_runs: Run[] }>('actions/workflows/vulnerabilities.yml/runs?branch=main&per_page=30')
            .workflow_runs;
      const ofBaseline = runs.filter((each) => each.head_sha === base.sha && each.event !== 'pull_request');
      if (o.scan && !ofBaseline.length)
        return none(`scan ${o.scan} is of ${runs[0]?.head_sha.slice(0, 8)}, not the baseline, ${base.sha.slice(0, 8)}`);
      scan = ofBaseline.find((each) => each.status === 'completed' && each.conclusion !== 'cancelled');
      if (scan) break;
      const pending = ofBaseline.find((each) => each.status !== 'completed');
      if (!pending)
        return none(
          `no scan of the baseline, ${base.sha.slice(0, 8)}, is finished, queued or running on ${copy}: \`gh workflow run vulnerabilities.yml -R ${copy} --ref main\` starts one while main is there`,
        );
      if (!holds(pick, Date.now()))
        return none(`the pick expired at ${pick.until}, while scan ${pending.id} was ${pending.status}`);
      if (Date.now() > limit)
        return none(`scan ${pending.id} of the baseline was still ${pending.status} after ${o.scanWait} minutes`);
      if (waiting !== pending.status)
        say(`scan ${pending.id} of the baseline is ${pending.status}: waiting, ${o.scanWait} minutes at most`);
      waiting = pending.status;
      sleep(30_000);
    }
  } catch (error) {
    return none(`GitHub could not be read for the baseline's scan (${reason(error)})`);
  }
  say(`scan ${scan.id} of the baseline, ${base.sha.slice(0, 8)} (${scan.conclusion})`);

  // Its moves and its state, opened with the scratch cluster's key for the copy, by the scan's own code.
  let moves: { judged?: string; moves?: unknown[]; totals?: { routineUnread?: number } };
  let routine: StateRoutine[] | undefined;
  const into = join(run, 'scan');
  try {
    sh('gh', ['run', 'download', String(scan.id), '-R', copy, '-n', 'moves', '-D', into], { timeout: 180_000 });
    moves = JSON.parse(readFileSync(join(into, 'moves.json'), 'utf8'));
  } catch (error) {
    return none(`scan ${scan.id} left no moves.json to read (${reason(error)})`);
  }
  const sealed = mkdtempSync(join(tmpdir(), 'young-state-'));
  try {
    sh('gh', ['run', 'download', String(scan.id), '-R', copy, '-n', STATE_ARTIFACT, '-D', sealed], {
      timeout: 180_000,
    });
    const name = copy.split('/')[1] ?? '';
    const secret = kubectl(['-n', 'factory', 'get', 'secret', 'scan-state-key', '-o', `jsonpath={.data.${name}}`]);
    if (!secret) return none(`the scratch cluster's Secret scan-state-key has no key for ${name}`);
    const key = readKey(Buffer.from(secret, 'base64').toString('utf8'));
    routine = open(readFileSync(join(sealed, STATE_FILE)), key, copy, String(scan.id)).routine;
  } catch (error) {
    // Never the tool's own words where they could hold the key: the error's first line names what failed.
    return none(
      `scan ${scan.id}'s state could not be opened with the scratch cluster's key (${reason(error).slice(0, 200)})`,
    );
  } finally {
    rmSync(sealed, { recursive: true, force: true });
  }
  const records = (routine ?? []).filter((each) => each.name === pick.package);
  keep('routine.json', records);
  say(
    `the state's records of ${pick.package}: ${records.map((each) => `${each.from} to ${each.to}${each.move === undefined ? ', waiting' : `, move ${each.move}`}`).join('; ') || 'none'}`,
  );

  // The pin watch's pass on the scan. It reads a scan as the worker starts and then hourly, so where its log does
  // not name this scan yet the worker is started again, with the moves batch.env names (copies.sh's `worker 1`).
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

  // The App's pull requests since the baseline's commit, each read for the package.
  const pulls: Pull[] = [];
  try {
    interface Listed {
      number: number;
      created_at: string;
      user: { login: string };
    }
    const since = base.commit.committer.date;
    const listed = api<Listed[]>('pulls?state=all&sort=created&direction=desc&per_page=100').filter(
      (each) => each.user.login === bot && each.created_at >= since,
    );
    for (const each of listed) {
      const files = (
        JSON.parse(gh(['api', '--paginate', '--slurp', `repos/${copy}/pulls/${each.number}/files?per_page=100`])) as {
          filename: string;
          patch?: string;
        }[][]
      ).flat();
      pulls.push({ number: each.number, opened: each.created_at, carries: carries(files, pick.package) });
    }
  } catch (error) {
    return none(`the copy's pull requests could not be read (${reason(error)})`);
  }
  keep('pulls.json', pulls);
  say(
    `the App's pull requests since the baseline: ${pulls.map((each) => `#${each.number}${each.carries ? ` carries ${pick.package}` : ''}`).join(', ') || 'none'}`,
  );

  const read: HeldRead = {
    pick,
    scan: scan.id,
    judged: moves.judged ?? '',
    moves: moves.moves?.length ?? 0,
    routineUnread: moves.totals?.routineUnread,
    routine,
    pulls,
    watch,
  };
  return end(heldVerdict(read));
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
          ? `young: ${pickLine(pick, now)}`
          : `NO VERDICT young: no release to stand on today, under a wait of ${daysText(o.waitDays)} and a run of ${o.runHours} h`,
      );
      process.exitCode = pick ? 0 : NO_VERDICT;
    } else if (command === 'stage') process.exitCode = await stage(o);
    else if (command === 'held') process.exitCode = held(o);
    else if (command === 'unstage') unstage();
    else {
      console.error('Usage: node young.ts pick|stage|held|unstage (the file’s header says what each takes)');
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}

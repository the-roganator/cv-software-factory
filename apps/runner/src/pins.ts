/**
 * The pin step: every pin of a dependency's move, and the lockfile after a change to a manifest, written by a step
 * that runs no agent. It runs in the prepare pod, the one of a runner's pods that may reach the internet, on a fresh
 * checkout, and it reads nothing but the registries: the coder, which reaches neither, never writes a lockfile.
 *
 * - **Before the coder**, on a dependency's work item, it writes the move (`writePins`), commits it on the checkout
 *   as the coder's starting point, and prints it as a patch for the line, which hands it to the GitHub worker beside
 *   the coder's own (`PatchCommit.pins`):
 *   - a package (`npm`): `pnpm update <package>` when the range each manifest gives it admits the target, and the
 *     range moved to the target first, with the same operator, when it does not, so the move never crosses a major
 *     the fix does not need. pnpm takes the newest release the range admits under the app's own trust policy
 *     (`pnpm-workspace.yaml`), and everything the move resolves has waited a routine update's days as of the scan's
 *     time (`pnpmAsOf`), but for the fixed release of a fix on a shorter lane (`ownExclusions`). A package no manifest names is moved where its parents' ranges admit the fix; a
 *     copy left below it needs an override in `pnpm-workspace.yaml`, which is Martin's file, so the step stops and the
 *     work item waits for him (`PinsHeld`). A package at two versions is one move to two (`1.0.0, 2.0.0` to
 *     `1.0.1,2.0.3`, as the scan names them): each copy moves to the target on its own line.
 *   - Node (`node`): `mise.toml`'s version, `mise.lock`'s entry, with the checksum of each platform's download from
 *     Node's own `SHASUMS256.txt`, and each `FROM` of a Node image, its tag moved where it names the version and its
 *     digest the registry's for that tag. Not before the release is as old as the days its move waits (`Move.days`).
 *   - a base image (`docker`): each `FROM` of the image at the move's `from`, given its `to`, once the registry
 *     serves that digest under the image's repository. An image that runs Node brings its Node: where the image at that digest runs another
 *     release than `mise.toml` pins, Node moves to it as above, and the image to the move's digest.
 *   - a tool mise pins (`tool`): its version in `mise.lock`, and then `mise lock <tool>`, which writes each
 *     platform's download and checksum for that version, within the range `mise.toml` gives it. Not before the
 *     release, and the newest upload of its downloads, are as old as the days its move waits. Only where
 *     the step is given mise (`PinTools.mise`): the factory's moves, made by its scan and its review gate, never the
 *     runner.
 * - **After a coder's step** that changed a `package.json` (`writeLockfile`), it applies the pins and the coder's
 *   patch to a fresh checkout and writes the lockfile with `pnpm install --lockfile-only`, printing only the
 *   lockfile's change.
 *
 * pnpm runs here on manifests an agent may have written, on a pod with egress, so it runs no lifecycle script and no
 * pnpmfile, reads no `.npmrc` of the checkout's (moved aside while it runs, and the registry given on its command
 * line), and the pod holds no secret. Every dependency must be a version from the registry: a tarball, a git source,
 * an alias, a `file:` or `link:`, or a range the step cannot read is refused before pnpm runs (`registryRange`), and a
 * lockfile that resolves anything but the registry's packages is refused after (`registryOnly`). A change from the
 * coder to pnpm's settings, or to what in a manifest overrides resolution, is refused too.
 *
 * mise is not run, and not in the image: nothing in this repository pins mise's own version, and `mise lock`'s entry
 * for Node is the version, its download for each platform, and that download's checksum, which the step writes from
 * the same file mise reads. So nothing of the app's `mise.toml` runs here either.
 *
 * The factory's own moves are made by the same step, from its scan and its review gate (scripts/derive.ts), on a
 * checkout of its `main`: a workspace whose projects name each other as `workspace:` and its lockfile as `link:`, which
 * the step takes there alone (`PinTools.workspace`), never from a checkout an agent may have written.
 */
import { execFile } from 'node:child_process';
import { copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { WAITS } from '../../../policy/vulnerabilities.ts';
import {
  digestOf,
  type Get,
  kindAt,
  libraryOf,
  nodeInImage,
  PinsRefused,
  type RefusalKind,
  releasedAt,
  runsNode,
} from '../../factory/src/vulnerabilities/registry.ts';
import { compareVersions, numbersOf } from '../../factory/src/vulnerabilities/versions.ts';
import { git, gitInput } from './git.ts';

export {
  bringsPins,
  digestOf,
  type Get,
  libraryOf,
  nodeInImage,
  nodeInTar,
  PinsRefused,
  type RefusalKind,
  registryOf,
  runsNode,
} from '../../factory/src/vulnerabilities/registry.ts';

const exec = promisify(execFile);

/** What moves: as the work item names it (`work-item.opened`'s `dependency`). */
export interface Move {
  ecosystem: 'npm' | 'node' | 'docker' | 'tool';
  name: string;
  from: string;
  to: string;
  /**
   * Whether it is a routine update, which no finding asks for: a package's then moves to exactly `to`, the release the
   * scan waited for, where a finding's fix takes `to` as a floor. Nothing to any other move, whose target is exact.
   */
  routine?: boolean | undefined;
  /**
   * The days the scan held the move before it listed it, as its move is read (`ReadMove.days`,
   * apps/factory/src/vulnerabilities/read-moves.ts): the step is given them, and works none out. It holds Node's
   * release and a tool's to them, and lets a package's fixed release in sooner than everything else it resolves where
   * they are fewer than a routine update's (`ownExclusions`). Not given, a routine update's. A package at two versions
   * (`to` two targets joined) whose targets the scan listed after different days has each target's, in `to`'s order:
   * each copy is held to its own, as the review gate holds each of the scan's moves.
   */
  days?: number | number[] | undefined;
}

/** The days a move of one target waits: its own, or a routine update's where it names none. */
const daysOf = (move: Pick<Move, 'days'>): number => (typeof move.days === 'number' ? move.days : WAITS.other);

const DAY_MS = 86_400_000;

/** The first line of whatever was thrown, cut to a length: `no answer` where it said nothing. */
const firstLine = (error: unknown, most: number): string =>
  (error instanceof Error ? error.message : String(error)).split('\n')[0]?.slice(0, most) || 'no answer';

/** A terminal's colour codes: an escape, a bracket, numbers and a letter. */
const COLOURS = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');

/** The most of a tool's own reason a refusal keeps. */
const MOST_REASON = 300;

/**
 * Why pnpm or mise failed, in its own words and one line: the last cause its report gives, as it would read unwrapped.
 * A command's failure is its whole report, behind the command line that ran it: pnpm draws its causes as a tree and
 * wraps each at about 76 columns, in the middle of a hyphenated word too (`High-`, `risk`). Here the command line and
 * the advice after the causes (`help:`) are left out, the tree's marks taken off, each cause's lines joined again, and
 * what only says that resolving failed (`Failed to resolve dependency:`) dropped from before the reason. With no
 * report to read, the failure's first line stands, without its command.
 */
export function toolReason(error: unknown): string {
  const failed = error as { stderr?: unknown; stdout?: unknown; message?: unknown } | null;
  const said = [failed?.stderr, failed?.stdout].map((each) => (typeof each === 'string' ? each : '')).join('\n');
  const message = typeof failed?.message === 'string' ? failed.message : String(error);
  const report = said.trim()
    ? said
    : message
        .split('\n')
        .slice(/^Command failed/.test(message) ? 1 : 0)
        .join('\n');
  const causes: string[] = [];
  let open = false;
  // A terminal's colours are no part of what it said.
  for (const raw of report.replace(COLOURS, '').split('\n')) {
    if (/^\s*help:/.test(raw)) break;
    const starts = /^\s*(?:[├╰]─▶|×|Error:)/.test(raw);
    // The tree's own marks, and anything else that is no letter of the report: a control character among them.
    const text = raw
      .replace(/^\s*(?:[├╰]─▶|[│×]|Error:)?\s*/, '')
      .replace(/[\p{Cc}─-╿▶×]/gu, ' ')
      .trim();
    if (!text) {
      open = false;
      continue;
    }
    const last = causes.at(-1);
    if (starts || !open || last === undefined) causes.push(text);
    // A line wrapped at a hyphen is one word again; any other wrap was at a space.
    else causes[causes.length - 1] = last.endsWith('-') ? `${last}${text}` : `${last} ${text}`;
    open = true;
  }
  const cause = causes.findLast((each) => !/^(?:updating dependencies|ERR_PNPM_\w+)$/.test(each)) ?? causes.at(-1);
  const reason = (cause ?? message.split('\n')[0] ?? '')
    .replace(/^(?:Failed to resolve dependency(?: tree)?:\s*)+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  const plain = /^Command failed/.test(reason) || !reason ? 'it failed, and said nothing of why' : reason;
  return plain.length > MOST_REASON ? `${plain.slice(0, MOST_REASON - 1)}…` : plain;
}

/**
 * The kind of a refusal of pnpm's, from pnpm's own reason (`toolReason`), by the names pnpm gives its guards: its
 * `trustPolicy`'s `High-risk trust downgrade … (possible package takeover)`, its `allowBuilds`'s `… has to be built
 * but the build scripts were ignored`, and its `minimumReleaseAge`'s `… does not meet the minimumReleaseAge
 * constraint: … within the minimumReleaseAge cutoff`. A tool's report is the one thing read for a kind, and here
 * alone, where the step first has it: the step's own refusals say theirs as they are thrown.
 */
export function pnpmKind(reason: string): RefusalKind {
  if (/\btrust downgrade\b|\bERR_PNPM_TRUST_DOWNGRADE\b/.test(reason)) return 'provenance';
  if (/ build scripts were ignored\b| under allowBuilds\b|\bERR_PNPM_IGNORED_BUILDS\b/.test(reason)) return 'script';
  if (/\bminimumReleaseAge (?:constraint|cutoff)\b/.test(reason)) return 'young';
  return 'other';
}

/**
 * What pnpm and mise say when a registry, or the way to it, did not answer them: pnpm's `ERR_PNPM_FETCH_<status>`
 * for a 5xx or a 429 and its `ERR_PNPM_META_FETCH_FAIL` for no answer at all, mise's (reqwest's) `HTTP status server
 * error`, a 429 or a rate limit, and either's word for a connection, a name or a time that failed. As `kindAt` reads a
 * response: a later run may be answered.
 */
const NO_ANSWER = new RegExp(
  [
    String.raw`\bERR_PNPM_(?:META_)?FETCH_(?:5\d\d|429)\b`,
    String.raw`\bERR_PNPM_META_FETCH_FAIL\b`,
    String.raw`\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ESOCKETTIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ERR_SOCKET_TIMEOUT|UND_ERR_[A-Z_]+)\b`,
    String.raw`\bHTTP status server error\b`,
    String.raw`\b429 Too Many Requests\b`,
    String.raw`\brate limit exceeded\b`,
    String.raw`\b(?:error sending request|operation timed out|dns error|tcp connect error|connection closed before message completed)\b`,
  ].join('|'),
  'i',
);

/**
 * Whether a tool's failure says a registry did not answer it, anywhere in its whole report (what it wrote, and its
 * message): pnpm and mise each put the fetch that failed under causes of their own, so the last cause alone, the
 * reason the step gives (`toolReason`), may not name it.
 */
export function unansweredIn(error: unknown): boolean {
  const failed = error as { stderr?: unknown; stdout?: unknown; message?: unknown } | null;
  const said = [failed?.stderr, failed?.stdout, failed?.message ?? String(error)]
    .map((each) => (typeof each === 'string' ? each : ''))
    .join('\n')
    .replace(COLOURS, '');
  return NO_ANSWER.test(said);
}

/**
 * A refusal of pnpm's or mise's, as the step says any refusal: one line of plain words with the tool's own reason,
 * and never the command line; and its kind: pnpm's by its reason (`pnpmKind`) where it names one of its guards, and
 * otherwise `unanswered` where its report says a registry did not answer (`unansweredIn`), which a later scan may be,
 * and mise's a release it could not lock. The step's own refusals pass as they are.
 */
function toolRefused(tool: 'pnpm' | 'mise', what: string, error: unknown): Error {
  if (error instanceof PinsRefused || error instanceof PinsHeld) return error;
  // The reason names what was asked for where the tool does (`for "lefthook@2.2.2"`): said once, before it.
  const name = escaped(what.replace(/(?!^)@[^@]*$/, ''));
  const reason = toolReason(error).replace(new RegExp(` for "?${name}(?:@[^"\\s]+)?"?`), '');
  const guard = tool === 'pnpm' ? pnpmKind(reason) : 'other';
  const kind = guard !== 'other' ? guard : unansweredIn(error) ? 'unanswered' : tool === 'mise' ? 'lock' : 'other';
  return new PinsRefused(`${tool} refused ${what}: ${reason}`, kind);
}

/**
 * The move needs a file only Martin may change: the work item waits for him, told the file and why. To the scan's
 * pins job it is a refusal as any other, of the kind it names.
 */
export class PinsHeld extends Error {
  override name = 'PinsHeld';
  readonly path: string;
  readonly kind: RefusalKind;
  constructor(path: string, reason: string, kind: RefusalKind) {
    super(reason);
    this.path = path;
    this.kind = kind;
  }
}

/**
 * What kind of refusal the step gave, whatever it threw: its own word for it (`PinsRefused.kind`, `PinsHeld.kind`),
 * with the releases pnpm took past a routine update's target; and of anything else, a failure of no kind.
 */
export function refusalOf(error: unknown): { kind: RefusalKind; past?: readonly string[] } {
  if (error instanceof PinsHeld) return { kind: error.kind };
  if (!(error instanceof PinsRefused)) return { kind: 'other' };
  return { kind: error.kind, ...(error.past ? { past: error.past } : {}) };
}

/**
 * pnpm runs as itself, and does not switch to the version a checkout names, which it would fetch (`prepare.ts`).
 * The registry is npm's, on the command line, where no setting of the checkout's can override it.
 */
export const OWN_PNPM = { npm_config_manage_package_manager_versions: 'false' };
export const OWN_PNPM_FLAG = '--config.manage-package-manager-versions=false';
export const REGISTRY = 'https://registry.npmjs.org/';
const PINNING = [
  OWN_PNPM_FLAG,
  `--config.registry=${REGISTRY}`,
  '--lockfile-only',
  '--ignore-scripts',
  '--ignore-pnpmfile',
  '--reporter=silent',
];

/** Runs pnpm in a checkout, as the pin step does. Injected so tests need no registry. */
export type Pnpm = (dir: string, args: string[]) => Promise<void>;

/** The files pnpm reads its settings or a resolution's override from, which no coder's patch may change. */
export const PNPM_SETTINGS = ['.npmrc', 'pnpm-workspace.yaml', '.pnpmfile.cjs', '.pnpmfile.mjs', 'patches/'];
/** The lockfiles: written by the pin step, and never by an agent. */
export const LOCKFILES = [
  'pnpm-lock.yaml',
  'pnpm-lock.*.yaml',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'mise.lock',
];

/** A manifest's fields that name dependencies, by a range of the registry's. */
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
/** Those whose ranges pin what is installed, which a move moves. */
const PINNED_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;
/** A manifest's fields that change how anything resolves: the coder may not change them. */
const RESOLUTION_FIELDS = [
  'pnpm',
  'overrides',
  'resolutions',
  'dependenciesMeta',
  'bundleDependencies',
  'bundledDependencies',
  'workspaces',
  'packageManager',
  'devEngines',
];

/** One comparator of a range the step reads: an operator and a version, which may be partial. */
const COMPARATOR = /^(?:[\^~]|[<>]=?|=)?\d+(?:\.(?:\d+|[xX*])){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** A workspace's own project, as a manifest names it: `workspace:*`, `workspace:^`, or a range after it. */
const WORKSPACE_SPEC = /^workspace:(?:[*^~]|[\^~]?\d+(?:\.\d+){0,2})$/;

/**
 * Whether a manifest's spec is a range of the registry's versions: comparators, joined by spaces or `||`, or `*`.
 * Never a tarball, a git source, an alias (`npm:`), a `file:`, `link:` or `workspace:`, a URL or a dist-tag; with
 * `workspace`, a project of the checkout's own workspace too (`workspace:*`).
 */
export function registryRange(spec: string, workspace = false): boolean {
  if (spec.trim() === '*') return true;
  if (workspace && WORKSPACE_SPEC.test(spec.trim())) return true;
  return spec.split('||').every(
    (part) =>
      part.trim() !== '' &&
      part
        .trim()
        .split(/\s+/)
        .every((token) => COMPARATOR.test(token)),
  );
}

/**
 * Every dependency a checkout's manifests name with a spec that is not a range of the registry's; with `workspace`, a
 * dependency on a project of the checkout's own workspace is one too, and never an override's.
 */
export function notFromRegistry(manifests: readonly { path: string; json: Manifest }[], workspace = false): string[] {
  const refused: string[] = [];
  for (const { path, json } of manifests) {
    for (const field of DEPENDENCY_FIELDS) {
      for (const [name, spec] of Object.entries(json[field] ?? {})) {
        if (typeof spec !== 'string' || !registryRange(spec, workspace))
          refused.push(`${path}: ${name} ${JSON.stringify(spec)}`);
      }
    }
    // An override's value is a spec too: one may name a tarball as well as any dependency can.
    for (const overrides of [json.pnpm?.overrides, json.overrides, json.resolutions]) {
      for (const [name, spec] of Object.entries(overrides ?? {})) {
        if (typeof spec !== 'string' || !registryRange(spec))
          refused.push(`${path}: the override of ${name} ${JSON.stringify(spec)}`);
      }
    }
  }
  return refused;
}

/**
 * The lines of a pnpm lockfile that resolve something other than a package of the registry: a tarball, a git source,
 * a folder, or an importer's `link:` or `file:`. pnpm writes a registry package's resolution as its integrity alone.
 * With `workspace`, an importer's `workspace:` specifier and its `link:` to a relative folder are the workspace's own.
 */
export function registryOnly(lock: string, workspace = false): string[] {
  const own = (line: string) =>
    workspace &&
    (/^\s+specifier: ['"]?workspace:[^\s'"]*['"]?$/.test(line) ||
      /^\s+version: ['"]?link:(?!\/)[\w@./-]+['"]?$/.test(line));
  return lock
    .split('\n')
    .filter(
      (line) =>
        (/\bresolution: \{/.test(line) &&
          (!/\bintegrity: /.test(line) || /\b(tarball|type|repo|directory):/.test(line))) ||
        (/^\s+(version|specifier): ['"]?(link|file|git|git\+[a-z]+|https?|npm|github|workspace):/.test(line) &&
          !own(line)),
    )
    .map((line) => line.trim());
}

export interface Manifest {
  name?: string;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
  overrides?: Record<string, unknown>;
  resolutions?: Record<string, unknown>;
  pnpm?: { overrides?: Record<string, unknown> };
  [field: string]: unknown;
}

/** A checkout's manifests, as git tracks them: the root's, and any below it. */
export async function manifestsOf(dir: string): Promise<{ path: string; json: Manifest }[]> {
  const paths = (await git(dir, 'ls-files', '-z', '--', 'package.json', '**/package.json')).split('\0').filter(Boolean);
  return Promise.all(
    paths.map(async (path) => ({ path, json: JSON.parse(await readFile(join(dir, path), 'utf8')) as Manifest })),
  );
}

/** The versions a pnpm lockfile resolves a package at, from its `packages:` keys. */
export function lockedVersions(lock: string, name: string): string[] {
  const key = new RegExp(`^ {2}'?${escaped(name)}@(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)'?:`, 'gm');
  return [...new Set([...lock.matchAll(key)].map((m) => m[1] as string))].sort(compareVersions);
}

/**
 * Where a pnpm lockfile's `importers:` resolve a package, each with its line (from 1) and the version there: the copy
 * a manifest that names the package gets, as apart from a copy only another package's range brings.
 */
export function importedVersions(lock: string, name: string): { line: number; version: string }[] {
  const lines = lock.split('\n');
  const entry = new RegExp(`^ {6}'?${escaped(name)}'?:\\s*$`);
  const out: { line: number; version: string }[] = [];
  let importers = false;
  for (const [at, line] of lines.entries()) {
    if (/^\S/.test(line)) importers = line.trimEnd() === 'importers:';
    if (!importers || !entry.test(line)) continue;
    for (const next of [at + 1, at + 2]) {
      const version = /^ {8}version:\s*'?([^\s'(]+)/.exec(lines[next] ?? '')?.[1];
      if (!version) continue;
      out.push({ line: next + 1, version });
      break;
    }
  }
  return out;
}

/** The packages whose dependencies resolve `name` at `version`, from a pnpm lockfile's `snapshots:`: its parents. */
export function parentsAt(lock: string, name: string, version: string): string[] {
  const snapshots = lock
    .split(/^snapshots:$/m)
    .slice(1)
    .join('\n');
  const parents = new Set<string>();
  let current = '';
  const dependency = new RegExp(`^ {6}'?${escaped(name)}'?: ${escaped(version)}(\\(|$)`);
  for (const line of snapshots.split('\n')) {
    const key = /^ {2}'?([^\s'][^']*?)'?:\s*(\{\})?$/.exec(line);
    if (key) current = key[1] as string;
    else if (current && dependency.test(line)) parents.add(current);
  }
  return [...parents].sort();
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether a manifest's range admits a version, for the ranges the step moves: `^`, `~` or an exact version. Any other
 * range is not one the step moves, and says so.
 */
export function admits(spec: string, version: string): boolean {
  const m = /^([\^~]?)(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/.exec(spec.trim());
  if (!m)
    throw new PinsRefused(
      `The range ${JSON.stringify(spec)} is not one the pin step moves: ^, ~ or a version.`,
      'other',
    );
  const [, op, ...floor] = m;
  const base = `${floor[0]}.${floor[1]}.${floor[2]}${floor[3] ?? ''}`;
  if (op === '') return compareVersions(version, base) === 0;
  if (compareVersions(version, base) < 0) return false;
  // Each number as its digits (versions.ts), so none is rounded.
  const [major, minor] = numbersOf(version);
  const [floorMajor, floorMinor] = numbersOf(base);
  if (op === '~') return major === floorMajor && minor === floorMinor;
  if (floorMajor !== '0') return major === floorMajor;
  if (floorMinor !== '0') return major === '0' && minor === floorMinor;
  return compareVersions(version, base) === 0;
}

/** The line a caret range keeps a version on: its major, or below 1.0 its minor. */
const lineOf = (version: string) => {
  const [major, minor] = numbersOf(version);
  return major === '0' ? `0.${minor}` : major;
};

/** The same range, moved to a version: its operator kept, so it never admits a major the version does not need. */
export const movedRange = (spec: string, version: string): string =>
  `${/^[\^~]?/.exec(spec.trim())?.[0] ?? ''}${version}`;

/** A package's name as npm has one, which reaches pnpm's command line as an argument. */
const PACKAGE = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/;

/** The flag that lets one release in whatever its age: by its name and its version, and no other release of it. */
const EXCLUDE = '--config.minimum-release-age-exclude=';
const excluded = (name: string, version: string) => `${EXCLUDE}${name}@${version}`;

/** A lockfile's key for a package: its name as the registry has it, at one version, and nothing a flag could widen. */
const LOCKED = /^(?:@[A-Za-z0-9][\w.-]*\/)?[A-Za-z0-9][\w.-]*@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Every entry a pnpm lockfile holds, as `name@version`, each once, sorted by code unit: the keys under each
 * `packages:` heading of the file, which is two documents, the package manager's own first. Each becomes an exclusion
 * of one release (`pnpmAsOf`), so a key that is not one package at one version is refused, never passed on.
 */
export function lockedEntries(lock: string): string[] {
  const entries = new Set<string>();
  let packages = false;
  for (const line of lock.split('\n')) {
    if (/^\S/.test(line)) packages = line.trimEnd() === 'packages:';
    if (!packages) continue;
    const key = /^ {2}'?([^\s'][^']*?)'?:\s*(?:\{\})?$/.exec(line)?.[1];
    if (key === undefined) continue;
    if (!LOCKED.test(key))
      throw new PinsRefused(`The lockfile's entry ${JSON.stringify(key)} is not a package at a version.`, 'other');
    entries.add(key);
  }
  return [...entries].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * What a fix on a lane shorter than a routine update's is let in early by: each fixed release, by its name and
 * version, and each package that release names at one exact version among its `dependencies` and
 * `optionalDependencies`, as npm's own record of the release gives them (a platform's build, published beside it).
 * Whoever published the fixed release chose those versions, so they are trusted as far as it is, and no further: one
 * level deep, never a range, whose releases wait a routine update's days as anything else the move resolves does, and
 * only once the named release has itself waited the move's days at `now`, the scan's time, by npm's own publish time
 * of it, less the scan's slack (`WAITS.slackHours`, which covers a build published beside its release, minutes after),
 * and never less than the checkout's own release age (`age`, in minutes: `pnpmAge`), which CI's frozen install holds
 * every locked release to, with no slack. One that has not gets no exclusion, so pnpm holds it to the routine days
 * and refuses the move as young. Nothing for a move that waits those days or longer.
 *
 * A release's record and its publish time never change, so the scan's step and the review gate read the same. A
 * registry that does not answer, or answers with anything but that release's record, refuses the move for the day.
 */
export async function ownExclusions(
  releases: readonly { name: string; version: string }[],
  days: number,
  get: Get | undefined,
  now = Date.now(),
  age = PNPM_RELEASE_AGE,
): Promise<string[]> {
  if (days >= WAITS.other) return [];
  const waited = Math.max(days * DAY_MS - WAITS.slackHours * 3_600_000, age * 60_000);
  const flags = new Set<string>();
  for (const { name, version } of releases) {
    // A record npm did not give (`kind`, `unanswered`) is a later run's to read; one that is there and is not the
    // release's, or names what cannot be read, is no such thing.
    const unread = (why: string, kind: RefusalKind = 'other') =>
      new PinsRefused(
        `npm's record of ${name}@${version} could not be read (${why}), so what it brings cannot be let in with it: the move waits for a run that reads it.`,
        kind,
      );
    if (!PACKAGE.test(name) || !VERSION.test(version)) throw unread('it is no release of a package');
    if (!get) throw unread('the step was given no way to the registry');
    let record: unknown;
    let response: Response;
    try {
      response = await get(`${REGISTRY}${name.replace('/', '%2F')}/${version}`);
    } catch (error) {
      // No answer at all: the way to the registry's own refusal where it gives one (`refusingNoAnswer`), or whatever it threw.
      throw unread(firstLine(error, 100), 'unanswered');
    }
    if (!response.ok) throw unread(String(response.status), kindAt(response));
    try {
      record = await response.json();
    } catch (error) {
      throw unread(firstLine(error, 100));
    }
    const manifest = (typeof record === 'object' && record !== null ? record : {}) as Manifest & { version?: unknown };
    if (manifest.name !== name || manifest.version !== version) throw unread('it answers for another release');
    flags.add(excluded(name, version));
    for (const field of ['dependencies', 'optionalDependencies'] as const) {
      const named = manifest[field];
      if (named === undefined) continue;
      if (typeof named !== 'object' || named === null || Array.isArray(named))
        throw unread(`its ${field} are not a list of packages`);
      for (const [dependency, spec] of Object.entries(named)) {
        if (!PACKAGE.test(dependency) || typeof spec !== 'string' || !VERSION.test(spec)) continue;
        const { at: out, unanswered } = await published(dependency, spec, get);
        if (out === undefined)
          throw unread(
            `nor when npm published ${dependency}@${spec}, which it names`,
            unanswered ? 'unanswered' : 'other',
          );
        if (now - Date.parse(out) >= waited) flags.add(excluded(dependency, spec));
      }
    }
  }
  return [...flags].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Moves a package: each manifest's range that does not admit the target first, then `pnpm update` at every depth,
 * under the app's own policy. A copy the parents' ranges hold below the target holds the work item for an override:
 * the copy the move names, and any on the target's line (its major, or below 1.0 its minor); one on another line is no
 * part of the move. Of several targets, one on a line no copy is at is left while another has its copy to move: the
 * scan lists it once that move is made.
 *
 * A fix's target is a floor: pnpm takes the newest release the range admits at or above it. A routine update's is
 * exact (`pnpm update <name>@<target>`): the scan listed that release once it had waited its days, and a newer one
 * inside the range has not. pnpm takes a version only for a package a manifest names, writes its range there as the
 * target with the range's operator kept, and moves every copy the target satisfies with it; so a routine update of a
 * package no manifest names is refused, and so is one whose manifests' copy (`importedVersions`) ends anywhere but
 * the target. A copy only a parent brings stays where that parent's range puts it, and is no part of a routine
 * update: nothing is wrong with the version it is at, so nothing asks for an override. A fix holds for one, since
 * every copy must leave the version its advisory names.
 *
 * Whatever the move resolves has waited a routine update's days (`pnpmAsOf`), but for a fix whose own days are fewer:
 * its fixed release is let in by its name and version, with what that release names at one exact version
 * (`ownExclusions`). pnpm knows no lane, so that the fixed release has waited its own days is the scan's to hold,
 * which lists the move only then.
 */
export async function movePackage(dir: string, move: Move, pnpm: Pnpm, get?: Get, now = Date.now()): Promise<void> {
  // A package at two versions: each copy to the target on its own line, the older line first.
  const tos = move.to.split(',').map((each) => each.trim());
  const froms = move.from.split(',').map((each) => each.trim());
  if (tos.length > 1 || froms.length > 1) {
    // Each target's own days, where the move gives them so: never the fewest of them for both copies.
    const each = Array.isArray(move.days) ? move.days : undefined;
    if (each && each.length !== tos.length)
      throw new PinsRefused(`${move.name}'s move gives ${each.length} days for ${tos.length} targets.`, 'other');
    const copies = [...tos].sort(compareVersions).map((to) => {
      if (!VERSION.test(to))
        throw new PinsRefused(`${to} is not a version, so ${move.name} cannot move to it.`, 'other');
      const days = each ? each[tos.indexOf(to)] : move.days;
      return { to, days, from: froms.find((each) => VERSION.test(each) && lineOf(each) === lineOf(to)) };
    });
    // A target on a line no copy is at is no part of this move while another target has its copy: that one is made,
    // and the scan lists the rest once it has. With no copy on any target's line, the move is refused.
    const unmet = copies.find((each) => each.from === undefined);
    if (unmet && copies.every((each) => each.from === undefined))
      throw new PinsRefused(`${move.name} is at no version on the line of ${unmet.to}: ${move.from}.`, 'other');
    for (const { to, from, days } of copies)
      if (from !== undefined) await movePackage(dir, { ...move, from, to, days }, pnpm, get, now);
    return;
  }
  if (!VERSION.test(move.to))
    throw new PinsRefused(`${move.to} is not a version, so ${move.name} cannot move to it.`, 'other');
  const lockPath = join(dir, 'pnpm-lock.yaml');
  const before = await readFile(lockPath, 'utf8');
  const versions = lockedVersions(before, move.name);
  if (!versions.length) throw new PinsRefused(`The lockfile resolves no ${move.name}.`, 'other');
  // A copy on another major that the move does not name has no advisory this move fixes: it stays where it is.
  const itsOwn = (version: string) => version === move.from || lineOf(version) === lineOf(move.to);
  const own = versions.filter(itsOwn);
  // Already made: every copy is at the target or past it, or every copy of the move's own is, and there is one.
  const there = (list: string[]) => list.every((v) => compareVersions(v, move.to) >= 0);
  if (there(versions) || (own.length > 0 && there(own))) return;
  // A routine update is made once each manifest that names the package resolves the target, whatever a parent keeps.
  const imported = importedVersions(before, move.name);
  if (move.routine && imported.length > 0 && imported.every((each) => each.version === move.to)) return;
  if (!versions.includes(move.from)) {
    throw new PinsRefused(`The lockfile has ${move.name} at ${versions.join(', ')}, not at ${move.from}.`, 'other');
  }
  const manifests = await manifestsOf(dir);
  const named = manifests.some(({ json }) =>
    PINNED_FIELDS.some((field) => typeof json[field]?.[move.name] === 'string'),
  );
  if (move.routine && !named) {
    throw new PinsRefused(
      `No manifest names ${move.name}, and pnpm moves a package to an exact version only where one does: a routine update of it cannot be held to ${move.to}.`,
      'other',
    );
  }
  for (const { path, json } of manifests) {
    let moved = false;
    // A peer's range says what the package works with, and pins nothing: it is never moved.
    for (const field of PINNED_FIELDS) {
      const spec = json[field]?.[move.name];
      if (typeof spec !== 'string' || admits(spec, move.to)) continue;
      (json[field] as Record<string, string>)[move.name] = movedRange(spec, move.to);
      moved = true;
    }
    if (moved) await writeJson(join(dir, path), json);
  }
  // Every project of a workspace, when the checkout is one, so a nested project's copy moves too.
  const settings = await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf8').catch(() => '');
  const workspace = /^packages:/m.test(settings);
  const what = move.routine ? `${move.name}@${move.to}` : move.name;
  const early = await ownExclusions([{ name: move.name, version: move.to }], daysOf(move), get, now, pnpmAge(settings));
  // pnpm's own guards (a release younger than its age, a weaker provenance, a version it cannot record) refuse here.
  await pnpm(dir, [...early, 'update', ...(workspace ? ['--recursive'] : []), what, '--depth', 'Infinity']).catch(
    (error: unknown) => {
      throw toolRefused('pnpm', what, error);
    },
  );
  const after = await readFile(lockPath, 'utf8');
  if (move.routine) {
    // The manifests' copy alone is the move's: exactly the target, and a parent's copy where its range puts it.
    const got = [...new Set(importedVersions(after, move.name).map((each) => each.version))];
    // A release past the target, which pnpm took where it would not take the target: said with both releases, and
    // given with the refusal, for the move's issue to name.
    const past = got.filter((v) => compareVersions(v, move.to) > 0);
    if (past.length) {
      throw new PinsRefused(
        `pnpm resolved ${move.name} to ${past.join(', ')}, past the ${move.to} asked for: a routine update moves to the release the scan listed, and no further.`,
        'resolved',
        past,
      );
    }
    if (got.length !== 1 || got[0] !== move.to) {
      throw new PinsRefused(
        `${move.name} resolves to ${got.join(', ') || 'no version'} where a manifest names it, not to ${move.to}: a routine update moves to exactly the release the scan listed.`,
        'other',
      );
    }
    return;
  }
  const below = lockedVersions(after, move.name).filter((v) => itsOwn(v) && compareVersions(v, move.to) < 0);
  if (below.length) {
    // A target still inside the days pnpm was held to, with no shorter lane to let it in, is what kept the copy below
    // it: young, which waits, and no override's to mend. Only the line can meet it, where it has no days for the move.
    const { at: out, unanswered } = daysOf(move) >= WAITS.other ? await published(move.name, move.to, get) : {};
    if (out !== undefined && now - Date.parse(out) < WAITS.other * DAY_MS)
      throw young(`${move.name} ${move.to}`, out, move);
    // npm did not say when it published the target: young or an override's to mend, the step cannot tell, and asks
    // for no override it may not need. A later run is answered.
    if (unanswered)
      throw new PinsRefused(
        `${move.name} stays at ${below.join(', ')}, and npm did not answer when asked when it published ${move.to}: whether that is too young or the copy needs an override waits for a run that reads it.`,
        'unanswered',
      );
    const parents = below.flatMap((v) => parentsAt(after, move.name, v));
    throw new PinsHeld(
      'pnpm-workspace.yaml',
      `${move.name} stays at ${below.join(', ')}: ${parents.length ? parents.join(', ') : 'its parents'} admit no ${move.to}, so it needs an override in pnpm-workspace.yaml`,
      'override',
    );
  }
}

/**
 * When npm published a release (`at`), by its registry's own record of the package; and where that is not read,
 * whether because the registry did not answer (`unanswered`: no answer, a 5xx or a 429), which a later run may be
 * given, or because its answer names no such time.
 */
async function published(
  name: string,
  version: string,
  get: Get | undefined,
): Promise<{ at?: string; unanswered?: true }> {
  if (!get || !PACKAGE.test(name)) return {};
  let response: Response;
  try {
    response = await get(`${REGISTRY}${name.replace('/', '%2F')}`);
  } catch {
    return { unanswered: true };
  }
  if (!response.ok) return kindAt(response) === 'unanswered' ? { unanswered: true } : {};
  try {
    const time = ((await response.json()) as { time?: Record<string, unknown> } | null)?.time?.[version];
    return typeof time === 'string' && !Number.isNaN(Date.parse(time)) ? { at: time } : {};
  } catch {
    return {};
  }
}

/** Writes a manifest as pnpm does: two spaces, and the newline at the end it had. */
async function writeJson(path: string, json: unknown): Promise<void> {
  const text = await readFile(path, 'utf8');
  await writeFile(path, `${JSON.stringify(json, null, 2)}${text.endsWith('\n') ? '\n' : ''}`);
}

/** The platforms' file names a `SHASUMS256.txt` gives, with each checksum. */
export function shasums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split('\n')) {
    const m = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line.trim());
    if (m) sums.set(m[2] as string, m[1] as string);
  }
  return sums;
}

/**
 * `mise.lock`'s entry for Node, moved: its version, its specifiers where they name the version, and each platform's
 * download and the checksum `SHASUMS256.txt` gives it. Every other entry is as it was.
 */
export function nodeLockMoved(lock: string, from: string, to: string, sums: Map<string, string>): string {
  const entry = /^\[\[tools\.node\]\]\n[\s\S]*?(?=^\[\[|(?![\s\S]))/m.exec(lock);
  if (!entry) throw new PinsRefused('mise.lock has no entry for node.', 'other');
  if (!entry[0].includes(`version = "${from}"`)) throw new PinsRefused(`mise.lock's node is not ${from}.`, 'other');
  const sections = entry[0].replaceAll(from, to).split(/(?=^\[tools\.node\.)/m);
  const moved = sections.map((section) => {
    if (!section.startsWith('[tools.node.')) return section;
    const url = /^url = "https:\/\/nodejs\.org\/dist\/v[^/"]+\/([^/"]+)"$/m.exec(section);
    const sum = url && sums.get(url[1] as string);
    if (!sum)
      throw new PinsRefused(
        `Node ${to}'s SHASUMS256.txt has no checksum for ${url?.[1] ?? section.split('\n')[0]}.`,
        'other',
      );
    if (!/^checksum = "sha256:[0-9a-f]{64}"$/m.test(section))
      throw new PinsRefused(`mise.lock's ${section.split('\n')[0]} has no checksum to move.`, 'other');
    return section.replace(/^checksum = "sha256:[0-9a-f]{64}"$/m, `checksum = "sha256:${sum}"`);
  });
  return lock.replace(entry[0], moved.join(''));
}

/** A `FROM` line of a Dockerfile that pins an image by its tag and digest, in parts. */
const FROM =
  /^(\s*FROM\s+(?:--platform=\S+\s+)?)([^\s:@/]+(?::\d+)?(?:\/[^\s:@/]+)*):([\w][\w.-]{0,127})@(sha256:[0-9a-f]{64})(.*)$/i;

/** The Dockerfiles git tracks in a checkout. */
async function dockerfilesOf(dir: string): Promise<string[]> {
  const listed = await git(
    dir,
    'ls-files',
    '-z',
    '--',
    'Dockerfile',
    '**/Dockerfile',
    'Dockerfile.*',
    '**/Dockerfile.*',
    '*.Dockerfile',
    '**/*.Dockerfile',
  );
  return listed.split('\0').filter(Boolean);
}

/**
 * How the step learns the digest a tag of an image has: its registry's answer now (`digestOf`), or, where the step is
 * made again to be compared, the answer the one who made it first had (scripts/derive.ts).
 */
export type DigestOf = (image: string, tag: string) => Promise<string>;

/** The registry's answer now. */
const asRegistry =
  (get: Get): DigestOf =>
  (image, tag) =>
    digestOf(image, tag, get);

/**
 * Refuses a digest of an image its registry does not serve now under the image's own repository: the manifest is asked
 * for by the digest itself, by HEAD (no pull is counted), and the registry must name that digest in its answer. One
 * that is gone, that another repository alone has, or that the registry does not answer for, is refused.
 */
export async function servedAt(image: string, digest: string, get: Get): Promise<void> {
  const gone = (why: string, kind: RefusalKind = 'other') =>
    new PinsRefused(`Its registry no longer has ${image} at ${digest}, asked for by that digest (${why}).`, kind);
  let served: string;
  try {
    served = await digestOf(image, digest, get);
  } catch (error) {
    const said = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';
    // A registry that did not answer keeps its kind: the digest may be there for a later run.
    throw gone(
      /\((\d{3})\)\.$/.exec(said)?.[1] ?? (said.slice(0, 200) || 'no answer'),
      error instanceof PinsRefused && error.kind === 'unanswered' ? 'unanswered' : 'other',
    );
  }
  if (served !== digest) throw gone(`it answers with ${served}`);
}

/** The key of a tag's answer among those a step was given (`remembering`): `image:tag`. */
export const askedKey = (image: string, tag: string) => `${image}:${tag}`;

/**
 * A tag's digest from `asked` where it holds the tag's answer, and otherwise its registry's now, kept in `asked`: so a
 * step made again with the answers the first was given is given the same, and the first keeps each it was given.
 */
export function remembering(asked: Map<string, string> | undefined, get: Get): DigestOf {
  return async (image, tag) => {
    const known = asked?.get(askedKey(image, tag));
    if (known) return known;
    const answer = await digestOf(image, tag, get);
    asked?.set(askedKey(image, tag), answer);
    return answer;
  };
}

/** One tag of an image a step asked its registry for, and the digest it was given. */
export interface Asked {
  image: string;
  tag: string;
  digest: string;
}

/** The answers `remembering` kept, each as its image, tag and digest, in the order of their keys. */
export const askedList = (asked: Map<string, string>): Asked[] =>
  [...asked]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, digest]) => {
      const at = key.lastIndexOf(':');
      return { image: key.slice(0, at), tag: key.slice(at + 1), digest };
    });

/**
 * How the scan made a move, for the line's pin step to make it so: as of when (`at`, the scan's `judged`, an ISO time),
 * and with the digest the scan's step was given for each tag it asked (its artifact `pins`,
 * apps/factory/src/github/made.ts). The review gate makes the move again from the same (scripts/moves.ts).
 */
export interface MadeAs {
  at: string;
  asked: Asked[];
}

/** pnpm's own release age, in minutes, where its settings name none: a day. */
export const PNPM_RELEASE_AGE = 24 * 60;

/** A checkout's pnpm release age, in minutes: its `pnpm-workspace.yaml`'s `minimumReleaseAge`, or pnpm's own. */
export function pnpmAge(workspace: string): number {
  if (!/^minimumReleaseAge\b/m.test(workspace)) return PNPM_RELEASE_AGE;
  const set = /^minimumReleaseAge:\s*(\d+)\s*(?:#.*)?$/m.exec(workspace);
  if (!set) throw new PinsRefused("pnpm-workspace.yaml's minimumReleaseAge is not a number of minutes.", 'other');
  return Number(set[1]);
}

/**
 * pnpm, made to resolve as of a time, and to hold what it resolves to a routine update's days: told on its command
 * line, over any setting of the checkout's, to take no release younger at `asOf` (pnpm's `referenceTime`) than
 * `WAITS.other` days, or the checkout's own release age where that is longer. What the lockfile already holds is let
 * in by its name and version (`lockedEntries`), read as the file is when pnpm starts: pnpm holds every locked entry to
 * the age it is given, and `main` holds entries younger than these days, a fix merged on a shorter lane among them.
 * So the days hold everything a move resolves that the lockfile does not have, and one move of a group lets in what
 * the move before it wrote. pnpm's other checks of what is locked, its trust policy among them, stand.
 *
 * The scan and the line's pin step each make a move so, and the review gate makes it again as of the same time
 * (scripts/derive.ts): the same lockfile and the same time give the same command line, whenever it runs.
 */
export function pnpmAsOf(pnpm: Pnpm, asOf: number): Pnpm {
  return async (dir, args) => {
    const read = (file: string) =>
      readFile(join(dir, file), 'utf-8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
    const minutes = Math.max(pnpmAge(await read('pnpm-workspace.yaml')), WAITS.other * 24 * 60);
    await pnpm(dir, [
      `--config.minimum-release-age=${minutes}`,
      // Never a time to come: a scan's time is behind every run that uses it, and one ahead would loosen the days.
      `--config.reference-time=${new Date(Math.min(asOf, Date.now())).toISOString()}`,
      ...lockedEntries(await read('pnpm-lock.yaml')).map((entry) => `${EXCLUDE}${entry}`),
      ...args,
    ]);
  };
}

/**
 * Each `FROM` of a checkout's Dockerfiles that `change` gives a new tag, pinned again at that tag's digest (`digest`).
 * `change` gives back the tag a line's image and tag move to, or nothing to leave the line as it is.
 */
async function moveFroms(
  dir: string,
  change: (image: string, tag: string, digest: string) => { tag: string; digest?: string } | undefined,
  digest: DigestOf,
): Promise<number> {
  let moved = 0;
  // Each image's tag is asked of its registry once, so every line that names it is pinned to the same answer.
  const digests = new Map<string, Promise<string>>();
  for (const path of await dockerfilesOf(dir)) {
    const text = await readFile(join(dir, path), 'utf8');
    const lines = text.split('\n');
    for (const [i, line] of lines.entries()) {
      const m = FROM.exec(line);
      if (!m) continue;
      const [, start, image = '', tag = '', pinned = '', rest] = m;
      const next = change(image, tag, pinned);
      if (next === undefined) continue;
      const key = `${image}:${next.tag}`;
      if (!digests.has(key)) digests.set(key, next.digest ? Promise.resolve(next.digest) : digest(image, next.tag));
      lines[i] = `${start}${image}:${next.tag}@${await digests.get(key)}${rest}`;
      moved++;
    }
    const written = lines.join('\n');
    if (written !== text) await writeFile(join(dir, path), written);
  }
  return moved;
}

/** The exact Node release `mise.toml` pins, or nothing where it pins none, or a range. */
const pinnedNode = (miseToml: string) => /^node\s*=\s*"(\d+\.\d+\.\d+)"\s*$/m.exec(miseToml)?.[1];

/** The release `mise.lock`'s entry for Node is at, or nothing where it has none. */
const lockedNode = (lock: string) => /^\[\[tools\.node\]\]\nversion = "([^"]+)"$/m.exec(lock)?.[1];

/**
 * What of Node's move to `to` a checkout does not have, in words, or nothing where it has it all: `mise.lock`'s entry
 * at another release, or a `FROM` of a Node image, but `except`'s, that runs another, by the release its tag names or,
 * where its tag names none (distroless's `nonroot`), as the image at its digest does (`nodeInImage`).
 */
async function nodeBehind(dir: string, to: string, get: Get, except?: string): Promise<string | undefined> {
  const locked = lockedNode(await readFile(join(dir, 'mise.lock'), 'utf8'));
  if (locked !== to) return `mise.lock pins node at ${locked ?? 'no release'}, not ${to}.`;
  for (const path of await dockerfilesOf(dir)) {
    for (const line of (await readFile(join(dir, path), 'utf8')).split('\n')) {
      const [, , image = '', tag = '', pinned = ''] = FROM.exec(line) ?? [];
      if (!runsNode(image) || image === except) continue;
      const runs = /\d+\.\d+\.\d+/.exec(tag)?.[0] ?? (await nodeInImage(image, pinned, get));
      if (runs !== to) return `${path}'s ${image}:${tag} runs Node ${runs}, not ${to}.`;
    }
  }
  return undefined;
}

/**
 * The step's refusal of a release that has not waited its move's days (Node's, a tool's, or a fix's target that the
 * days pnpm was held to kept out).
 */
const young = (what: string, cameOut: string, move: Pick<Move, 'days'>) =>
  new PinsRefused(
    `${what} came out on ${cameOut}, within the ${daysOf(move)} ${daysOf(move) === 1 ? 'day' : 'days'} its move waits.`,
    'young',
  );

/**
 * Moves Node: `mise.toml`, `mise.lock`, and each `FROM` of a Node image, the build's to the version's own tag and the
 * runtime's, whose tag names no version, to the digest its tag has now; but `except`'s, which a base image's move pins
 * itself (`moveImage`). A checkout whose `mise.toml` pins the target already has the move, and writes nothing, when
 * every other pin is at the target too (`nodeBehind`). One that has part of it, a Dockerfile edited by hand or a revert
 * of part of a move, gets the rest, as the move from `from` writes it; and where the rest still leaves a pin behind (a
 * tag that names a third release), the move is refused, never taken for made.
 */
export async function moveNode(
  dir: string,
  move: Move,
  get: Get,
  now = Date.now(),
  except?: string,
  digest: DigestOf = asRegistry(get),
): Promise<void> {
  if (!VERSION.test(move.from) || !VERSION.test(move.to))
    throw new PinsRefused('Node moves from a version to a version.', 'other');
  const miseToml = await readFile(join(dir, 'mise.toml'), 'utf8');
  const pinned = pinnedNode(miseToml) === move.to;
  if (pinned && !(await nodeBehind(dir, move.to, get, except))) return;
  const pin = new RegExp(`^node\\s*=\\s*"${escaped(move.from)}"\\s*$`, 'm');
  if (!pinned && !pin.test(miseToml)) throw new PinsRefused(`mise.toml does not pin node at ${move.from}.`, 'other');
  const releases = (await json(get, 'https://nodejs.org/dist/index.json')) as { version: string; date: string }[];
  const release = releases.find((r) => r.version === `v${move.to}`);
  if (!release) throw new PinsRefused(`Node ${move.to} is not a release of nodejs.org's.`, 'other');
  if (now - Date.parse(release.date) < daysOf(move) * DAY_MS) throw young(`Node ${move.to}`, release.date, move);
  const lock = await readFile(join(dir, 'mise.lock'), 'utf8');
  const lockMoved =
    lockedNode(lock) === move.to
      ? undefined
      : nodeLockMoved(
          lock,
          move.from,
          move.to,
          shasums(await text(get, `https://nodejs.org/dist/v${move.to}/SHASUMS256.txt`)),
        );
  if (!pinned)
    await writeFile(
      join(dir, 'mise.toml'),
      miseToml.replace(pin, (line) => line.replace(move.from, move.to)),
    );
  if (lockMoved !== undefined) await writeFile(join(dir, 'mise.lock'), lockMoved);
  await moveFroms(
    dir,
    (image, tag) => {
      if (!runsNode(image) || image === except) return undefined;
      return { tag: tag.includes(move.from) ? tag.replace(move.from, move.to) : tag };
    },
    digest,
  );
  const left = pinned ? await nodeBehind(dir, move.to, get, except) : undefined;
  if (left) throw new PinsRefused(`Node's move to ${move.to} leaves a pin behind: ${left}`, 'other');
}

/**
 * Moves a base image: each `FROM` of it at `from` to `to`, a tag and its digest, once its registry serves that digest
 * under the image's own repository, asked for by the digest (`servedAt`). The tag need not serve it now: the scan lists
 * a move at the newest digest of the tag that has waited its days (`WAITS`, policy/vulnerabilities.ts),
 * which a tag rebuilt since no longer serves. What ties the digest to the tag is the scan alone: its sealed state
 * records that the tag served the digest and when, and the review gate makes the move from the same sealed
 * `moves.json`. A digest the registry does not have under that repository, or does not answer for, is refused. `from` is
 * what the image is pinned at now: a tag with its digest, or the tag alone, as the daily scan names a pin
 * (`moves.json`'s `from`), which then moves each `FROM` of the image at that tag, whatever its digest.
 *
 * An image that runs Node brings its Node with it, where `mise.toml` pins one release for every image of Node: when the
 * image at `to` runs another, Node moves to it first (`moveNode`), and the image is pinned at `to`. A Node behind the
 * one pinned is refused: a move goes forward.
 *
 * A checkout with no `FROM` of the image at `from` and at least one at `to`, its tag and its digest, has the move
 * already, and nothing is written; one with none at `from` and none at `to` is refused. A `FROM` of the image at any
 * other tag is another pin, with a move of its own (the scan lists pins by line): it is not this move's to make, and
 * is left alone here as it is when the move is made.
 */
export async function moveImage(
  dir: string,
  move: Move,
  get: Get,
  now = Date.now(),
  digest: DigestOf = asRegistry(get),
): Promise<void> {
  const [toTag, toDigest] = move.to.split('@');
  if (!toTag || !toDigest || !DIGEST.test(toDigest))
    throw new PinsRefused(`${move.to} is not a tag with its digest, so ${move.name} cannot move to it.`, 'other');
  await servedAt(move.name, toDigest, get);
  const pinned = runsNode(move.name)
    ? await readFile(join(dir, 'mise.toml'), 'utf8').then(pinnedNode, () => undefined)
    : undefined;
  if (pinned) {
    const runs = await nodeInImage(move.name, toDigest, get);
    if (compareVersions(runs, pinned) < 0)
      throw new PinsRefused(
        `${move.name}@${toDigest} runs Node ${runs}, behind the ${pinned} mise.toml pins.`,
        'other',
      );
    // The Node an image brings waits the image's own days.
    const node: Move = { ecosystem: 'node', name: 'node', from: pinned, to: runs, days: move.days };
    await moveNode(dir, node, get, now, move.name, digest);
  }
  let there = false;
  const moved = await moveFroms(
    dir,
    // The digest the registry was just asked for by itself, the move's: never a tag's answer now.
    (image, tag, pinned) => {
      if (image !== move.name) return undefined;
      if ((move.from.includes('@') ? `${tag}@${pinned}` : tag) === move.from) return { tag: toTag, digest: toDigest };
      if (tag === toTag && pinned === toDigest) there = true;
      return undefined;
    },
    digest,
  );
  if (!moved && !there) throw new PinsRefused(`No FROM pins ${move.name} at ${move.from}.`, 'other');
}

/**
 * Moves an image's library to the release its tag names (`v1.65.1-noble` is 1.65.1), the image's other half: every
 * package of it a manifest names, with `pnpm update <package>@<release>`, which moves its range there too and the rest of
 * the library with it, in every project of a workspace. Every copy the lockfile then resolves of any of its packages
 * must be at that release, or the move is refused. A lockfile that resolves none of them has nothing to move, and one
 * whose every copy is at the release has the move already.
 */
export async function moveLibrary(
  dir: string,
  image: string,
  tag: string,
  pnpm: Pnpm,
  days: number = WAITS.other,
  get?: Get,
  now = Date.now(),
): Promise<void> {
  const library = libraryOf(image);
  if (!library) return;
  const release = /^v?(\d+\.\d+\.\d+)(?![\d.])/.exec(tag)?.[1];
  if (!release)
    throw new PinsRefused(`${image}:${tag} names no release of its library, ${library.join(', ')}.`, 'other');
  const lockPath = join(dir, 'pnpm-lock.yaml');
  const copies = (lock: string) => library.flatMap((name) => lockedVersions(lock, name).map((v) => ({ name, v })));
  const before = copies(await readFile(lockPath, 'utf8').catch(() => ''));
  if (before.every(({ v }) => v === release)) return;
  const named = new Set(
    (await manifestsOf(dir)).flatMap(({ json }) =>
      PINNED_FIELDS.flatMap((field) => library.filter((name) => typeof json[field]?.[name] === 'string')),
    ),
  );
  if (!named.size)
    throw new PinsRefused(
      `No manifest names ${library.join(', ')}, so ${image}'s library cannot move to ${release}.`,
      'other',
    );
  const settings = await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf8').catch(() => '');
  const workspace = /^packages:/m.test(settings);
  // The whole library is one release, let in with its image where the image's days are fewer than a routine update's.
  const early = await ownExclusions(
    library.map((name) => ({ name, version: release })),
    days,
    get,
    now,
    pnpmAge(settings),
  );
  await pnpm(dir, [
    ...early,
    'update',
    ...(workspace ? ['--recursive'] : []),
    ...[...named].sort().map((n) => `${n}@${release}`),
  ]).catch((error: unknown) => {
    throw toolRefused(
      'pnpm',
      [...named]
        .sort()
        .map((n) => `${n}@${release}`)
        .join(' and '),
      error,
    );
  });
  const left = copies(await readFile(lockPath, 'utf8')).filter(({ v }) => v !== release);
  if (left.length)
    throw new PinsRefused(
      `${image}:${tag} is ${release}, and the lockfile keeps ${left.map(({ name, v }) => `${name}@${v}`).join(', ')}.`,
      'other',
    );
}

/** Runs mise in a checkout, as the factory's scan and review gate do. Injected so tests need no mise. */
export type Mise = (dir: string, args: string[]) => Promise<void>;

/**
 * Moves a tool mise pins: its entry's version in `mise.lock`, then `mise lock <tool>`, which writes that version's
 * download and checksum for each platform the lockfile keeps. Within the range `mise.toml` gives the tool, which is
 * left as it is: a version outside it is refused, as `mise upgrade` would not take it. Not before the release, on the
 * repository mise.lock's aqua backend names, and the newest upload of its downloads (`releasedAt`), are as old as
 * the days its move waits (`Move.days`, the scan's table): `mise.toml`'s `minimum_release_age` is `mise upgrade`'s
 * alone, which mise holds only its own resolution to, never a version written into the lockfile. A lockfile that already pins the target has the move, and nothing is written.
 */
export async function moveTool(
  dir: string,
  move: Move,
  mise: Mise | undefined,
  get: Get,
  now = Date.now(),
): Promise<void> {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(move.name))
    throw new PinsRefused(`${move.name} is not a tool's name in mise.`, 'other');
  if (!VERSION.test(move.from) || !VERSION.test(move.to))
    throw new PinsRefused(`A tool moves from a version to a version, not ${move.from} to ${move.to}.`, 'other');
  if (!mise) throw new PinsRefused(`The pin step runs no mise here, so ${move.name} cannot move.`, 'other');
  const path = join(dir, 'mise.lock');
  const lock = await readFile(path, 'utf8');
  const entry = new RegExp(`^\\[\\[tools\\.${escaped(move.name)}\\]\\]\\nversion = "([^"]+)"\\n`, 'm').exec(lock);
  if (!entry) throw new PinsRefused(`mise.lock has no entry for ${move.name}.`, 'other');
  if (entry[1] === move.to) return;
  if (entry[1] !== move.from)
    throw new PinsRefused(`mise.lock's ${move.name} is ${entry[1]}, not ${move.from}.`, 'other');
  const miseToml = await readFile(join(dir, 'mise.toml'), 'utf8');
  const range = new RegExp(`^${escaped(move.name)}\\s*=\\s*"([^"]+)"\\s*$`, 'm').exec(miseToml)?.[1];
  if (range === undefined) throw new PinsRefused(`mise.toml names no ${move.name}.`, 'other');
  if (move.to !== range && !move.to.startsWith(`${range}.`))
    throw new PinsRefused(`${move.name} ${move.to} is outside the range mise.toml gives it, ${range}.`, 'other');
  const next = lock.indexOf('\n[[', entry.index + 1);
  const section = lock.slice(entry.index, next < 0 ? undefined : next);
  const repository = /^backend = "aqua:([\w.-]+\/[\w.-]+)"$/m.exec(section)?.[1];
  if (!repository)
    throw new PinsRefused(`mise.lock names no repository for ${move.name}, so its release has no day.`, 'other');
  // As the scan reads a tool's releases (deadlines.ts's `toolReleases`): a published release, not a draft or a
  // prerelease, by its tag with or without its `v`, as old as its downloads (`releasedAt`).
  const releases = await json(get, `https://api.github.com/repos/${repository}/releases?per_page=100`);
  const release = (Array.isArray(releases) ? (releases as Record<string, unknown>[]) : []).find(
    (each) =>
      typeof each.tag_name === 'string' &&
      each.tag_name.replace(/^v/, '') === move.to &&
      each.draft !== true &&
      each.prerelease !== true,
  );
  const published = release && releasedAt(release);
  if (!published)
    throw new PinsRefused(`${move.name} ${move.to} is not a published release of ${repository}'s.`, 'other');
  if (now - Date.parse(published) < daysOf(move) * DAY_MS) throw young(`${move.name} ${move.to}`, published, move);
  await writeFile(path, lock.replace(entry[0], entry[0].replace(`"${move.from}"`, `"${move.to}"`)));
  await mise(dir, ['lock', move.name]).catch((error: unknown) => {
    throw toolRefused('mise', `${move.name}@${move.to}`, error);
  });
}

async function text(get: Get, url: string): Promise<string> {
  const response = await get(url);
  if (!response.ok) throw new PinsRefused(`${url}: ${response.status}`, kindAt(response));
  return response.text();
}

const json = async (get: Get, url: string): Promise<unknown> => JSON.parse(await text(get, url));

/** pnpm, as the pin step runs it: the image's own, with the registry, no scripts and no pnpmfile. */
export function pnpmIn(env: NodeJS.ProcessEnv): Pnpm {
  return async (dir, args) => {
    await exec('pnpm', [...PINNING, ...args], {
      cwd: dir,
      env: { ...env, ...OWN_PNPM, CI: 'true' },
      maxBuffer: 64 * 1024 * 1024,
    });
  };
}

/**
 * Runs `work` with the checkout's own `.npmrc` moved aside into the prepare pod's folder, and puts it back however
 * `work` ends, so pnpm reads none of its settings and the step's patch shows none of it moved.
 */
async function withoutNpmrc<T>(dir: string, aside: string, work: () => Promise<T>): Promise<T> {
  const npmrc = join(dir, '.npmrc');
  // Copied, not renamed: the checkout and the pod's own folder are volumes of their own.
  const moved = await copyFile(npmrc, aside).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
  if (moved) await rm(npmrc);
  try {
    return await work();
  } finally {
    if (moved) {
      await copyFile(aside, npmrc);
      await rm(aside);
    }
  }
}

/** What the step needs to run: pnpm, a way to the registries, and a folder of its own for what it moves aside. */
export interface PinTools {
  pnpm: Pnpm;
  get: Get;
  /** The prepare pod's own folder, which the agent never sees. */
  aside: string;
  now?: number;
  /** mise, for a tool's move: given by the factory's scan and review gate alone. */
  mise?: Mise;
  /** How a tag's digest is learnt: its registry's answer now when not given (scripts/derive.ts gives another). */
  digestOf?: DigestOf;
  /**
   * Whether the checkout's own workspace projects may be named (`workspace:`, and `link:` in the lockfile): the
   * factory's `main`, which its scan and review gate check out, and never a checkout an agent may have written.
   */
  workspace?: boolean;
}

/**
 * Writes every pin of a move in the checkout, as a change not yet committed. Refuses a checkout whose manifests name
 * anything but the registry's versions, before pnpm runs, and a lockfile after it that resolves anything else.
 */
export async function writePins(dir: string, move: Move, tools: PinTools): Promise<void> {
  const digest = tools.digestOf ?? asRegistry(tools.get);
  if (move.ecosystem === 'node') return moveNode(dir, move, tools.get, tools.now, undefined, digest);
  if (move.ecosystem === 'tool') return moveTool(dir, move, tools.mise, tools.get, tools.now);
  const workspace = tools.workspace ?? false;
  const withPnpm = async (work: () => Promise<void>) => {
    await refuseUnlessRegistry(dir, workspace);
    await withoutNpmrc(dir, join(tools.aside, 'checkout.npmrc'), work);
    await refuseUnlessRegistryLock(dir, workspace);
  };
  if (move.ecosystem === 'docker') {
    await moveImage(dir, move, tools.get, tools.now, digest);
    // An image one release with a library brings it: the lockfile's copies, to the release its tag names.
    if (libraryOf(move.name)) {
      const tag = move.to.split('@')[0] ?? '';
      await withPnpm(() => moveLibrary(dir, move.name, tag, tools.pnpm, daysOf(move), tools.get, tools.now));
    }
    return;
  }
  await withPnpm(() => movePackage(dir, move, tools.pnpm, tools.get, tools.now));
}

async function refuseUnlessRegistry(dir: string, workspace = false): Promise<void> {
  const refused = notFromRegistry(await manifestsOf(dir), workspace);
  if (refused.length)
    throw new PinsRefused(
      `Only versions from the registry are pinned, and the manifests name ${refused.join('; ')}.`,
      'other',
    );
}

async function refuseUnlessRegistryLock(dir: string, workspace = false): Promise<void> {
  const lines = registryOnly(await readFile(join(dir, 'pnpm-lock.yaml'), 'utf8'), workspace);
  if (lines.length)
    throw new PinsRefused(
      `The lockfile resolves something not from the registry: ${lines.slice(0, 5).join('; ')}.`,
      'other',
    );
}

/** Whether a path is one of `entries`: a file at any depth by its name, or under a folder ending in `/`. */
const among = (path: string, entries: readonly string[]) =>
  entries.some((entry) => {
    if (entry.endsWith('/')) return path.startsWith(entry) || path.includes(`/${entry}`);
    // A `*` in a name is any characters but a slash: `pnpm-lock.*.yaml`, pnpm's lockfile for a branch.
    const name = new RegExp(`(^|/)${entry.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*')}$`);
    return name.test(path);
  });

/** The files a unified diff changes, by its `diff --git` headers. */
export const changedIn = (patch: string): string[] =>
  [...patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].flatMap(([, a = '', b = '']) => (a === b ? [a] : [a, b]));

/** Whether a patch changes a manifest, so the pin step writes the lockfile after it. */
export const changesManifest = (patch: string): boolean =>
  changedIn(patch).some((path) => path === 'package.json' || path.endsWith('/package.json'));

/**
 * Writes the lockfile for the manifests a coder's patch changed, on a checkout that has the patch applied on the
 * pins, as a change not yet committed. Refuses a patch that changes a lockfile or pnpm's settings, or what in a
 * manifest overrides resolution, and a manifest that names anything but the registry's versions.
 */
export async function writeLockfile(dir: string, change: string, tools: PinTools): Promise<void> {
  const touched = changedIn(change).filter((path) => among(path, [...LOCKFILES, ...PNPM_SETTINGS]));
  if (touched.length)
    throw new PinsRefused(
      `The change writes ${touched.join(', ')}, which only the pin step writes, or no step does.`,
      'other',
    );
  const before = await manifestsOf(dir);
  // Into the index too, so a manifest the change adds is one `manifestsOf` reads and refuses as any other, and the
  // files it changed are git's to say, whatever its headers look like.
  // The checkout's files were given the seed's time (`prepare.ts`): the index learns it first, or git takes them for changed.
  await git(dir, 'update-index', '-q', '--refresh').catch(() => {});
  await gitInput(change, dir, 'apply', '--index', '--whitespace=nowarn', '-');
  const applied = (await git(dir, 'diff', '--cached', '--name-only', '-z', '--no-renames', 'HEAD'))
    .split('\0')
    .filter((path) => path && among(path, [...LOCKFILES, ...PNPM_SETTINGS]));
  if (applied.length)
    throw new PinsRefused(
      `The change writes ${applied.join(', ')}, which only the pin step writes, or no step does.`,
      'other',
    );
  const after = await manifestsOf(dir);
  for (const { path, json } of after) {
    const was = before.find((m) => m.path === path)?.json ?? {};
    const changed = RESOLUTION_FIELDS.filter((field) => JSON.stringify(was[field]) !== JSON.stringify(json[field]));
    if (changed.length)
      throw new PinsRefused(
        `The change moves ${changed.join(', ')} in ${path}, which overrides how pnpm resolves.`,
        'other',
      );
  }
  await refuseUnlessRegistry(dir);
  await withoutNpmrc(dir, join(tools.aside, 'checkout.npmrc'), () => tools.pnpm(dir, ['install']));
  await refuseUnlessRegistryLock(dir);
}

/**
 * The pin step: every pin of a dependency's move, and the lockfile after a change to a manifest, written by a step that
 * runs no agent, on a fresh checkout, where the internet can be reached; the coder, which reaches no registry, never
 * writes a lockfile. In the scan's pins job (`writePins`) it writes a move: a package under the checkout's seven days
 * as of the scan's time (`pnpmAsOf`), Node, a base image, or a tool mise pins. After a coder's step that changed a
 * `package.json` (`writeLockfile`), it prints only the lockfile's change, from `pnpm install --lockfile-only`.
 *
 * pnpm runs here on manifests an agent may have written, with egress, so it runs no lifecycle script and no pnpmfile,
 * reads no `.npmrc` of the checkout's, and the pod holds no secret. A dependency that is not a registry's version is
 * refused before pnpm runs (`registryRange`), a lockfile that resolves anything else after (`registryOnly`), and so is
 * a change from the coder to pnpm's settings or to what overrides resolution. The factory's scan uses it too.
 */
import { execFile } from 'node:child_process';
import { copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import * as POLICY from '../../../policy/vulnerabilities.ts';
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
import { compareVersions, fixFor, lineOf, numbersOf } from '../../factory/src/vulnerabilities/versions.ts';
import { git, gitInput } from './git.ts';

const waitDays: number = typeof POLICY.waitDays === 'number' ? POLICY.waitDays : 7; // main's, else seven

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
  /** A package's fixed versions, one list for each advisory the move clears; absent, `to` stands for them. */
  fixed?: readonly (readonly string[])[] | undefined;
}

const DAY_MS = 86_400_000;

/** A terminal's colour codes: an escape, a bracket, numbers and a letter. */
const COLOURS = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');

/** The most of a tool's own reason a refusal keeps. */
const MOST_REASON = 300;

/**
 * Why pnpm or mise failed, in its own words and one line: the last cause its report gives, unwrapped. pnpm draws its
 * causes as a tree wrapped at about 76 columns, mid-word too (`High-`, `risk`); the command line, the advice (`help:`),
 * the tree's marks and a bare `Failed to resolve dependency:` are left out.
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
 * The kind of a refusal of pnpm's, from its reason (`toolReason`), by the words of its guards: `trustPolicy`'s `trust
 * downgrade`, `allowBuilds`'s `build scripts were ignored`, and `minimumReleaseAge`'s `constraint` or `cutoff`.
 */
export function pnpmKind(reason: string): RefusalKind {
  if (/\btrust downgrade\b|\bERR_PNPM_TRUST_DOWNGRADE\b/.test(reason)) return 'provenance';
  if (/ build scripts were ignored\b| under allowBuilds\b|\bERR_PNPM_IGNORED_BUILDS\b/.test(reason)) return 'script';
  if (/\bminimumReleaseAge (?:constraint|cutoff)\b/.test(reason)) return 'young';
  return 'other';
}

/** What pnpm and mise say when a registry, or the way to it, did not answer: a 5xx, a 429, or no connection. */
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

/** Whether a tool's failure says a registry did not answer, anywhere in its report: the last cause may not name it. */
export function unansweredIn(error: unknown): boolean {
  const failed = error as { stderr?: unknown; stdout?: unknown; message?: unknown } | null;
  const said = [failed?.stderr, failed?.stdout, failed?.message ?? String(error)]
    .map((each) => (typeof each === 'string' ? each : ''))
    .join('\n')
    .replace(COLOURS, '');
  return NO_ANSWER.test(said);
}

/**
 * A refusal of pnpm's or mise's: one line with the tool's own reason, never the command line, and its kind: pnpm's
 * guard (`pnpmKind`), else `unanswered` (`unansweredIn`), else mise's `lock`. The step's own refusals pass as they are.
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

/** The move needs a file only Martin may change: the work item waits for him. To the scan, a refusal of its kind. */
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

/** The kind of refusal the step gave, with the releases pnpm took past a named package's target; else `other`. */
export function refusalOf(error: unknown): { kind: RefusalKind; past?: readonly string[] } {
  if (error instanceof PinsHeld) return { kind: error.kind };
  if (!(error instanceof PinsRefused)) return { kind: 'other' };
  return { kind: error.kind, ...(error.past ? { past: error.past } : {}) };
}

/** pnpm runs as itself, never a version the checkout names, and npm's registry is on its command line. */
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
 * Whether a manifest's spec is a range of the registry's versions (comparators joined by spaces or `||`, or `*`), never
 * a tarball, git, an alias, a `file:`, `link:`, URL or dist-tag; with `workspace`, `workspace:*` and the like too.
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
 * Every dependency or override the manifests name by a spec that is no range of the registry's (`registryRange`); with
 * `workspace`, a dependency may name a workspace project, an override never.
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

/** The versions a pnpm lockfile's `importers:` resolve a package at: the manifests' copies. */
export function importedVersions(lock: string, name: string): string[] {
  const lines = lock.split('\n');
  const entry = new RegExp(`^ {6}'?${escaped(name)}'?:\\s*$`);
  const out: string[] = [];
  let importers = false;
  for (const [at, line] of lines.entries()) {
    if (/^\S/.test(line)) importers = line.trimEnd() === 'importers:';
    if (!importers || !entry.test(line)) continue;
    const version = /^ {8}version:\s*'?([^\s'(]+)/m.exec(`${lines[at + 1]}\n${lines[at + 2]}`)?.[1];
    if (version) out.push(version);
  }
  return out;
}

/** The packages whose dependencies resolve `name` at `version`, from a pnpm lockfile's `snapshots:`: its parents. */
export function parentsAt(lock: string, name: string, version: string): string[] {
  const [, ...after] = lock.split(/^snapshots:$/m);
  const snapshots = after.join('\n');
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

/** Whether a manifest's range admits a version, for the ranges the step moves: `^`, `~` or exact; any other refused. */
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

/** The same range, moved to a version: its operator kept, so it never admits a major the version does not need. */
export const movedRange = (spec: string, version: string): string =>
  `${/^[\^~]?/.exec(spec.trim())?.[0] ?? ''}${version}`;

/** The flag that lets one release in whatever its age: by its name and its version, and no other release of it. */
const EXCLUDE = '--config.minimum-release-age-exclude=';

/** A lockfile's key for a package: its name as the registry has it, at one version, and nothing a flag could widen. */
const LOCKED = /^(?:@[A-Za-z0-9][\w.-]*\/)?[A-Za-z0-9][\w.-]*@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Every entry a pnpm lockfile holds, as `name@version`, each once, sorted by code unit: the keys under each `packages:`
 * heading (the file is two documents, the package manager's own first). Each becomes an exclusion of one release
 * (`pnpmAsOf`), so a key that is not one package at one version is refused, never passed on.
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

/** The copies below the fix on their own line, each with that fix (`fixFor`), for every advisory. */
const unfixed = (versions: readonly string[], fixed: readonly (readonly string[])[]) =>
  versions.flatMap((version) =>
    fixed.flatMap((each) => {
      const fix = fixFor(version, each);
      return fix !== undefined && compareVersions(version, fix) < 0 ? [{ version, fix }] : [];
    }),
  );

/**
 * Moves a package, as pnpm allows. One a manifest names moves to exactly the target (`pnpm update <name>@<to>`) in
 * each project but those whose range is on another line (`namingProjects`), and the manifests' copies
 * (`importedVersions`) end there or the move is refused. One only a parent brings, pnpm moves to the newest release
 * its parents admit (`pnpm update <name>`), and each copy on the move's own lines (the target's major, or below 1.0 its minor, or `from`) must reach its line's fix,
 * or the work item waits for an override.
 */
export async function movePackage(dir: string, move: Move, pnpm: Pnpm): Promise<void> {
  // A package at two versions: each copy to the target on its own line, the older line first.
  const tos = move.to.split(',').map((each) => each.trim());
  const froms = move.from.split(',').map((each) => each.trim());
  if (tos.length > 1 || froms.length > 1) {
    const copies = [...tos].sort(compareVersions).map((to) => {
      if (!VERSION.test(to))
        throw new PinsRefused(`${to} is not a version, so ${move.name} cannot move to it.`, 'other');
      return { to, from: froms.find((each) => VERSION.test(each) && lineOf(each) === lineOf(to)) };
    });
    // With no copy on any target's line, the move is refused.
    const unmet = copies.find((each) => each.from === undefined);
    if (unmet && copies.every((each) => each.from === undefined))
      throw new PinsRefused(`${move.name} is at no version on the line of ${unmet.to}: ${move.from}.`, 'other');
    for (const { to, from } of copies) if (from !== undefined) await movePackage(dir, { ...move, from, to }, pnpm);
    return;
  }
  if (!VERSION.test(move.to))
    throw new PinsRefused(`${move.to} is not a version, so ${move.name} cannot move to it.`, 'other');
  const lockPath = join(dir, 'pnpm-lock.yaml');
  const before = await readFile(lockPath, 'utf8');
  const versions = lockedVersions(before, move.name);
  if (!versions.length) throw new PinsRefused(`The lockfile resolves no ${move.name}.`, 'other');
  const fixed = move.fixed ?? [[move.to]];
  const isOwn = (v: string) => v === move.from || lineOf(v) === lineOf(move.to);
  const own = (lock: string) => lockedVersions(lock, move.name).filter(isOwn);
  const imported = (lock: string) => [...new Set(importedVersions(lock, move.name))].filter(isOwn);
  // Named where the manifests' own copy is on the move's line: a copy only a parent brings is pnpm's to place.
  const named = imported(before).length > 0;
  const fixedAll = (lock: string) => own(lock).length > 0 && !unfixed(own(lock), fixed).length;
  // Already made: every copy is at or past the target, or each copy on the move's line at its fix (the manifests' at
  // the target).
  if (versions.every((v) => compareVersions(v, move.to) >= 0)) return;
  if (fixedAll(before) && (!named || imported(before).join() === move.to)) return;
  if (!versions.includes(move.from))
    throw new PinsRefused(`The lockfile has ${move.name} at ${versions.join(', ')}, not at ${move.from}.`, 'other');
  const where = named ? await namingProjects(dir, move) : await recursive(dir);
  const what = named ? `${move.name}@${move.to}` : move.name;
  // pnpm's own guards (a release younger than its age, a weaker provenance, a version it cannot record) refuse here.
  await pnpm(dir, ['update', ...where, what, '--depth', 'Infinity']).catch((error: unknown) => {
    throw toolRefused('pnpm', what, error);
  });
  const after = await readFile(lockPath, 'utf8');
  if (named) {
    const got = imported(after);
    // A release past the target, given with the refusal for the move's issue to name.
    const past = got.filter((v) => compareVersions(v, move.to) > 0);
    if (past.length)
      throw new PinsRefused(
        `pnpm resolved ${move.name} to ${past.join(', ')}, past the ${move.to} asked for: a move goes to the release the scan listed, and no further.`,
        'resolved',
        past,
      );
    if (got.join() !== move.to)
      throw new PinsRefused(
        `${move.name} resolves to ${got.join(', ') || 'no version'} where a manifest names it, not to ${move.to}: a move goes to exactly the release the scan listed.`,
        'other',
      );
  }
  // The whole move waits for an override where a copy falls short: a parent's range keeps it there.
  const short = unfixed(own(after), fixed);
  if (short.length) {
    const said = short.map(({ version, fix }) => {
      const parents = parentsAt(after, move.name, version);
      return `${version}, below its fix ${fix}: ${parents.length ? parents.join(', ') : 'its parents'} admit no newer`;
    });
    throw new PinsHeld(
      'pnpm-workspace.yaml',
      `${move.name} stays at ${said.join('; ')}, so it needs an override in pnpm-workspace.yaml`,
      'override',
    );
  }
}

/**
 * Each range of the package a manifest names on the move's line, admitting `from`, moved to admit the target, its
 * operator kept; and how pnpm is to run: in a workspace, `--recursive`, so a parent's copy in any project moves too, but
 * for each project whose range is on another line, admitting neither `from` nor the target, which is left as it is:
 * `pnpm update -r <name>@<to>` would rewrite it to the target too. A peer's range pins nothing: it is never moved.
 */
async function namingProjects(dir: string, move: Move): Promise<string[]> {
  const others: string[] = [];
  for (const { path, json } of await manifestsOf(dir)) {
    let [names, online, moved] = [false, false, false];
    for (const field of PINNED_FIELDS) {
      const spec = json[field]?.[move.name];
      if (typeof spec !== 'string') continue;
      names = true;
      if (!(admits(spec, move.from) || admits(spec, move.to))) continue;
      online = true;
      if (admits(spec, move.to)) continue;
      (json[field] as Record<string, string>)[move.name] = movedRange(spec, move.to);
      moved = true;
    }
    if (moved) await writeJson(join(dir, path), json);
    if (names && !online) others.push(dirname(path) === '.' ? '--filter=!.' : `--filter=!./${dirname(path)}`);
  }
  const workspace = await recursive(dir);
  return workspace.length ? [...workspace, ...others] : [];
}

/** `--recursive` where the checkout is a workspace, so a nested project's copy moves too. */
const recursive = async (dir: string): Promise<string[]> =>
  /^packages:/m.test(await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf8').catch(() => '')) ? ['--recursive'] : [];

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

/** `mise.lock`'s entry for Node moved: its version, and each platform's download with its checksum from `sums`. */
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
const DOCKERFILES = ['Dockerfile', 'Dockerfile.*', '*.Dockerfile'].flatMap((name) => [name, `**/${name}`]);
const dockerfilesOf = async (dir: string): Promise<string[]> =>
  (await git(dir, 'ls-files', '-z', '--', ...DOCKERFILES)).split('\0').filter(Boolean);

/** How the step learns a tag's digest: its registry's answer now, or the first maker's (scripts/derive.ts). */
export type DigestOf = (image: string, tag: string) => Promise<string>;

/** The registry's answer now. */
const asRegistry =
  (get: Get): DigestOf =>
  (image, tag) =>
    digestOf(image, tag, get);

/**
 * Refuses a digest its registry does not serve now under the image's own repository, asked for by the digest itself
 * (HEAD, so no pull is counted): one that is gone, that another repository alone has, or that is not answered for.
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

/** A tag's digest from `asked` where it holds one, else its registry's now, kept in `asked` for a step made again. */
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
 * Refuses a workspace's `minimumReleaseAgeExclude` that lets in more than one package at one version an entry: a name
 * alone, a pattern or a range would let in every young release it matches. Each entry is a line of its block list.
 */
export function refuseWideExclusions(workspace: string): void {
  const wide = (what: string) =>
    new PinsRefused(
      `pnpm-workspace.yaml's minimumReleaseAgeExclude lets in ${what}, which is not one package at one version.`,
      'other',
    );
  let block = false;
  for (const line of workspace.split('\n')) {
    const text = line.replace(/(^|\s)#.*$/, '').trimEnd();
    if (!text) continue;
    // Only the next key at the top ends the block: an entry may start at the line's start, and a comment anywhere.
    if (/^[^\s-]/.test(text)) {
      block = /^minimumReleaseAgeExclude\s*:/.test(text);
      const inline = text.replace(/^minimumReleaseAgeExclude\s*:\s*/, '');
      if (block && inline) throw wide(inline);
      continue;
    }
    if (!block) continue;
    const entry = /^\s*-\s+(?:"([^"]*)"|'([^']*)'|([^"'\s][^"']*))$/.exec(text);
    const key = entry?.slice(1).find((each) => each !== undefined);
    if (key === undefined || !LOCKED.test(key)) throw wide(JSON.stringify(key ?? text.trim()));
  }
}

/**
 * pnpm, as of the scan's time (`asOf`, never ahead of now), under the checkout's own `minimumReleaseAge`, strictly: under
 * `waitDays` is refused, and so is an exclusion wider than one release (`refuseWideExclusions`). What the lockfile
 * holds is let in (`lockedEntries`): an entry merged after the scan may be younger. pnpm's other checks stand. The same lockfile and time give the same command line, so the gate makes the move
 * again exactly (scripts/derive.ts).
 */
export function pnpmAsOf(pnpm: Pnpm, asOf: number): Pnpm {
  return async (dir, args) => {
    const read = (file: string) =>
      readFile(join(dir, file), 'utf-8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
    const workspace = await read('pnpm-workspace.yaml');
    const age = pnpmAge(workspace);
    if (!(age >= waitDays * 24 * 60))
      throw new PinsRefused(
        `pnpm-workspace.yaml holds a release to ${age} minutes, fewer than the ${waitDays} days every move waits.`,
        'other',
      );
    refuseWideExclusions(workspace);
    await pnpm(dir, [
      `--config.reference-time=${new Date(Math.min(asOf, Date.now())).toISOString()}`,
      // Where a range admits no release old enough, pnpm fails rather than take a younger one.
      '--config.minimum-release-age-strict=true',
      ...lockedEntries(await read('pnpm-lock.yaml')).map((entry) => `${EXCLUDE}${entry}`),
      ...args,
    ]);
  };
}

/** Each `FROM` of a checkout's Dockerfiles that `change` gives a new tag, pinned again at that tag's digest. */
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
 * What of Node's move to `to` a checkout does not have, in words: `mise.lock` at another release, or a `FROM` of a Node
 * image but `except`'s that runs another, by its tag or, where the tag names none (`nonroot`), by the image itself.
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

/** Refuses a Node or a tool's release that came out (`at`) within the wait: pnpm holds a package's, not these. */
function refuseYoung(what: string, at: string, now: number): void {
  if (!(now - Date.parse(at) >= waitDays * DAY_MS))
    throw new PinsRefused(`${what} came out on ${at}, within the ${waitDays} days every move waits.`, 'young');
}

/**
 * Moves Node: `mise.toml`, `mise.lock`, and each `FROM` of a Node image but `except`'s (which `moveImage` pins), to the
 * version's own tag or, where the tag names none, the digest it has now. A checkout with all of it writes nothing; one
 * with part of it gets the rest, and one whose rest still leaves a pin behind is refused, never taken for made.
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
  refuseYoung(`Node ${move.to}`, release.date, now);
  const lock = await readFile(join(dir, 'mise.lock'), 'utf8');
  const sums =
    lockedNode(lock) === move.to ? undefined : await text(get, `https://nodejs.org/dist/v${move.to}/SHASUMS256.txt`);
  const lockMoved = sums === undefined ? undefined : nodeLockMoved(lock, move.from, move.to, shasums(sums));
  if (!pinned)
    await writeFile(
      join(dir, 'mise.toml'),
      miseToml.replace(pin, (line) => line.replace(move.from, move.to)),
    );
  if (lockMoved !== undefined) await writeFile(join(dir, 'mise.lock'), lockMoved);
  const ofNode = (image: string, tag: string) =>
    runsNode(image) && image !== except ? { tag: tag.replace(move.from, move.to) } : undefined;
  await moveFroms(dir, ofNode, digest);
  const left = pinned ? await nodeBehind(dir, move.to, get, except) : undefined;
  if (left) throw new PinsRefused(`Node's move to ${move.to} leaves a pin behind: ${left}`, 'other');
}

/**
 * Moves a base image: each `FROM` of it at `from` (a tag with its digest, or the tag alone, as the scan names a pin) to
 * `to`, a tag and its digest, once its registry serves that digest under the image's own repository (`servedAt`). The
 * tag need not serve it now: the scan's sealed state ties the digest to the tag, and the review gate makes the move
 * from the same. An image that runs Node brings its Node: where the image at `to` runs another than `mise.toml` pins,
 * Node moves to it first (`moveNode`); one behind the pin is refused. A checkout with no `FROM` of the image at `from`
 * and one at `to` has the move already; one with neither is refused. A `FROM` at another tag is another pin's move.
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
    await moveNode(dir, { ecosystem: 'node', name: 'node', from: pinned, to: runs }, get, now, move.name, digest);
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
 * Moves an image's library to the release its tag names (`v1.65.1-noble` is 1.65.1): every package of it a manifest
 * names, with `pnpm update <package>@<release>`, in every project of a workspace. Every copy the lockfile then
 * resolves of any of its packages must be at that release. A lockfile that resolves none has nothing to move.
 */
export async function moveLibrary(dir: string, image: string, tag: string, pnpm: Pnpm): Promise<void> {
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
  const what = [...named].sort().map((n) => `${n}@${release}`);
  await pnpm(dir, ['update', ...(await recursive(dir)), ...what]).catch((error: unknown) => {
    throw toolRefused('pnpm', what.join(' and '), error);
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
 * Moves a tool mise pins: its entry's version in `mise.lock`, then `mise lock <tool>`, which writes each platform's
 * download and checksum. The old checksums go first: mise can keep a download that has one (kubectl's) at any version.
 * Within the range `mise.toml` gives it. Not before the release on the repository mise.lock's aqua backend names, and
 * its newest upload (`releasedAt`), have waited: mise's `minimum_release_age` holds only its own resolution.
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
  const section = lock.slice(entry.index).split(/\n(?=\[\[)/)[0] ?? '';
  const repository = /^backend = "aqua:([\w.-]+\/[\w.-]+)(?:\/[\w.-]+)*"$/m.exec(section)?.[1];
  if (!repository)
    throw new PinsRefused(`mise.lock names no repository for ${move.name}, so its release has no day.`, 'other');
  // As the scan reads them: published, no draft or prerelease, by its tag with or without `v`, dated by its downloads.
  const releases = await json(get, `https://api.github.com/repos/${repository}/releases?per_page=100`);
  const release = (Array.isArray(releases) ? (releases as Record<string, unknown>[]) : []).find(
    (each) => String(each.tag_name).replace(/^v/, '') === move.to && each.draft !== true && each.prerelease !== true,
  );
  const published = release && releasedAt(release);
  if (!published)
    throw new PinsRefused(`${move.name} ${move.to} is not a published release of ${repository}'s.`, 'other');
  refuseYoung(`${move.name} ${move.to}`, published, now);
  const moved = section.replace(`"${move.from}"`, `"${move.to}"`).replace(/^checksum = .*\n/gm, '');
  await writeFile(path, lock.replace(section, moved));
  await mise(dir, ['lock', move.name]).catch((error: unknown) => {
    throw toolRefused('mise', `${move.name}@${move.to}`, error);
  });
}

/** Moves pnpm where a manifest names it (`packageManager`): its lockfile record by pnpm, its manifests at that checksum. */
async function movePnpm(dir: string, to: string, pnpm: Pnpm): Promise<void> {
  const named = (await manifestsOf(dir)).filter(({ json }) => /^pnpm@/.test(String(json.packageManager)));
  if (!named.length) return;
  await pnpm(dir, ['self-update', to]).catch((error: unknown) => {
    throw toolRefused('pnpm', `pnpm@${to}`, error);
  });
  const lock = await readFile(join(dir, 'pnpm-lock.yaml'), 'utf8');
  const sum = new RegExp(String.raw`^ {2}pnpm@${escaped(to)}:\n {4}resolution: \{integrity: sha512-([\w+/=]+)\}`, 'm');
  const hex = Buffer.from(sum.exec(lock)?.[1] ?? '', 'base64').toString('hex');
  if (hex.length !== 128) throw new PinsRefused(`The lockfile holds no checksum of pnpm ${to}.`, 'other');
  const manager = `"packageManager": "pnpm@${to}+sha512.${hex}"`;
  for (const file of named.map(({ path }) => join(dir, path)))
    await writeFile(file, (await readFile(file, 'utf8')).replace(/"packageManager": "pnpm@[^"]*"/, manager));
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

/** Runs `work` with the checkout's `.npmrc` moved aside (copied: another volume), and put back however it ends. */
async function withoutNpmrc<T>(dir: string, aside: string, work: () => Promise<T>): Promise<T> {
  const npmrc = join(dir, '.npmrc');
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
  /** Whether its workspace projects may be named: the factory's `main` alone, never a checkout an agent wrote. */
  workspace?: boolean;
}

/** Writes every pin of a move, uncommitted; with pnpm, only between the registry's checks of the manifests and lock. */
export async function writePins(dir: string, move: Move, tools: PinTools): Promise<void> {
  const digest = tools.digestOf ?? asRegistry(tools.get);
  if (move.ecosystem === 'node') return moveNode(dir, move, tools.get, tools.now, undefined, digest);
  const withPnpm = async (work: () => Promise<void>) => {
    await refuseUnlessRegistry(dir, tools.workspace);
    await withoutNpmrc(dir, join(tools.aside, 'checkout.npmrc'), work);
    await refuseUnlessRegistryLock(dir, tools.workspace);
  };
  if (move.ecosystem === 'tool') {
    await moveTool(dir, move, tools.mise, tools.get, tools.now);
    if (move.name === 'pnpm') await withPnpm(() => movePnpm(dir, move.to, tools.pnpm));
    return;
  }
  if (move.ecosystem === 'docker') {
    await moveImage(dir, move, tools.get, tools.now, digest);
    if (libraryOf(move.name)) {
      const tag = move.to.split('@')[0] ?? '';
      await withPnpm(() => moveLibrary(dir, move.name, tag, tools.pnpm));
    }
    return;
  }
  await withPnpm(() => movePackage(dir, move, tools.pnpm));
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
  const refuseWritten = (paths: string[]) => {
    const written = paths.filter((path) => path && among(path, [...LOCKFILES, ...PNPM_SETTINGS]));
    if (written.length)
      throw new PinsRefused(
        `The change writes ${written.join(', ')}, which only the pin step writes, or no step does.`,
        'other',
      );
  };
  refuseWritten(changedIn(change));
  const before = await manifestsOf(dir);
  // Into the index, so the files it changed are git's to say, whatever its headers look like. The checkout's files
  // have the seed's time (`prepare.ts`): the index learns it first, or git takes them for changed.
  await git(dir, 'update-index', '-q', '--refresh').catch(() => {});
  await gitInput(change, dir, 'apply', '--index', '--whitespace=nowarn', '-');
  refuseWritten((await git(dir, 'diff', '--cached', '--name-only', '-z', '--no-renames', 'HEAD')).split('\0'));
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

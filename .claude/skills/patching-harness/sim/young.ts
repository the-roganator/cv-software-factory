/**
 * young.ts's set-up (TESTS.md 35, 37 and 38), made on a world: the pick is `../bin/young.ts`'s (`chosen` and `fixOf`),
 * over the world's npm answers at the simulation's clock, and its patch, `99-young.patch`, is written against the
 * harness's built baseline, for `simBaseline` to stand on.
 *
 * Each package is a real one, pinned at a real release, and the releases after the pin are the world's, at the ages the
 * form asks (`stageReleases`), so the tests give a verdict on any day, never reading npm. Two things are the
 * simulation's own. Its checkout installs offline from the Mac's pnpm store, so a package is pinned at a release the
 * store holds (`PINNED`); a release after it is only resolved, from its manifest, as the pin step's and the gate's pnpm
 * write the lockfile alone. And the lockfile's entries are written here,
 * from the world's own record of each release (its integrity): every candidate is a release with no dependency, no
 * install script and no platform, whose entry is its key, its integrity and its snapshot, which the checkout's frozen
 * install then holds to the manifest.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directs } from '../../../../apps/factory/src/vulnerabilities/kinds/package.ts';
import { pnpmAge } from '../../../../apps/runner/src/pins.ts';
import { waitDays as WAIT_DAYS } from '../../../../policy/vulnerabilities.ts';
import { WORK } from '../bin/paths.ts';
import {
  ADVISORIES,
  advisoriesOf,
  chosen,
  fixLine,
  fixOf,
  type NpmAnswer,
  pickLine,
  type Rating,
  SLACK_HOURS,
  type Staged,
  withDevDependency,
} from '../bin/young.ts';
import { npmDocument } from './world/hosts/npm.ts';
import { npmReleasesAfter } from './world/scenario.ts';
import type { World } from './world/world.ts';

/** What a pick is asked for: a release that has not waited (35), a fix (37, 38). */
export type Form = { side: 'held' } | { side: 'fix'; rating: Rating };

/**
 * The packages a pick stands on, each at a release pnpm's store holds. Each is browser data a robot publishes every few
 * days, its releases with no dependency, no install script and provenance, so the set-up adds one entry to the lockfile
 * and pnpm's guards (`pnpm-workspace.yaml`: no install scripts, `trustPolicy: no-downgrade`) have nothing to say of it.
 * The pick holds each to that again (`unfit`).
 */
export const PINNED = { 'electron-to-chromium': '1.5.501', 'caniuse-lite': '1.0.30001832' } as const;

/** The ages, in days, of the releases a form publishes after a package's pin: either side of the wait's seven. */
const AGES: Record<Form['side'], Partial<Record<keyof typeof PINNED, readonly number[]>>> = {
  held: { 'electron-to-chromium': [3] },
  fix: { 'electron-to-chromium': [8], 'caniuse-lite': [3] },
};

/** Sets the releases a form's pick stands on, at their ages at the world's clock. */
export function stageReleases(world: World, form: Form) {
  for (const [name, ages] of Object.entries(AGES[form.side]))
    npmReleasesAfter(world, name, PINNED[name as keyof typeof PINNED], ages);
}

/** The pick's patch's name: the set-up `youngStands` looks for in a baseline. */
const YOUNG = '99-young';

/** The hours a pick must hold. */
const RUN_HOURS = 4;

/**
 * The pick on a world: young.ts's `chosen` or `fixOf` over the document of each package the form sets the releases of,
 * as the world's registry serves it at its clock, with young.ts's waits and margin and the baseline's pnpm age.
 * `passed` says why each package passed over gave none.
 */
export function pickOn(
  world: World,
  form: Form,
  packages: readonly string[] = Object.keys(AGES[form.side]),
  workspace = readFileSync(join(WORK, 'factory', 'pnpm-workspace.yaml'), 'utf8'),
): { pick?: Staged | undefined; passed: string[] } {
  const answers = packages.map((name) => {
    const body = npmDocument(world, name);
    return body ? { name, body: body as unknown as NpmAnswer } : { name, error: 'the world’s npm has no such package' };
  });
  const common = {
    waitDays: WAIT_DAYS,
    runHours: RUN_HOURS,
    marginHours: SLACK_HOURS,
    pnpmMinutes: pnpmAge(workspace),
    now: world.clock.now(),
  };
  return form.side === 'fix'
    ? fixOf(answers, { ...common, rating: form.rating })
    : chosen(answers, { ...common, side: form.side });
}

/** A pick in a line. */
export const lineOfPick = (pick: Staged, now: number) =>
  pick.side === 'fix' ? fixLine(pick, now) : pickLine(pick, now);

/** What a set-up pins, each package with the version locked and the manifest's range. */
export const pinsOfPick = (pick: Staged) =>
  (pick.side === 'fix' ? [pick.moves, pick.waits] : [pick]).map((each) => ({
    name: each.package,
    version: each.pin.version,
    range: each.range,
  }));

/** An entry a lockfile gains: a development dependency of the root, at a version with no dependency of its own. */
export interface LockEntry {
  name: string;
  range: string;
  version: string;
  integrity: string;
}

/** A lockfile key as pnpm writes one: quoted where it starts with a scope's `@`. */
const keyOf = (key: string) => (key.startsWith('@') ? `'${key}'` : key);
const unquoted = (key: string) => key.replace(/^'(.*)'$/, '$1');

/**
 * A lockfile with one more development dependency of the root importer, as pnpm writes it for a release with no
 * dependency: its importer's entry, its package's resolution and its snapshot, each in its section's order. The
 * document is the lockfile's last, the workspace's own (pnpm writes the package manager's before it). It refuses an
 * entry the lockfile already has.
 */
export function lockedWith(lockfile: string, entry: LockEntry): string {
  const lines = lockfile.split('\n');
  const key = `${entry.name}@${entry.version}`;
  const top = (name: string) => lines.lastIndexOf(name);
  const [importers, packages, snapshots] = [top('importers:'), top('packages:'), top('snapshots:')];
  if (importers < 0 || packages < importers || snapshots < packages)
    throw new Error('the lockfile has no importers, packages and snapshots, in that order');
  const root = lines.indexOf('  .:', importers);
  const dev = lines.indexOf('    devDependencies:', root);
  if (root < 0 || root > packages || dev < 0 || dev > packages)
    throw new Error('the lockfile’s root importer has no development dependencies');
  // Each section's entries, by the line each starts at, in the section's own order.
  const entriesIn = (from: number, to: number, indent: string) =>
    lines
      .slice(from, to)
      .flatMap((line, i) => {
        const found = new RegExp(`^${indent}([^\\s].*?):(?: \\{\\})?$`).exec(line);
        return found ? [{ at: from + i, key: unquoted(found[1] as string) }] : [];
      })
      .filter((each) => each.key.length);
  const devEnd = (() => {
    let at = dev + 1;
    while (at < packages && (lines[at] === '' ? false : /^ {6}/.test(lines[at] as string))) at++;
    return at;
  })();
  const sections = [
    {
      entries: entriesIn(dev + 1, devEnd, ' {6}'),
      end: devEnd,
      key: entry.name,
      block: [`      ${keyOf(entry.name)}:`, `        specifier: ${entry.range}`, `        version: ${entry.version}`],
    },
    {
      entries: entriesIn(packages + 1, snapshots, ' {2}'),
      end: snapshots,
      key,
      block: [`  ${keyOf(key)}:`, `    resolution: {integrity: ${entry.integrity}}`, ''],
    },
    {
      entries: entriesIn(snapshots + 1, lines.length, ' {2}'),
      end: lines.length,
      key,
      block: [`  ${keyOf(key)}: {}`, ''],
    },
  ];
  // From the last section up, so each insertion leaves the lines above it where they were.
  for (const section of sections.reverse()) {
    if (section.entries.some((each) => each.key === section.key))
      throw new Error(`the lockfile already has ${section.key}`);
    const after = section.entries.find((each) => each.key > section.key);
    if (after) lines.splice(after.at, 0, ...section.block);
    else if (section.end < lines.length) lines.splice(section.end, 0, ...section.block);
    else {
      // The file's end: a blank line after the last entry, and the file's last newline kept.
      const last = lines.at(-1) === '' ? lines.length - 1 : lines.length;
      lines.splice(last, 0, '', ...section.block.filter(Boolean));
    }
  }
  return lines.join('\n');
}

const git = (cwd: string, args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Patching simulation',
      GIT_AUTHOR_EMAIL: 'simulation@example.invalid',
      GIT_COMMITTER_NAME: 'Patching simulation',
      GIT_COMMITTER_EMAIL: 'simulation@example.invalid',
    },
  });

/**
 * The set-up's patch, `99-young.patch`: the package as a development dependency of the root manifest at the pick's
 * range, the lockfile at the pin, and for a fix the staged findings in `scripts/staged/advisories.txt`, made against
 * the built baseline, which `simBaseline` applies it to. Each entry's integrity is the world's record of the release.
 * It is written in a folder of its own, under `dir`, and its path returned.
 */
export function youngPatch(pick: Staged, world: World, dir: string, work = join(WORK, 'factory')): string {
  const pins = pinsOfPick(pick);
  const tree = mkdtempSync(join(tmpdir(), 'sim-young-'));
  try {
    git(tree, ['clone', '--quiet', '--no-checkout', work, '.']);
    const head = git(work, ['rev-parse', 'HEAD']).trim();
    git(tree, ['-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', head]);
    const manifest = join(tree, 'package.json');
    const lockfile = join(tree, 'pnpm-lock.yaml');
    writeFileSync(
      manifest,
      pins.reduce((text, each) => withDevDependency(text, each.name, each.range), readFileSync(manifest, 'utf8')),
    );
    let locked = readFileSync(lockfile, 'utf8');
    for (const each of pins) {
      const release = npmDocument(world, each.name)?.versions[each.version] as
        | ({ dist?: { integrity?: string }; dependencies?: object } & Record<string, unknown>)
        | undefined;
      const integrity = release?.dist?.integrity;
      if (!integrity) throw new Error(`the world has no integrity for ${each.name}@${each.version}`);
      // What pnpm writes of a package beside its resolution: a release with any of it is not one this writes.
      const fields = [
        'dependencies',
        'optionalDependencies',
        'peerDependencies',
        'engines',
        'os',
        'cpu',
        'libc',
        'bin',
      ];
      const more = [...fields, 'deprecated'].filter(
        (field) => release[field] !== undefined && Object.keys(Object(release[field])).length !== 0,
      );
      if (more.length)
        throw new Error(`${each.name}@${each.version} has ${more.join(', ')}, which its lockfile entry would carry`);
      locked = lockedWith(locked, { ...each, integrity });
    }
    writeFileSync(lockfile, locked);
    // Held to what the scan will read of it, by the scan's own reader.
    const read = directs(locked);
    for (const each of pins) {
      const found = read.filter((one) => one.name === each.name);
      if (found.length !== 1 || found[0]?.specifier !== each.range || found[0]?.version !== each.version)
        throw new Error(
          `the set-up's lockfile reads ${JSON.stringify(found)}, not ${each.name} ${each.range} at ${each.version}`,
        );
    }
    if (pick.side === 'fix') {
      mkdirSync(join(tree, ADVISORIES, '..'), { recursive: true });
      writeFileSync(join(tree, ADVISORIES), advisoriesOf(pick));
    }
    git(tree, ['add', '-A']);
    const diff = git(tree, ['diff', '--cached']);
    const out = mkdtempSync(join(dir, 'young-'));
    const file = join(out, `${YOUNG}.patch`);
    writeFileSync(
      file,
      `# young.ts's set-up, made on the simulation's world: ${lineOfPick(pick, world.clock.now())}\n${diff}`,
    );
    return file;
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
}

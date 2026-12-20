/**
 * A package: a lockfile's entry, which pnpm moves.
 *
 * - **Where its pin is**: the lockfile's entry for it, where the scan found it; a package in an image of ours that a
 *   lockfile of ours resolves at that version is the lockfile's too.
 * - **Its releases**: npm's, each dated by its publish time; never a prerelease, or one past the registry's `latest`.
 *   Its line is its major, or below 1.0 its minor. `@types/node`'s are those of the Node major mise.toml pins.
 * - **What fixes a finding** (wait.ts's `fixOf`): for each copy installed, its target where that is at or past the fix
 *   on its own line (versions.ts's `fixFor`), from Trivy's fixed versions.
 * - **Which pin has routine updates**: a direct dependency alone (one an importer of a `pnpm-lock.yaml` outside
 *   fixtures names in `dependencies`, `devDependencies` or `optionalDependencies`) at one version, in a range of `^`, `~`
 *   or a version, as the pin step moves no other. A package only a parent brings, or an image's library
 *   (registry.ts's `LIBRARIES`), moves with its parent or its image, or for a finding.
 * - **How its move is written**: by the pin step (apps/runner/src/pins.ts's `movePackage`).
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import { isFixture } from '../inventory.ts';
import { repositoryOf } from '../reference.ts';
import { libraryOf } from '../registry.ts';
import type { Finding } from '../sarif.ts';
import { lockfileLine, type ReadTarget } from '../scan.ts';
import { compareVersions, fixFor, lineOf, majorOf } from '../versions.ts';
import { type Answers, time } from './answers.ts';
import type { Found, Where } from './release.ts';
import { miseRange } from './tool.ts';
import { fixOf, type Newer, type Updates } from './wait.ts';

/** A version with no prerelease, and a manifest's range the pin step moves: `^`, `~` or a version. */
const PLAIN = /^\d+\.\d+\.\d+$/;
const RANGE = /^[\^~]?\d+\.\d+\.\d+$/;

/** The sections of a lockfile's importer that name its direct dependencies. */
const DIRECT = new Set(['dependencies', 'devDependencies', 'optionalDependencies']);

/** A lockfile's direct dependencies: each one an importer names, with its manifest's range and where it resolves. */
export function directs(lockfile: string) {
  const found: { name: string; specifier: string; version: string }[] = [];
  const unquoted = (text: string) => text.trim().replace(/^(['"])(.*)\1$/, '$2');
  let importers = false;
  let section = '';
  let name = '';
  let specifier = '';
  for (const line of lockfile.split('\n')) {
    if (/^\S/.test(line)) {
      importers = line.trimEnd() === 'importers:';
      section = '';
      continue;
    }
    if (!importers) continue;
    if (/^ {2}\S/.test(line)) section = '';
    const head = /^ {4}(\S+?):/.exec(line);
    if (head?.[1]) {
      section = head[1];
      name = '';
      continue;
    }
    if (!DIRECT.has(section)) continue;
    const key = /^ {6}(\S.*?):\s*$/.exec(line);
    if (key?.[1]) {
      name = unquoted(key[1]);
      specifier = '';
      continue;
    }
    const field = /^ {8}(specifier|version):\s*(.+)$/.exec(line);
    if (!field?.[2] || !name) continue;
    if (field[1] === 'specifier') specifier = unquoted(field[2]);
    // The version as the importer resolves it: its peers, in brackets after it, are no part of it.
    else found.push({ name, specifier, version: unquoted(field[2]).replace(/\(.*$/, '') });
  }
  return found;
}

/** What a package is made over: the day's answers, the targets the scan read, and the time. */
export interface PackageReading {
  answers: Pick<Answers, 'file' | 'versions'>;
  targets: readonly ReadTarget[];
  now: number;
}

export function packages({ answers, targets, now }: PackageReading) {
  /** A package's releases newer than a version, newest first, each marked where it is on another line. */
  const node = majorOf(miseRange(answers.file('mise.toml'), 'node') ?? '');
  const releases = async (name: string, from: string): Promise<Newer[]> => {
    const read = await answers.versions(name);
    return (read?.versions ?? [])
      .filter(
        (each) =>
          PLAIN.test(each.version) &&
          compareVersions(each.version, from) > 0 &&
          (!read?.latest || compareVersions(each.version, read.latest) <= 0) &&
          (name !== '@types/node' || majorOf(each.version) === node),
      )
      .sort((a, b) => compareVersions(b.version, a.version))
      .map((each) => ({
        target: { kind: 'version', versions: [each.version] },
        day: time(each.published),
        major: lineOf(each.version) !== lineOf(from),
      }));
  };
  // The repository's lockfiles, read once.
  const lockfiles = targets
    .filter((target) => target.kind === 'lockfile')
    .map((target) => answers.file(target.file) ?? '');
  /** A package's routine updates: each pin by its range in the manifest of an importer that names it. */
  const updates: Updates<string> = {
    quiet: true,
    source: () => "npm's registry",
    pins(all) {
      // Each lockfile pnpm installs where it lies, as the coverage job takes them: a package by its name, wherever it is.
      const places = new Map<string, { file: string; lines: string[]; specifier: string; version: string }[]>();
      for (const target of all) {
        if (target.kind !== 'lockfile' || !/(^|\/)pnpm-lock\.yaml$/.test(target.file) || isFixture(target.file))
          continue;
        const lines = (answers.file(target.file) ?? '').split('\n');
        for (const direct of directs(lines.join('\n')))
          places.set(direct.name, [...(places.get(direct.name) ?? []), { file: target.file, lines, ...direct }]);
      }
      const found: { where: Where; part: string }[] = [];
      const brought = new Set(all.flatMap((target) => libraryOf(repositoryOf(target.image ?? '')) ?? []));
      let left = 0;
      for (const [name, its] of places) {
        const version = its[0]?.version ?? '';
        // One version across the importers, in a range the pin step moves, and no library of an image pinned here:
        // anything else is left as it is. A copy a parent brings at another version is not counted.
        if (
          brought.has(name) ||
          its.some((place) => place.version !== version) ||
          !PLAIN.test(version) ||
          its.some((place) => !RANGE.test(place.specifier))
        )
          left++;
        else
          for (const place of its)
            found.push({
              where: {
                kind: 'lockfile',
                name,
                pin: { file: place.file, line: lockfileLine(place.lines, name, version) },
                from: version,
              },
              part: place.specifier,
            });
      }
      return { found, left };
    },
    releases: (pin) => releases(pin.name, pin.from),
  };
  return {
    updates,

    /** Whether a lockfile of the repository resolves a package at a version. */
    resolves(name: string, version: string) {
      const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const entry = new RegExp(`^  '?${literal(name)}@${literal(version)}['(:]`, 'm');
      return lockfiles.some((lockfile) => entry.test(lockfile));
    },

    /** Where moving a finding of a package writes: the line the scan found it at, and the versions installed. */
    where: (finding: Finding): Where => ({
      kind: 'lockfile',
      name: finding.package,
      pin: { file: finding.file, line: finding.line },
      from: finding.installed,
    }),

    /** What fixes a finding: each copy's fix among its releases (`fixOf`), and the day the last of them came out. */
    async fix(finding: Finding): Promise<Found | undefined> {
      const fixed = (finding.fixed ?? '').split(/,\s*/).filter((each) => PLAIN.test(each));
      if (!fixed.length) return undefined;
      const reaches = (version: string) => compareVersions(version, fixFor(version, fixed) ?? version) >= 0;
      const each: Newer[] = [];
      for (const installed of finding.installed.split(', ').filter(Boolean)) {
        const fix = await fixOf(
          await releases(finding.package, installed),
          now,
          (release) => release.target.kind === 'version' && release.target.versions.every(reaches),
          Infinity,
        );
        if (!fix) return undefined;
        each.push(fix);
      }
      if (!each.length) return undefined;
      const versions = [...new Set(each.flatMap((one) => (one.target.kind === 'version' ? one.target.versions : [])))];
      const target = { kind: 'version' as const, versions: versions.sort(compareVersions) };
      return { release: { target, day: Math.max(...each.map((one) => one.day)) } };
    },
  };
}

export type Packages = ReturnType<typeof packages>;

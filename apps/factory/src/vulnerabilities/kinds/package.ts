/**
 * A package: a lockfile's entry, which pnpm moves.
 *
 * - **Where its pin is**: the lockfile's entry for it, where the scan found it; a package in an image of ours that a
 *   lockfile of ours resolves at that version is the lockfile's too.
 * - **What fixes a finding**: the first fixed version above each copy installed, from Trivy's list of fixed versions,
 *   once npm has published every one of them: a package in several versions is fixed by a version for each copy. Its
 *   day is npm's publish time, the latest of its versions', and it is never installable inside pnpm's own release age.
 * - **Which release it is behind** (a routine update): a direct dependency alone (one an importer of a
 *   `pnpm-lock.yaml` outside fixtures names in `dependencies`, `devDependencies` or `optionalDependencies`), from the
 *   version the lockfile resolves it at to the newest release its manifest's range admits; only when the range admits
 *   nothing newer, the newest release outside it, a major whatever its numbers, since the pin step writes the
 *   manifest for it. Never a prerelease, a deprecated release, or one past the registry's `latest`. A package the
 *   importers resolve at two versions, and a range that is not `^`, `~` or a version (a workspace's, a link, a file,
 *   git, an alias), is left as it is: the pin step moves no other. Nor is an indirect package ever listed: pnpm moves
 *   a package to an exact version only where a manifest names it, so its update could not be held to the release
 *   that waited; it moves with its parent, or for a finding.
 * - **How its move is written**: by the pin step (apps/runner/src/pins.ts's `movePackage`): `pnpm update`, a fix's
 *   target a floor and a routine update's exact.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import { isFixture } from '../inventory.ts';
import { isMajor } from '../moves.ts';
import { satisfies } from '../node.ts';
import type { Finding } from '../sarif.ts';
import { lockfileLine, type ReadTarget } from '../scan.ts';
import { compareVersions, isPrerelease, majorOf } from '../versions.ts';
import { type Answers, time } from './answers.ts';
import type { Updates } from './ledger.ts';
import type { Found, Release, Where } from './release.ts';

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

/**
 * The first fixed version above what is installed, from Trivy's list of fixed versions, or undefined. Never a
 * pre-release, as a routine update's target never is: a fix one alone has is none yet.
 */
export function firstFixed(installed: string, fixed: string | undefined) {
  if (!fixed) return undefined;
  const [lowest] = installed.split(', ').filter(Boolean).sort(compareVersions);
  return fixed
    .split(/,\s*/)
    .map((version) => version.trim())
    .filter(
      (version) => /^v?\d/.test(version) && !isPrerelease(version) && (!lowest || compareVersions(version, lowest) > 0),
    )
    .sort(compareVersions)[0];
}

/** What a package is made over: the day's answers, the targets the scan read, and pnpm's release age, in minutes. */
export interface PackageReading {
  answers: Pick<Answers, 'file' | 'published' | 'versions'>;
  targets: readonly ReadTarget[];
  minimumReleaseAge: number;
}

export function packages({ answers, targets, minimumReleaseAge }: PackageReading) {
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
        const text = answers.file(target.file);
        if (text === undefined) continue;
        const lines = text.split('\n');
        for (const direct of directs(text))
          places.set(direct.name, [...(places.get(direct.name) ?? []), { file: target.file, lines, ...direct }]);
      }
      const found: { where: Where; part: string }[] = [];
      let left = 0;
      for (const [name, its] of places) {
        const version = its[0]?.version ?? '';
        // One version across the importers, from the registry, in a range the pin step moves: anything else is left
        // as it is. A copy a parent brings at another version is not counted.
        if (
          its.some((place) => place.version !== version) ||
          !PLAIN.test(version) ||
          its.some((place) => !RANGE.test(place.specifier))
        ) {
          left++;
          continue;
        }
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
    async behind(pin, page) {
      if (!answers.versions) return 'current';
      if (page.left({ package: pin.name }, false)) return 'left';
      const read = await answers.versions(pin.name);
      if (!read) throw new Error('no such package');
      const latest = read.latest;
      const newer = read.versions
        .filter(
          (each) =>
            PLAIN.test(each.version) &&
            compareVersions(each.version, pin.from) > 0 &&
            (!latest || compareVersions(each.version, latest) <= 0),
        )
        .sort((a, b) => compareVersions(b.version, a.version));
      if (!newer.length) return 'current';
      const admitted = newer.filter((each) => pin.parts.every((range) => satisfies(each.version, range)));
      // What the range admits; only when it admits nothing newer, the newest outside it, a major.
      const outside = !admitted.length;
      if (outside && page.left({ package: pin.name }, true)) return 'left';
      const release = (each: { version: string; published?: string | undefined }): Release => {
        const day = time(each.published);
        // npm's publish time, and never inside pnpm's own release age.
        return {
          target: { kind: 'version', versions: [each.version] },
          day,
          notBefore: day + minimumReleaseAge * 60_000,
        };
      };
      // Newest first, in runs of one major: a release the range admits waits its days. One of a major no copy pinned
      // has, or outside the range on the major pinned (a major whatever its numbers), waits as a major does
      // (`Page.due`), from the first release of that major, or of its caret line outside the range.
      const lineOf = (version: string) => {
        const [major = '0', minor = '0'] = version.split('.');
        return major !== '0' ? major : minor !== '0' ? `0.${minor}` : version;
      };
      const majorOfRelease = (version: string) =>
        isMajor({ kind: 'version', versions: [version] }, pin.from)
          ? `major ${majorOf(version)}`
          : outside
            ? `line ${lineOf(version)}`
            : undefined;
      const runs: { major: string | undefined; releases: Release[] }[] = [];
      for (const candidate of outside ? newer : admitted) {
        const major = majorOfRelease(candidate.version);
        const last = runs.at(-1);
        if (last && last.major === major) last.releases.push(release(candidate));
        else runs.push({ major, releases: [release(candidate)] });
      }
      for (const run of runs) {
        const oldest =
          run.major === undefined ? undefined : newer.findLast((each) => majorOfRelease(each.version) === run.major);
        for (const found of page.due(run.releases, oldest && release(oldest))) return page.list(found, outside);
      }
      return 'waiting';
    },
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

    /** The versions that fix a finding, one for each copy installed, and the day the last of them was published. */
    async fix(finding: Finding): Promise<Found | undefined> {
      // Every copy of the package must be fixable: the clock runs from the last of their fixes.
      const times: number[] = [];
      const fixed: string[] = [];
      for (const installed of finding.installed.split(', ').filter(Boolean)) {
        const version = firstFixed(installed, finding.fixed);
        const when = version ? await answers.published(finding.package, version) : Number.NaN;
        if (!version || Number.isNaN(when)) return undefined;
        times.push(when);
        if (!fixed.includes(version)) fixed.push(version);
      }
      if (!times.length) return undefined;
      const day = Math.max(...times);
      return {
        release: {
          target: { kind: 'version', versions: fixed.sort(compareVersions) },
          day,
          // A package is never installable inside pnpm's own age, whatever the table says.
          notBefore: day + minimumReleaseAge * 60_000,
        },
      };
    },
  };
}

export type Packages = ReturnType<typeof packages>;

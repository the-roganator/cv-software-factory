/**
 * npm's registry, as the recording keeps it: each package's document trimmed to what pnpm and the scan read of it
 * (`trimPackument`), for every package the baseline's lockfiles resolve, and, so a move's resolution finds what it
 * asks, every package a newer release of those depends on, transitively, up to a bound. The rest of a document
 * (readmes, maintainers, every field a version's `package.json` carries) is let go, so the world stays small.
 */
import { documents, packageKeys } from '../../../../../../apps/factory/src/gates/lockfile-scan.ts';
import { compareVersions, isPrerelease, majorOf } from '../../../../../../apps/factory/src/vulnerabilities/versions.ts';
import type { NpmPackage } from '../model.ts';

/** What pnpm and the scan read of a version's manifest. */
const VERSION_FIELDS = [
  'name',
  'version',
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'bin',
  'engines',
  'os',
  'cpu',
  'libc',
  'deprecated',
  'hasInstallScript',
  '_npmUser',
] as const;

const DIST_FIELDS = ['tarball', 'integrity', 'shasum', 'attestations'] as const;

/** A package's document, as npm gives it, trimmed: each version's fields pnpm and the scan read, every time and tag. */
export function trimPackument(document: Record<string, unknown>): NpmPackage {
  const versions: NpmPackage['versions'] = {};
  for (const [version, manifest] of Object.entries((document.versions ?? {}) as Record<string, unknown>)) {
    if (!manifest || typeof manifest !== 'object') continue;
    const whole = manifest as Record<string, unknown>;
    const kept: Record<string, unknown> = {};
    for (const field of VERSION_FIELDS) if (whole[field] !== undefined) kept[field] = whole[field];
    const dist = whole.dist as Record<string, unknown> | undefined;
    if (dist) {
      const keptDist: Record<string, unknown> = {};
      for (const field of DIST_FIELDS) if (dist[field] !== undefined) keptDist[field] = dist[field];
      kept.dist = keptDist;
    }
    const user = kept._npmUser as Record<string, unknown> | undefined;
    // Who published it is read for whether it was a trusted publisher: the address is let go.
    if (user)
      kept._npmUser = {
        ...(user.name ? { name: user.name } : {}),
        ...(user.trustedPublisher ? { trustedPublisher: user.trustedPublisher } : {}),
      };
    versions[version] = { ...kept, name: String(kept.name ?? document.name), version };
  }
  return {
    name: String(document.name),
    'dist-tags': (document['dist-tags'] ?? {}) as Record<string, string>,
    versions,
    time: (document.time ?? {}) as Record<string, string>,
  };
}

/** Every package a version depends on in any way pnpm may install: its dependencies, optional ones and peers. */
export function dependenciesOf(manifest: Record<string, unknown> | undefined): string[] {
  const names = new Set<string>();
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies'])
    for (const [name, range] of Object.entries((manifest?.[field] ?? {}) as Record<string, string>)) {
      // An alias (`npm:other@1`) depends on the package it names.
      const alias = /^npm:((?:@[^/]+\/)?[^@]+)@/.exec(String(range))?.[1];
      names.add(alias ?? name);
    }
  return [...names];
}

/** The stable versions of a package newer than a version, newest first. */
export function newerVersions(pkg: NpmPackage, than: string): string[] {
  return Object.keys(pkg.versions)
    .filter((version) => !isPrerelease(version) && /^\d+\.\d+\.\d+/.test(version))
    .filter((version) => compareVersions(version, than) > 0)
    .sort((a, b) => compareVersions(b, a));
}

/**
 * The versions of a package reached by another's range, which a resolution may take: the newest of each major, and
 * the newest of each minor of the newest major.
 */
export function reachedVersions(pkg: NpmPackage): string[] {
  const stable = Object.keys(pkg.versions)
    .filter((version) => !isPrerelease(version) && /^\d+\.\d+\.\d+$/.test(version))
    .sort((a, b) => compareVersions(b, a));
  const picked = new Set<string>();
  const majors = new Set<string>();
  const newestMajor = stable[0] ? majorOf(stable[0]) : undefined;
  const minors = new Set<string>();
  for (const version of stable) {
    const major = majorOf(version) ?? '';
    if (!majors.has(major)) {
      majors.add(major);
      picked.add(version);
    }
    const minor = version.split('.').slice(0, 2).join('.');
    if (major === newestMajor && !minors.has(minor)) {
      minors.add(minor);
      picked.add(version);
    }
  }
  return [...picked];
}

/** A lockfile's key read as a package's name and version: `@scope/name@1.2.3(peer@4)` as `@scope/name` and `1.2.3`. */
export function packageKey(key: string): { name: string; version: string } | undefined {
  const bare = key.replace(/^\//, '').replace(/\(.*$/, '');
  const at = bare.lastIndexOf('@');
  if (at <= 0) return undefined;
  const name = bare.slice(0, at);
  const version = bare.slice(at + 1);
  // A version that is a path, a URL or a link is no release of npm's.
  if (!/^\d+\.\d+\.\d+/.test(version)) return undefined;
  return { name, version };
}

/** The lockfiles' packages, each with its versions, read by the lockfile gate's own reader of a document's keys. */
export function lockedIn(text: string): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const doc of documents(text)) {
    const keys = packageKeys(doc);
    if (typeof keys === 'string') continue;
    for (const key of keys) {
      const parsed = packageKey(key);
      if (!parsed) continue;
      found.set(parsed.name, new Set([...(found.get(parsed.name) ?? []), parsed.version]));
    }
  }
  return found;
}

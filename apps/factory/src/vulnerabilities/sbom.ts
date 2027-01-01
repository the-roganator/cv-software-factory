/**
 * An SBOM of an image of ours, between Syft, which writes it (`build.yml`), and Trivy, which reads it for the daily
 * scan (scan.ts's `readOurs`). Two things Syft says of an operating system's packages Trivy does not read: which
 * system it is, and the source package each is built from, by which Debian, Ubuntu and Alpine name their advisories.
 * Syft gives both in each package's purl alone (`?distro=debian-13.8&upstream=openssl`). Without the first, Trivy reads
 * no such package; without the second, it misses most of their findings and says nothing.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import type { TrivyReport } from './scan.ts';

interface SpdxPackage {
  name?: string;
  versionInfo?: string;
  sourceInfo?: string;
  primaryPackagePurpose?: string;
  externalRefs?: { referenceType?: string; referenceLocator?: string }[];
}

const packagesIn = (predicate: unknown): SpdxPackage[] => {
  const packages = (predicate as { packages?: unknown } | undefined)?.packages;
  return Array.isArray(packages) ? packages : [];
};

/** What an operating system's package's purl says: its system, and its source package; none for any other package. */
function systemPackage(pkg: SpdxPackage) {
  const purl = pkg.externalRefs?.map((ref) => ref.referenceLocator ?? '').find((at) => /^pkg:(deb|apk|rpm)\//.test(at));
  if (!purl) return undefined;
  const said = new URLSearchParams(purl.split('?')[1]?.split('#')[0]);
  const [, family, release] = /^(.+?)-(\d.*)$/.exec(said.get('distro') ?? '') ?? [];
  // `upstream` is a name, or `name@version` where the source's version is not the package's own.
  const [source = '', version] = (said.get('upstream') ?? pkg.name ?? '').split('@');
  return { family, release, source, version: version ?? pkg.versionInfo ?? '' };
}

/**
 * The SBOM as Trivy's own would say it: the operating system a package whose purpose is `OPERATING-SYSTEM`, and each of
 * its packages' sources in `sourceInfo`. What Syft wrote is otherwise kept, and the predicate given is not changed.
 */
export function sbomForTrivy(predicate: unknown): unknown {
  let system: { family: string; release: string } | undefined;
  const packages = packagesIn(predicate).map((pkg) => {
    const own = systemPackage(pkg);
    if (!own) return pkg;
    if (own.family && own.release) system ??= { family: own.family, release: own.release };
    return { ...pkg, sourceInfo: `built package from: ${own.source} ${own.version}` };
  });
  if (!system) return predicate;
  const named = {
    name: system.family,
    versionInfo: system.release,
    SPDXID: 'SPDXRef-OperatingSystem',
    primaryPackagePurpose: 'OPERATING-SYSTEM',
    downloadLocation: 'NONE',
    filesAnalyzed: false,
  };
  return { ...(predicate as object), packages: [...packages, named] };
}

/** A package as Trivy reports it: an operating system's source version is in parts. */
export interface TrivyPackage {
  Name?: string;
  Version?: string;
  SrcName?: string;
  SrcVersion?: string;
  SrcRelease?: string;
  SrcEpoch?: number;
}

const sourceOf = ({ SrcName, SrcVersion, SrcRelease, SrcEpoch }: TrivyPackage) =>
  `${SrcName} ${SrcEpoch ? `${SrcEpoch}:` : ''}${SrcVersion}${SrcRelease ? `-${SrcRelease}` : ''}`;

/**
 * Why Trivy's report of an SBOM cannot stand for its operating system's packages: it lacks one at its version, or has
 * it from another source or source version, by which its findings are matched. Either would close alerts with nothing
 * fixed, and neither fails Trivy. None where it read them all.
 */
export function unreadSystem(predicate: unknown, report: TrivyReport): string | undefined {
  const read = new Map<string, string>(
    (report.Results ?? [])
      .filter((result) => result.Class === 'os-pkgs')
      .flatMap((result) =>
        (result.Packages ?? []).map((pkg) => [`${pkg.Name}@${pkg.Version}`, sourceOf(pkg)] as const),
      ),
  );
  const own = packagesIn(predicate).flatMap((pkg) => {
    const system = systemPackage(pkg);
    return system ? [{ key: `${pkg.name}@${pkg.versionInfo}`, source: `${system.source} ${system.version}` }] : [];
  });
  const lost = own.filter(({ key }) => !read.has(key)).length;
  if (lost) return `Trivy read ${own.length - lost} of its SBOM's ${own.length} operating-system packages`;
  const mistaken = own.filter(({ key, source }) => read.get(key) !== source).length;
  return mistaken ? `Trivy read ${mistaken} of its SBOM's operating-system packages without their source` : undefined;
}

/**
 * Where Syft found each package in an image, by name and version, from its SPDX SBOM's `sourceInfo` (`… manifest file:
 * /opt/pnpm/dist/node_modules/<name>/…`): Trivy keeps no path when it reads an SBOM.
 */
export function sbomPaths(predicate: unknown) {
  const paths = new Map<string, Set<string>>();
  for (const { name, versionInfo, sourceInfo } of packagesIn(predicate)) {
    const path = typeof sourceInfo === 'string' ? /: (\/\S+)$/.exec(sourceInfo)?.[1] : undefined;
    if (typeof name !== 'string' || typeof versionInfo !== 'string' || !path) continue;
    const key = `${name}@${versionInfo}`;
    paths.set(key, new Set([...(paths.get(key) ?? []), path.replace(/^\//, '')]));
  }
  return paths;
}

/** A report with each vulnerable package's path, where the SBOM gives it one place and Trivy gave none. */
export function withPaths(report: TrivyReport, paths: Map<string, Set<string>>): TrivyReport {
  for (const result of report.Results ?? [])
    for (const v of result.Vulnerabilities ?? []) {
      const found = paths.get(`${v.PkgName}@${v.InstalledVersion}`);
      const [only] = found?.size === 1 ? [...found] : [];
      if (!v.PkgPath && only) v.PkgPath = only;
    }
  return report;
}

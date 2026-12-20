/**
 * The advisories: what makes a package at a version a finding, as Trivy's database would say it. Each names the
 * packages it affects, by ecosystem, with the versions known vulnerable and the ranges they lie in, the versions that
 * fix it, and two ratings, Trivy's own (`severity`) and the publisher's (`vendorSeverity` for its `dataSource`), which
 * the scan reads apart (scan.ts's `publisherOf`). The fake Trivy (trivy.ts) finds an image's, a lockfile's or a
 * download's findings by matching what it holds against them, so a lockfile the pin step rewrites is judged again from
 * what it now holds, and an advisory a scenario stages reaches every item that holds the package.
 */
import { compareIn, inRange, type Range, rangesOfFixes, rangesSeen } from './versions.ts';

export type Severity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'UNKNOWN';

/** Trivy's `VendorSeverity` numbers, by the rating each stands for. */
export const VENDOR: Record<Severity, number> = { LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4, UNKNOWN: 0 };

/** One package an advisory affects. */
export interface Affected {
  /** The ecosystem its versions are of (`ecosystemOf`): `npm`, `go`, `debian:13`, `alpine:3.24`, … */
  ecosystem: string;
  package: string;
  /** Versions known to be vulnerable, whatever the ranges say: what a recording saw Trivy report. */
  versions?: string[] | undefined;
  /**
   * The ranges the vulnerable versions lie in. None given: from the versions seen vulnerable, each up to the fix ahead
   * of it (`rangesSeen`), or, with none seen, everything below each fix (`rangesOfFixes`).
   */
  ranges?: Range[] | undefined;
  /** The versions that fix it, as Trivy's `FixedVersion` lists them. None: no fix. */
  fixed?: string[] | undefined;
}

export interface Advisory {
  /** `CVE-…`, `GHSA-…`: Trivy's `VulnerabilityID`. */
  id: string;
  title?: string | undefined;
  description?: string | undefined;
  /** Trivy's `PrimaryURL`. */
  url?: string | undefined;
  /** Trivy's own rating, its `Severity`. */
  severity: Severity;
  /** The advisory's own source, Trivy's `DataSource`: `ghsa` for an npm package's, the distribution's for its own. */
  dataSource?: { ID: string; Name?: string | undefined; URL?: string | undefined } | undefined;
  /** Each source's rating, 1 (low) to 4 (critical), by the source's id. */
  vendorSeverity?: Record<string, number> | undefined;
  cvss?: Record<string, { V2Score?: number; V3Score?: number; V40Score?: number; V3Vector?: string }> | undefined;
  affected: Affected[];
}

/** An operating system's ecosystem: its family and the release line its packages are built for. */
export function osEcosystem(family: string, name: string) {
  const parts = name.split('.');
  // Alpine's and Ubuntu's lines are their first two numbers (3.24, 24.04); Debian's and the rest's, the first.
  const line = family === 'alpine' || family === 'ubuntu' ? parts.slice(0, 2).join('.') : parts[0];
  return `${family}:${line}`;
}

/** The language ecosystems, by the result types Trivy gives their packages. */
const LANGUAGES: Record<string, string> = {
  'node-pkg': 'npm',
  npm: 'npm',
  pnpm: 'npm',
  yarn: 'npm',
  bun: 'npm',
  gobinary: 'go',
  gomod: 'go',
  jar: 'maven',
  pom: 'maven',
  gradle: 'maven',
  'python-pkg': 'pip',
  pip: 'pip',
  pipenv: 'pip',
  poetry: 'pip',
  uv: 'pip',
  'rust-binary': 'cargo',
  cargo: 'cargo',
  gemspec: 'rubygems',
  bundler: 'rubygems',
  composer: 'composer',
  nuget: 'nuget',
  'dotnet-core': 'nuget',
};

/**
 * The ecosystem of a package Trivy found, from its result: an operating system's packages by the image's OS, a
 * language's by its type.
 */
export function ecosystemOf(result: { class?: string; type: string }, os?: { family: string; name: string }) {
  if (result.class === 'os-pkgs' && os) return osEcosystem(os.family, os.name);
  return LANGUAGES[result.type] ?? result.type;
}

/** Whether an affected entry holds a package at a version. */
export function affects(affected: Affected, ecosystem: string, name: string, version: string) {
  if (affected.ecosystem !== ecosystem || affected.package !== name) return false;
  if (affected.versions?.includes(version)) return true;
  const fixed = affected.fixed ?? [];
  const ranges =
    affected.ranges ??
    (affected.versions?.length ? rangesSeen(ecosystem, affected.versions, fixed) : rangesOfFixes(ecosystem, fixed));
  return ranges.some((range) => inRange(ecosystem, version, range));
}

/** A finding as Trivy writes it in a result's `Vulnerabilities`. */
export interface TrivyVulnerability {
  VulnerabilityID: string;
  PkgName: string;
  PkgPath?: string;
  PkgID?: string;
  InstalledVersion: string;
  FixedVersion?: string;
  Status: 'fixed' | 'affected';
  Severity: Severity;
  SeveritySource?: string;
  VendorSeverity?: Record<string, number>;
  DataSource?: { ID: string; Name?: string; URL?: string };
  Title?: string;
  Description?: string;
  PrimaryURL?: string;
  CVSS?: Advisory['cvss'];
}

/**
 * The advisories of a list that name a package in an ecosystem, in the list's order: the only ones that can affect it
 * (`affects` asks both first). Each list is indexed once, by its identity: the world puts a new list in place of its
 * advisories whenever one is staged or taken away, and never changes one it holds.
 */
function naming(advisories: readonly Advisory[], ecosystem: string, name: string): readonly Advisory[] {
  let index = INDEXES.get(advisories);
  if (!index) {
    index = new Map();
    for (const advisory of advisories)
      for (const each of advisory.affected) {
        const key = `${each.ecosystem}\0${each.package}`;
        let list = index.get(key);
        if (!list) {
          list = [];
          index.set(key, list);
        }
        if (list.at(-1) !== advisory) list.push(advisory);
      }
    INDEXES.set(advisories, index);
  }
  return index.get(`${ecosystem}\0${name}`) ?? [];
}

const INDEXES = new WeakMap<readonly Advisory[], Map<string, Advisory[]>>();

/** Every advisory a package at a version has, as Trivy reports each. */
export function findingsFor(
  advisories: readonly Advisory[],
  ecosystem: string,
  pkg: { name: string; version: string; path?: string | undefined; id?: string | undefined },
): TrivyVulnerability[] {
  const found: TrivyVulnerability[] = [];
  const seen = new Set<string>();
  for (const advisory of naming(advisories, ecosystem, pkg.name)) {
    if (seen.has(advisory.id)) continue;
    const affected = advisory.affected.find((each) => affects(each, ecosystem, pkg.name, pkg.version));
    if (!affected) continue;
    seen.add(advisory.id);
    // Only the fixes ahead of the installed version, as Trivy lists them for a package.
    const fixes = (affected.fixed ?? []).filter((fix) => compareIn(ecosystem, fix, pkg.version) > 0);
    found.push({
      VulnerabilityID: advisory.id,
      PkgName: pkg.name,
      ...(pkg.path ? { PkgPath: pkg.path } : {}),
      ...(pkg.id ? { PkgID: pkg.id } : {}),
      InstalledVersion: pkg.version,
      ...(fixes.length ? { FixedVersion: fixes.join(', ') } : {}),
      Status: fixes.length ? 'fixed' : 'affected',
      Severity: advisory.severity,
      ...(advisory.dataSource ? { SeveritySource: advisory.dataSource.ID } : {}),
      ...(advisory.vendorSeverity ? { VendorSeverity: advisory.vendorSeverity } : {}),
      ...(advisory.dataSource ? { DataSource: clean(advisory.dataSource) } : {}),
      ...(advisory.title ? { Title: advisory.title } : {}),
      ...(advisory.description ? { Description: advisory.description } : {}),
      ...(advisory.url ? { PrimaryURL: advisory.url } : {}),
      ...(advisory.cvss ? { CVSS: advisory.cvss } : {}),
    });
  }
  return found;
}

const clean = (source: { ID: string; Name?: string | undefined; URL?: string | undefined }) => ({
  ID: source.ID,
  ...(source.Name ? { Name: source.Name } : {}),
  ...(source.URL ? { URL: source.URL } : {}),
});

/**
 * Advisories read back from Trivy's own findings (a recording's real reports), one per id, each affected package
 * with the version it was found at and the fixes Trivy named. The ratings are the report's.
 */
export function advisoriesFromFindings(
  findings: readonly { ecosystem: string; vulnerability: Partial<TrivyVulnerability> }[],
): Advisory[] {
  const byId = new Map<string, Advisory>();
  for (const { ecosystem, vulnerability: v } of findings) {
    if (!v.VulnerabilityID || !v.PkgName || !v.InstalledVersion) continue;
    let advisory = byId.get(v.VulnerabilityID);
    if (!advisory) {
      advisory = {
        id: v.VulnerabilityID,
        severity: (v.Severity as Severity | undefined) ?? 'UNKNOWN',
        ...(v.Title ? { title: v.Title } : {}),
        ...(v.Description ? { description: v.Description } : {}),
        ...(v.PrimaryURL ? { url: v.PrimaryURL } : {}),
        ...(v.DataSource?.ID ? { dataSource: v.DataSource } : {}),
        ...(v.VendorSeverity ? { vendorSeverity: v.VendorSeverity } : {}),
        ...(v.CVSS ? { cvss: v.CVSS } : {}),
        affected: [],
      };
      byId.set(v.VulnerabilityID, advisory);
    }
    const fixed = (v.FixedVersion ?? '')
      .split(',')
      .map((fix) => fix.trim())
      .filter(Boolean);
    let entry = advisory.affected.find((each) => each.ecosystem === ecosystem && each.package === v.PkgName);
    if (!entry) {
      entry = { ecosystem, package: v.PkgName, versions: [], fixed: [] };
      advisory.affected.push(entry);
    }
    if (!entry.versions?.includes(v.InstalledVersion)) entry.versions = [...(entry.versions ?? []), v.InstalledVersion];
    for (const fix of fixed) if (!entry.fixed?.includes(fix)) entry.fixed = [...(entry.fixed ?? []), fix];
  }
  // No ranges are written: they are read from the versions seen and the fixes (`rangesSeen`) when matched.
  return [...byId.values()];
}

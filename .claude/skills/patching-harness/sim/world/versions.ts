/**
 * Versions as the world compares them, written here rather than taken from the code under test, so a fault in the
 * scan's own reading of a version is not mirrored by the world it reads: semver's order for npm, Go, Node and the
 * tools, and Debian's (dpkg's) for an operating system's packages, which Alpine's and Ubuntu's follow closely enough.
 * An advisory's affected versions are ranges of these (`inRange`).
 */

/** Debian's order of one part of a version: letters before anything else, `~` before even the end. */
function dpkgOrder(char: string | undefined): number {
  if (char === undefined) return 0;
  if (char === '~') return -1;
  if (/[A-Za-z]/.test(char)) return char.charCodeAt(0);
  return char.charCodeAt(0) + 256;
}

/** Debian's comparison of an upstream version or a revision: runs of non-digits by `dpkgOrder`, runs of digits by value. */
function dpkgPart(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    let first = 0;
    while ((i < a.length && !/\d/.test(a[i] ?? '')) || (j < b.length && !/\d/.test(b[j] ?? ''))) {
      const ac = i < a.length && !/\d/.test(a[i] ?? '') ? dpkgOrder(a[i]) : 0;
      const bc = j < b.length && !/\d/.test(b[j] ?? '') ? dpkgOrder(b[j]) : 0;
      if (ac !== bc) return ac - bc;
      i++;
      j++;
    }
    while (a[i] === '0') i++;
    while (b[j] === '0') j++;
    while (/\d/.test(a[i] ?? '') && /\d/.test(b[j] ?? '')) {
      if (!first) first = (a.charCodeAt(i) ?? 0) - (b.charCodeAt(j) ?? 0);
      i++;
      j++;
    }
    if (/\d/.test(a[i] ?? '')) return 1;
    if (/\d/.test(b[j] ?? '')) return -1;
    if (first) return first;
  }
  return 0;
}

/** Debian's order: epoch, then upstream version, then revision. Alpine's `-r1` reads as a revision. */
export function compareDpkg(a: string, b: string): number {
  const split = (v: string) => {
    const colon = v.indexOf(':');
    const epoch = colon > 0 && /^\d+$/.test(v.slice(0, colon)) ? Number(v.slice(0, colon)) : 0;
    const rest = colon > 0 ? v.slice(colon + 1) : v;
    const dash = rest.lastIndexOf('-');
    return { epoch, upstream: dash > 0 ? rest.slice(0, dash) : rest, revision: dash > 0 ? rest.slice(dash + 1) : '' };
  };
  const x = split(a);
  const y = split(b);
  if (x.epoch !== y.epoch) return x.epoch - y.epoch;
  return dpkgPart(x.upstream, y.upstream) || dpkgPart(x.revision, y.revision);
}

/** A version's numbers and prerelease, as semver reads one; `v` and build metadata let go. */
function semverParts(version: string) {
  const bare = version.trim().replace(/^v/, '').replace(/\+.*$/, '');
  const dash = bare.indexOf('-');
  const core = dash < 0 ? bare : bare.slice(0, dash);
  const pre = dash < 0 ? undefined : bare.slice(dash + 1);
  return { numbers: core.split('.').map((part) => (/^\d+$/.test(part) ? BigInt(part) : -1n)), pre };
}

/** semver's order; a version that is not one compares by its numbers as far as they go. */
export function compareSemver(a: string, b: string): number {
  const x = semverParts(a);
  const y = semverParts(b);
  for (let i = 0; i < Math.max(x.numbers.length, y.numbers.length, 3); i++) {
    const p = x.numbers[i] ?? 0n;
    const q = y.numbers[i] ?? 0n;
    if (p !== q) return p < q ? -1 : 1;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  const xs = x.pre.split('.');
  const ys = y.pre.split('.');
  for (let i = 0; i < Math.max(xs.length, ys.length); i++) {
    const p = xs[i];
    const q = ys[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && BigInt(p) !== BigInt(q)) return BigInt(p) < BigInt(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/** The ecosystems whose versions are Debian's order: an operating system's packages. */
const OS =
  /^(alpine|debian|ubuntu|wolfi|chainguard|redhat|centos|rocky|alma|amazon|oracle|photon|suse|azurelinux|mariner)\b/;

/** Two versions of an ecosystem compared in its own order. */
export function compareIn(ecosystem: string, a: string, b: string): number {
  return OS.test(ecosystem) ? compareDpkg(a, b) : compareSemver(a, b);
}

/** One range an advisory names: vulnerable from `introduced` (all before, where absent) to `fixed`, not including it. */
export interface Range {
  introduced?: string | undefined;
  fixed?: string | undefined;
  /** The last vulnerable version, where no release fixes it and the range ends anyway. */
  lastAffected?: string | undefined;
}

/** Whether a version is inside a range. A range with no bound at all holds every version. */
export function inRange(ecosystem: string, version: string, range: Range): boolean {
  const cmp = (a: string, b: string) => compareIn(ecosystem, a, b);
  if (range.introduced !== undefined && cmp(version, range.introduced) < 0) return false;
  if (range.fixed !== undefined && cmp(version, range.fixed) >= 0) return false;
  if (range.lastAffected !== undefined && cmp(version, range.lastAffected) > 0) return false;
  return true;
}

/** The major of a version: its first number, or the whole where it has none. */
export const majorOf = (version: string) => /^v?(\d+)/.exec(version)?.[1] ?? version;

/**
 * The ranges a list of fixed versions gives, as Trivy writes `FixedVersion` (`1.2.3, 2.0.1`): anything below the
 * lowest, and in each later fix's own major line, anything below it. None fixed: every version.
 */
export function rangesOfFixes(ecosystem: string, fixed: readonly string[]): Range[] {
  const sorted = [...fixed].sort((a, b) => compareIn(ecosystem, a, b));
  if (!sorted.length) return [{}];
  const [first, ...rest] = sorted;
  if (OS.test(ecosystem)) return [{ fixed: sorted.at(-1) }];
  return [{ fixed: first }, ...rest.map((fix) => ({ introduced: `${majorOf(fix)}.0.0-0`, fixed: fix }))];
}

/**
 * The ranges a recording's sightings give: each version Trivy found vulnerable lies in a range from the lowest version
 * seen up to the first fix ahead of it, and one with no fix ahead from the lowest seen up. A version below every one
 * seen is not taken to be vulnerable: Trivy said nothing of it, and a package at two majors (one affected, one not)
 * would otherwise have both.
 */
export function rangesSeen(ecosystem: string, versions: readonly string[], fixed: readonly string[]): Range[] {
  const cmp = (a: string, b: string) => compareIn(ecosystem, a, b);
  const fixes = [...fixed].sort(cmp);
  const lowest = new Map<string | undefined, string>();
  for (const version of versions) {
    const fix = fixes.find((each) => cmp(each, version) > 0);
    const low = lowest.get(fix);
    if (low === undefined || cmp(version, low) < 0) lowest.set(fix, version);
  }
  return [...lowest].map(([fix, introduced]) => ({ introduced, ...(fix === undefined ? {} : { fixed: fix }) }));
}

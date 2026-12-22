/**
 * What the recording keeps beyond a pin: the releases after it that the scan, the pin step or a test may ask for, read
 * by the scan's own rules where it has them (`compareTags`, `compareVersions`; an image's line as kinds/image.ts's
 * `tagLine` reads one, which it does not export), and bounded, so a world is a day's answers and not a registry's whole history.
 */
import {
  compareTags,
  compareVersions,
  isPrerelease,
  majorOf,
} from '../../../../../../apps/factory/src/vulnerabilities/versions.ts';

/**
 * A tag's line, as kinds/image.ts's `tagLine` reads it (the same first number, as many numbers, the same prefix, `v`
 * or none, and suffix), or undefined for a tag that is not a version.
 */
function lineOf(tag: string): RegExp | undefined {
  const head = tag.split('-')[0] ?? '';
  const prefix = /^\D*/.exec(head)?.[0] ?? '';
  const version = head.slice(prefix.length);
  if (!/^v?$/.test(prefix) || !/^\d+(\.\d+)*$/.test(version)) return undefined;
  const suffix = tag.slice(prefix.length + version.length).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const [major, ...rest] = version.split('.');
  return new RegExp(`^${prefix}${major}${rest.map(() => '\\.[0-9]+').join('')}${suffix}$`);
}

/** Every tag on a tag's line, newest first. */
export function onLine(tag: string, tags: readonly string[]): string[] {
  const line = lineOf(tag);
  return line ? tags.filter((each) => line.test(each)).sort((a, b) => compareTags(b, a)) : [];
}

export interface TagChoice {
  /** Tags whose image is recorded whole: manifests, configurations and what they hold. */
  whole: string[];
  /** Tags whose digest alone is recorded, so a listing of the repository's tags names them. */
  listed: string[];
}

/**
 * The tags of an image to record: the pinned tag and the `newer` newest after it on its line, and any of `named` the
 * repository has, whole; and every tag on the line after it (up to `most`) and the `below` just before it, listed. A
 * tag that is not a version (`nonroot`, `latest`) is its own line: the tag alone, whole. A recorded repository's
 * listing names these tags alone, each with the digest it named that day: a tag off the pin's line is none the scan,
 * the pin step or the gate reads, and a world that listed it would have to say what it names.
 */
export function chooseTags(
  pinned: string,
  tags: readonly string[],
  options: { newer?: number; below?: number; most?: number; named?: readonly string[] } = {},
): TagChoice {
  const newer = options.newer ?? 3;
  const below = options.below ?? 3;
  const most = options.most ?? 40;
  const line = onLine(pinned, tags);
  if (!line.length && lineOf(pinned) === undefined) return { whole: [pinned], listed: [] };
  const after = line.filter((tag) => compareTags(tag, pinned) > 0);
  const before = line.filter((tag) => compareTags(tag, pinned) < 0);
  const named = (options.named ?? []).filter((tag) => tags.includes(tag));
  const whole = [...new Set([pinned, ...after.slice(0, newer), ...named])];
  const listed = [...new Set([...after.slice(0, most), ...before.slice(0, below)])].filter((t) => !whole.includes(t));
  return { whole, listed };
}

/**
 * The versions of a chart to record after the pinned one, newest first: the `newest` newest, and on the pinned major
 * and each of the `majors` after it the `perMajor` newest, as the scan renders a few of each major for a fix
 * (kinds/chart.ts's `CANDIDATES`, `CHART_MAJORS`). A prerelease, or a version that is not three numbers, never.
 */
export function chooseChartVersions(
  versions: readonly string[],
  pinned: string,
  options: { newest?: number; perMajor?: number; majors?: number } = {},
): string[] {
  const newest = options.newest ?? 10;
  const perMajor = options.perMajor ?? 4;
  const majors = options.majors ?? 3;
  const after = versions
    .filter((version) => /^\d+\.\d+\.\d+$/.test(version) && !isPrerelease(version))
    .filter((version) => compareVersions(version, pinned) > 0)
    .sort((a, b) => compareVersions(b, a));
  const picked = new Set(after.slice(0, newest));
  const pinnedMajor = Number(majorOf(pinned) ?? 0);
  const byMajor = new Map<number, string[]>();
  for (const version of after) {
    const major = Number(majorOf(version) ?? -1);
    if (major < pinnedMajor || major > pinnedMajor + majors) continue;
    const list = byMajor.get(major) ?? [];
    list.push(version);
    byMajor.set(major, list);
  }
  for (const list of byMajor.values()) for (const version of list.slice(0, perMajor)) picked.add(version);
  return [...picked].sort((a, b) => compareVersions(b, a));
}

/** The k3s releases after a pinned one on its line, newest first, `most` at most: kinds/k3s.ts's `k3sLine`, bounded. */
export function newestReleases(line: readonly string[], most = 3): string[] {
  return [...line].reverse().slice(0, most);
}

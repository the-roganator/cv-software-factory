/**
 * Versions, read by one rule wherever the factory orders two: an optional `v`, numbers joined by dots (a missing one
 * zero, each compared as its digits, so one past 2^53 is exact), then semver's pre-release, which sorts before its
 * release, and build, which orders nothing. An image's tag is not semver: what follows its numbers is a variant
 * (`24.21.0-alpine3.24`) or a build that orders (`v1.37.2+k3s2`), so `compareTags` reads tags and k3s's releases, and
 * `compareVersions` every other version. Node runs this with no dependencies, and in the runner's image.
 */

/** A run of digits with no zeros before it: `007` is `7`, and `0` stays. */
const plain = (digits: string) => digits.replace(/^0+(?=\d)/, '');

/** Two runs of digits as the numbers they write: the longer is the greater, and of one length their text orders them. */
function compareDigits(a: string, b: string) {
  const [x, y] = [plain(a), plain(b)];
  if (x.length !== y.length) return x.length < y.length ? -1 : 1;
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Each list's numbers in turn, a missing one read as zero. */
function compareNumbers(a: string[], b: string[]) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = compareDigits(a[i] ?? '0', b[i] ?? '0');
    if (d) return d;
  }
  return 0;
}

/** Two lists part by part, the shorter of two that agree first. */
function compareParts(a: string[], b: string[], compare: (p: string, q: string) => number) {
  for (const [i, p] of a.entries()) {
    const q = b[i];
    if (q === undefined) return 1;
    const d = compare(p, q);
    if (d) return d;
  }
  return a.length < b.length ? -1 : 0;
}

/** A version's release and its pre-release: the `v` and the build left off, and the rest split at its first hyphen. */
function parts(version: string) {
  const [core = ''] = version.trim().replace(/^v/, '').split('+');
  const dash = core.indexOf('-');
  return dash < 0 ? { release: core, pre: undefined } : { release: core.slice(0, dash), pre: core.slice(dash + 1) };
}

/** Whether a version is a pre-release, as semver marks one: a hyphen after its numbers (`1.5.0-rc.1`). */
export const isPrerelease = (version: string) => parts(version).pre !== undefined;

/** A version's numbers as digits with no zeros before them (`v1.02.3-rc.1` is `1`, `2`, `3`); a word is zero. */
export function numbersOf(version: string): string[] {
  return parts(version)
    .release.split('.')
    .map((part) => plain(/^\d+/.exec(part)?.[0] ?? '0'));
}

/** A version's major: its first number, as digits (`v2.1.0` is `2`), or undefined for one with none (`latest`). */
export function majorOf(version: string): string | undefined {
  const first = /^\d+/.exec(version.trim().replace(/^v/, ''))?.[0];
  return first === undefined ? undefined : plain(first);
}

/** A tool's version by its release's tag (`v1.37.4`, `kustomize/v5.8.3`), or undefined for another module's (`api/v0.21.3`). */
export const toolVersion = (tag: string, tool: string): string | undefined =>
  /^v?([^/]+)$/.exec(tag.startsWith(`${tool}/`) ? tag.slice(tool.length + 1) : tag)?.[1];

/** A tool's range in mise.toml's `[tools]` (`pnpm = "12"`), or undefined. */
export function miseRange(toml: string | undefined, tool: string): string | undefined {
  const tools = toml?.split(/^\s*\[\s*tools\s*\]/m)[1]?.split(/^\s*\[/m)[0] ?? '';
  return [...tools.matchAll(/^\s*"?([\w.:/-]+)"?\s*=\s*"([^"]+)"/gm)].find((each) => each[1] === tool)?.[2];
}

/**
 * Two versions as semver orders them, with any count of numbers: by each number in turn; then a pre-release before its
 * release, its identifiers compared one by one, a number's as a number and before any word, and the shorter of two
 * that agree first. A build orders nothing. Negative, zero or positive, as a sort reads it.
 */
export function compareVersions(a: string, b: string): number {
  const x = parts(a);
  const y = parts(b);
  const d = compareNumbers(numbersOf(a), numbersOf(b));
  if (d) return d;
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  return compareParts(x.pre.split('.'), y.pre.split('.'), (p, q) => {
    const [pn, qn] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (pn !== qn) return pn ? -1 : 1;
    return pn ? compareDigits(p, q) : p < q ? -1 : p > q ? 1 : 0;
  });
}

/** A version's line, as a caret range keeps it: its major, or below 1.0 its minor. */
export const lineOf = (version: string) => {
  const [major, minor] = numbersOf(version);
  return major === '0' ? `0.${minor}` : major;
};

/** An advisory's fix for a version: its major's only one, its minor's, or the major's highest; else the lowest above. */
export function fixFor(version: string, fixed: readonly string[]): string | undefined {
  const sorted = fixed.filter((each) => /^\d+\.\d+\.\d+/.test(each)).sort(compareVersions);
  const [major, minor] = numbersOf(version);
  const sameMajor = sorted.filter((each) => numbersOf(each)[0] === major);
  if (sameMajor.length <= 1) return sameMajor[0] ?? sorted.find((each) => compareVersions(each, version) > 0);
  return sameMajor.find((each) => numbersOf(each)[1] === minor) ?? sameMajor.at(-1);
}

/**
 * Two tags of an image, or two of k3s's releases: by the numbers each starts with, after an optional `v`; then by what
 * follows them, its runs of digits as numbers and the text between as text, so `v1.37.2+k3s2` is after
 * `v1.37.2+k3s1` and before `v1.37.2+k3s10`. Nothing sorts before the bare numbers: a tag's ending is a variant or a
 * build, not a pre-release, which is why a tag is not given to `compareVersions`.
 */
export function compareTags(a: string, b: string): number {
  const split = (tag: string) => {
    const text = tag.trim().replace(/^v(?=\d)/, '');
    const head = /^\d+(\.\d+)*/.exec(text)?.[0] ?? '';
    return { numbers: head ? head.split('.') : [], rest: text.slice(head.length).match(/\d+|\D+/g) ?? [] };
  };
  const x = split(a);
  const y = split(b);
  const rest = (p: string, q: string) =>
    /^\d/.test(p) && /^\d/.test(q) ? compareDigits(p, q) : p < q ? -1 : p > q ? 1 : 0;
  return compareNumbers(x.numbers, y.numbers) || compareParts(x.rest, y.rest, rest);
}

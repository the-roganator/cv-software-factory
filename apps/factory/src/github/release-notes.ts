/**
 * What a release says: the next version and its changelog, from the Conventional Commits on main. It reads and writes
 * text alone. The changelog is the record of what has been released: a change it lists is never listed again, and one
 * it does not is listed next. Its format is the one CHANGELOG.md has had since 0.1.0.
 */

export interface Commit {
  sha: string;
  /** The first line of its message. */
  subject: string;
}

export interface Release {
  version: string;
  /** Its section of the changelog. */
  notes: string;
  /** Each line of the section that lists a change. */
  entries: string[];
  /** The whole changelog, with the section first. */
  changelog: string;
}

const TITLE = '# Changelog\n';
const BREAKING = '⚠ BREAKING CHANGES';
/** The types a release lists, in the changelog's order. A breaking change of any type is listed apart, first. */
const SECTIONS: Record<string, string> = {
  feat: 'Features',
  fix: 'Bug Fixes',
  perf: 'Performance Improvements',
  revert: 'Reverts',
};
const ORDER = [BREAKING, ...Object.values(SECTIONS)];

const SUBJECT = /^(?<type>[a-z]+)(?:\((?<scope>[^)]+)\))?(?<breaking>!)?: (?<text>.+)$/;
const VERSION_LINE = /^( {2}"version": ")(\d+\.\d+\.\d+)(")/m;
const HEADING = /^## \[?(\d+\.\d+\.\d+)\b/gm;

/** A package.json's own version. */
export function versionOf(manifest: string): string {
  const version = VERSION_LINE.exec(manifest)?.[2];
  if (!version) throw new Error('package.json has no version line');
  return version;
}

export const withVersion = (manifest: string, version: string): string =>
  manifest.replace(VERSION_LINE, `$1${version}$3`);

/** The versions a changelog has a section for, newest first. */
export const released = (changelog = ''): string[] =>
  [...changelog.matchAll(HEADING)].map(([, version = '']) => version);

/** The section of a changelog for a tag, as its release on GitHub gives it. */
export function notesOf(changelog: string, tag: string): string {
  const section = changelog.split(/^(?=## )/m).find((part) => released(part)[0] === tag.slice(1));
  if (!section) throw new Error(`the changelog has no section for ${tag}`);
  return section.trim();
}

function bump(version: string, sections: ReadonlySet<string>): string {
  const [major = 0, minor = 0, patch = 0] = version.split('.').map(Number);
  // The first release is 0.1.0, whatever it brings.
  if (version === '0.0.0') return '0.1.0';
  if (sections.has(BREAKING) && major > 0) return `${major + 1}.0.0`;
  // Before 1.0.0 a breaking change moves the minor version, as a feature does.
  if (sections.has(BREAKING) || sections.has('Features')) return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

interface Change {
  section: string;
  entry: string;
  /** What orders it in its section: its scope, then its words. */
  key: string;
}

function changeOf(url: string, { sha, subject }: Commit): (Change & { says: string }) | undefined {
  const { type = '', scope, breaking, text = '' } = SUBJECT.exec(subject)?.groups ?? {};
  const section = breaking ? BREAKING : SECTIONS[type];
  if (!section) return undefined;
  const linked = text.replace(/#(\d+)/g, `[#$1](${url}/issues/$1)`);
  const says = `* ${scope ? `**${scope}:** ` : ''}${linked}`;
  const entry = `${says} ([${sha.slice(0, 7)}](${url}/commit/${sha}))`;
  // A subject that ends with its pull request's number names one change, however many commits carry it: the merge queue
  // has put one on main twice. Any other is known by its commit.
  return { section, entry, key: `${scope ?? ''}${text}`, says: /\(#\d+\)$/.test(text) ? says : entry };
}

/** The release that lists every change the changelog does not, or undefined where there is none to list. */
export function nextRelease({
  repo,
  version: last,
  changelog = TITLE,
  commits,
  at,
}: {
  repo: string;
  version: string;
  changelog?: string | undefined;
  /** Newest first, as GitHub lists them. */
  commits: readonly Commit[];
  at: Date;
}): Release | undefined {
  const url = `https://github.com/${repo}`;
  const changes = new Map<string, Change>();
  for (const commit of commits.toReversed()) {
    const change = changeOf(url, commit);
    if (change && !changes.has(change.says) && !changelog.includes(change.says)) changes.set(change.says, change);
  }
  if (!changes.size) return undefined;

  const listed = [...changes.values()].sort((a, b) => a.key.localeCompare(b.key, 'en'));
  const version = bump(last, new Set(listed.map((change) => change.section)));
  const name = last === '0.0.0' ? version : `[${version}](${url}/compare/v${last}...v${version})`;
  const sections = ORDER.map((title) => ({ title, of: listed.filter((change) => change.section === title) }))
    .filter(({ of }) => of.length)
    .map(({ title, of }) => `\n\n### ${title}\n\n${of.map((change) => change.entry).join('\n')}`);
  const notes = `## ${name} (${at.toISOString().slice(0, 10)})\n${sections.join('\n')}`;
  if (!changelog.startsWith(TITLE)) throw new Error('the changelog does not start with its title');
  const before = changelog.slice(TITLE.length).trim();
  return {
    version,
    notes,
    entries: listed.map((change) => change.entry),
    changelog: `${TITLE}\n${notes}\n${before ? `\n${before}\n` : ''}`,
  };
}

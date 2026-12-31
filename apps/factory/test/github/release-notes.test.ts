import { describe, expect, it } from 'vitest';
import { nextRelease, notesOf, released, versionOf, withVersion } from '../../src/github/release-notes.ts';

const REPO = 'the-roganator/cv-software-factory';
const URL = `https://github.com/${REPO}`;
const at = new Date('2026-12-01T23:59:00Z');
/** A commit whose id starts with what is given. */
const commit = (id: string, subject: string) => ({ sha: id.padEnd(40, '0'), subject });

const FIRST = `# Changelog\n\n## [0.15.0](${URL}/compare/v0.14.0...v0.15.0) (2026-11-29)\n\n\n### Features\n\n* **line:** take the work items Martin picks ([#1267](${URL}/issues/1267)) ([7082ca6](${URL}/commit/${'7082ca6'.padEnd(40, '0')}))\n`;
const next = (subjects: string[], version = '0.15.0', changelog: string | undefined = FIRST) =>
  nextRelease({
    repo: REPO,
    version,
    changelog,
    // Newest first, as GitHub lists them.
    commits: subjects.map((subject, i) => commit(`${i + 1}`.repeat(7), subject)).reverse(),
    at,
  });

describe('the next release', () => {
  it('lists each feature, fix and performance change in the changelog’s format, above what was there', () => {
    const release = next([
      'fix(store): empty the feature flags (#1289)',
      'fix: say what the drill does now (#1282)',
      'chore(deploy): run the factory abc1234 on the local cluster (#1290)',
      "feat(samples): give #1314's signing its hour (#1291)",
      'fix(runners): keep a token in a Secret (#1272)',
      'perf(console): draw the reel once (#1292)',
      'docs: say it (#1293)',
    ]);
    const link = (n: number, id: string) =>
      `([#${n}](${URL}/issues/${n})) ([${id.repeat(7)}](${URL}/commit/${id.repeat(7).padEnd(40, '0')}))`;
    expect(release?.notes).toBe(
      [
        `## [0.16.0](${URL}/compare/v0.15.0...v0.16.0) (2026-12-01)`,
        '',
        '',
        '### Features',
        '',
        `* **samples:** give [#1314](${URL}/issues/1314)'s signing its hour ${link(1291, '4')}`,
        '',
        '',
        '### Bug Fixes',
        '',
        `* **runners:** keep a token in a Secret ${link(1272, '5')}`,
        `* say what the drill does now ${link(1282, '2')}`,
        `* **store:** empty the feature flags ${link(1289, '1')}`,
        '',
        '',
        '### Performance Improvements',
        '',
        `* **console:** draw the reel once ${link(1292, '6')}`,
      ].join('\n'),
    );
    expect(release?.changelog).toBe(FIRST.replace('# Changelog\n', `# Changelog\n\n${release?.notes}\n`));
    expect(released(release?.changelog)).toEqual(['0.16.0', '0.15.0']);
    expect(notesOf(release?.changelog ?? '', 'v0.16.0')).toBe(release?.notes);
  });

  it('is none when nothing it lists has changed', () => {
    expect(next(['chore: tidy (#1)', 'test(line): one more (#2)', 'Not a conventional commit'])).toBeUndefined();
    expect(next([])).toBeUndefined();
  });

  it('lists a change once: not one the changelog has, nor one the merge queue put on main twice', () => {
    expect(next(['feat(line): take the work items Martin picks (#1267)'])).toBeUndefined();
    const twice = next(['fix(console): name the row (#1596)', 'fix(console): name the row (#1596)']);
    // The first of the two, so that the second is known by it at the next release.
    expect(twice?.entries).toEqual([expect.stringContaining('[1111111]')]);
    // The same words from another pull request are another change.
    expect(next(['fix: a (#1)', 'fix: a (#2)', 'fix: a', 'fix: a'])?.entries).toHaveLength(4);
  });

  it.each([
    ['a fix', '0.15.0', ['fix: a'], '0.15.1'],
    ['a performance change', '0.15.3', ['perf: a'], '0.15.4'],
    ['a feature', '0.15.3', ['fix: a', 'feat: b'], '0.16.0'],
    ['a breaking change before 1.0.0', '0.15.3', ['fix!: a'], '0.16.0'],
    ['a breaking change after it', '1.2.3', ['refactor(api)!: a', 'feat: b'], '2.0.0'],
    ['a feature after it', '1.2.3', ['feat: b'], '1.3.0'],
    ['the first', '0.0.0', ['fix: a'], '0.1.0'],
  ])('moves the version for %s', (_, version, subjects, to) => {
    expect(next(subjects, version)?.version).toBe(to);
  });

  it('lists a breaking change of any type first, apart', () => {
    const notes = next(['feat: b (#2)', 'chore(api)!: drop a (#1)'])?.notes ?? '';
    expect(notes.indexOf('### ⚠ BREAKING CHANGES\n\n* **api:** drop a')).toBeGreaterThan(0);
    expect(notes.indexOf('### Features')).toBeGreaterThan(notes.indexOf('BREAKING'));
  });

  it('lists a revert last, as a patch', () => {
    const release = next(['revert: the canary drill (#141)', 'fix: b (#2)']);
    expect(release?.version).toBe('0.15.1');
    expect(release?.notes).toMatch(/### Bug Fixes[\s\S]*### Reverts\n\n\* the canary drill /);
  });

  it('starts a changelog where there is none, with nothing to compare it with', () => {
    const release = nextRelease({ repo: REPO, version: '0.0.0', commits: [commit('a', 'feat: begin')], at });
    expect(release?.changelog).toMatch(
      /^# Changelog\n\n## 0\.1\.0 \(2026-12-01\)\n\n\n### Features\n\n\* begin .*\)\)\n$/,
    );
  });

  it('refuses a changelog it would write over', () => {
    expect(() => next(['fix: a'], '0.15.0', 'Something else\n')).toThrow('does not start with its title');
    expect(() => notesOf(FIRST, 'v0.16.0')).toThrow('no section for v0.16.0');
  });
});

describe('a package.json’s version', () => {
  const manifest = '{\n  "name": "a",\n  "version": "0.1.0",\n  "engines": { "version": "9.9.9" }\n}\n';
  it('is its own line, and the one thing a release changes', () => {
    expect(versionOf(manifest)).toBe('0.1.0');
    expect(withVersion(manifest, '0.2.0')).toBe(manifest.replace('0.1.0', '0.2.0'));
    expect(() => versionOf('{}')).toThrow('no version line');
  });
});

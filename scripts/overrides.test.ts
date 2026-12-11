import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';
import { satisfies } from '../apps/factory/src/vulnerabilities/node.ts';
import { compareVersions } from '../apps/factory/src/vulnerabilities/versions.ts';

/**
 * Each override in pnpm-workspace.yaml lifts one parent's copy of a package past a fix the parent's own range does not
 * reach: `parent>child@<fix`, as pnpm reads it, applies where the parent declares a range for the child that admits a
 * version below the fix. Once the parent's release asks for the fix itself, the override matches nothing, and pnpm only
 * warns of that when it resolves the whole graph, which CI's frozen install never does. And where the parent comes to
 * ask for a range that reaches past the fix and below it too, the override still applies, and holds the parent to the
 * override's own range, which may be behind what the parent asks for.
 *
 * So each override must name its fix and lift to a range that starts at it, and every version of its parent the lockfile
 * has must still declare a range that stays wholly below the fix: one that cannot reach it by itself. When a release of
 * the parent moves, the pull request that moves it fails here, and takes the override out (or narrows its parent to the
 * versions that still need it).
 */

/** An override's selector, as written: a parent, perhaps a range of the parent's versions, the child, and its fix. */
const SELECTOR = /^(@?[^@>\s]+)(?:@([^>]+))?>(@?[^@>\s]+)@<(\d+\.\d+\.\d+)$/;

/** Where a range stops: its highest version, and whether that version is in the range, or undefined if it never does. */
type Bound = { version: string; inclusive: boolean } | undefined;

const lower = (a: Bound, b: Bound): Bound => {
  if (!a || !b) return a ?? b;
  const order = compareVersions(a.version, b.version);
  return order < 0 || (order === 0 && !a.inclusive) ? a : b;
};

const higher = (a: Bound, b: Bound): Bound => {
  if (!a || !b) return undefined;
  const order = compareVersions(a.version, b.version);
  return order > 0 || (order === 0 && a.inclusive) ? a : b;
};

/** The version after a partial one's last number: `6` is up to 7.0.0, `6.2` up to 6.3.0. */
function after(numbers: string[]) {
  const [major = '0', minor, patch] = numbers;
  const next = (digits: string) => String(BigInt(digits) + 1n);
  if (minor === undefined) return `${next(major)}.0.0`;
  if (patch === undefined) return `${major}.${next(minor)}.0`;
  return `${major}.${minor}.${next(patch)}`;
}

/** Where one comparator stops; a form not read here throws, so a range is never misread as stopping. */
function boundOf(comparator: string): Bound {
  if (comparator === '*' || comparator === 'x') return undefined;
  const [, operator = '', rest = ''] = /^(>=|<=|>|<|\^|~|=)?(.*)$/.exec(comparator) ?? [];
  const parts = rest.split('.');
  const given = parts.filter((part) => /^\d+$/.test(part));
  // Numbers first, then only wildcards: `6`, `6.x`, `6.2.*`, `6.2.1`.
  const wild = parts.slice(given.length);
  if (given.length === 0 || parts.length > 3 || parts.slice(0, given.length).some((part) => !/^\d+$/.test(part)))
    throw new Error(`a range not read: ${comparator}`);
  if (wild.some((part) => part !== 'x' && part !== '*')) throw new Error(`a range not read: ${comparator}`);
  if (operator === '>=' || operator === '>') return undefined;
  const version = [...given, '0', '0'].slice(0, 3).join('.');
  const partial = given.length < 3;
  if (operator === '<') return { version, inclusive: false };
  // A caret moves the first number it is given that is not zero, or the last it is given if all are.
  if (operator === '^') {
    const first = given.findIndex((number) => BigInt(number) !== 0n);
    return { version: after(given.slice(0, first === -1 ? given.length : first + 1)), inclusive: false };
  }
  if (operator === '~') return { version: after(given.slice(0, 2)), inclusive: false };
  // `<=`, `=` and a bare version: a partial one runs to the end of what it names.
  return partial ? { version: after(given), inclusive: false } : { version, inclusive: true };
}

/** Where a range stops: sets joined by `||`, each of comparators that must all hold, as node.ts reads them. */
function boundOfRange(range: string): Bound {
  const sets = range.split('||').map((set) =>
    set
      .trim()
      .replace(/([<>]=?|=|\^|~)\s+/g, '$1')
      .split(/\s+/)
      .filter(Boolean),
  );
  if (sets.some((set) => set.length === 0)) return undefined;
  return sets.map((set) => set.map(boundOf).reduce(lower)).reduce(higher);
}

/** Whether every version a range admits is below the fix. */
const whollyBelow = (range: string, fix: string) => {
  const bound = boundOfRange(range);
  if (!bound) return false;
  const order = compareVersions(bound.version, fix);
  return order < 0 || (order === 0 && !bound.inclusive);
};

/** A package's declared ranges, by name: what it depends on, optionally or as a peer. */
type Declared = (parent: string, version: string) => Record<string, string>;

/** What an override lifts to: a range that starts at a version, `^8.1.0`, `~8.1.0`, `>=8.1.0` or `8.1.0` itself. */
const TARGET = /^(?:\^|~|>=)?(\d+\.\d+\.\d+)$/;

/** What the overrides that no longer lift anything are, each with why: an empty list when every one still does. */
function stale(overrides: Record<string, string>, locked: string[], declared: Declared): string[] {
  const found: string[] = [];
  for (const [selector, target] of Object.entries(overrides)) {
    const [, parent, parentRange, child = '', fix = ''] = SELECTOR.exec(selector) ?? [];
    if (!parent) {
      found.push(`${selector}: names no parent and fix, as parent>child@<fix`);
      continue;
    }
    const [, from] = TARGET.exec(target) ?? [];
    if (!from || compareVersions(from, fix) < 0)
      found.push(`${selector}: lifts to ${target}, which does not start at ${fix}`);
    const versions = locked
      .filter((key) => key.slice(0, key.lastIndexOf('@')) === parent)
      .map((key) => key.slice(key.lastIndexOf('@') + 1))
      .filter((version) => !parentRange || satisfies(version, parentRange));
    if (versions.length === 0)
      found.push(`${selector}: the lockfile has no ${parent}${parentRange ? ` in ${parentRange}` : ''}`);
    for (const version of versions) {
      const range = declared(parent, version)[child];
      if (range === undefined) found.push(`${selector}: ${parent}@${version} no longer depends on ${child}`);
      else if (!whollyBelow(range, fix))
        found.push(`${selector}: ${parent}@${version} asks for ${child} ${range}, which reaches ${fix} by itself`);
    }
  }
  return found;
}

/** A locked package's manifest, from pnpm's virtual store, with a peer suffix or none. */
function declaredOnDisk(parent: string, version: string): Record<string, string> {
  const store = 'node_modules/.pnpm';
  const entry = `${parent.replace('/', '+')}@${version}`;
  const dir = readdirSync(store).find((name) => name === entry || name.startsWith(`${entry}_`));
  if (!dir) throw new Error(`${entry} is not in ${store}: run pnpm install`);
  const manifest = JSON.parse(readFileSync(join(store, dir, 'node_modules', parent, 'package.json'), 'utf-8'));
  return { ...manifest.peerDependencies, ...manifest.optionalDependencies, ...manifest.dependencies };
}

describe("pnpm-workspace.yaml's overrides", () => {
  it('each still lift a copy its parent cannot lift itself', () => {
    const { overrides = {} } = parse(readFileSync('pnpm-workspace.yaml', 'utf-8'));
    // pnpm writes the lockfile of its own install first, as a document of its own, and the workspace's last.
    const documents = parseAllDocuments(readFileSync('pnpm-lock.yaml', 'utf-8')).map((document) => document.toJS());
    const { packages = {} } = documents.at(-1) ?? {};
    expect(stale(overrides, Object.keys(packages), declaredOnDisk)).toEqual([]);
  });
});

describe('an override', () => {
  const locked = ['css-select@5.2.2', 'css-select@7.0.0', 'other@1.0.0'];
  const asks = (ranges: Record<string, string>) => (parent: string, version: string) =>
    parent === 'css-select' && ranges[version] !== undefined ? { 'css-what': ranges[version] } : {};

  it('is kept while its parent asks only for versions below the fix', () => {
    expect(stale({ 'css-select@5>css-what@<8.1.0': '^8.1.0' }, locked, asks({ '5.2.2': '^6.1.0' }))).toEqual([]);
  });

  it('is stale once its parent asks for the fix', () => {
    expect(
      stale({ 'css-select>css-what@<8.1.0': '^8.1.0' }, locked, asks({ '5.2.2': '^6.1.0', '7.0.0': '^8.1.0' })),
    ).toEqual(['css-select>css-what@<8.1.0: css-select@7.0.0 asks for css-what ^8.1.0, which reaches 8.1.0 by itself']);
  });

  it('is stale when its parent asks for a range that reaches past the fix, as well as below it', () => {
    expect(stale({ 'css-select@7>css-what@<8.1.0': '^8.1.0' }, locked, asks({ '7.0.0': '^8.0.0' }))).toEqual([
      'css-select@7>css-what@<8.1.0: css-select@7.0.0 asks for css-what ^8.0.0, which reaches 8.1.0 by itself',
    ]);
  });

  it('is stale when its parent has gone, or no longer depends on the package', () => {
    expect(stale({ 'gone>css-what@<8.1.0': '^8.1.0', 'other>css-what@<8.1.0': '^8.1.0' }, locked, asks({}))).toEqual([
      'gone>css-what@<8.1.0: the lockfile has no gone',
      'other>css-what@<8.1.0: other@1.0.0 no longer depends on css-what',
    ]);
  });

  it('lifts to a range that starts at the fix', () => {
    const below = asks({ '5.2.2': '^6.1.0' });
    expect(stale({ 'css-select@5>css-what@<8.1.0': '^8.1.0' }, locked, below)).toEqual([]);
    expect(stale({ 'css-select@5>css-what@<8.1.0': '>=8.2.0' }, locked, below)).toEqual([]);
    expect(stale({ 'css-select@5>css-what@<8.1.0': '^8.0.0' }, locked, below)).toEqual([
      'css-select@5>css-what@<8.1.0: lifts to ^8.0.0, which does not start at 8.1.0',
    ]);
    expect(stale({ 'css-select@5>css-what@<8.1.0': 'latest' }, locked, below)).toEqual([
      'css-select@5>css-what@<8.1.0: lifts to latest, which does not start at 8.1.0',
    ]);
  });

  it('names its parent and its fix', () => {
    expect(stale({ 'css-what': '^8.1.0', 'css-select>css-what': '^8.1.0' }, locked, asks({}))).toEqual([
      'css-what: names no parent and fix, as parent>child@<fix',
      'css-select>css-what: names no parent and fix, as parent>child@<fix',
    ]);
  });
});

describe('where a range stops', () => {
  it.each([
    ['^6.1.0', '8.1.0', true],
    ['^8.0.0', '8.1.0', false],
    ['^10.2.4', '11.0.1', true],
    ['^11.0.9', '11.0.1', false],
    ['~11.0.0', '11.0.1', false],
    ['~10.2.0', '11.0.1', true],
    ['^0.2.3', '0.3.0', true],
    ['^0.0.3', '0.0.4', true],
    ['11.0.0', '11.0.1', true],
    ['11.0.1', '11.0.1', false],
    ['10.x', '11.0.0', true],
    ['10', '11.0.0', true],
    ['<11.0.1', '11.0.1', true],
    ['<=11.0.1', '11.0.1', false],
    ['>=10.0.0 <11.0.0', '11.0.1', true],
    ['^9.0.0 || ^10.0.0', '11.0.1', true],
    ['^10.0.0 || ^11.0.0', '11.0.1', false],
    ['>=10.0.0', '11.0.1', false],
    ['*', '11.0.1', false],
  ])('%s is wholly below %s: %s', (range, fix, below) => {
    expect(whollyBelow(range, fix)).toBe(below);
  });

  it.each(['latest', 'npm:other@^1.0.0', '1.0.0 - 2.0.0', '^1.0.0-rc.1'])('is not guessed for %s', (range) => {
    expect(() => whollyBelow(range, '2.0.0')).toThrow('a range not read');
  });
});

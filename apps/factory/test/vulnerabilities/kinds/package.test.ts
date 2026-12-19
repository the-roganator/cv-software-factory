import { describe, expect, it } from 'vitest';
import { packages } from '../../../src/vulnerabilities/kinds/package.ts';
import { ago, finding, reading, updated, type World } from './reading.ts';

/** A package (kinds/package.ts), on npm's answers alone. */
const LOCKFILE = { key: 'pnpm-lock.yaml', kind: 'lockfile' as const, file: 'pnpm-lock.yaml', label: 'pnpm-lock.yaml' };
const made = (world: World, minimumReleaseAge = 1440) => {
  const read = reading(world);
  return { ...read, kind: packages({ answers: read.answers, targets: [LOCKFILE], minimumReleaseAge }) };
};
const ofPackage = (installed: string, fixed: string) =>
  finding('pnpm-lock.yaml', 'CVE-2099-1', 'HIGH', {
    file: 'pnpm-lock.yaml',
    line: 7,
    type: 'pnpm',
    package: 'example',
    installed,
    fixed,
  });

describe('a package', () => {
  it('is fixed by the first fixed version, from the day npm published it, and never inside pnpm’s own age', async () => {
    const { kind, asked } = made({ published: { 'example@1.0.1': ago(3), 'example@1.1.0': ago(1) } }, 2880);
    expect(await kind.fix(ofPackage('1.0.0', '1.0.1, 1.1.0'))).toEqual({
      release: {
        target: { kind: 'version', versions: ['1.0.1'] },
        day: Date.parse(ago(3)),
        notBefore: Date.parse(ago(3)) + 2 * 86_400_000,
      },
    });
    expect(asked).toEqual(['published example@1.0.1']);
  });

  it('is fixed in several versions by a version for each copy, from the day the last was published', async () => {
    const { kind } = made({ published: { 'example@1.0.1': ago(9), 'example@2.0.3': ago(2) } });
    expect(await kind.fix(ofPackage('1.0.0, 2.0.0', '1.0.1, 2.0.3'))).toMatchObject({
      release: { target: { kind: 'version', versions: ['1.0.1', '2.0.3'] }, day: Date.parse(ago(2)) },
    });
  });

  it('has no fix while npm has not published one of its copies’ versions', async () => {
    const { kind } = made({ published: { 'example@1.0.1': ago(9) } });
    expect(await kind.fix(ofPackage('1.0.0, 2.0.0', '1.0.1, 2.0.3'))).toBeUndefined();
  });

  it('is pinned where the scan found it, at the versions installed', () => {
    const { kind } = made({});
    expect(kind.where(ofPackage('1.0.0, 2.0.0', '1.0.1'))).toEqual({
      kind: 'lockfile',
      name: 'example',
      pin: { file: 'pnpm-lock.yaml', line: 7 },
      from: '1.0.0, 2.0.0',
    });
  });

  it('says whether a lockfile resolves a package at a version', () => {
    const { kind } = made({
      files: {
        'pnpm-lock.yaml': "packages:\n\n  example@1.0.0:\n    resolution: {}\n\n  '@scope/other@2.0.0(peer@1.0.0)':\n",
      },
    });
    expect(kind.resolves('example', '1.0.0')).toBe(true);
    expect(kind.resolves('@scope/other', '2.0.0')).toBe(true);
    expect(kind.resolves('example', '1.0.1')).toBe(false);
  });
});

describe('a package that is merely behind', () => {
  const lockfile = (specifier: string, version: string) =>
    `importers:\n\n  .:\n    dependencies:\n      example:\n        specifier: ${specifier}\n        version: ${version}\n\npackages:\n\n  example@${version}:\n    resolution: {}\n`;
  const releases = (...each: [string, number][]) => ({
    latest: each[0]?.[0],
    versions: each.map(([version, days]) => ({ version, published: ago(days) })),
  });
  const behind = async (specifier: string, versions: ReturnType<typeof releases> | undefined, left = false) => {
    const read = reading({ files: { 'pnpm-lock.yaml': lockfile(specifier, '1.2.0') } });
    const answers = { ...read.answers, versions: versions && (async () => versions) };
    const kind = packages({ answers, targets: [LOCKFILE], minimumReleaseAge: 1440 });
    return updated(kind.updates, [LOCKFILE], { left: () => left });
  };

  it('is pinned where an importer names it, by the range its manifest gives', async () => {
    const { pins } = await behind('^1.2.0', releases(['1.2.0', 30]));
    expect(pins).toEqual([
      {
        kind: 'lockfile',
        name: 'example',
        from: '1.2.0',
        pins: [{ file: 'pnpm-lock.yaml', line: 11 }],
        parts: ['^1.2.0'],
        held: [],
      },
    ]);
  });

  it('moves to the newest release its range admits that has waited, by npm’s publish time', async () => {
    const { outcomes, behind: listed } = await behind('^1.2.0', releases(['2.0.0', 30], ['1.4.0', 2], ['1.3.0', 9]));
    expect(outcomes).toEqual(['listed']);
    expect(listed).toMatchObject([{ to: { kind: 'version', versions: ['1.3.0'] }, outside: false }]);
  });

  it('moves outside its range, as a major, only where the range admits nothing newer', async () => {
    const { behind: listed } = await behind('~1.2.0', releases(['1.4.0', 20], ['1.3.0', 30]));
    expect(listed).toMatchObject([{ to: { kind: 'version', versions: ['1.4.0'] }, outside: true }]);
  });

  it('waits while every newer release is too young, and is current where there is none', async () => {
    expect((await behind('^1.2.0', releases(['1.3.0', 1]))).outcomes).toEqual(['waiting']);
    expect((await behind('^1.2.0', releases(['1.2.0', 30]))).outcomes).toEqual(['current']);
  });

  it('is left alone where the policy leaves it, and as it is where the pin step could not move it', async () => {
    expect((await behind('^1.2.0', releases(['1.3.0', 9]), true)).outcomes).toEqual(['left']);
    const workspace = await behind('workspace:*', releases(['1.3.0', 9]));
    expect(workspace).toMatchObject({ pins: [], left: 1 });
  });

  it('is never listed where the sources list no package’s releases', async () => {
    expect((await behind('^1.2.0', undefined)).outcomes).toEqual(['current']);
  });
});

import { describe, expect, it } from 'vitest';
import { packages } from '../../../src/vulnerabilities/kinds/package.ts';
import type { ReadTarget } from '../../../src/vulnerabilities/scan.ts';
import { ago, finding, imageTarget, NOW, reading, updated, type World } from './reading.ts';

/** A package (kinds/package.ts), on npm's answers alone. */
const LOCKFILE = { key: 'pnpm-lock.yaml', kind: 'lockfile' as const, file: 'pnpm-lock.yaml', label: 'pnpm-lock.yaml' };
const made = (world: World) => {
  const read = reading(world);
  return { ...read, kind: packages({ answers: read.answers, targets: [LOCKFILE], now: NOW }) };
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
  it('is fixed by its target where that clears the finding, else by the first younger release that does', async () => {
    const { kind, asked } = made({
      published: { 'example@1.0.1': ago(9), 'example@1.0.2': ago(8), 'example@1.1.0': ago(1) },
    });
    expect(await kind.fix(ofPackage('1.0.0', '1.0.1'))).toEqual({
      release: { target: { kind: 'version', versions: ['1.0.2'] }, day: Date.parse(ago(8)) },
    });
    // Where only a younger release clears it, that is the fix, due in six days.
    expect(await kind.fix(ofPackage('1.0.0', '1.1.0'))).toEqual({
      release: { target: { kind: 'version', versions: ['1.1.0'] }, day: Date.parse(ago(1)) },
    });
    expect(asked).toEqual(['versions example']);
  });

  it('fixes `@types/node` only within the major of the Node mise.toml pins', async () => {
    const { kind } = made({
      files: { 'mise.toml': '[tools]\nnode = "24.24.0"\n' },
      published: { '@types/node@24.20.1': ago(9), '@types/node@26.2.4': ago(9) },
    });
    const types = { ...ofPackage('24.19.5', '24.20.0, 26.0.0'), package: '@types/node' };
    expect(await kind.fix(types)).toMatchObject({ release: { target: { versions: ['24.20.1'] } } });
    expect(await kind.fix({ ...types, installed: '24.20.1', fixed: '26.0.0' })).toBeUndefined();
  });

  it('is fixed in each copy on its own line, from the day the last of them was published', async () => {
    const { kind } = made({
      published: { 'example@1.0.1': ago(9), 'example@2.0.3': ago(9), 'example@2.0.4': ago(2) },
    });
    expect(await kind.fix(ofPackage('1.0.0, 2.0.0', '1.0.1, 2.0.4'))).toMatchObject({
      release: { target: { kind: 'version', versions: ['1.0.1', '2.0.4'] }, day: Date.parse(ago(2)) },
    });
  });

  it('has no fix while one of its copies has no release that reaches it', async () => {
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
  const lockfile = (specifier: string, version: string, name: string) =>
    `importers:\n\n  .:\n    dependencies:\n      ${name}:\n        specifier: ${specifier}\n        version: ${version}\n\npackages:\n\n  ${name}@${version}:\n    resolution: {}\n`;
  const releases = (...each: [string, number][]) => ({
    latest: each[0]?.[0],
    versions: each.map(([version, days]) => ({ version, published: ago(days) })),
  });
  const behind = async (
    specifier: string,
    versions: ReturnType<typeof releases> | undefined,
    name = 'example',
    targets: ReadTarget[] = [LOCKFILE],
  ) => {
    const read = reading({ files: { 'pnpm-lock.yaml': lockfile(specifier, '1.2.0', name) } });
    const answers = { ...read.answers, versions: async () => versions };
    const kind = packages({ answers, targets, now: NOW });
    return updated(kind.updates, targets);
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

  it('moves to the newest release on its major that has waited, by npm’s publish time, whatever its range', async () => {
    const { outcomes, behind: listed } = await behind('~1.2.0', releases(['2.0.0', 30], ['1.4.0', 2], ['1.3.0', 9]));
    expect(outcomes).toEqual(['listed']);
    expect(listed).toMatchObject([{ to: { kind: 'version', versions: ['1.3.0'] }, outside: false }]);
  });

  it('moves to the next major only where its own has nothing newer', async () => {
    const { behind: listed } = await behind('^1.2.0', releases(['2.0.0', 20]));
    expect(listed).toMatchObject([{ to: { kind: 'version', versions: ['2.0.0'] }, outside: true }]);
  });

  it('waits while every newer release is too young, and is current where there is none', async () => {
    expect((await behind('^1.2.0', releases(['1.3.0', 1]))).outcomes).toEqual(['waiting']);
    expect((await behind('^1.2.0', releases(['1.2.0', 30]))).outcomes).toEqual(['current']);
  });

  it('is left to its image where an image brings it, and as it is where the pin step could not move it', async () => {
    const playwright = imageTarget('mcr.microsoft.com/playwright:v1.2.0-noble');
    const pinned = await behind('^1.2.0', releases(['1.3.0', 9]), 'playwright-core', [LOCKFILE, playwright]);
    expect(pinned).toMatchObject({ pins: [], left: 1 });
    // Where the repository pins no image that brings it, it moves as any package does.
    expect((await behind('^1.2.0', releases(['1.3.0', 9]), 'playwright-core')).outcomes).toEqual(['listed']);
    const workspace = await behind('workspace:*', releases(['1.3.0', 9]));
    expect(workspace).toMatchObject({ pins: [], left: 1 });
  });

  it('is never listed where the sources list no package’s releases', async () => {
    expect((await behind('^1.2.0', undefined)).outcomes).toEqual(['current']);
  });
});

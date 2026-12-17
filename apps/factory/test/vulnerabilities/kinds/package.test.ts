import { describe, expect, it } from 'vitest';
import { packages } from '../../../src/vulnerabilities/kinds/package.ts';
import { ago, finding, reading, type World } from './reading.ts';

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

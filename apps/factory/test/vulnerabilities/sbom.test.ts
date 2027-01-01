import { describe, expect, it } from 'vitest';
import { sbomForTrivy, sbomPaths, type TrivyPackage, unreadSystem, withPaths } from '../../src/vulnerabilities/sbom.ts';
import type { TrivyReport } from '../../src/vulnerabilities/scan.ts';

const DPKG = 'acquired package info from DPKG DB: /var/lib/dpkg/status, /usr/share/doc/x/copyright';
const spdx = (name: string, versionInfo: string, purl: string, sourceInfo = DPKG) => ({
  name,
  versionInfo,
  sourceInfo,
  externalRefs: [
    { referenceType: 'cpe23Type', referenceLocator: `cpe:2.3:a:${name}:${name}:*` },
    { referenceType: 'purl', referenceLocator: purl },
  ],
});

/** Packages as Syft 1.58.0 wrote them in the runner's attested SBOM (factory-runner@a5cf5f98), and one of npm's. */
const SYFT = {
  spdxVersion: 'SPDX-2.3',
  packages: [
    spdx(
      'libssl3t64',
      '3.5.10-1~deb13u1',
      'pkg:deb/debian/libssl3t64@3.5.10-1~deb13u1?arch=amd64&distro=debian-13.8&upstream=openssl',
    ),
    spdx('git', '1:2.47.3-0+deb13u1', 'pkg:deb/debian/git@1%3A2.47.3-0%2Bdeb13u1?arch=amd64&distro=debian-13.8'),
    spdx(
      'bash',
      '5.2.37-2+b10',
      'pkg:deb/debian/bash@5.2.37-2%2Bb10?arch=amd64&distro=debian-13.8&upstream=bash%405.2.37-2',
    ),
    spdx(
      'librtmp1',
      '2.4+20151223.gitfa8646d.1-2+b5',
      'pkg:deb/debian/librtmp1@2.4%2B20151223.gitfa8646d.1-2%2Bb5?arch=amd64&distro=debian-13.8&upstream=rtmpdump%402.4%2B20151223.gitfa8646d.1-2',
    ),
    spdx('undici', '7.16.0', 'pkg:npm/undici@7.16.0', 'acquired package info from … manifest file: /repo/undici'),
  ],
};
type Packages = { packages: { name: string; sourceInfo?: string; primaryPackagePurpose?: string }[] };

/** The system's packages above, as Trivy 0.77.0 reports them once handed `sbomForTrivy`'s. */
const READ: TrivyPackage[] = [
  {
    Name: 'libssl3t64',
    Version: '3.5.10-1~deb13u1',
    SrcName: 'openssl',
    SrcVersion: '3.5.10',
    SrcRelease: '1~deb13u1',
  },
  {
    Name: 'git',
    Version: '1:2.47.3-0+deb13u1',
    SrcName: 'git',
    SrcVersion: '2.47.3',
    SrcRelease: '0+deb13u1',
    SrcEpoch: 1,
  },
  { Name: 'bash', Version: '5.2.37-2+b10', SrcName: 'bash', SrcVersion: '5.2.37', SrcRelease: '2' },
  {
    Name: 'librtmp1',
    Version: '2.4+20151223.gitfa8646d.1-2+b5',
    SrcName: 'rtmpdump',
    SrcVersion: '2.4+20151223.gitfa8646d.1',
    SrcRelease: '2',
  },
];

/** Trivy's report of the SBOM above, with a package changed. */
const report = (name?: string, changed: Partial<TrivyPackage> = {}): TrivyReport => ({
  Results: [
    { Class: 'os-pkgs', Packages: READ.map((pkg) => (pkg.Name === name ? { ...pkg, ...changed } : pkg)) },
    { Class: 'lang-pkgs', Packages: [{ Name: 'undici' }] },
  ],
});

describe("an SBOM of Syft's, as Trivy reads one", () => {
  it('names the operating system, and the source and version each of its packages is built from', () => {
    const before = structuredClone(SYFT);
    const { packages } = sbomForTrivy(SYFT) as Packages;
    expect(packages.map(({ name, sourceInfo }) => [name, sourceInfo])).toEqual([
      ['libssl3t64', 'built package from: openssl 3.5.10-1~deb13u1'],
      ['git', 'built package from: git 1:2.47.3-0+deb13u1'],
      // Built again for a library alone (`+b10`): its source's version is not its own.
      ['bash', 'built package from: bash 5.2.37-2'],
      ['librtmp1', 'built package from: rtmpdump 2.4+20151223.gitfa8646d.1-2'],
      ['undici', SYFT.packages[4]?.sourceInfo],
      ['debian', undefined],
    ]);
    expect(packages.at(-1)).toMatchObject({ versionInfo: '13.8', primaryPackagePurpose: 'OPERATING-SYSTEM' });
    expect(SYFT).toEqual(before);
  });

  it('is left as it is with no operating system to name', () => {
    const none = { packages: SYFT.packages.slice(4) };
    expect(sbomForTrivy(none)).toBe(none);
    expect(sbomForTrivy({})).toEqual({});
    expect(unreadSystem(none, { Results: [] })).toBeUndefined();
  });

  it("is unread where Trivy's report lacks one of the system's packages, or has it at another version or from another source", () => {
    const handed = sbomForTrivy(SYFT);
    expect(unreadSystem(handed, report())).toBeUndefined();
    const lost = "Trivy read 3 of its SBOM's 4 operating-system packages";
    expect(unreadSystem(handed, report('git', { Name: 'other' }))).toBe(lost);
    expect(unreadSystem(handed, report('git', { Version: '1:2.47.2-1' }))).toBe(lost);
    // What Trivy 0.77.0 gives an SBOM straight from Syft: no system, so none of its packages.
    expect(unreadSystem(SYFT, { Results: [{ Class: 'lang-pkgs', Packages: [{ Name: 'undici' }] }] })).toBe(
      "Trivy read 0 of its SBOM's 4 operating-system packages",
    );
    // What it gives one that names the system alone: each package its own source, so most findings missed.
    const mistaken = "Trivy read 1 of its SBOM's operating-system packages without their source";
    expect(unreadSystem(handed, report('libssl3t64', { SrcName: 'libssl3t64' }))).toBe(mistaken);
    // The right source at another version: here the package's own, which its source never had.
    expect(unreadSystem(handed, report('bash', { SrcRelease: '2+b10' }))).toBe(mistaken);
  });
});

describe('the paths an SBOM gives', () => {
  it('gives each vulnerable package the one place Syft found it, which Trivy drops reading an SBOM', () => {
    const predicate = {
      packages: [
        {
          name: 'example-bundled',
          versionInfo: '6.28.0',
          sourceInfo:
            'acquired package info from installed node module manifest file: /opt/pnpm/dist/node_modules/example-bundled/index.js',
        },
        {
          name: 'example-twice',
          versionInfo: '1.0.0',
          sourceInfo: 'acquired package info from installed node module manifest file: /a/index.js',
        },
        {
          name: 'example-twice',
          versionInfo: '1.0.0',
          sourceInfo: 'acquired package info from installed node module manifest file: /b/index.js',
        },
      ],
    };
    const report = withPaths(
      {
        Results: [
          {
            Type: 'node-pkg',
            Vulnerabilities: [
              { PkgName: 'example-bundled', InstalledVersion: '6.28.0', VulnerabilityID: 'CVE-2099-1' },
              { PkgName: 'example-twice', InstalledVersion: '1.0.0', VulnerabilityID: 'CVE-2099-2' },
            ],
          },
        ],
      },
      sbomPaths(predicate),
    );
    const [bundled, twice] = report.Results?.[0]?.Vulnerabilities ?? [];
    expect(bundled?.PkgPath).toBe('opt/pnpm/dist/node_modules/example-bundled/index.js');
    // Found in two places: neither is its alone.
    expect(twice?.PkgPath).toBeUndefined();
  });
});

import { describe, expect, it } from 'vitest';
import { advisoriesFromFindings, findingsFor } from '../advisories.ts';
import { contentsOf, findingsIn, fullVersion, osOf, type Report } from './trivy.ts';

/** A report as the pinned Trivy gives one of an image, cut down from flagd's: Debian's packages and a Go binary's. */
const image: Report = {
  Metadata: { OS: { Family: 'debian', Name: '13.7' }, ImageID: 'sha256:8a8c' },
  Results: [
    {
      Target: 'ghcr.io/open-feature/flagd:v0.19.0 (debian 13.7)',
      Class: 'os-pkgs',
      Type: 'debian',
      Packages: [
        {
          ID: 'ca-certificates@20250419',
          Name: 'ca-certificates',
          Version: '20250419',
          SrcName: 'ca-certificates',
          SrcVersion: '20250419',
        },
        { ID: 'libc6@2.41-12', Name: 'libc6', Version: '2.41-12', SrcName: 'glibc', SrcVersion: '2.41-12' },
      ],
      Vulnerabilities: [
        {
          VulnerabilityID: 'DSA-6572-1',
          PkgID: 'ca-certificates@20250419',
          PkgName: 'ca-certificates',
          InstalledVersion: '20250419',
          FixedVersion: '20250419+deb13u1',
          Status: 'fixed',
          DataSource: { ID: 'debian', Name: 'Debian Security Tracker' },
          Title: 'ca-certificates - security update',
          Severity: 'UNKNOWN',
        },
      ],
    },
    {
      Target: 'flagd-build',
      Class: 'lang-pkgs',
      Type: 'gobinary',
      Packages: [
        { ID: 'golang.org/x/net@v0.40.0', Name: 'golang.org/x/net', Version: 'v0.40.0', FilePath: 'flagd-build' },
      ],
      Vulnerabilities: [
        {
          VulnerabilityID: 'CVE-2026-1001',
          PkgName: 'golang.org/x/net',
          PkgPath: 'flagd-build',
          InstalledVersion: 'v0.40.0',
          FixedVersion: '0.41.0, 0.38.2',
          Status: 'fixed',
          Severity: 'HIGH',
          VendorSeverity: { ghsa: 3, nvd: 4 },
          DataSource: { ID: 'ghsa', Name: 'GitHub Security Advisory Go' },
        },
      ],
    },
  ],
};

describe("a Trivy report's contents", () => {
  it('keeps each result with its packages, their paths, ids and sources, and the image OS', () => {
    expect(contentsOf(image)).toEqual({
      os: { family: 'debian', name: '13.7' },
      results: [
        {
          target: 'ghcr.io/open-feature/flagd:v0.19.0 (debian 13.7)',
          class: 'os-pkgs',
          type: 'debian',
          packages: [
            {
              name: 'ca-certificates',
              version: '20250419',
              id: 'ca-certificates@20250419',
              srcName: 'ca-certificates',
              srcVersion: '20250419',
            },
            { name: 'libc6', version: '2.41-12', id: 'libc6@2.41-12', srcName: 'glibc', srcVersion: '2.41-12' },
          ],
        },
        {
          target: 'flagd-build',
          class: 'lang-pkgs',
          type: 'gobinary',
          packages: [
            { name: 'golang.org/x/net', version: 'v0.40.0', path: 'flagd-build', id: 'golang.org/x/net@v0.40.0' },
          ],
        },
      ],
    });
  });

  it('gives no OS for a report that names none, a lockfile or a download', () => {
    expect(osOf({ Results: [] })).toBeUndefined();
    expect(contentsOf({ Results: [{ Target: 'pnpm-lock.yaml', Class: 'lang-pkgs', Type: 'pnpm' }] })).toEqual({
      results: [{ target: 'pnpm-lock.yaml', class: 'lang-pkgs', type: 'pnpm', packages: [] }],
    });
  });
});

describe("a Trivy report's advisories", () => {
  it("names each finding's ecosystem by the image OS or the result's language", () => {
    expect(findingsIn(image).map((each) => [each.ecosystem, each.vulnerability.VulnerabilityID])).toEqual([
      ['debian:13', 'DSA-6572-1'],
      ['go', 'CVE-2026-1001'],
    ]);
  });

  it('becomes advisories the fake Trivy finds again at the version recorded, with the fixes and ratings given', () => {
    const lockfile: Report = {
      Results: [
        {
          Target: 'pnpm-lock.yaml',
          Class: 'lang-pkgs',
          Type: 'pnpm',
          Vulnerabilities: [
            {
              VulnerabilityID: 'GHSA-aaaa-bbbb-cccc',
              PkgName: 'protobufjs',
              InstalledVersion: '7.5.3',
              FixedVersion: '7.5.4',
              Status: 'fixed',
              Severity: 'CRITICAL',
              VendorSeverity: { ghsa: 4 },
              DataSource: { ID: 'ghsa', Name: 'GitHub Security Advisory npm' },
            },
          ],
        },
      ],
    };
    const advisories = advisoriesFromFindings([...findingsIn(image), ...findingsIn(lockfile)]);
    expect(advisories.map((each) => each.id).sort()).toEqual(['CVE-2026-1001', 'DSA-6572-1', 'GHSA-aaaa-bbbb-cccc']);
    const npm = advisories.find((each) => each.id === 'GHSA-aaaa-bbbb-cccc');
    expect(npm).toMatchObject({
      severity: 'CRITICAL',
      vendorSeverity: { ghsa: 4 },
      affected: [{ ecosystem: 'npm', package: 'protobufjs', versions: ['7.5.3'], fixed: ['7.5.4'] }],
    });
    // The fake Trivy finds it at the version recorded, below the fix, and not at the fix.
    expect(findingsFor(advisories, 'npm', { name: 'protobufjs', version: '7.5.3' })).toHaveLength(1);
    expect(findingsFor(advisories, 'npm', { name: 'protobufjs', version: '7.5.4' })).toHaveLength(0);
    expect(
      findingsFor(advisories, 'go', { name: 'golang.org/x/net', version: 'v0.40.0' }).map((v) => v.FixedVersion),
    ).toEqual(['0.41.0']);
  });
});

describe('fullVersion', () => {
  it("joins an operating system's package's epoch, version and release as Trivy's findings name it", () => {
    expect(fullVersion({ Version: '2.36', Release: '9+deb12u10', Epoch: 1 })).toBe('1:2.36-9+deb12u10');
    expect(fullVersion({ Version: '3.5.4-r0' })).toBe('3.5.4-r0');
    expect(fullVersion({ Version: '1.0.0', Epoch: 0 })).toBe('1.0.0');
  });
});

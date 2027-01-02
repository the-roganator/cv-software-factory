/**
 * The world's core: its versions' order, its advisories' matching, its images' bytes and the edits a scenario makes,
 * each held to what the real hosts and Trivy would say.
 */
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { movesFile } from '../../../../../apps/factory/src/vulnerabilities/moves.ts';
import { sealedDay } from '../../../../../apps/factory/src/vulnerabilities/read-moves.ts';
import { kindAt, PinsRefused, refusingNoAnswer } from '../../../../../apps/factory/src/vulnerabilities/registry.ts';
import {
  newKey,
  open,
  STATE_VERSION,
  type State,
  seal,
} from '../../../../../apps/factory/src/vulnerabilities/state.ts';
import { advisoriesFromFindings, affects, ecosystemOf, findingsFor, osEcosystem } from './advisories.ts';
import { Blobs, digestOf } from './blobs.ts';
import { makeImage, nodeLayer, parseReference } from './oci.ts';
import {
  ageSealedState,
  ageSightings,
  daysAgo,
  imageNotServed,
  npmReleaseAged,
  npmReleasesAfter,
  releasesAnswered,
  releasesUnanswered,
} from './scenario.ts';
import { worldFetch } from './tools/fetch.ts';
import { compareDpkg, compareSemver, inRange, rangesOfFixes } from './versions.ts';
import { World } from './world.ts';

const clockAt = (at: number) => ({ now: () => at });
const NOW = Date.parse('2026-12-19T12:00:00Z');

describe('versions', () => {
  it('orders semver, prereleases before their release', () => {
    expect(compareSemver('1.2.3', '1.10.0')).toBeLessThan(0);
    expect(compareSemver('v2.0.0', '2.0.0')).toBe(0);
    expect(compareSemver('2.0.0-rc.1', '2.0.0')).toBeLessThan(0);
    expect(compareSemver('2.0.0-rc.2', '2.0.0-rc.10')).toBeLessThan(0);
    expect(compareSemver('2.0.0-0', '1.9.9')).toBeGreaterThan(0);
  });

  it("orders Debian's and Alpine's versions as dpkg does", () => {
    expect(compareDpkg('3.5.4-r0', '3.5.4-r1')).toBeLessThan(0);
    expect(compareDpkg('3.0.17-1~deb13u1', '3.0.17-1')).toBeLessThan(0);
    expect(compareDpkg('1:1.0', '2.0')).toBeGreaterThan(0);
    expect(compareDpkg('1.2.10', '1.2.9')).toBeGreaterThan(0);
    expect(compareDpkg('2.41-12', '2.41-12+deb13u1')).toBeLessThan(0);
  });

  it('reads a fix list as the ranges below each fix in its own line', () => {
    const ranges = rangesOfFixes('npm', ['2.0.1', '1.2.3']);
    const vulnerable = (v: string) => ranges.some((range) => inRange('npm', v, range));
    expect(vulnerable('1.2.2')).toBe(true);
    expect(vulnerable('1.2.3')).toBe(false);
    expect(vulnerable('1.9.0')).toBe(false);
    expect(vulnerable('2.0.0')).toBe(true);
    expect(vulnerable('2.0.1')).toBe(false);
    expect(rangesOfFixes('npm', [])).toEqual([{}]);
  });
});

describe('advisories', () => {
  const advisory = {
    id: 'GHSA-xxxx-yyyy-zzzz',
    severity: 'HIGH' as const,
    dataSource: { ID: 'ghsa' },
    vendorSeverity: { ghsa: 4 },
    affected: [{ ecosystem: 'npm', package: 'left', fixed: ['1.0.1'] }],
  };

  it('finds a package below the fix, with the fix ahead of it and both ratings', () => {
    const [found] = findingsFor([advisory], 'npm', { name: 'left', version: '1.0.0', path: 'app/node_modules/left' });
    expect(found).toMatchObject({
      VulnerabilityID: 'GHSA-xxxx-yyyy-zzzz',
      InstalledVersion: '1.0.0',
      FixedVersion: '1.0.1',
      Status: 'fixed',
      Severity: 'HIGH',
      VendorSeverity: { ghsa: 4 },
      DataSource: { ID: 'ghsa' },
      PkgPath: 'app/node_modules/left',
    });
    expect(findingsFor([advisory], 'npm', { name: 'left', version: '1.0.1' })).toEqual([]);
    expect(findingsFor([advisory], 'go', { name: 'left', version: '1.0.0' })).toEqual([]);
  });

  it("reads an OS package's ecosystem by its release line, and a language's by its type", () => {
    expect(osEcosystem('alpine', '3.24.1')).toBe('alpine:3.24');
    expect(osEcosystem('debian', '13.1')).toBe('debian:13');
    expect(ecosystemOf({ class: 'os-pkgs', type: 'debian' }, { family: 'debian', name: '13.1' })).toBe('debian:13');
    expect(ecosystemOf({ class: 'lang-pkgs', type: 'node-pkg' })).toBe('npm');
    expect(ecosystemOf({ class: 'lang-pkgs', type: 'gobinary' })).toBe('go');
  });

  it("reads advisories back from Trivy's findings, each version seen kept vulnerable", () => {
    const [read] = advisoriesFromFindings([
      {
        ecosystem: 'debian:13',
        vulnerability: {
          VulnerabilityID: 'CVE-2026-1',
          PkgName: 'libssl3t64',
          InstalledVersion: '3.5.1-1',
          FixedVersion: '3.5.4-1~deb13u1',
          Severity: 'CRITICAL',
        },
      },
    ]);
    const affected = read?.affected[0];
    expect(affected && affects(affected, 'debian:13', 'libssl3t64', '3.5.1-1')).toBe(true);
    expect(affected && affects(affected, 'debian:13', 'libssl3t64', '3.5.4-1~deb13u1')).toBe(false);
    expect(affected && affects(affected, 'debian:13', 'libssl3t64', '3.5.3-1')).toBe(true);
  });
});

describe('images', () => {
  it('reads references as registries do', () => {
    expect(parseReference('postgres:18.6-alpine3.24@sha256:ab')).toEqual({
      host: 'registry-1.docker.io',
      repository: 'library/postgres',
      tag: '18.6-alpine3.24',
      digest: 'sha256:ab',
    });
    expect(parseReference('docker.io/rancher/k3s:v1.37.1-k3s1')).toMatchObject({
      host: 'registry-1.docker.io',
      repository: 'rancher/k3s',
    });
    expect(parseReference('ghcr.io/o/r/x')).toMatchObject({ host: 'ghcr.io', repository: 'o/r/x', tag: undefined });
    expect(parseReference('localhost:5000/x:1')).toMatchObject({ host: 'localhost:5000', repository: 'x', tag: '1' });
  });

  it('makes an image whose every digest is its bytes', () => {
    const blobs = new Blobs();
    const made = makeImage(blobs, [
      { platform: { os: 'linux', architecture: 'amd64' }, env: ['NODE_VERSION=24.24.0'] },
    ]);
    expect(digestOf(blobs.get(made.digest) ?? '')).toBe(made.digest);
    const [platform] = made.platforms;
    expect(digestOf(blobs.get(platform?.manifest ?? '') ?? '')).toBe(platform?.manifest);
    expect(blobs.json<{ config: { Env: string[] } }>(platform?.config ?? '')?.config.Env).toEqual([
      'NODE_VERSION=24.24.0',
    ]);
    // The same image made again is the same bytes.
    expect(
      makeImage(new Blobs(), [{ platform: { os: 'linux', architecture: 'amd64' }, env: ['NODE_VERSION=24.24.0'] }])
        .digest,
    ).toBe(made.digest);
  });

  it("names Node's release in a layer's bin/node as Node's builds do", () => {
    const text = gunzipSync(nodeLayer('24.22.3')).toString('latin1');
    expect(text).toContain('nodejs/bin/node');
    expect(text).toContain('https://nodejs.org/download/release/v24.22.3/');
  });
});

describe('edits', () => {
  it('publishes an image at a tag, and takes a digest away from its repository', () => {
    const world = World.empty(clockAt(NOW));
    const made = world.publishImage('postgres:18.7-alpine3.24', { contents: { results: [] } });
    expect(world.digestOf('docker.io/library/postgres:18.7-alpine3.24')).toBe(made.digest);
    expect(world.platformManifest(made.digest)).toBe(made.platforms[0]?.manifest);
    expect(world.repository('registry-1.docker.io', 'library/postgres')?.manifests).toContain(made.digest);
    imageNotServed(world, 'postgres:18.7-alpine3.24', 'unserved-digest');
    expect(world.repository('registry-1.docker.io', 'library/postgres')?.manifests).not.toContain(made.digest);
    expect(world.digestOf('postgres:18.7-alpine3.24')).toBe(made.digest);
  });

  it('publishes npm releases at their age, moving latest only to the newest stable one', () => {
    const world = World.empty(clockAt(NOW));
    npmReleaseAged(world, 'left', '1.0.0', 30, { provenance: 'trusted' });
    npmReleaseAged(world, 'left', '1.1.0', 2);
    world.publishNpm('left', '2.0.0-rc.1');
    const pkg = world.npmPackage('left');
    expect(pkg?.['dist-tags'].latest).toBe('1.1.0');
    expect(pkg?.time['1.0.0']).toBe(new Date(daysAgo(world, 30)).toISOString());
    expect(pkg?.versions['1.0.0']?._npmUser).toMatchObject({ trustedPublisher: { id: 'github' } });
    expect(pkg?.versions['1.1.0']?._npmUser).not.toHaveProperty('trustedPublisher');
    expect(world.data.downloads['https://registry.npmjs.org/left/-/left-1.1.0.tgz']).toBeDefined();
  });

  it("sets a package's releases after one of its own, whatever it had published since", () => {
    const world = World.empty(clockAt(NOW));
    for (const [version, days] of [
      ['1.0.8', 30],
      ['1.0.9', 20],
      ['1.0.10', 9],
      ['1.1.0', 1],
      ['2.0.0-rc.1', 1],
    ] as const)
      npmReleaseAged(world, 'left', version, days, { provenance: 'trusted' });
    npmReleasesAfter(world, 'left', '1.0.9', [8, 3]);
    const pkg = world.npmPackage('left');
    expect(Object.keys(pkg?.versions ?? {})).toEqual(['1.0.8', '1.0.9', '1.0.10', '1.0.11']);
    expect(pkg?.time).toMatchObject({
      '1.0.10': new Date(daysAgo(world, 8)).toISOString(),
      '1.0.11': new Date(daysAgo(world, 3)).toISOString(),
    });
    expect(pkg?.time).not.toHaveProperty('1.1.0');
    expect(pkg?.['dist-tags']).toEqual({ latest: '1.0.11' });
    expect(() => npmReleasesAfter(world, 'left', '1.0.7', [3])).toThrow('the world’s npm has no left@1.0.7');
  });

  it("publishes a tool's release as its last one's downloads named for the new version", () => {
    const world = World.empty(clockAt(NOW));
    const contents = { results: [{ target: 'simtool', class: 'lang-pkgs', type: 'gobinary', packages: [] }] };
    world.publishRelease('o/simtool', 'v1.2.0', {
      at: daysAgo(world, 40),
      assets: [{ name: 'simtool_1.2.0_linux_amd64.tar.gz', contents }],
    });
    const release = world.publishTool('o/simtool', '1.2.1');
    expect(release.tag_name).toBe('v1.2.1');
    expect(release.assets.map((a) => a.name)).toEqual(['simtool_1.2.1_linux_amd64.tar.gz']);
    const url = 'https://github.com/o/simtool/releases/download/v1.2.1/simtool_1.2.1_linux_amd64.tar.gz';
    expect(world.data.tools[url]).toEqual(contents);
    expect(world.releasesOf('o/simtool').map((r) => r.tag_name)).toEqual(['v1.2.1', 'v1.2.0']);
  });

  it("names a release's downloads as its own major's do, whatever an older line released since", () => {
    const world = World.empty(clockAt(NOW));
    world.publishRelease('o/simtool', 'v2.0.0', { at: daysAgo(world, 40), assets: [{ name: 'simtool-darwin-x64' }] });
    world.publishRelease('o/simtool', 'v1.9.1', { at: daysAgo(world, 2), assets: [{ name: 'simtool-macos-x64' }] });
    expect(world.publishTool('o/simtool', '2.0.1').assets.map((a) => a.name)).toEqual(['simtool-darwin-x64']);
  });

  it("keeps GitHub's API from answering a tool's releases in each way, every one the pin step's `unanswered`", async () => {
    const world = World.empty(clockAt(NOW));
    world.publishRelease('k3d-io/k3d', 'v5.9.0', { at: daysAgo(world, 20) });
    world.publishRelease('k3s-io/k3s', 'v1.37.4+k3s1', { at: daysAgo(world, 20) });
    // The step's own way to a registry (scripts/derive.ts): a host that gives no answer at all is its refusal.
    const get = refusingNoAnswer(worldFetch(world));
    const releases = 'https://api.github.com/repos/k3d-io/k3d/releases?per_page=100';
    for (const answer of ['rate-limited', 'server-error'] as const) {
      releasesUnanswered(world, 'k3d-io/k3d', answer);
      const response = await get(releases);
      expect([answer, response.status, kindAt(response)]).toEqual([
        answer,
        answer === 'rate-limited' ? 403 : 503,
        'unanswered',
      ]);
      releasesAnswered(world);
    }
    releasesUnanswered(world, 'k3d-io/k3d', 'none');
    const silence = await get(releases).catch((error: unknown) => error);
    expect(silence).toBeInstanceOf(PinsRefused);
    expect(silence).toMatchObject({ kind: 'unanswered', message: 'api.github.com did not answer.' });
    // Another repository's releases are still answered, and k3d's once the silence ends.
    expect((await get('https://api.github.com/repos/k3s-io/k3s/releases')).status).toBe(200);
    releasesAnswered(world);
    expect((await get(releases)).status).toBe(200);
  });

  it('saves and loads a world whole', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const world = World.empty(clockAt(NOW), 'saved');
    world.publishImage('ghcr.io/o/r:1', { contents: { results: [] }, node: '24.24.0', nodeIn: 'layer' });
    world.publishNpm('@scope/left', '1.0.0');
    const dir = mkdtempSync(join(tmpdir(), 'world-'));
    world.save(dir);
    const loaded = World.load(dir, clockAt(NOW));
    expect(loaded.data.name).toBe('saved');
    expect(loaded.npmNames()).toEqual(['@scope/left']);
    const digest = loaded.digestOf('ghcr.io/o/r:1') ?? '';
    expect(loaded.manifest(digest)?.json.manifests).toHaveLength(2);
  });
});

describe('sightings', () => {
  const state: State = {
    version: STATE_VERSION,
    repository: 'o/r',
    run: '42',
    day: sealedDay(movesFile([], { repository: 'o/r', now: Date.parse('2026-12-18T06:00:00Z') }, '42'), [], [], []),
    findings: [
      {
        advisory: 'CVE-1',
        package: 'openssl',
        installed: '3.5.4-r0',
        file: 'deploy/x.yaml',
        line: 3,
        repository: 'postgres',
        type: 'alpine',
        severity: 'HIGH',
        seen: '2026-12-18T00:00:00Z',
        item: 'postgres:18.6',
        label: 'postgres:18.6',
      },
    ],
    sighted: [
      { what: `sha256:${'a'.repeat(64)}`, seen: '2026-12-18T00:00:00Z' },
      { what: 'chart grafana 13.7.0', seen: '2026-12-18T06:00:00Z' },
    ],
  };

  it('moves what the scan saw back by days, the finding itself only when asked', () => {
    const aged = ageSightings(state, 3);
    expect(aged.sighted.map((each) => each.seen)).toEqual(['2026-12-15T00:00:00Z', '2026-12-15T06:00:00Z']);
    expect(aged.findings[0]?.seen).toBe('2026-12-18T00:00:00Z');
    expect(ageSightings(state, 1, { findings: true }).findings[0]?.seen).toBe('2026-12-17T00:00:00Z');
    expect(ageSightings(state, 1, { which: (what) => what.startsWith('chart ') }).sighted[0]?.seen).toBe(
      '2026-12-18T00:00:00Z',
    );
  });

  it('ages a sealed state, which opens again with the same key for the same run', () => {
    const key = Buffer.from(newKey(), 'base64');
    const aged = ageSealedState(seal(state, key), key, 'o/r', '42', 2);
    expect(open(aged, key, 'o/r', '42').sighted[1]?.seen).toBe('2026-12-16T06:00:00Z');
  });
});

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { findingsOf as gateFindings } from '../../../../../../apps/factory/src/gates/lockfile-scan.ts';
import { nodeInConfig, nodeInSbom } from '../../../../../../apps/factory/src/vulnerabilities/node.ts';
import { sbomForTrivy, sbomPaths } from '../../../../../../apps/factory/src/vulnerabilities/sbom.ts';
import {
  databaseAge,
  findingsOf,
  isAnswer,
  isRefusal,
  readLockfile,
  readOurs,
  type Tools,
  type TrivyReport,
} from '../../../../../../apps/factory/src/vulnerabilities/scan.ts';
import { FAULTS } from '../faults.ts';
import { TOOL_MARKER, World } from '../world.ts';
import { docker } from './docker.ts';
import { IMAGE_CONTENTS, LOCKFILE } from './fixtures.ts';
import { spdxOf } from './trivy.ts';

const REPO = join(import.meta.dirname, '../../../../../..');
const TRIVY = 'ghcr.io/aquasecurity/trivy:0.77.0';
const at = Date.parse('2026-12-01T12:00:00Z');
const clock = { now: () => at };

function newWorld() {
  const world = World.empty(clock);
  world.publishImage(TRIVY, { contents: { results: [] } });
  world.stageNpmAdvisory({ id: 'GHSA-lodash', package: 'lodash', fixed: ['4.17.21'], severity: 'HIGH' });
  world.stageNpmAdvisory({ id: 'GHSA-left-pad', package: 'left-pad', fixed: ['1.3.1'], severity: 'LOW' });
  world.stageAdvisory({
    id: 'CVE-2026-0001',
    severity: 'CRITICAL',
    dataSource: { ID: 'debian', Name: 'Debian Security Tracker' },
    vendorSeverity: { debian: 4 },
    affected: [{ ecosystem: 'debian:13', package: 'openssl', fixed: ['3.5.2-1'] }],
  });
  return world;
}

/** The scan's tools as `realTools` has them, but Docker the world's: the same command line, run in the process. */
function simTools(world: World, cache: string, work: string, job = ''): Tools {
  let count = 0;
  const temp = () => mkdtempSync(join(work, 'target-'));
  return {
    temp,
    async trivy(args, src) {
      const out = temp();
      const name = `report-${++count}.json`;
      const result = await docker(world, {
        tool: 'docker',
        cwd: work,
        env: { RUNNER_TEMP: job },
        args: [
          'run',
          '--rm',
          '-e',
          'DOCKER_CONFIG=/docker',
          '-v',
          `${join(work, 'docker')}:/docker:ro`,
          '-v',
          `${cache}:/cache`,
          '-v',
          `${out}:/out`,
          ...(src ? ['-v', `${src}:/src:ro`] : []),
          TRIVY,
          ...args.slice(0, 1),
          '--cache-dir',
          '/cache',
          '--skip-db-update',
          '--skip-java-db-update',
          '--quiet',
          '--timeout',
          '20m',
          '--format',
          'json',
          '--output',
          `/out/${name}`,
          ...args.slice(1),
        ],
      });
      if (result.code !== 0)
        throw Object.assign(new Error(`Command failed: docker run …`), { stderr: String(result.stderr) });
      return JSON.parse(readFileSync(join(out, name), 'utf-8')) as TrivyReport;
    },
    attestations: async () => [],
    render: async () => '',
    fetch: async () => '',
    retry: (what) => what(),
  };
}

/** The databases pulled into a cache, as scan.ts's `databases` pulls them. */
async function pullDatabases(world: World, cache: string, job = '') {
  for (const args of [
    ['--download-db-only', '--db-repository', 'ghcr.io/aquasecurity/trivy-db:2'],
    ['--download-java-db-only', '--java-db-repository', 'ghcr.io/aquasecurity/trivy-java-db:1'],
  ])
    expect(
      await docker(world, {
        tool: 'docker',
        cwd: cache,
        env: { RUNNER_TEMP: job },
        args: ['run', '--rm', '-v', `${cache}:/cache`, TRIVY, 'image', '--cache-dir', '/cache', '--quiet', ...args],
      }),
    ).toMatchObject({ code: 0 });
}

function setUp() {
  const world = newWorld();
  const work = mkdtempSync(join(tmpdir(), 'sim-trivy-'));
  const cache = join(work, 'cache');
  mkdirSync(cache);
  return { world, work, cache, tools: simTools(world, cache, work) };
}

const lockfileTarget = (file: string) => ({
  item: { kind: 'lockfile' as const, name: file, file, line: 1 },
  key: `lockfile ${file}`,
  label: file,
});

describe("Trivy's databases", () => {
  it('are pulled from their registry, built when the world says', async () => {
    const { world, cache } = setUp();
    await pullDatabases(world, cache);
    expect(databaseAge(readFileSync(join(cache, 'db/metadata.json'), 'utf-8'), clock.now())).toBe(3_600_000);
    expect(JSON.parse(readFileSync(join(cache, 'java-db/metadata.json'), 'utf-8'))).toMatchObject({ Version: 1 });
  });

  it('fail to pull, in Trivy’s words, where their registry does not answer', async () => {
    const { world, cache } = setUp();
    world.fault(FAULTS.serverError('ghcr.io', '/v2/aquasecurity/trivy-db/'));
    const result = await docker(world, {
      tool: 'docker',
      cwd: cache,
      env: {},
      args: [
        'run',
        '--rm',
        '-v',
        `${cache}:/cache`,
        TRIVY,
        'image',
        '--cache-dir',
        '/cache',
        '--download-db-only',
        '--db-repository',
        'ghcr.io/aquasecurity/trivy-db:2',
      ],
    });
    expect(result.code).toBe(1);
    expect(String(result.stderr).split('\n').filter(Boolean).at(-1)).toMatch(
      /^\t\* GET https:\/\/ghcr\.io\/v2\/aquasecurity\/trivy-db\/manifests\/2: unexpected status code 503/,
    );
  });

  it('are asked of the cache with --skip-db-update, and refused where it holds none', async () => {
    const { tools, work } = setUp();
    const dir = join(work, 'src');
    mkdirSync(dir);
    writeFileSync(join(dir, 'pnpm-lock.yaml'), LOCKFILE);
    const error = await tools.trivy(['fs', '/src'], dir).catch((thrown: unknown) => thrown);
    expect(String((error as { stderr: string }).stderr)).toContain(
      '--skip-db-update cannot be specified on the first run',
    );
  });
});

describe('Trivy on a lockfile', () => {
  it('reads every package of each document, and the scan judges it read', async () => {
    const { world, cache, tools, work } = setUp();
    await pullDatabases(world, cache);
    writeFileSync(join(work, 'pnpm-lock.yaml'), LOCKFILE);
    const read = await readLockfile(tools, work, lockfileTarget('pnpm-lock.yaml'));
    expect(read.unreadable).toBeUndefined();
    expect(read.reports).toHaveLength(2);
    const findings = findingsOf(read, LOCKFILE.split('\n'));
    expect(findings.map((f) => [f.advisory, f.package, f.installed, f.fixed, f.severity])).toEqual([
      ['GHSA-left-pad', 'left-pad', '1.3.0', '1.3.1', 'LOW'],
      ['GHSA-lodash', 'lodash', '4.17.20', '4.17.21', 'HIGH'],
    ]);
    expect(findings.find((f) => f.package === 'lodash')?.line).toBe(
      LOCKFILE.split('\n').indexOf('  lodash@4.17.20:') + 1,
    );
  });

  it('marks a package only development dependencies reach, as the lockfile gate reads it', async () => {
    const { world, cache, tools, work } = setUp();
    await pullDatabases(world, cache);
    const dir = join(work, 'one');
    mkdirSync(dir);
    writeFileSync(join(dir, 'pnpm-lock.yaml'), LOCKFILE.split('\n---\n')[1] ?? '');
    const report = await tools.trivy(
      ['fs', '--scanners', 'vuln', '--include-dev-deps', '--list-all-pkgs', '/src'],
      dir,
    );
    expect(report.Results?.[0]).toMatchObject({ Target: 'pnpm-lock.yaml', Class: 'lang-pkgs', Type: 'pnpm' });
    const found = gateFindings('pnpm-lock.yaml', { report: JSON.stringify(report) });
    expect(Array.isArray(found) && found.map((f) => [f.pkg, f.dev])).toEqual([
      ['left-pad', true],
      ['lodash', false],
    ]);
  });

  it('reads the whole of this repository’s own lockfile, as pnpm wrote it', async () => {
    const { world, cache, tools } = setUp();
    await pullDatabases(world, cache);
    const read = await readLockfile(tools, REPO, lockfileTarget('pnpm-lock.yaml'));
    expect(read.unreadable).toBeUndefined();
    expect(read.reports.flatMap((r) => r.Results ?? []).flatMap((r) => r.Packages ?? []).length).toBeGreaterThan(100);
  });
});

describe('Trivy on an image', () => {
  async function imageWorld() {
    const set = setUp();
    await pullDatabases(set.world, set.cache);
    const made = set.world.publishImage('ghcr.io/o/app:1', { contents: IMAGE_CONTENTS, node: '24.22.0' });
    return { ...set, made };
  }
  const scanImage = (tools: Tools, reference: string) =>
    tools.trivy(['image', '--scanners', 'vuln', '--list-all-pkgs', '--image-src', 'remote', '--', reference]);

  it('pulls it through the registry and reports what the world says it holds', async () => {
    const { tools, made } = await imageWorld();
    const report = await scanImage(tools, 'ghcr.io/o/app:1');
    expect(report.Metadata?.ImageID).toBe(made.platforms[0]?.config);
    expect(report.Metadata?.RepoDigests).toEqual([`ghcr.io/o/app@${made.digest}`]);
    expect(nodeInConfig(report.Metadata?.ImageConfig)).toBe('24.22.0');
    expect(report.Results?.map((r) => r.Target)).toEqual(['ghcr.io/o/app:1 (debian 13.1)', 'Node.js']);
    expect(report.Results?.flatMap((r) => (r.Vulnerabilities ?? []).map((v) => v.VulnerabilityID))).toEqual([
      'CVE-2026-0001',
      'GHSA-lodash',
    ]);
    expect(report.Results?.[1]?.Vulnerabilities?.[0]?.PkgPath).toBe('opt/app/node_modules/lodash/package.json');
  });

  it('reads the platform it is asked for', async () => {
    const { tools, made } = await imageWorld();
    const report = await tools.trivy([
      'image',
      '--scanners',
      'vuln',
      '--platform',
      'linux/arm64',
      '--',
      `ghcr.io/o/app@${made.digest}`,
    ]);
    expect(report.Metadata?.ImageID).toBe(made.platforms[1]?.config);
  });

  it('fails as Trivy does, so the scan tells an answer from a refusal and a fault', async () => {
    const { tools, world } = await imageWorld();
    const failure = (reference: string) => scanImage(tools, reference).catch((error: unknown) => error);
    const missing = await failure('ghcr.io/o/app:2');
    expect(isAnswer(missing)).toBe(true);
    world.fault(FAULTS.tooMany('ghcr.io', '/v2/o/app/'));
    const limited = await failure('ghcr.io/o/app:1');
    expect([isAnswer(limited), isRefusal(limited)]).toEqual([false, true]);
    world.clearFaults();
    world.fault(FAULTS.serverError('ghcr.io', '/v2/o/app/'));
    expect(isRefusal(await failure('ghcr.io/o/app:1'))).toBe(true);
    world.clearFaults();
    world.fault(FAULTS.none('ghcr.io', '/v2/o/app/'));
    const dropped = await failure('ghcr.io/o/app:1');
    expect([isAnswer(dropped), isRefusal(dropped)]).toEqual([false, false]);
    expect(String((dropped as { stderr: string }).stderr)).toMatch(/: EOF$/m);
  });

  it('fails, saying so, where the world holds no contents for it', async () => {
    const { tools, world } = await imageWorld();
    const made = world.publishImage('ghcr.io/o/other:1', { contents: { results: [] } });
    delete world.data.contents[made.platforms[0]?.manifest ?? ''];
    const error = await scanImage(tools, 'ghcr.io/o/other:1').catch((thrown: unknown) => thrown);
    expect(String((error as { stderr: string }).stderr)).toContain('holds no contents');
  });

  it('is not run where its own image cannot be pulled', async () => {
    const world = World.empty(clock);
    const result = await docker(world, {
      tool: 'docker',
      cwd: tmpdir(),
      env: {},
      args: ['run', '--rm', TRIVY, 'image', '--download-db-only'],
    });
    expect(result.code).toBe(125);
    expect(String(result.stderr)).toContain(`Unable to find image '${TRIVY}' locally`);
  });
});

describe('Trivy on an SBOM of ours', () => {
  it('reads the packages of the SPDX document Syft would make, and the scan reads its Node from it', async () => {
    const { world, cache, work } = setUp();
    await pullDatabases(world, cache);
    const spdx = spdxOf(IMAGE_CONTENTS, '24.22.0', 'ghcr.io/o/ours');
    expect(nodeInSbom(spdx)).toBe('24.22.0');
    expect([...sbomPaths(spdx).keys()]).toContain('lodash@4.17.20');
    const tools = { ...simTools(world, cache, work), attestations: async () => [spdx] };
    const image = 'ghcr.io/o/ours@sha256:0000000000000000000000000000000000000000000000000000000000000000';
    const read = await readOurs(tools, {
      item: { kind: 'ours', name: image, file: 'deploy/x.yaml', line: 3, image, signer: 'signer' },
      key: `deploy/x.yaml ghcr.io/o/ours`,
      label: image,
      image,
      signer: 'signer',
    });
    expect(read).toMatchObject({ source: 'sbom', node: '24.22.0' });
    const findings = findingsOf(read);
    // The Debian packages too: the scan names their system and sources to Trivy, as Syft does not.
    expect(findings.map((f) => [f.advisory, f.type, f.path])).toEqual([
      ['CVE-2026-0001', 'debian', undefined],
      ['GHSA-lodash', 'node-pkg', 'opt/app/node_modules/lodash/package.json'],
    ]);
  });

  it("reads none of its operating system's packages straight from Syft, as the real one does", async () => {
    const { world, cache, work } = setUp();
    await pullDatabases(world, cache);
    const dir = mkdtempSync(join(work, 'sbom-'));
    writeFileSync(join(dir, 'sbom.spdx.json'), JSON.stringify(spdxOf(IMAGE_CONTENTS, '24.22.0', 'ghcr.io/o/ours')));
    const args = ['sbom', '--scanners', 'vuln', '--list-all-pkgs', '/src/sbom.spdx.json'];
    const report = await simTools(world, cache, work).trivy(args, dir);
    expect(report.Results?.map((result) => result.Class)).toEqual(['lang-pkgs']);
  });

  it("decodes a name in an operating system's package's purl, as Syft writes libstdc++6's", async () => {
    const { world, cache, work } = setUp();
    await pullDatabases(world, cache);
    const dir = mkdtempSync(join(work, 'sbom-'));
    const referenceLocator = 'pkg:deb/debian/libstdc%2B%2B6@14.2.0-19?arch=amd64&distro=debian-13.8&upstream=gcc-14';
    const pkg = {
      name: 'libstdc++6',
      versionInfo: '14.2.0-19',
      externalRefs: [{ referenceType: 'purl', referenceLocator }],
    };
    writeFileSync(join(dir, 'sbom.spdx.json'), JSON.stringify(sbomForTrivy({ packages: [pkg] })));
    const args = ['sbom', '--scanners', 'vuln', '--list-all-pkgs', '/src/sbom.spdx.json'];
    const report = await simTools(world, cache, work).trivy(args, dir);
    expect(report.Results?.[0]?.Packages).toMatchObject([{ Name: 'libstdc++6', SrcName: 'gcc-14' }]);
  });
});

describe("Trivy on a tool's download", () => {
  it('reads what the world says the download holds, once unpacked', async () => {
    const { world, cache, tools, work } = setUp();
    await pullDatabases(world, cache);
    world.stageAdvisory({
      id: 'GO-2026-0001',
      severity: 'MEDIUM',
      affected: [{ ecosystem: 'go', package: 'golang.org/x/net', fixed: ['v0.40.0'] }],
    });
    const release = world.publishRelease('o/tool', 'v1.2.0', {
      assets: [
        {
          name: 'tool_1.2.0_linux_amd64.tar.gz',
          contents: {
            results: [
              {
                target: 'usr/local/bin/tool',
                class: 'lang-pkgs',
                type: 'gobinary',
                packages: [{ name: 'golang.org/x/net', version: 'v0.39.0' }],
              },
            ],
          },
        },
      ],
    });
    const url = release.assets[0]?.browser_download_url ?? '';
    const dir = join(work, 'tool');
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'release.tar'),
      gunzipSync(world.blobs.get(world.data.downloads[url] ?? '') ?? Buffer.alloc(0)),
    );
    execFileSync('tar', ['--extract', '--file', join(dir, 'release.tar'), '--directory', dir]);
    expect(readFileSync(join(dir, TOOL_MARKER), 'utf-8')).toContain('o/tool');
    const report = await tools.trivy(['rootfs', '--scanners', 'vuln', '/src'], dir);
    expect(report.Results?.[0]?.Vulnerabilities?.map((v) => [v.VulnerabilityID, v.FixedVersion])).toEqual([
      ['GO-2026-0001', 'v0.40.0'],
    ]);
    const empty = mkdtempSync(join(work, 'nothing-'));
    expect((await tools.trivy(['rootfs', '--scanners', 'vuln', '/src'], empty)).Results).toEqual([]);
  });
});

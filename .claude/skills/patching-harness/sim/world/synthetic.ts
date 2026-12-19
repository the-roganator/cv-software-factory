/**
 * A small world made in code, for the fast tests: a handful of everything the scan, its pin step and the review gate
 * ask, each with a past, a present and a release still inside its wait, and an advisory or two for each kind of pin to
 * find. It is built as of the clock it is given, every time counted back from then, so it is the same world whatever
 * day a test runs, and its digests are its bytes', made here (oci.ts), so they are the same on every run too.
 *
 * It stands for no real repository: a test writes its own checkout's pins from `refs`, the Trivy and Syft it runs among
 * them. The one exception is the scan's proof (proof.ts), an image every run reads at its own fixed digest, served here
 * under that digest though its bytes are the world's (`aliasImage`): the scan reads it by its attested SBOM alone, and
 * nothing holds its bytes to its digest. A pull of it would refuse them, as a pull should.
 */
import { PROOF } from '../../../../../apps/factory/src/vulnerabilities/proof.ts';
import type { SimClock } from '../ports.ts';
import type { Contents } from './model.ts';
import { makeImage, type Platform, parseReference } from './oci.ts';
import { spdxOf } from './tools/trivy.ts';
import { World } from './world.ts';

const DAY = 86_400_000;

/** The scratch copy of the factory our synthetic images say they were built from, and the commit. */
export const SYNTHETIC_REPOSITORY = 'the-roganator/cv-software-factory-scratch';
export const SYNTHETIC_REVISION = 'c0ffee0000000000000000000000000000000001';

/** An Alpine image's packages, its OpenSSL at a version. */
const alpine = (openssl: string, extra: Contents['results'] = []): Contents => ({
  os: { family: 'alpine', name: '3.24.1' },
  results: [
    {
      target: 'alpine 3.24.1',
      class: 'os-pkgs',
      type: 'alpine',
      packages: [
        { name: 'busybox', version: '1.37.0-r20' },
        { name: 'libssl3', version: openssl, srcName: 'openssl', srcVersion: openssl },
        { name: 'musl', version: '1.2.5-r10' },
      ],
    },
    ...extra,
  ],
});

/** Node's own npm, inside an image of Node's, with a package of its own at a version. */
const npmInNode = (crossSpawn: string): Contents['results'][number] => ({
  target: 'Node.js',
  class: 'lang-pkgs',
  type: 'node-pkg',
  packages: [
    { name: 'npm', version: '11.6.0', path: 'usr/local/lib/node_modules/npm/package.json' },
    {
      name: 'cross-spawn',
      version: crossSpawn,
      path: 'usr/local/lib/node_modules/npm/node_modules/cross-spawn/package.json',
    },
  ],
});

/** A Go binary's standard library at a version. */
const goBinary = (target: string, stdlib: string): Contents => ({
  results: [{ target, class: 'lang-pkgs', type: 'gobinary', packages: [{ name: 'stdlib', version: stdlib }] }],
});

/**
 * An image served at a reference's own digest, though its bytes are the world's: for an image the code under test
 * names by a digest no synthetic image can have. Its contents are what Trivy finds in it.
 */
export function aliasImage(world: World, reference: string, contents: Contents, platforms?: Platform[]) {
  const ref = parseReference(reference);
  if (!ref.digest) throw new Error(`${reference} names no digest`);
  const made = makeImage(
    world.blobs,
    (platforms ?? [{ os: 'linux', architecture: 'amd64' }]).map((platform) => ({ platform, env: [] })),
  );
  world.blobs.alias(ref.digest, world.blobs.get(made.digest) ?? Buffer.alloc(0));
  world.serve(ref, { ...made, digest: ref.digest });
  if (ref.tag) world.tag(reference.replace(/@.*$/, ''), ref.digest);
  world.data.contents[ref.digest] = contents;
  for (const each of made.platforms) world.data.contents[each.manifest] = contents;
  return { ...made, digest: ref.digest };
}

/** What a synthetic world holds, by name, for a test to pin. */
export interface Synthetic {
  world: World;
  /** Every reference made, by tag, with its digest: what a checkout of a test pins. */
  refs: Record<string, string>;
}

/** The synthetic world, as of the clock's now. */
export function syntheticWorld(clock: SimClock): Synthetic {
  const world = World.empty(clock, 'synthetic');
  const now = clock.now();
  const ago = (days: number) => now - days * DAY;
  const iso = (days: number) => new Date(ago(days)).toISOString();
  const refs: Record<string, string> = {};
  const image = (reference: string, days: number, contents: Contents, node?: string, nodeIn?: 'env' | 'layer') => {
    const made = world.publishImage(reference, {
      contents,
      created: iso(days),
      ...(node ? { node, nodeIn: nodeIn ?? 'env' } : {}),
    });
    refs[reference] = made.digest;
    return made;
  };

  // Node: four releases of its 24 line, and its own database.
  for (const [version, days] of [
    ['24.22.0', 60],
    ['24.22.3', 30],
    ['24.23.0', 20],
    ['24.24.0', 2],
  ] as const)
    world.publishNode(version, { at: ago(days), lts: 'Krypton' });
  world.stageNodeAdvisory('600', {
    cve: [PROOF.advisory],
    vulnerable: '24.22.0',
    patched: '^24.22.1',
    severity: 'high',
    overview: 'The advisory the scan proves it sees Node by.',
  });
  world.stageNodeAdvisory('601', {
    cve: ['CVE-2026-200001'],
    vulnerable: '>=24.0.0 <24.23.0',
    patched: '^24.23.0',
    severity: 'medium',
    overview: 'An advisory of Node 24 before 24.23.0.',
  });

  // Node's images: Alpine with NODE_VERSION, distroless with Node in a layer.
  image('node:24.22.3-alpine3.24', 30, alpine('3.5.4-r0', [npmInNode('7.0.5')]), '24.22.3');
  image('node:24.23.0-alpine3.24', 20, alpine('3.5.5-r0', [npmInNode('7.0.6')]), '24.23.0');
  image('node:24.24.0-alpine3.24', 2, alpine('3.5.5-r0', [npmInNode('7.0.6')]), '24.24.0');
  const debian = (openssl: string): Contents => ({
    os: { family: 'debian', name: '13.1' },
    results: [
      {
        target: 'debian 13.1',
        class: 'os-pkgs',
        type: 'debian',
        packages: [
          { name: 'libssl3t64', version: openssl, srcName: 'openssl', srcVersion: openssl },
          { name: 'tzdata', version: '2025b-4' },
        ],
      },
    ],
  });
  image('gcr.io/distroless/nodejs24-debian13:nonroot', 30, debian('3.5.1-1'), '24.22.3', 'layer');

  // A third-party image under deploy/, with a fix out and one inside its wait.
  image('postgres:18.6-alpine3.24', 40, alpine('3.5.4-r0'));
  image('postgres:18.7-alpine3.24', 10, alpine('3.5.5-r0'));
  image('postgres:18.8-alpine3.24', 1, alpine('3.5.5-r0'));

  // k3s: its image, its release's list, and a newer release.
  image('rancher/k3s:v1.37.1-k3s1', 40, goBinary('bin/k3s', '1.25.3'));
  image('rancher/mirrored-pause:3.6', 400, { results: [] });
  image('rancher/k3s:v1.37.2-k3s1', 5, goBinary('bin/k3s', '1.25.9'));
  world.publishK3s('v1.37.1+k3s1', ['docker.io/rancher/mirrored-pause:3.6'], { at: ago(40) });
  world.publishK3s('v1.37.2+k3s1', ['docker.io/rancher/mirrored-pause:3.6'], { at: ago(5) });

  // A chart, its image pinned by a values file in the checkout that installs it.
  image('quay.io/sim/exporter:v0.21.1', 40, goBinary('bin/exporter', '1.25.3'));
  image('quay.io/sim/exporter:v0.21.2', 10, goBinary('bin/exporter', '1.25.9'));
  const charts = 'https://sim-charts.github.io/charts';
  world.publishChart(charts, 'exporter', '1.0.0', { at: ago(40), images: ['quay.io/sim/exporter:v0.21.1'] });
  world.publishChart(charts, 'exporter', '1.1.0', { at: ago(10), images: ['quay.io/sim/exporter:v0.21.2'] });

  // A tool mise pins, whose download holds a Go binary, and k3d's.
  const tool = (version: string, days: number, stdlib: string) =>
    world.publishRelease('sim-org/simtool', `v${version}`, {
      at: ago(days),
      assets: ['linux_amd64', 'linux_arm64', 'darwin_amd64', 'darwin_arm64'].map((platform) => ({
        name: `simtool_${version}_${platform}.tar.gz`,
        contents: goBinary('simtool', stdlib),
      })),
    });
  tool('1.2.0', 50, '1.25.3');
  tool('1.2.1', 12, '1.25.9');
  tool('1.2.2', 2, '1.25.9');
  world.publishRelease('k3d-io/k3d', 'v5.8.3', {
    at: ago(60),
    assets: ['linux-amd64', 'linux-arm64', 'darwin-amd64', 'darwin-arm64'].map((p) => ({
      name: `k3d-${p}`,
      bytes: `k3d 5.8.3 ${p}`,
    })),
  });

  // npm: a library with a fix and a release inside its wait, and what it depends on.
  world.publishNpm('sim-dep', '2.0.0', { at: ago(100), provenance: 'trusted' });
  world.publishNpm('sim-dep', '2.0.1', { at: ago(8), provenance: 'trusted' });
  world.publishNpm('@sim/lib', '1.0.0', { at: ago(90), provenance: 'trusted', dependencies: { 'sim-dep': '^2.0.0' } });
  world.publishNpm('@sim/lib', '1.0.1', { at: ago(20), provenance: 'trusted', dependencies: { 'sim-dep': '^2.0.0' } });
  world.publishNpm('@sim/lib', '1.1.0', { at: ago(3), provenance: 'trusted', dependencies: { 'sim-dep': '^2.0.0' } });
  world.publishNpm('pino', '10.3.1', { at: ago(30), provenance: 'trusted' });
  world.publishNpm('pino', '10.4.0', { at: ago(9), provenance: 'trusted' });

  // The advisories, one for each kind of pin.
  world.stageNpmAdvisory({ id: 'GHSA-sim1-lib0-0001', package: '@sim/lib', fixed: ['1.0.1'], severity: 'HIGH' });
  world.stageAdvisory({
    id: 'CVE-2026-90001',
    title: 'OpenSSL: a staged Critical',
    url: 'https://avd.aquasec.com/nvd/cve-2026-90001',
    severity: 'CRITICAL',
    dataSource: { ID: 'alpine', Name: 'Alpine Secdb', URL: 'https://secdb.alpinelinux.org/' },
    vendorSeverity: { nvd: 4 },
    affected: [{ ecosystem: 'alpine:3.24', package: 'libssl3', fixed: ['3.5.5-r0'] }],
  });
  world.stageAdvisory({
    id: 'CVE-2026-90002',
    title: 'Go: a staged advisory of the standard library',
    url: 'https://avd.aquasec.com/nvd/cve-2026-90002',
    severity: 'MEDIUM',
    dataSource: { ID: 'govulndb', Name: 'The Go Vulnerability Database', URL: 'https://pkg.go.dev/vuln/' },
    vendorSeverity: { govulndb: 3 },
    affected: [{ ecosystem: 'go', package: 'stdlib', fixed: ['1.25.9'] }],
  });
  world.stageAdvisory({
    id: 'CVE-2026-90003',
    title: 'cross-spawn: a staged advisory in npm itself',
    severity: 'HIGH',
    dataSource: { ID: 'ghsa', Name: 'GitHub Security Advisory npm' },
    vendorSeverity: { ghsa: 3 },
    affected: [{ ecosystem: 'npm', package: 'cross-spawn', fixed: ['7.0.6'] }],
  });

  // An image of ours, signed on main, its SBOM attested.
  const ours: Contents = {
    os: { family: 'alpine', name: '3.24.1' },
    results: [
      ...alpine('3.5.5-r0').results,
      {
        target: 'Node.js',
        class: 'lang-pkgs',
        type: 'node-pkg',
        packages: [{ name: '@sim/lib', version: '1.0.0', path: 'app/node_modules/@sim/lib/package.json' }],
      },
    ],
  };
  const signer = {
    identity: `https://github.com/${SYNTHETIC_REPOSITORY}/.github/workflows/build.yml@refs/heads/main`,
    issuer: 'https://token.actions.githubusercontent.com',
    workflowRepository: SYNTHETIC_REPOSITORY,
    workflowRef: 'refs/heads/main',
    workflowSha: SYNTHETIC_REVISION,
  };
  const built = world.buildOurs(`ghcr.io/${SYNTHETIC_REPOSITORY}/factory:main`, {
    contents: ours,
    node: '24.22.3',
    revision: SYNTHETIC_REVISION,
    sboms: [spdxOf(ours, '24.22.3', 'factory'), spdxOf(ours, '24.22.3', 'factory')],
    signer,
  });
  refs[`ghcr.io/${SYNTHETIC_REPOSITORY}/factory:main`] = built.digest;

  // The proof, at its own digest, running the Node its advisory is of.
  const proofContents: Contents = {
    os: { family: 'debian', name: '13.1' },
    results: [...debian('3.5.1-1').results, npmInNode('7.0.5')],
  };
  aliasImage(world, PROOF.image, proofContents);
  world.sign(
    parseReference(PROOF.image).digest ?? '',
    { identity: PROOF.signer, issuer: 'https://token.actions.githubusercontent.com' },
    [spdxOf(proofContents, '24.22.0', 'factory-runner')],
  );

  // What the workflows run: Trivy and Syft, each a Go binary. A test pins them by the digests made here.
  image('ghcr.io/aquasecurity/trivy:0.77.0', 30, goBinary('usr/local/bin/trivy', '1.25.3'));
  image('ghcr.io/anchore/syft:v1.58.0', 30, goBinary('syft', '1.25.3'));

  return { world, refs };
}

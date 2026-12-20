import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { Build, buildPaths, IMAGES, imageDigest, lastDeployed, lockfilePackages, runtimeBase } from './build.ts';
import { VirtualClock } from './clock.ts';
import { EventLoop } from './loop.ts';
import type { BuiltImage } from './needs.ts';
import { FakeGitHub } from './testing/fake-github.ts';

const ROOT = new URL('../../../../../', import.meta.url).pathname;
const FACTORY = 'the-roganator/cv-software-factory-scratch';
const APP = 'the-roganator/cv-worlds-worst-website-scratch';
const MINUTE = 60_000;

describe('what build.yml builds', () => {
  const workflow = parse(readFileSync(`${ROOT}.github/workflows/build.yml`, 'utf8'));

  it("is the factory's four images, with their Dockerfiles and packages, as build.yml's jobs have them", () => {
    const factoryJob = workflow.jobs.factory.strategy.matrix.include as { image: string; file: string }[];
    const consoleFile = (workflow.jobs.console.steps as { id?: string; with?: { file?: string } }[]).find(
      (s) => s.id === 'build',
    )?.with?.file;
    expect(IMAGES.factory.map((i) => [i.image, i.dockerfile])).toEqual([
      ['console', consoleFile],
      ...factoryJob.map((m) => [m.image, m.file]),
    ]);
    for (const spec of IMAGES.factory) {
      const dockerfile = readFileSync(`${ROOT}${spec.dockerfile}`, 'utf8');
      const name = JSON.parse(readFileSync(`${ROOT}${spec.importer}/package.json`, 'utf8')).name;
      expect(dockerfile).toContain(`--filter ${name}...`);
    }
  });

  it("reads build.yml's paths as GitHub does", () => {
    const paths = buildPaths(readFileSync(`${ROOT}.github/workflows/build.yml`, 'utf8'));
    const builds = (file: string) => paths.some((p) => p.test(file));
    expect(builds('apps/factory/src/github/pins.ts')).toBe(true);
    expect(builds('pnpm-lock.yaml')).toBe(true);
    expect(builds('docs/design/system/mark/a/b.svg')).toBe(true);
    expect(builds('deploy/overlays/local/factory-image/kustomization.yaml')).toBe(false);
    expect(builds('docs/INTENT.md')).toBe(false);
    expect(buildPaths(undefined).some((p) => p.test('anything'))).toBe(true);
  });

  it("takes the image a Dockerfile's last stage runs on, not an earlier stage's", () => {
    expect(runtimeBase(readFileSync(`${ROOT}apps/factory/Dockerfile.browser`, 'utf8'))).toMatch(
      /^mcr\.microsoft\.com\/playwright:.*@sha256:/,
    );
    expect(runtimeBase(readFileSync(`${ROOT}apps/factory/Dockerfile`, 'utf8'))).toMatch(/^gcr\.io\/distroless\//);
    expect(runtimeBase('FROM a:1 AS one\nFROM one AS two\n')).toBe('a:1');
  });

  it("finds the commit a group's last deploy ran", () => {
    const log = ['fix: x', 'chore(deploy): run console 1111111 and the factory 2222222 on the local cluster (#9)'];
    expect(lastDeployed(log, 'console')).toBe('1111111');
    expect(lastDeployed(log, 'the factory')).toBe('2222222');
    expect(lastDeployed(['fix: x'], 'console')).toBeUndefined();
  });
});

const LOCKFILE = `---
lockfileVersion: '9.0'

importers:

  .:
    configDependencies: {}
---
lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      vitest:
        specifier: 5.1.0
        version: 5.1.0

  apps/factory:
    dependencies:
      '@software-factory/store':
        specifier: workspace:*
        version: link:../../packages/store
      pino:
        specifier: ^10.4.0
        version: 10.4.0
    devDependencies:
      typescript:
        specifier: 6.0.0
        version: 6.0.0

  packages/store:
    dependencies:
      postgres:
        specifier: ^4.3.0
        version: 4.3.0(supports-color@1.0.0)

packages:

  pino@10.4.0:
    resolution: {integrity: sha512-x}

snapshots:

  pino@10.4.0:
    dependencies:
      '@pinojs/redact': 1.0.0

  '@pinojs/redact@1.0.0': {}

  postgres@4.3.0(supports-color@1.0.0): {}

  vitest@5.1.0: {}

  typescript@6.0.0: {}
`;

describe('an SBOM from a lockfile', () => {
  it('lists what `pnpm install --prod --filter <package>...` installs, and no development dependency', () => {
    const packages = lockfilePackages(LOCKFILE, 'apps/factory');
    expect(packages.map((p) => p.purl).sort()).toEqual([
      'pkg:npm/%40pinojs/redact@1.0.0',
      'pkg:npm/pino@10.4.0',
      'pkg:npm/postgres@4.3.0',
    ]);
  });

  it("reads the repository's own lockfile", () => {
    const packages = lockfilePackages(readFileSync(`${ROOT}pnpm-lock.yaml`, 'utf8'), 'apps/factory');
    expect(packages.some((p) => p.name === 'pino')).toBe(true);
    expect(packages.some((p) => p.name === 'vitest')).toBe(false);
  });
});

describe('the build on a push to main', () => {
  let github: FakeGitHub;
  afterEach(() => github?.dispose());

  const BUILD_YML = `on:\n  push:\n    branches: [main]\n    paths:\n      - apps/**\n      - pnpm-lock.yaml\n`;
  const DOCKERFILE = 'FROM node:24@sha256:aaaa AS base\nFROM base\nRUN pnpm install --prod --filter x...\n';

  async function setUp(registryDigest?: (image: BuiltImage) => string) {
    github = new FakeGitHub();
    const loop = new EventLoop(new VirtualClock('2026-12-19T00:00:00Z'));
    const published: BuiltImage[] = [];
    const world = {
      publishImage: (image: BuiltImage) => {
        published.push(image);
        return registryDigest?.(image);
      },
      imageContents: (reference: string) =>
        reference === 'node:24@sha256:aaaa'
          ? [{ name: 'node', version: '24.0.0', purl: 'pkg:generic/node@24.0.0' }]
          : undefined,
    };
    const baseline = github.init(FACTORY, {
      '.github/workflows/build.yml': BUILD_YML,
      'apps/console/Dockerfile': DOCKERFILE,
      'apps/factory/Dockerfile': DOCKERFILE,
      'apps/factory/Dockerfile.browser': DOCKERFILE,
      'apps/runner/Dockerfile': DOCKERFILE,
      'apps/factory/src/a.ts': 'a',
      'apps/console/src/a.ts': 'a',
      'pnpm-lock.yaml': LOCKFILE,
      'docs/a.md': 'a',
    });
    github.init(APP, {
      Dockerfile: DOCKERFILE,
      'src/a.ts': 'a',
      '.github/workflows/build.yml': 'on:\n  push:\n    paths: [src/**]\n',
    });
    const build = new Build({ github, world, loop, repos: { factory: FACTORY, app: APP } });
    build.start();
    // The deploy pull request that runs both groups at the baseline.
    await github.commit(
      FACTORY,
      { 'deploy/overlays/local/pins.yaml': baseline },
      `chore(deploy): run console ${baseline.slice(0, 7)} and the factory ${baseline.slice(0, 7)} on the local cluster (#1)`,
    );
    return { loop, build, published };
  }

  it("builds the group whose inputs changed, after the build's time, signed, with its SBOM", async () => {
    const { loop, build, published } = await setUp();
    const commit = await github.commit(FACTORY, { 'apps/factory/src/a.ts': 'b' }, 'fix: a');
    await loop.advance(11 * MINUTE);
    expect(published).toEqual([]);
    await loop.advance(2 * MINUTE);
    expect(published.map((p) => p.image)).toEqual([
      `ghcr.io/${FACTORY}/factory`,
      `ghcr.io/${FACTORY}/factory-browser`,
      `ghcr.io/${FACTORY}/factory-runner`,
    ]);
    const factory = published[0] as BuiltImage;
    expect(factory).toMatchObject({ commit, tags: [commit], base: 'node:24@sha256:aaaa', signedOnMain: true });
    expect(factory.digest).toBe(imageDigest(`ghcr.io/${FACTORY}/factory`, commit));
    expect(factory.packages.map((p) => p.name).sort()).toEqual(['@pinojs/redact', 'node', 'pino', 'postgres']);
    expect(factory.created).toBe('2026-12-19T00:12:00.000Z');
    expect(build.builtOnMain(factory.image, factory.digest)).toBe(true);
    expect(build.builtOnMain(factory.image, imageDigest(factory.image, 'other'))).toBe(false);
  });

  it("builds nothing for a change outside build.yml's paths, or on another branch", async () => {
    const { loop, published } = await setUp();
    await github.commit(FACTORY, { 'docs/a.md': 'b' }, 'docs: a');
    await github.commit(FACTORY, { 'apps/factory/src/a.ts': 'c' }, 'fix: a', 'some-branch');
    await loop.advance(60 * MINUTE);
    expect(published).toEqual([]);
  });

  it('builds nothing for a push whose head commit asks to skip workflows, as Martin puts a move back', async () => {
    const { loop, published } = await setUp();
    await github.commit(
      FACTORY,
      { 'apps/factory/src/a.ts': 'b' },
      'chore(scratch): put back what abc1234 moved [skip ci]',
    );
    await loop.advance(60 * MINUTE);
    expect(published).toEqual([]);
  });

  it("builds the app's one image on a push its paths let through", async () => {
    const { loop, published } = await setUp();
    const commit = await github.commit(APP, { 'src/a.ts': 'b' }, 'fix: a');
    await loop.advance(60 * MINUTE);
    expect(published.map((p) => [p.image, p.commit])).toEqual([[`ghcr.io/${APP}`, commit]]);
  });

  it('keeps the digest the registry serves the image at, where the world makes its own', async () => {
    const { loop, build, published } = await setUp((image) => `sha256:${'e'.repeat(63)}${image.image.length % 10}`);
    await github.commit(APP, { 'src/a.ts': 'b' }, 'fix: a');
    await loop.advance(60 * MINUTE);
    const [image] = published as [BuiltImage];
    expect(image.digest).toBe(`sha256:${'e'.repeat(63)}${image.image.length % 10}`);
    expect(build.builtOnMain(image.image, image.digest)).toBe(true);
    expect(build.builtOnMain(image.image, imageDigest(image.image, image.commit))).toBe(false);
  });
});

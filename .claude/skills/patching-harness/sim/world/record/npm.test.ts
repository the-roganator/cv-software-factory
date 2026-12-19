import { describe, expect, it } from 'vitest';
import { dependenciesOf, lockedIn, newerVersions, packageKey, reachedVersions, trimPackument } from './npm.ts';

/** A package's document as npm's registry gives it, cut down from `pino`'s, with the fields pnpm never reads. */
const document = {
  _id: 'pino',
  _rev: '412-abc',
  name: 'pino',
  description: 'super fast, all natural json logger',
  readme: '# pino\n'.repeat(500),
  maintainers: [{ name: 'someone', email: 'someone@example.com' }],
  'dist-tags': { latest: '10.4.0', next: '11.0.0-rc.1' },
  time: {
    created: '2016-02-29T15:11:36.000Z',
    modified: '2026-12-10T09:00:00.000Z',
    '10.3.1': '2026-10-01T10:00:00.000Z',
    '10.4.0': '2026-12-01T10:00:00.000Z',
    '11.0.0-rc.1': '2026-12-10T09:00:00.000Z',
  },
  versions: {
    '10.3.1': {
      name: 'pino',
      version: '10.3.1',
      description: 'super fast',
      scripts: { test: 'tap' },
      devDependencies: { tap: '^21' },
      dependencies: { 'pino-std-serializers': '^7.0.0', 'thread-stream': '^4.0.0' },
      bin: { pino: 'bin.js' },
      engines: { node: '>=20' },
      _npmUser: { name: 'GitHub Actions', email: 'npm-oidc-no-reply@github.com', trustedPublisher: { id: 'github' } },
      dist: {
        tarball: 'https://registry.npmjs.org/pino/-/pino-10.3.1.tgz',
        integrity: 'sha512-abc',
        shasum: 'def',
        fileCount: 90,
        unpackedSize: 700000,
        signatures: [{ keyid: 'SHA256:x', sig: 'y' }],
        attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/pino@10.3.1', provenance: {} },
      },
    },
    '10.4.0': {
      name: 'pino',
      version: '10.4.0',
      dependencies: { 'pino-std-serializers': '^7.1.0', 'sonic-boom': '^5.0.0' },
      optionalDependencies: { 'fsevents-like': '1.0.0' },
      peerDependencies: { 'pino-pretty': '*' },
      peerDependenciesMeta: { 'pino-pretty': { optional: true } },
      hasInstallScript: false,
      deprecated: undefined,
      _npmUser: { name: 'maintainer', email: 'maintainer@example.com' },
      dist: { tarball: 'https://registry.npmjs.org/pino/-/pino-10.4.0.tgz', integrity: 'sha512-ghi', shasum: 'jkl' },
    },
    '11.0.0-rc.1': {
      name: 'pino',
      version: '11.0.0-rc.1',
      dependencies: { aliased: 'npm:other-package@^2.0.0' },
      dist: { tarball: 'https://registry.npmjs.org/pino/-/pino-11.0.0-rc.1.tgz', integrity: 'sha512-mno' },
    },
  },
};

describe('trimPackument', () => {
  const pkg = trimPackument(document);

  it('keeps every version, every time and every tag', () => {
    expect(Object.keys(pkg.versions)).toEqual(['10.3.1', '10.4.0', '11.0.0-rc.1']);
    expect(pkg.time).toEqual(document.time);
    expect(pkg['dist-tags']).toEqual(document['dist-tags']);
  });

  it('keeps the fields pnpm and the scan read of a version, and lets the rest go', () => {
    expect(pkg.versions['10.3.1']).toEqual({
      name: 'pino',
      version: '10.3.1',
      dependencies: { 'pino-std-serializers': '^7.0.0', 'thread-stream': '^4.0.0' },
      bin: { pino: 'bin.js' },
      engines: { node: '>=20' },
      _npmUser: { name: 'GitHub Actions', trustedPublisher: { id: 'github' } },
      dist: {
        tarball: 'https://registry.npmjs.org/pino/-/pino-10.3.1.tgz',
        integrity: 'sha512-abc',
        shasum: 'def',
        attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/pino@10.3.1', provenance: {} },
      },
    });
    expect(pkg.versions['10.4.0']).toMatchObject({
      optionalDependencies: { 'fsevents-like': '1.0.0' },
      peerDependenciesMeta: { 'pino-pretty': { optional: true } },
      hasInstallScript: false,
      _npmUser: { name: 'maintainer' },
    });
    expect(JSON.stringify(pkg)).not.toMatch(/readme|maintainers|devDependencies|scripts|@example\.com|signatures/);
  });
});

describe('the packages a version depends on', () => {
  const pkg = trimPackument(document);

  it('names its dependencies, optional ones and peers, and an alias by the package it names', () => {
    expect(dependenciesOf(pkg.versions['10.4.0']).sort()).toEqual([
      'fsevents-like',
      'pino-pretty',
      'pino-std-serializers',
      'sonic-boom',
    ]);
    expect(dependenciesOf(pkg.versions['11.0.0-rc.1'])).toEqual(['other-package']);
    expect(dependenciesOf(undefined)).toEqual([]);
  });

  it('follows the stable versions after a locked one, newest first', () => {
    expect(newerVersions(pkg, '10.3.1')).toEqual(['10.4.0']);
    expect(newerVersions(pkg, '10.4.0')).toEqual([]);
  });

  it("follows, for a package another's range reaches, each major's newest and the newest major's minors", () => {
    const many = trimPackument({
      name: 'x',
      versions: Object.fromEntries(
        ['1.0.0', '1.2.0', '2.0.0', '2.1.0', '2.1.5', '2.2.0', '3.0.0-beta.1'].map((v) => [
          v,
          { name: 'x', version: v },
        ]),
      ),
    });
    expect(reachedVersions(many).sort()).toEqual(['1.2.0', '2.0.0', '2.1.5', '2.2.0']);
  });
});

describe("a lockfile's packages", () => {
  it('reads a key as its name and version, peers and all, and passes over what is no release', () => {
    expect(packageKey('@scope/name@1.2.3(peer@4.0.0)')).toEqual({ name: '@scope/name', version: '1.2.3' });
    expect(packageKey('/left-pad@1.3.0')).toEqual({ name: 'left-pad', version: '1.3.0' });
    expect(packageKey('local@file:packages/local')).toBeUndefined();
    expect(packageKey('noversion')).toBeUndefined();
  });

  it("reads every document's packages, by the lockfile gate's own reader", () => {
    const lockfile = [
      "lockfileVersion: '9.0'",
      'importers:',
      '  .:',
      '    configDependencies: {}',
      'packages:',
      '  pnpm@12.26.0:',
      '    resolution: {integrity: sha512-x}',
      '---',
      "lockfileVersion: '9.0'",
      'importers:',
      '  .:',
      '    dependencies:',
      '      pino:',
      '        specifier: ^10.3.1',
      '        version: 10.3.1',
      'packages:',
      '  pino@10.3.1:',
      '    resolution: {integrity: sha512-y}',
      "  '@types/node@24.0.0':",
      '    resolution: {integrity: sha512-z}',
      '  es-module-lexer@2.3.2:',
      '    resolution: {integrity: sha512-a}',
      '  es-module-lexer@3.0.2:',
      '    resolution: {integrity: sha512-b}',
    ].join('\n');
    const locked = lockedIn(lockfile);
    expect([...locked.keys()].sort()).toEqual(['@types/node', 'es-module-lexer', 'pino', 'pnpm']);
    expect([...(locked.get('es-module-lexer') ?? [])]).toEqual(['2.3.2', '3.0.2']);
  });
});

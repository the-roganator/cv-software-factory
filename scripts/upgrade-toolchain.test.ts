import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  beyondRanges,
  checksumReplaced,
  compareVersions,
  devcontainerMoved,
  durationMs,
  HELD,
  integrityHex,
  lockedVersions,
  minorOf,
  minVersionMoved,
  newestAged,
  packslipSubjects,
  requestOf,
  serverPin,
  sha512Entries,
  shasums,
  workflowMoved,
} from './upgrade-toolchain.ts';

const read = (file: string) => readFileSync(file, 'utf-8');
const DAY = 86_400_000;

describe("mise's release", () => {
  const now = Date.parse('2026-12-05T07:00:00Z');
  const release = (tag: string, published: string, rest: Partial<{ draft: boolean; prerelease: boolean }> = {}) => ({
    tag_name: tag,
    published_at: published,
    draft: false,
    prerelease: false,
    ...rest,
  });

  it('is the newest stable release as old as minimum_release_age', () => {
    const releases = [
      release('v2026.12.2', '2026-12-03T06:36:19Z'),
      release('v2026.12.0', '2026-12-01T07:13:29Z'),
      release('v2026.11.16', '2026-11-30T11:32:50Z'),
      release('v2026.12.1', '2026-12-02T11:31:42Z'),
      release('v2026.9.10', '2026-09-01T00:00:00Z'),
    ];
    expect(newestAged(releases, now, durationMs('3d'))).toBe('2026.12.0');
    expect(newestAged(releases, now, durationMs('24h'))).toBe('2026.12.2');
  });

  it('is never a draft, a pre-release, or a tag that is not a release', () => {
    const releases = [
      release('v2026.12.1', '2026-12-01T00:00:00Z', { prerelease: true }),
      release('v2026.12.2', '2026-12-01T00:00:00Z', { draft: true }),
      release('nightly', '2026-12-01T00:00:00Z'),
      release('v2026.11.1', '2026-11-01T00:00:00Z'),
    ];
    expect(newestAged(releases, now, DAY)).toBe('2026.11.1');
    expect(newestAged([], now, DAY)).toBeUndefined();
  });

  it('orders calendar versions by number, not as text', () => {
    expect(compareVersions('2026.10.17', '2026.9.30')).toBeGreaterThan(0);
    expect(compareVersions('v3.16.0', '3.15.9')).toBeGreaterThan(0);
    expect(compareVersions('1.2', '1.2.0')).toBe(0);
  });

  it("reads each download's checksum from SHASUMS256.txt and the signed packslip alike", () => {
    const sum = 'a'.repeat(64);
    expect(shasums(`${sum}  ./mise-v2026.12.0-linux-x64\n${'b'.repeat(64)}  mise-v2026.12.0-linux-arm64\n`)).toEqual(
      new Map([
        ['mise-v2026.12.0-linux-x64', sum],
        ['mise-v2026.12.0-linux-arm64', 'b'.repeat(64)],
      ]),
    );
    const statement = { subject: [{ name: 'mise-v2026.12.0-linux-x64', digest: { sha256: sum, sha512: 'c' } }] };
    const bundle = JSON.stringify({
      dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString('base64') },
    });
    expect(packslipSubjects(bundle)).toEqual(new Map([['mise-v2026.12.0-linux-x64', sum]]));
  });

  it('moves in every mise-action step, and nowhere else', () => {
    const workflow = [
      'jobs:',
      '  a:',
      '    steps:',
      '      - uses: jdx/mise-action@0123 # v5.4.0',
      '        with:',
      '          version: 2026.10.17',
      '          install_args: node',
      '      - uses: some/other-action@4567',
      '        with:',
      '          version: 2026.10.17',
    ].join('\n');
    const moved = workflowMoved(workflow, '2026.10.17', '2026.12.0');
    expect(moved.split('version: 2026.12.0').length - 1).toBe(1);
    expect(moved).toContain('some/other-action@4567\n        with:\n          version: 2026.10.17');
  });

  it("moves in the dev container, both checksums with it, and mise.toml's min_version", () => {
    const moved = devcontainerMoved(read('.devcontainer/Dockerfile'), '2026.12.0', {
      MISE_SHA256_AMD64: 'a'.repeat(64),
      MISE_SHA256_ARM64: 'b'.repeat(64),
    });
    expect(moved).toMatch(/^ARG MISE_VERSION=2026\.12\.0$/m);
    expect(moved).toMatch(new RegExp(`^ARG MISE_SHA256_AMD64=${'a'.repeat(64)}$`, 'm'));
    expect(moved).toMatch(new RegExp(`^ARG MISE_SHA256_ARM64=${'b'.repeat(64)}$`, 'm'));
    expect(minVersionMoved(read('mise.toml'), '2026.12.0')).toMatch(/^min_version = "2026\.12\.0"$/m);
    expect(() => minVersionMoved('[tools]\n', '2026.12.0')).toThrow(/min_version/);
  });
});

describe('the tools held to a server', () => {
  it("each read from this repository's own pin, a chart's where the server comes with one", () => {
    for (const [tool, { file, kind }] of Object.entries(HELD)) {
      const pin = serverPin(kind, read(file));
      expect({ tool, version: pin.version }).toEqual({ tool, version: expect.stringMatching(/^v?\d+\.\d+/) });
      expect(requestOf(read('mise.toml'), tool)).toMatch(/^\d+\.\d+$/);
    }
    expect(serverPin('application-chart', read(HELD.promtool.file))).toMatchObject({
      repo: 'https://prometheus-community.github.io/helm-charts',
      chart: 'prometheus',
    });
    expect(serverPin('argocd-chart', read('Makefile'))).toMatchObject({ chart: 'argo-cd' });
  });

  it('compare by minor release', () => {
    expect(minorOf('v3.16.0')).toBe('3.16');
    expect(minorOf('v1.37.3')).toBe('1.37');
    expect(minorOf('3.6.4')).toBe('3.6');
  });
});

describe('what mise leaves', () => {
  const lock = [
    '[[tools.helm]]',
    'version = "4.1.0"',
    'backend = "aqua:helm/helm"',
    '',
    '[tools.helm."platforms.linux-x64"]',
    `checksum = "sha256:${'1'.repeat(64)}"`,
    'url = "https://get.helm.sh/helm-v4.1.0-linux-amd64.tar.gz"',
    '',
    '[tools.helm."platforms.macos-arm64"]',
    `checksum = "sha512:${'2'.repeat(128)}"`,
    'url = "https://get.helm.sh/helm-v4.1.0-darwin-arm64.tar.gz"',
    '',
    '[[tools.node]]',
    'version = "24.23.0"',
    '',
  ].join('\n');

  it("reads each tool's locked version", () => {
    expect(lockedVersions(lock)).toEqual(
      new Map([
        ['helm', '4.1.0'],
        ['node', '24.23.0'],
      ]),
    );
    expect(lockedVersions(read('mise.lock')).get('node')).toBe(requestOf(read('mise.toml'), 'node'));
  });

  it('finds each SHA-512 checksum and puts the SHA-256 in its place alone', () => {
    const [entry, ...rest] = sha512Entries(lock);
    expect(rest).toEqual([]);
    expect(entry).toEqual({
      header: '[tools.helm."platforms.macos-arm64"]',
      url: 'https://get.helm.sh/helm-v4.1.0-darwin-arm64.tar.gz',
      sha512: '2'.repeat(128),
    });
    const replaced = checksumReplaced(lock, entry?.header ?? '', '2'.repeat(128), '3'.repeat(64));
    expect(replaced).toContain(
      `checksum = "sha256:${'3'.repeat(64)}"\nurl = "https://get.helm.sh/helm-v4.1.0-darwin-arm64`,
    );
    expect(replaced).toContain(`checksum = "sha256:${'1'.repeat(64)}"`);
    expect(sha512Entries(replaced)).toEqual([]);
  });

  it("writes pnpm's integrity as packageManager's hex", () => {
    const hex = 'ab'.repeat(64);
    expect(integrityHex(`sha512-${Buffer.from(hex, 'hex').toString('base64')}`)).toBe(hex);
  });

  it('lists what lies past each range, but a tool held to a server', () => {
    const outdated = {
      node: { requested: '24.23.0', current: '24.23.0', bump: '26.14.0', latest: '26.14.0' },
      pnpm: { requested: '12', current: '12.23.0', bump: null, latest: '12.26.0' },
      promtool: { requested: '3.15', current: '3.15.1', bump: '3.16', latest: '3.16.0' },
    };
    expect(beyondRanges(outdated, Object.keys(HELD))).toEqual(['node 24.23.0 → 26.14.0 (requested as 24.23.0)']);
  });

  it('reads durations as mise writes them', () => {
    expect(durationMs('3d')).toBe(3 * DAY);
    expect(durationMs('24h')).toBe(DAY);
    expect(() => durationMs('3 days')).toThrow();
  });
});

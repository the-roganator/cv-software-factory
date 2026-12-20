import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { keepTarballs, managerOf, wantedReleases } from './tarballs.ts';

const sri = (bytes: Buffer) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
const url = (version: string) => `https://registry.npmjs.org/pnpm/-/pnpm-${version}.tgz`;

describe("the tarballs pnpm's self-update fetches", () => {
  it('wants every release of the major the checkout names, from it on', () => {
    const versions = Object.fromEntries(
      ['11.9.0', '12.21.0', '12.22.0', '12.23.0-rc.1', '12.29.0', '13.0.0'].map((v) => [
        v,
        { name: 'pnpm', version: v },
      ]),
    );
    expect(wantedReleases({ versions }, '12.22.0')).toEqual(['12.22.0', '12.29.0']);
  });

  it("reads the version of the pnpm a checkout's packageManager names", () => {
    const dir = mkdtempSync(join(tmpdir(), 'tarballs-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ packageManager: 'pnpm@12.22.0+sha512.abc' }));
    expect(managerOf(dir)).toBe('12.22.0');
    expect(managerOf(join(dir, 'none'))).toBeUndefined();
  });

  it('keeps a tarball held to its integrity, and names one that is not', async () => {
    const good = Buffer.from('good');
    const pkg = {
      name: 'pnpm',
      versions: {
        '12.29.0': { dist: { tarball: url('12.29.0'), integrity: sri(good) } },
        '12.30.0': { dist: { tarball: url('12.30.0'), integrity: sri(Buffer.from('other')) } },
        '12.30.1': { dist: { tarball: url('12.30.1'), integrity: sri(good) } },
      },
    } as never;
    const asked: string[] = [];
    const http = {
      get: async (u: string) => {
        asked.push(u);
        return { status: u.endsWith('12.30.1.tgz') ? 404 : 200, body: good, headers: {} } as never;
      },
    };
    const data = { downloads: {} as Record<string, string> };
    const missed = await keepTarballs({ data, blobs: { put: () => 'sha256:kept' } }, http, pkg, [
      '12.29.0',
      '12.30.0',
      '12.30.1',
    ]);
    expect(data.downloads).toEqual({ [url('12.29.0')]: 'sha256:kept' });
    expect(missed).toEqual([
      'npm pnpm@12.30.0: the tarball is not the integrity its document names',
      `npm pnpm@12.30.1: ${url('12.30.1')} answered 404`,
    ]);
    // One the world holds is not fetched again.
    asked.length = 0;
    await keepTarballs({ data, blobs: { put: () => 'x' } }, http, pkg, ['12.29.0']);
    expect(asked).toEqual([]);
  });
});

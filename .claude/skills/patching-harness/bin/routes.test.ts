import { describe, expect, it } from 'vitest';
import { type Move, type Scan, sameImages, strays, verdict } from './routes.ts';

const ours = (digest: string) => ({ kind: 'ours', item: `ghcr.io/owner/factory-browser@sha256:${digest}` });
const image: Move = {
  name: 'mcr.microsoft.com/playwright',
  from: 'v1.65.0-noble',
  to: 'image v1.66.0-noble@sha256:34fd',
  pins: [{ file: 'apps/factory/Dockerfile.browser', line: 26 }],
};
/** What the scan of 12 December 2026 listed once the lockfile's move had merged: semver's and minimatch's fixes. */
const stray: Move = { ...image, from: 'v1.66.0-noble', to: 'versions 5.7.2 and 7.5.2 and 11.0.8' };
/** Node's own bare release on the build stage's line, which a scan lists while no image carries it. */
const node: Move = {
  name: 'node',
  from: '24.22.0-alpine3.24',
  to: 'version 24.22.1',
  pins: [{ file: 'Dockerfile', line: 4 }],
};
const lockfile: Move = {
  name: 'a package in `pnpm-lock.yaml`',
  from: '5.7.1',
  to: 'version 5.7.2',
  pins: [{ file: 'pnpm-lock.yaml', line: 0 }],
};
const scan = (run: string, moves: Move[], digest = 'aa'): Scan => ({ run, moves, scanned: [ours(digest)] });

describe('test 31, no package’s version on an image’s pin', () => {
  it('names a version put on a Dockerfile’s pin that the scan before did not list', () => {
    expect(strays(scan('1', [image, lockfile]), scan('2', [stray]))).toEqual([stray]);
    expect(verdict(scan('1', [image, lockfile]), scan('2', [stray]))).toEqual({
      pass: false,
      why: 'scan 2 after scan 1 lists mcr.microsoft.com/playwright from v1.66.0-noble to versions 5.7.2 and 7.5.2 and 11.0.8 at apps/factory/Dockerfile.browser:26',
    });
  });

  it('passes over Node’s bare release, listed before and after, and a lockfile’s own versions', () => {
    expect(strays(scan('1', [node, lockfile]), scan('2', [node, lockfile]))).toEqual([]);
    expect(verdict(scan('1', [node, lockfile]), scan('2', [node])).pass).toBe(true);
  });

  it('passes over Node’s own release first listed by the later scan, on either image that runs it', () => {
    const distroless: Move = { ...node, name: 'gcr.io/distroless/nodejs24-debian13', from: 'nonroot' };
    expect(strays(scan('1', [lockfile]), scan('2', [node, distroless]))).toEqual([]);
    // A package's version on Node's own line is still a stray: hono's, as the scan of 28 November listed it.
    const hono: Move = { ...node, from: '24.22.3-trixie-slim', to: 'version 4.13.16' };
    expect(strays(scan('1', [lockfile]), scan('2', [hono]))).toEqual([hono]);
  });

  it('gives no verdict on a scan of images built after the merge, or of none of ours', () => {
    expect(sameImages(scan('1', []), scan('2', [], 'bb'))).toBe(false);
    expect(verdict(scan('1', [image]), scan('2', [], 'bb')).pass).toBeUndefined();
    expect(verdict({ moves: [] }, { moves: [] }).pass).toBeUndefined();
  });
});

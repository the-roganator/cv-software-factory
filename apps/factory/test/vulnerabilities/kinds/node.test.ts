import { describe, expect, it } from 'vitest';
import { node } from '../../../src/vulnerabilities/kinds/node.ts';
import { DAY, digest, finding, NOW, reading, type World } from './reading.ts';

/** Node (kinds/node.ts), on Node's release index and what an image runs. */
const RELEASES = [
  { version: 'v24.21.0', date: '2026-10-01' },
  { version: 'v24.22.0', date: '2026-10-20' },
  { version: 'v24.22.2', date: '2026-11-05' },
  { version: 'v25.1.0', date: '2026-10-25' },
];
const PINNED = { 'mise.toml': '[tools]\nnode = "24.22.0"\n' };
const made = (world: World) => {
  const read = reading({ releases: RELEASES, ...world });
  return { ...read, kind: node({ ...read, now: NOW }) };
};
const ofNode = (installed: string, fixed: string) =>
  finding('image', 'CVE-2099-1', 'HIGH', { type: 'node', package: 'node', installed, fixed });
/** A release counts from the end of the day the index gives, which says no time: never a day early. */
const day = (date: string) => Date.parse(`${date}T00:00:00Z`) + DAY;

describe('Node', () => {
  it('is fixed by its target on its major where that is patched, from the day of Node’s release index', async () => {
    const { kind } = made({ files: PINNED });
    expect(await kind.fix(ofNode('24.21.0', '>=24.22.0'))).toEqual({
      release: { target: { kind: 'version', versions: ['24.22.0'] }, day: day('2026-10-20') },
    });
  });

  it('has not waited seven days until seven days after the end of its release’s day', async () => {
    // Released on 3 November: at 04:30 on the 10th, seven days from its start, it has not.
    const { kind } = made({ files: PINNED, releases: [...RELEASES, { version: 'v24.22.3', date: '2026-11-03' }] });
    expect(await kind.fix(ofNode('24.22.2', '>=24.22.3'))).toEqual({
      release: { target: { kind: 'version', versions: ['24.22.3'] }, day: day('2026-11-03') },
    });
    expect(day('2026-11-03') + 7 * DAY).toBeGreaterThan(NOW);
  });

  it('is never fixed by another major', async () => {
    const { kind } = made({ files: PINNED });
    expect(await kind.fix(ofNode('24.22.2', '>=25.1.0'))).toBeUndefined();
  });

  it('is brought by an image that runs a later release, from that release’s own day', async () => {
    const image = 'node:24.22.2-alpine';
    const { kind, said } = made({
      files: PINNED,
      digests: { [image]: digest('a') },
      runs: { [`node@${digest('a')}`]: '24.22.2' },
    });
    expect(await kind.brought(image)).toBe(day('2026-11-05'));
    expect(said).toEqual([]);
  });

  it('is not brought by an image that runs the release pinned, or runs no Node', async () => {
    const image = 'node:24.22.0-alpine';
    const { kind, asked } = made({
      files: PINNED,
      digests: { [image]: digest('a') },
      runs: { [`node@${digest('a')}`]: '24.22.0' },
    });
    expect(await kind.brought(image)).toBe(0);
    expect(await kind.brought('postgres:18.7')).toBe(0);
    expect(asked).toEqual([`digest ${image}`, `node node@${digest('a')}`]);
  });

  it('is never moved back: an image that runs a release behind the pin brings none, and the log says so', async () => {
    const image = 'node:24.21.0-alpine';
    const { kind, said } = made({
      files: PINNED,
      digests: { [image]: digest('a') },
      runs: { [`node@${digest('a')}`]: '24.21.0' },
    });
    expect(await kind.brought(image)).toBeUndefined();
    expect(said).toEqual([
      `::warning::${image} runs Node 24.21.0, behind the 24.22.0 mise.toml pins: no fix to count from.`,
    ]);
  });
});

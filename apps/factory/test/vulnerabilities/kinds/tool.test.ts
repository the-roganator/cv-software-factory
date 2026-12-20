import { describe, expect, it } from 'vitest';
import { tools } from '../../../src/vulnerabilities/kinds/tool.ts';
import { ago, finding, NOW, reading, updated, type World } from './reading.ts';

/** A tool mise pins (kinds/tool.ts), on its publisher's releases and Trivy's reading of each download. */
const FILES = {
  'mise.toml': '[tools]\npnpm = "12"\n',
  'mise.lock':
    '[[tools.node]]\nversion = "24.22.0"\n\n[[tools.pnpm]]\nversion = "12.1.0"\nbackend = "aqua:pnpm/pnpm"\n',
};
const made = (world: World) => {
  const read = reading({ files: FILES, ...world });
  return { ...read, kind: tools({ answers: read.answers, now: NOW }) };
};
const brought = finding('factory', 'CVE-2099-1', 'HIGH', { package: 'tar', path: 'opt/pnpm/dist/node_modules/tar' });

describe('a tool mise pins', () => {
  it('brings what Trivy found under its folder in an image of ours', () => {
    const { kind } = made({});
    expect(kind.of(brought)).toBe('pnpm');
    expect(kind.of({ path: 'usr/lib/node_modules/tar' })).toBeUndefined();
    expect(kind.of({ path: 'opt/helm/tar' })).toBeUndefined();
  });

  it('is pinned at its entry’s version in mise.lock', () => {
    const { kind } = made({});
    expect(kind.where('pnpm', 'ours')).toEqual({
      kind: 'ours',
      name: 'pnpm',
      pin: { file: 'mise.lock', line: 5 },
      from: '12.1.0',
    });
  });

  it('is fixed by a release in mise.toml’s range whose download has not the finding', async () => {
    const { kind, asked } = made({
      toolReleases: {
        pnpm: [
          { version: '13.0.0', published: ago(2) },
          { version: '12.3.0', published: ago(2) },
          { version: '12.2.0', published: ago(9) },
          { version: '12.1.0', published: ago(30) },
        ],
      },
      tools: { 'pnpm@12.3.0': [], 'pnpm@12.2.0': ['tar CVE-2099-1'] },
    });
    // The target, 12.2.0, has the finding: the younger 12.3.0 is the fix, due in five days.
    expect(await kind.fix('pnpm', brought)).toEqual({
      release: { day: Date.parse(ago(2)), target: { kind: 'tool', tool: 'pnpm', version: '12.3.0' } },
    });
    // Never a release outside the range, nor the one pinned.
    expect(asked).toEqual(['releases pnpm', 'tool pnpm@12.2.0', 'tool pnpm@12.3.0']);
  });

  it('is behind the newest release in mise.toml’s range that has waited, and Node never is', async () => {
    const { kind } = made({
      toolReleases: {
        pnpm: [
          { version: '13.0.0', published: ago(30) },
          { version: '12.3.0', published: ago(2) },
          { version: '12.2.0', published: ago(9) },
        ],
        node: [{ version: '24.23.0', published: ago(30) }],
      },
    });
    const { behind, counts } = await updated(kind.updates, []);
    expect(behind).toMatchObject([
      {
        kind: 'ours',
        name: 'pnpm',
        pins: [{ file: 'mise.lock', line: 5 }],
        from: '12.1.0',
        to: { kind: 'tool', tool: 'pnpm', version: '12.2.0' },
      },
    ]);
    expect(counts).toMatchObject({ pins: 1, listed: 1 });
  });

  it('lists only what the pin step moves: a tool by a plain name, with a range in mise.toml', async () => {
    const lock = `${FILES['mise.lock']}\n[[tools.helm]]\nversion = "4.0.0"\n\n[[tools."npm:example"]]\nversion = "1.0.0"\n`;
    const { kind } = made({
      files: { ...FILES, 'mise.lock': lock, 'mise.toml': `${FILES['mise.toml']}"npm:example" = "1"\n` },
    });
    expect((await updated(kind.updates, [])).pins.map((pin) => pin.name)).toEqual(['pnpm']);
  });

  it('has no fix for a tool mise.lock does not hold', async () => {
    const { kind, asked } = made({});
    expect(await kind.fix('helm', brought)).toBeUndefined();
    expect(asked).toEqual([]);
  });
});

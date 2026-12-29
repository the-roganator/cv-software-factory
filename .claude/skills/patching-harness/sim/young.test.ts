/**
 * young.ts's set-up made on a world (`young.ts` beside this): the lockfile's entries written as pnpm writes them for a
 * release with no dependency (held to the lines pnpm wrote for the harness's own set-up of 18 December 2026, and read
 * back by the scan's reader), and the day's pick by young.ts's own functions over a world's npm at its clock.
 */
import { describe, expect, it } from 'vitest';
import { directs } from '../../../../apps/factory/src/vulnerabilities/kinds/package.ts';
import { World } from './world/world.ts';
import { lockedWith, PINNED, pickOn, stageReleases } from './young.ts';

/** A lockfile as pnpm writes the factory's: the package manager's document, then the workspace's. */
const LOCKFILE = `---
lockfileVersion: '9.0'

importers:

  .:
    configDependencies: {}

packages:

  pnpm@12.26.0:
    resolution: {integrity: sha512-pnpm==}

snapshots:

  pnpm@12.26.0: {}

---
lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      '@types/pngjs':
        specifier: ^6.0.5
        version: 6.0.5
      fast-check:
        specifier: ^4.11.0
        version: 4.11.0

  apps/console:
    dependencies:
      zod:
        specifier: ^4.0.0
        version: 4.0.0

packages:

  '@types/pngjs@6.0.5':
    resolution: {integrity: sha512-types==}

  camelcase@5.3.1:
    resolution: {integrity: sha512-camel==}
    engines: {node: '>=6'}

  chai@6.3.0:
    resolution: {integrity: sha512-chai==}

  fast-check@4.11.0:
    resolution: {integrity: sha512-fast==}

snapshots:

  '@types/pngjs@6.0.5': {}

  camelcase@5.3.1: {}

  chai@6.3.0: {}

  fast-check@4.11.0: {}
`;

describe('lockedWith', () => {
  it('writes the importer, the package and the snapshot as pnpm does, each in its order', () => {
    const out = lockedWith(LOCKFILE, {
      name: 'caniuse-lite',
      range: '^1.0.30001832',
      version: '1.0.30001832',
      integrity: 'sha512-caniuse==',
    });
    // pnpm's own lines for the harness's set-up (a3ae58eb in the harness's baseline), in the same places.
    expect(out).toContain(
      "      '@types/pngjs':\n        specifier: ^6.0.5\n        version: 6.0.5\n      caniuse-lite:\n        specifier: ^1.0.30001832\n        version: 1.0.30001832\n      fast-check:",
    );
    expect(out).toContain(
      "    engines: {node: '>=6'}\n\n  caniuse-lite@1.0.30001832:\n    resolution: {integrity: sha512-caniuse==}\n\n  chai@6.3.0:",
    );
    expect(out).toContain('  camelcase@5.3.1: {}\n\n  caniuse-lite@1.0.30001832: {}\n\n  chai@6.3.0: {}');
    // The package manager's document is left as it was.
    expect(out.slice(0, out.indexOf('---', 4))).toBe(LOCKFILE.slice(0, LOCKFILE.indexOf('---', 4)));
    expect(directs(out).filter((each) => each.name === 'caniuse-lite')).toEqual([
      { name: 'caniuse-lite', specifier: '^1.0.30001832', version: '1.0.30001832' },
    ]);
  });

  it('puts an entry after every other at the end of its section, and quotes a scope', () => {
    const out = lockedWith(LOCKFILE, { name: 'zz-last', range: '1.0.0', version: '1.0.0', integrity: 'sha512-z==' });
    expect(out).toContain(
      '      fast-check:\n        specifier: ^4.11.0\n        version: 4.11.0\n      zz-last:\n        specifier: 1.0.0\n        version: 1.0.0\n\n  apps/console:',
    );
    expect(out).toContain(
      '  fast-check@4.11.0:\n    resolution: {integrity: sha512-fast==}\n\n  zz-last@1.0.0:\n    resolution: {integrity: sha512-z==}\n\nsnapshots:',
    );
    expect(out.endsWith('  fast-check@4.11.0: {}\n\n  zz-last@1.0.0: {}\n')).toBe(true);
    const scoped = lockedWith(LOCKFILE, { name: '@a/b', range: '^1.0.0', version: '1.0.0', integrity: 'sha512-a==' });
    expect(scoped).toContain("    devDependencies:\n      '@a/b':\n        specifier: ^1.0.0");
    expect(scoped).toContain("\n  '@a/b@1.0.0': {}\n\n  '@types/pngjs@6.0.5': {}");
  });

  it('refuses an entry the lockfile already has', () => {
    expect(() => lockedWith(LOCKFILE, { name: 'chai', range: '6.3.0', version: '6.3.0', integrity: 'x' })).toThrow(
      'already has chai@6.3.0',
    );
  });
});

describe('pickOn', () => {
  const DAY = 86_400_000;
  const now = Date.parse('2026-12-19T23:00:00Z');
  const workspace = 'minimumReleaseAge: 1440\n';
  const world = () => {
    const made = World.empty({ now: () => now });
    // A robot's package: a release every few days, each with provenance, none with a dependency.
    for (const [version, days] of [
      ['1.0.1', 12],
      ['1.0.2', 8],
      ['1.0.3', 4.5],
      ['1.0.4', 2],
    ] as const)
      made.publishNpm('robot', version, { at: now - days * DAY, provenance: 'trusted' });
    for (const [version, days] of [
      ['2.0.1', 9],
      ['2.0.2', 2.5],
      ['2.0.3', 1 / 3],
    ] as const)
      made.publishNpm('other', version, { at: now - days * DAY, provenance: 'trusted' });
    return made;
  };

  it('pins the newest release that has waited, and says until when', () => {
    const { pick } = pickOn(world(), { side: 'held' }, ['robot'], workspace);
    expect(pick).toMatchObject({ side: 'held', package: 'robot', range: '^1.0.2', pin: { version: '1.0.2' } });
    expect(pick?.side === 'held' && pick.after.map((each) => each.version)).toEqual(['1.0.3', '1.0.4']);
  });

  it('stages a Critical on two packages: a fix that has waited seven days moves, one under seven waits', () => {
    const { pick } = pickOn(world(), { side: 'fix', rating: 'critical' }, ['robot', 'other'], workspace);
    expect(pick?.side).toBe('fix');
    if (pick?.side !== 'fix') return;
    expect(pick.moves).toMatchObject({ package: 'robot', range: '^1.0.1', target: { version: '1.0.2' } });
    expect(pick.waits).toMatchObject({ package: 'other', range: '^2.0.1', target: { version: '2.0.2' } });
    expect([pick.moves.advisory, pick.waits.advisory]).toEqual(['SCRATCH-37-MOVES', 'SCRATCH-37-WAITS']);
  });

  describe('on the releases the form sets', () => {
    /** The two packages as a recording has them: the pin, one before it, and later releases of any age. */
    const recorded = () => {
      const made = World.empty({ now: () => now });
      for (const [name, pin] of Object.entries(PINNED)) {
        const [, line, patch] = /^(.*)\.(\d+)$/.exec(pin) as RegExpExecArray;
        for (const [after, days] of [
          [-1, 14],
          [0, 12],
          [1, 11],
          [2, 7.05],
          [3, 0.1],
        ] as const)
          made.publishNpm(name, `${line}.${Number(patch) + after}`, { at: now - days * DAY, provenance: 'trusted' });
      }
      return made;
    };

    it('gives a fix eight days old and one three days old, whatever was recorded after the pins', () => {
      const made = recorded();
      stageReleases(made, { side: 'fix', rating: 'high' });
      const { pick } = pickOn(made, { side: 'fix', rating: 'high' }, undefined, workspace);
      expect(pick).toMatchObject({
        moves: {
          package: 'electron-to-chromium',
          pin: { version: '1.5.501' },
          target: { version: '1.5.502', published: new Date(now - 8 * DAY).toISOString() },
        },
        waits: {
          package: 'caniuse-lite',
          pin: { version: '1.0.30001832' },
          target: { version: '1.0.30001833', published: new Date(now - 3 * DAY).toISOString() },
        },
      });
    });

    it('gives a routine update three days old, the pin before it waited', () => {
      const made = recorded();
      stageReleases(made, { side: 'held' });
      const { pick } = pickOn(made, { side: 'held' }, undefined, workspace);
      expect(pick).toMatchObject({
        side: 'held',
        package: 'electron-to-chromium',
        pin: { version: '1.5.501' },
        after: [{ version: '1.5.502', published: new Date(now - 3 * DAY).toISOString() }],
      });
    });
  });

  it('gives no pick on a day with none, and says why', () => {
    const { pick, passed } = pickOn(world(), { side: 'held' }, ['absent'], workspace);
    expect(pick).toBeUndefined();
    expect(passed).toEqual(['absent: npm’s registry was not read (the world’s npm has no such package)']);
  });
});

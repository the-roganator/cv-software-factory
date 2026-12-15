import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Finding } from '../../../../apps/factory/src/vulnerabilities/sarif.ts';
import { ADVISORIES } from './young.ts';

/**
 * staged/factory/37-a-staged-advisory.patch, put on the scan as a copy's scan job has it: the files its sparse
 * checkout of the factory takes (vulnerabilities.yml) and no others, so the patched scan loads from those alone; on a
 * copy, whose scan already has the patch, as it stands. The
 * patched `readLockfile` is then run on a lockfile and a staged file, with Trivy's report given, and its findings read
 * as the scan reads them.
 */
const ROOT = resolve(import.meta.dirname, '../../../..');
const PATCH = join(import.meta.dirname, '../staged/factory/37-a-staged-advisory.patch');
const SPARSE = [
  'apps/factory/src/repositories.ts',
  'apps/factory/src/vulnerabilities',
  'apps/factory/src/gates',
  'policy/repositories.ts',
  'policy/vulnerabilities.ts',
];

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const temp = () => {
  // The Mac's temporary folder is behind a link, which `git apply` will not write through.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'staged-advisory-')));
  dirs.push(dir);
  return dir;
};

/** The scan's sparse copy with the patch on it. */
function patched() {
  const factory = temp();
  for (const path of SPARSE) {
    mkdirSync(dirname(join(factory, path)), { recursive: true });
    cpSync(join(ROOT, path), join(factory, path), { recursive: true });
  }
  // A copy's own tree has the patch on it already (`build` put it there), and its `make check` runs this too.
  const applies = (...args: string[]) => {
    try {
      execFileSync('git', ['apply', ...args, PATCH], { cwd: factory, stdio: 'pipe' });
      return true;
    } catch {
      return false;
    }
  };
  if (!applies('--reverse', '--check')) execFileSync('git', ['apply', PATCH], { cwd: factory, stdio: 'pipe' });
  return factory;
}

const lockfile = (pins: [string, string][]) =>
  [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    devDependencies:',
    ...pins.flatMap(([name, version]) => [
      `      ${name}:`,
      `        specifier: ^${version}`,
      `        version: ${version}`,
    ]),
    '',
    'packages:',
    '',
    ...pins.flatMap(([name, version]) => [`  ${name}@${version}:`, '    resolution: {integrity: sha512-x}', '']),
    'snapshots:',
    '',
    ...pins.flatMap(([name, version]) => [`  ${name}@${version}: {}`, '']),
  ].join('\n');

/** The patched scan's findings of a checkout, Trivy reporting each pinned package and no vulnerability. */
function findingsOf(factory: string, pins: [string, string][], staged: string | undefined, file = 'pnpm-lock.yaml') {
  const scanned = temp();
  mkdirSync(dirname(join(scanned, file)), { recursive: true });
  writeFileSync(join(scanned, file), lockfile(pins));
  if (staged !== undefined) {
    mkdirSync(dirname(join(scanned, ADVISORIES)), { recursive: true });
    writeFileSync(join(scanned, ADVISORIES), staged);
  }
  const script = `
    import { mkdtempSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    const { readLockfile, findingsOf } = await import(process.argv[2]);
    const [root, file, pins] = [process.argv[3], process.argv[4], JSON.parse(process.argv[5])];
    const tools = {
      temp: () => mkdtempSync(join(tmpdir(), 'staged-advisory-trivy-')),
      trivy: async () => ({
        Results: [{ Target: 'pnpm-lock.yaml', Class: 'lang-pkgs', Type: 'pnpm',
          Packages: pins.map(([Name, Version]) => ({ Name, Version })) }],
      }),
    };
    const item = { kind: 'lockfile', name: file, file, line: 1 };
    const read = await readLockfile(tools, root, { item, key: 'lockfile ' + file, label: file });
    const { readFileSync } = await import('node:fs');
    console.log(JSON.stringify({ unreadable: read.unreadable, findings: findingsOf(read, readFileSync(join(root, file), 'utf-8').split('\\n')) }));
  `;
  const out = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-',
      join(factory, 'apps/factory/src/vulnerabilities/scan.ts'),
      scanned,
      file,
      JSON.stringify(pins),
    ],
    { input: script, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
  );
  return JSON.parse(out) as { unreadable?: string; findings: Finding[] };
}

const PINS: [string, string][] = [
  ['electron-to-chromium', '1.5.502'],
  ['caniuse-lite', '1.0.30001832'],
];
const STAGED = [
  '# Staged for the patching tests (young.ts): no advisory here is real.',
  'electron-to-chromium 1.5.502 HIGH 1.5.506 SCRATCH-38-MOVES',
  'caniuse-lite 1.0.30001832 CRITICAL 1.0.30001833 SCRATCH-37-MOVES',
  '',
].join('\n');

describe('the staged advisory, on the copy’s scan', () => {
  const factory = patched();

  it('adds each staged finding to the lockfile’s, rated by Trivy and by its publisher, at the entry’s line', () => {
    const { unreadable, findings } = findingsOf(factory, PINS, STAGED);
    expect(unreadable).toBeUndefined();
    expect(findings).toEqual([
      {
        item: 'lockfile pnpm-lock.yaml',
        listed: 'pnpm-lock.yaml',
        label: 'pnpm-lock.yaml',
        file: 'pnpm-lock.yaml',
        line: 16,
        type: 'pnpm',
        package: 'electron-to-chromium',
        installed: '1.5.502',
        fixed: '1.5.506',
        advisory: 'SCRATCH-38-MOVES',
        severity: 'HIGH',
        publisher: 'HIGH',
        title: 'Staged for the patching tests: no real advisory',
      },
      expect.objectContaining({
        line: 19,
        package: 'caniuse-lite',
        installed: '1.0.30001832',
        fixed: '1.0.30001833',
        advisory: 'SCRATCH-37-MOVES',
        severity: 'CRITICAL',
        publisher: 'CRITICAL',
      }),
    ]);
  });

  it('adds none once the lockfile holds the package at another version: the move clears it', () => {
    const moved: [string, string][] = [['electron-to-chromium', '1.5.506'], PINS[1] as [string, string]];
    expect(findingsOf(factory, moved, STAGED).findings.map((each) => each.package)).toEqual(['caniuse-lite']);
    // A version that only begins as the pinned one does is another.
    const longer: [string, string][] = [['electron-to-chromium', '1.5.5020'], PINS[1] as [string, string]];
    expect(findingsOf(factory, longer, STAGED).findings.map((each) => each.package)).toEqual(['caniuse-lite']);
  });

  it('adds none with no staged file, as on every other baseline, or for a lockfile that is not the root’s', () => {
    expect(findingsOf(factory, PINS, undefined).findings).toEqual([]);
    expect(findingsOf(factory, PINS, '# nothing staged\n').findings).toEqual([]);
    expect(findingsOf(factory, PINS, STAGED, 'apps/other/pnpm-lock.yaml').findings).toEqual([]);
  });

  it('refuses a line that is no staged finding, by name', () => {
    expect(() => findingsOf(factory, PINS, 'electron-to-chromium 1.5.502 SEVERE 1.5.506 X\n')).toThrow(
      /scripts\/staged\/advisories\.txt: "electron-to-chromium 1\.5\.502 SEVERE 1\.5\.506 X" is no staged finding/,
    );
    expect(() => findingsOf(factory, PINS, 'electron-to-chromium 1.5.502 HIGH 1.5.506\n')).toThrow(/is no staged/);
  });
});

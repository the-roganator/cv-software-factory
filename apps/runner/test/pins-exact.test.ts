/**
 * A package's move, made by the pin step with pnpm itself against a registry of the test's own: what `pnpm update`
 * resolves and writes is pnpm's to say, and no fake of it could. The registry has releases newer than the target
 * inside the range: one that has waited the seven days, which only a package no manifest names is taken to, and
 * younger ones, which no move takes, but what the lockfile already holds.
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { listenLocal } from '@software-factory/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isReason, type Made, openMade, reasonOf, refusedOf, sealMade } from '../../factory/src/github/made.ts';
import { madeRefusal } from '../../factory/src/github/pin-guard.ts';
import { newKey, readKey } from '../../factory/src/vulnerabilities/state.ts';
import {
  importedVersions,
  lockedVersions,
  type Move,
  movePackage,
  OWN_PNPM,
  OWN_PNPM_FLAG,
  PinsHeld,
  PinsRefused,
  type Pnpm,
  pnpmAsOf,
  refusalOf,
} from '../src/pins.ts';

const exec = promisify(execFile);
const DAY = 24 * 3_600_000;
const WORK = mkdtempSync(join(tmpdir(), 'pins-exact-'));

/** Each release the registry has: what it depends on, and how many days ago it was published. */
const RELEASES: Record<string, Record<string, { needs?: Record<string, string>; days: number }>> = {
  'demo-pkg': {
    '1.0.0': { days: 40 },
    // The scan's target.
    '1.0.1': { days: 12 },
    // Newer, inside `^1.0.0`, and past the seven days too.
    '1.0.2': { days: 9 },
    // Younger than the seven days.
    '1.0.3': { days: 4 },
    '1.0.4': { days: 1.5 },
    '2.0.0': { days: 20 },
    '2.0.1': { days: 9 },
    '2.0.2': { days: 4 },
  },
  // A release a day and a half old, which a pull request of Martin's merged after the scan, with what it names.
  'demo-fix': { '1.0.0': { days: 40 }, '1.0.1': { needs: { 'demo-built': '1.0.1' }, days: 1.5 } },
  'demo-built': { '1.0.0': { days: 40 }, '1.0.1': { days: 1.5 } },
  'demo-parent': { '1.0.0': { needs: { 'demo-pkg': '^1.0.0' }, days: 40 } },
  // A parent that pins the package exactly, where it was: no release of the package moves its copy.
  'demo-holder': { '1.0.0': { needs: { 'demo-pkg': '1.0.0' }, days: 40 } },
  // A parent that pins the package exactly at the scan's target: it brings that copy beside the manifest's.
  'demo-ahead': { '1.0.0': { needs: { 'demo-pkg': '1.0.1' }, days: 40 } },
};

/** A package's tarball: its manifest alone, as `npm pack` lays one out. */
function tarball(name: string, version: string, needs: Record<string, string> = {}): Buffer {
  const dir = mkdtempSync(join(WORK, 'pack-'));
  mkdirSync(join(dir, 'package'));
  writeFileSync(join(dir, 'package', 'package.json'), JSON.stringify({ name, version, dependencies: needs }));
  execFileSync('tar', ['czf', 'package.tgz', 'package'], { cwd: dir });
  return readFileSync(join(dir, 'package.tgz'));
}

let server: Server;
let registry = '';
/** The oldest a release must be to be served: the registry as it was that many days ago. */
let since = 0;

beforeAll(async () => {
  const tarballs = new Map<string, Buffer>();
  for (const [name, versions] of Object.entries(RELEASES))
    for (const [version, { needs }] of Object.entries(versions))
      tarballs.set(`/${name}/-/${name}-${version}.tgz`, tarball(name, version, needs));
  server = createServer((request, response) => {
    const path = decodeURIComponent(request.url ?? '');
    const bytes = tarballs.get(path);
    if (bytes) {
      response.end(bytes);
      return;
    }
    // One release's own record, as npm serves it at `/<name>/<version>`.
    const [, named = '', release = ''] = /^\/([^/]+)\/(\d+\.\d+\.\d+)$/.exec(path) ?? [];
    if (RELEASES[named]?.[release]) {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({ name: named, version: release, dependencies: RELEASES[named][release].needs ?? {} }),
      );
      return;
    }
    const versions = RELEASES[path.slice(1)];
    if (!versions) {
      response.statusCode = 404;
      response.end('{}');
      return;
    }
    const name = path.slice(1);
    const served = Object.entries(versions).filter(([, { days }]) => days >= since);
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify({
        name,
        'dist-tags': { latest: served.at(-1)?.[0] },
        time: Object.fromEntries(served.map(([v, { days }]) => [v, new Date(Date.now() - days * DAY).toISOString()])),
        versions: Object.fromEntries(
          served.map(([version, { needs }]) => {
            const tarball = tarballs.get(`/${name}/-/${name}-${version}.tgz`) as Buffer;
            const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
            const dist = { tarball: `${registry}${name}/-/${name}-${version}.tgz`, integrity };
            return [version, { name, version, dependencies: needs ?? {}, dist }];
          }),
        ),
      }),
    );
  });
  registry = `${(await listenLocal(server)).url.replace(/\/$/, '')}/`;
});
afterAll(() => server?.close());

/** pnpm itself, as the pin step runs it, at the test's registry; each registry of a test has a cache of its own. */
const realPnpm =
  (cache: string): Pnpm =>
  async (dir, args) => {
    const flags = [OWN_PNPM_FLAG, `--config.registry=${registry}`, `--config.store-dir=${join(WORK, 'store')}`];
    await exec('pnpm', [...flags, `--config.cache-dir=${join(WORK, cache)}`, '--ignore-scripts', ...args], {
      cwd: dir,
      env: { ...process.env, ...OWN_PNPM, CI: 'true' },
    });
  };
/** As the scan, the line and the gate each run it: as of a time, under the checkout's own seven days. */
const pnpm = (asOf = Date.now()) => pnpmAsOf(realPnpm(`cache-${++caches}`), asOf);
let caches = 0;
const manifest = (name: string, dependencies: Record<string, string>) =>
  `${JSON.stringify({ name, version: '1.0.0', private: true, dependencies }, null, 2)}\n`;

/** pnpm's setting at the one wait, seven days in minutes, which the pin step requires of a checkout. */
const WEEK = 'minimumReleaseAge: 10080\n';

/** A checkout, installed and committed while the registry had only its releases of so many days ago and more. */
async function checkout(files: Record<string, string>, days = 30): Promise<string> {
  const dir = mkdtempSync(join(WORK, 'checkout-'));
  const workspace = `${files['pnpm-workspace.yaml'] ?? ''}${WEEK}`;
  for (const [path, text] of Object.entries({ ...files, 'pnpm-workspace.yaml': workspace })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  since = days;
  await realPnpm(`cache-${++caches}`)(dir, ['install', '--lockfile-only']);
  since = 0;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd: dir });
  git('init', '--quiet');
  git('add', '--all');
  git('commit', '--quiet', '--message', 'base');
  return dir;
}

const read = (dir: string, path: string) => readFileSync(join(dir, path), 'utf8');
const rangeIn = (dir: string, path = 'package.json') => JSON.parse(read(dir, path)).dependencies['demo-pkg'];
const lockedIn = (dir: string) => lockedVersions(read(dir, 'pnpm-lock.yaml'), 'demo-pkg');

const SHOP = { 'package.json': manifest('shop', { 'demo-parent': '^1.0.0', 'demo-pkg': '^1.0.0' }) };
// A move given no fixed versions holds each copy on its line to `to`; a routine update, given none, holds none.
const update = (to: string): Move => ({ ecosystem: 'npm', name: 'demo-pkg', from: '1.0.0', to });
const routine = (to: string): Move => ({ ...update(to), fixed: [] });

describe('a package’s move, made by pnpm itself', { timeout: 120_000 }, () => {
  it('moves to exactly its target, every copy with it, and takes no younger release inside the range', async () => {
    const dir = await checkout(SHOP);
    expect(lockedIn(dir)).toEqual(['1.0.0']);
    const before = { manifest: read(dir, 'package.json'), lock: read(dir, 'pnpm-lock.yaml') };
    await movePackage(dir, update('1.0.1'), pnpm());
    // The one copy, which the manifest and `demo-parent` both resolve: at the target, not at 1.0.2.
    expect(lockedIn(dir)).toEqual(['1.0.1']);
    expect(read(dir, 'pnpm-lock.yaml')).not.toContain('1.0.2');
    // The manifest's range is the target, its operator kept, and nothing else of the manifest changes.
    expect(read(dir, 'package.json')).toBe(before.manifest.replace('"demo-pkg": "^1.0.0"', '"demo-pkg": "^1.0.1"'));
    // What the worker's guard takes of a file the pin step wrote: a manifest's range, and a lockfile's packages.
    expect(madeRefusal('package.json', before.manifest, read(dir, 'package.json'))).toBeUndefined();
    expect(
      madeRefusal('pnpm-lock.yaml', before.lock, read(dir, 'pnpm-lock.yaml').replaceAll(registry, 'https://r.test/')),
    ).toBeUndefined();
  });

  it('is the same bytes made again, as the review gate makes it', async () => {
    const [first, again] = [await checkout(SHOP), await checkout(SHOP)];
    await movePackage(first, update('1.0.1'), pnpm());
    await movePackage(again, update('1.0.1'), pnpm());
    for (const path of ['package.json', 'pnpm-lock.yaml']) expect(read(again, path)).toBe(read(first, path));
    // Made on a checkout that has it, it writes nothing.
    const made = read(first, 'pnpm-lock.yaml');
    await movePackage(first, update('1.0.1'), pnpm());
    expect(read(first, 'pnpm-lock.yaml')).toBe(made);
  });

  it('moves the package in each importer of a workspace that names it, each range’s operator kept', async () => {
    const dir = await checkout({
      'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
      'package.json': manifest('root', {}),
      'apps/a/package.json': manifest('a', { 'demo-pkg': '^1.0.0' }),
      'apps/b/package.json': manifest('b', { 'demo-parent': '^1.0.0', 'demo-pkg': '~1.0.0' }),
    });
    await movePackage(dir, update('1.0.1'), pnpm());
    expect(lockedIn(dir)).toEqual(['1.0.1']);
    expect(rangeIn(dir, 'apps/a/package.json')).toBe('^1.0.1');
    expect(rangeIn(dir, 'apps/b/package.json')).toBe('~1.0.1');
    expect(read(dir, 'pnpm-workspace.yaml')).toBe(`packages:\n  - apps/*\n${WEEK}`);
  });

  it('leaves a manifest on another line as it is: only a range that admits what the move is from is moved', async () => {
    // As the registry was fifteen days ago: 2.0.0 for b, and nothing newer on 1.0.0's line.
    const dir = await checkout(
      {
        'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
        'package.json': manifest('root', {}),
        'apps/a/package.json': manifest('a', { 'demo-pkg': '1.0.0' }),
        'apps/b/package.json': manifest('b', { 'demo-pkg': '^2.0.0' }),
      },
      15,
    );
    expect(lockedIn(dir)).toEqual(['1.0.0', '2.0.0']);
    await movePackage(dir, update('1.0.1'), pnpm());
    expect(rangeIn(dir, 'apps/a/package.json')).toBe('1.0.1');
    expect(rangeIn(dir, 'apps/b/package.json')).toBe('^2.0.0');
    expect(lockedIn(dir)).toEqual(['1.0.1', '2.0.0']);
  });

  it('moves the root’s copy and a parent’s in another project, and leaves the project on another line', async () => {
    const dir = await checkout(
      {
        'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
        'package.json': manifest('root', { 'demo-pkg': '1.0.0' }),
        'apps/a/package.json': manifest('a', { 'demo-parent': '^1.0.0' }),
        'apps/b/package.json': manifest('b', { 'demo-pkg': '^2.0.0' }),
      },
      15,
    );
    expect(lockedIn(dir)).toEqual(['1.0.0', '2.0.0']);
    await movePackage(dir, update('1.0.1'), pnpm());
    expect(rangeIn(dir)).toBe('1.0.1');
    expect(rangeIn(dir, 'apps/b/package.json')).toBe('^2.0.0');
    // The parent's copy in apps/a moved past 1.0.0 with the root's, and apps/b's is where it was.
    expect(lockedIn(dir)).not.toContain('1.0.0');
    expect(lockedIn(dir)).toContain('2.0.0');
  });

  it('makes a move across a major by the same command: the range to the target, and no younger release of that major', async () => {
    const dir = await checkout({ 'package.json': manifest('shop', { 'demo-pkg': '^1.0.0' }) });
    await movePackage(dir, update('2.0.0'), pnpm());
    expect(lockedIn(dir)).toEqual(['2.0.0']);
    expect(rangeIn(dir)).toBe('^2.0.0');
  });

  const HELD = { 'package.json': manifest('shop', { 'demo-holder': '^1.0.0', 'demo-pkg': '^1.0.0' }) };

  it('leaves the copy a parent pins exactly where that parent wants it: the manifest’s copy at the target is the move made', async () => {
    const dir = await checkout(HELD);
    const before = read(dir, 'pnpm-lock.yaml');
    await movePackage(dir, routine('1.0.1'), pnpm());
    expect(importedVersions(read(dir, 'pnpm-lock.yaml'), 'demo-pkg')).toEqual(['1.0.1']);
    expect(rangeIn(dir)).toBe('^1.0.1');
    // The parent's copy is as it was, beside the manifest's: the package at two versions, and no younger one.
    expect(lockedIn(dir)).toEqual(['1.0.0', '1.0.1']);
    expect(read(dir, 'pnpm-lock.yaml')).toMatch(
      /^ {2}demo-holder@1\.0\.0:\n {4}dependencies:\n {6}demo-pkg: 1\.0\.0$/m,
    );
    // The entry the scan found the package at is a line the lockfile still has, for the parent.
    expect(read(dir, 'pnpm-lock.yaml')).toContain('\n  demo-pkg@1.0.0:\n');
    // The worker's guard takes a lockfile that holds the package twice, each a registry's package.
    const after = read(dir, 'pnpm-lock.yaml').replaceAll(registry, 'https://r.test/');
    expect(madeRefusal('pnpm-lock.yaml', before, after)).toBeUndefined();
    // Made, it is made: again writes nothing, though a copy is still at the version it moved from.
    const made = read(dir, 'pnpm-lock.yaml');
    await movePackage(dir, routine('1.0.1'), pnpm());
    expect(read(dir, 'pnpm-lock.yaml')).toBe(made);
    // The same bytes on another checkout, as the review gate makes it.
    const again = await checkout(HELD);
    await movePackage(again, routine('1.0.1'), pnpm());
    for (const path of ['package.json', 'pnpm-lock.yaml']) expect(read(again, path)).toBe(read(dir, path));
  });

  it('makes a major where a parent stays on the old major: no override is asked of Martin', async () => {
    const dir = await checkout(SHOP);
    await movePackage(dir, routine('2.0.0'), pnpm());
    expect(importedVersions(read(dir, 'pnpm-lock.yaml'), 'demo-pkg')).toEqual(['2.0.0']);
    expect(rangeIn(dir)).toBe('^2.0.0');
    // `demo-parent` asks for `^1.0.0`, which admits no 2.0.0: its copy is on the old major still.
    const kept = lockedIn(dir).filter((version) => version !== '2.0.0');
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(/^1\.0\./);
    expect(lockedIn(dir)).not.toContain('2.0.1');
  });

  it('moves the manifest’s copy of a package a parent already brings at the target: the scan lists it from that copy', async () => {
    const dir = await checkout({ 'package.json': manifest('shop', { 'demo-pkg': '^1.0.0' }) });
    // Another move brings the parent, as the registry is today: its copy beside the manifest's, which stays.
    writeFileSync(join(dir, 'package.json'), manifest('shop', { 'demo-ahead': '^1.0.0', 'demo-pkg': '^1.0.0' }));
    await realPnpm(`cache-${++caches}`)(dir, ['install', '--lockfile-only']);
    expect(importedVersions(read(dir, 'pnpm-lock.yaml'), 'demo-pkg')).toEqual(['1.0.0']);
    expect(lockedIn(dir)).toEqual(['1.0.0', '1.0.1']);
    await movePackage(dir, update('1.0.1'), pnpm());
    expect(lockedIn(dir)).toEqual(['1.0.1']);
    expect(rangeIn(dir)).toBe('^1.0.1');
  });

  it('moves the manifest’s copy of a package a parent brings on an older major, and leaves the parent’s', async () => {
    // As the registry was ten days ago: 2.0.0 for the manifest, and 1.0.1 for the parent's `^1.0.0`.
    const dir = await checkout(
      { 'package.json': manifest('shop', { 'demo-parent': '^1.0.0', 'demo-pkg': '^2.0.0' }) },
      10,
    );
    expect(lockedIn(dir)).toEqual(['1.0.1', '2.0.0']);
    await movePackage(dir, { ...update('2.0.1'), from: '2.0.0' }, pnpm());
    expect(importedVersions(read(dir, 'pnpm-lock.yaml'), 'demo-pkg')).toEqual(['2.0.1']);
    expect(lockedIn(dir)).toEqual(['1.0.1', '2.0.1']);
    expect(rangeIn(dir)).toBe('^2.0.1');
  });

  it('takes a package only a parent brings as far as pnpm will, and passes it at or past its fix', async () => {
    const dir = await checkout({ 'package.json': manifest('shop', { 'demo-parent': '^1.0.0' }) });
    await movePackage(dir, update('1.0.1'), pnpm());
    expect(lockedIn(dir)).toEqual(['1.0.2']);
  });

  it('holds the whole move for an override where a parent keeps a copy below its fix', async () => {
    const dir = await checkout({ 'package.json': manifest('shop', { 'demo-holder': '^1.0.0' }) });
    const error = await movePackage(dir, update('1.0.1'), pnpm()).catch((e) => e);
    expect(error).toBeInstanceOf(PinsHeld);
    expect(refusalOf(error)).toEqual({ kind: 'override' });
    expect(error.message).toBe(
      'demo-pkg stays at 1.0.0, below its fix 1.0.1: demo-holder@1.0.0 admit no newer, so it needs an override in pnpm-workspace.yaml',
    );
  });

  it('says each refusal in one line of plain words, pnpm’s own reason in it, which the scan seals and the worker opens', async () => {
    const refusal = async (files: Record<string, string>, move: Move, tool: Pnpm = pnpm()) => {
      const dir = await checkout(files);
      // What a refused move wrote, if anything, is undone by whoever ran the step (scripts/derive.ts).
      const error = await movePackage(dir, move, tool).catch((e) => e);
      expect(error, JSON.stringify(move)).toBeInstanceOf(PinsRefused);
      return error as PinsRefused;
    };
    const refusals = [
      // pnpm's own guard: a release that has not waited the seven days, asked for by its version.
      await refusal(SHOP, update('1.0.3')),
      // The step's own: a copy past the target.
      await refusal(SHOP, update('1.0.1'), async (dir, args) => {
        await pnpm()(
          dir,
          args.map((arg) => (arg === 'demo-pkg@1.0.1' ? 'demo-pkg@1.0.2' : arg)),
        );
      }),
      // pnpm's answer to a version for a package no manifest names, had the step asked it.
      await refusal(SHOP, update('1.0.1'), async (dir) => {
        await realPnpm(`cache-${++caches}`)(dir, ['update', 'demo-parent@1.0.0', 'demo-absent@1.0.0']);
      }),
    ];
    const reasons = refusals.map((each) => each.message);
    // Each says its kind as it is thrown, pnpm's from pnpm's own report: nothing reads the line for it.
    expect(refusals.map(refusalOf)).toEqual([
      { kind: 'young' },
      { kind: 'resolved', past: ['1.0.2'] },
      { kind: 'other' },
    ]);
    expect(reasons[0]).toMatch(/^pnpm refused demo-pkg@1\.0\.3: /);
    expect(reasons[1]).toBe(
      'pnpm resolved demo-pkg to 1.0.2, past the 1.0.1 asked for: a move goes to the release the scan listed, and no further.',
    );
    expect(reasons[2]).toMatch(/^pnpm refused demo-pkg@1\.0\.1: /);
    for (const reason of reasons) {
      // One line, no command line, none of the marks pnpm draws its report with.
      expect(reason, reason).not.toMatch(/[\n\r│├╰─▶×]|Command failed|--config|--depth/);
      expect(reason.length, reason).toBeLessThanOrEqual(400);
      expect(isReason(reason), reason).toBe(true);
      expect(reasonOf(reason)).toBe(reason);
    }
    // Sealed as the scan's pins job seals them, and opened as the worker and the review gate open them.
    const key = readKey(newKey());
    const made: Made = {
      version: 1,
      repository: 'the-roganator/cv-software-factory',
      run: '7',
      commit: 'a'.repeat(40),
      groups: [
        {
          files: ['pnpm-lock.yaml'],
          major: false,
          moves: [],
          refused: refusals.map((each, i) => refusedOf(i + 1, each.message, refusalOf(each))),
          changed: [],
          steps: [],
        },
      ],
    };
    expect(openMade(sealMade(made, key), key, made.repository, '7')).toEqual(made);
  });
});

describe('the one wait, held by pnpm itself', { timeout: 120_000 }, () => {
  const lockedOf = (dir: string, name: string) => lockedVersions(read(dir, 'pnpm-lock.yaml'), name);
  const FIXED = { 'package.json': manifest('shop', { 'demo-fix': '^1.0.0', 'demo-pkg': '^1.0.0' }) };
  /** A checkout whose lockfile holds `demo-fix` 1.0.1, a day and a half old, merged after the scan. */
  const merged = async () => {
    const dir = await checkout(FIXED);
    await realPnpm(`cache-${++caches}`)(dir, ['--config.minimum-release-age=0', 'update', 'demo-fix@1.0.1']);
    expect(lockedOf(dir, 'demo-fix')).toEqual(['1.0.1']);
    return dir;
  };

  it('makes a move on a lockfile that holds a release younger than seven days, the same bytes twice', async () => {
    const made = async () => {
      const dir = await merged();
      await movePackage(dir, update('1.0.1'), pnpm());
      return dir;
    };
    const [first, again] = [await made(), await made()];
    expect(lockedIn(first)).toEqual(['1.0.1']);
    expect(lockedOf(first, 'demo-fix')).toEqual(['1.0.1']);
    expect(lockedOf(first, 'demo-built')).toEqual(['1.0.1']);
    for (const path of ['package.json', 'pnpm-lock.yaml']) expect(read(again, path)).toBe(read(first, path));
    // Without what the lockfile holds let in, pnpm holds the young entry to the seven days and makes no move.
    const bare: Pnpm = (dir, args) =>
      realPnpm(`cache-${++caches}`)(dir, [`--config.reference-time=${new Date().toISOString()}`, ...args]);
    const error = await movePackage(await merged(), update('1.0.1'), bare).catch((e) => e);
    expect(error).toBeInstanceOf(PinsRefused);
    expect(refusalOf(error)).toEqual({ kind: 'young' });
  });

  it('resolves as of the scan’s time, whenever it runs: a release that came of age since is not taken', async () => {
    // 1.0.2 is nine days old: as of three days ago it had waited six, and a parent's copy ends at 1.0.1.
    const dir = await checkout({ 'package.json': manifest('shop', { 'demo-parent': '^1.0.0' }) });
    await movePackage(dir, update('1.0.1'), pnpm(Date.now() - 3 * DAY));
    expect(lockedIn(dir)).toEqual(['1.0.1']);
  });
});

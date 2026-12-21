import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stepOf } from '../apps/factory/src/github/made.ts';
import type { ReadMove } from '../apps/factory/src/vulnerabilities/read-moves.ts';
import type { Get, Move, Pnpm } from '../apps/runner/src/pins.ts';
import { askedKey, deriveOn, githubGet, PNPM_RELEASE_AGE, pnpmAge, pnpmAsOf } from './derive.ts';

/** A checkout git tracks, with these files committed. */
function checkout(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'derive-'));
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd: dir });
  git('init', '--quiet');
  git('add', '.');
  git('commit', '--quiet', '--message', 'main');
  return dir;
}

const digest = (c: string) => `sha256:${c.repeat(64)}`;
const STATIC = 'gcr.io/distroless/static';

/**
 * A registry whose tag `nonroot` of distroless's static image is at a digest now, and which still has each of `kept`
 * under that repository, asked for by its digest.
 */
const registry =
  (now: string, asked: string[] = [], kept: string[] = [now]): Get =>
  async (url) => {
    asked.push(url);
    const at = url.replace('https://gcr.io/v2/distroless/static/manifests/', '');
    if (at === 'nonroot') return new Response(null, { headers: { 'docker-content-digest': now } });
    if (kept.includes(at)) return new Response(null, { headers: { 'docker-content-digest': at } });
    return new Response(null, { status: 404 });
  };

/** pnpm's settings at the one wait, seven days in minutes. */
const WAITS_A_WEEK = 'minimumReleaseAge: 10080\n';

describe('pnpm, as of the scan', () => {
  it('reads the checkout’s release age, or pnpm’s day, and refuses one it cannot read', () => {
    expect(pnpmAge('packages:\n  - apps/*\n')).toBe(PNPM_RELEASE_AGE);
    expect(pnpmAge('minimumReleaseAge: 4320 # three days\n')).toBe(4320);
    expect(() => pnpmAge('minimumReleaseAge: a day\n')).toThrow(/is not a number of minutes/);
  });

  it('tells pnpm the scan’s time and no age of its own, the same whenever it runs (C-1)', async () => {
    const runs: string[][] = [];
    const pnpm: Pnpm = async (_dir, args) => {
      runs.push(args);
    };
    const judged = Date.parse('2026-11-20T05:00:00Z');
    const dir = checkout({ 'package.json': '{}\n', 'pnpm-workspace.yaml': WAITS_A_WEEK });
    await pnpmAsOf(pnpm, judged)(dir, ['update', 'example']);
    expect(runs).toEqual([
      [
        '--config.reference-time=2026-11-20T05:00:00.000Z',
        '--config.minimum-release-age-strict=true',
        'update',
        'example',
      ],
    ]);
  });
});

describe('the derivation, made again with the answers the scan had (C-1)', () => {
  const DOCKERFILE = `FROM ${STATIC}:nonroot@${digest('2')}\n`;
  const move: Move = { ecosystem: 'docker', name: STATIC, from: 'nonroot', to: `nonroot@${digest('5')}` };
  const derivation = () => ({ work: mkdtempSync(join(tmpdir(), 'derive-work-')), workspace: true, pnpm: '/bin/pnpm' });

  it('writes the scan’s digest for a tag the registry has pushed again since, while the registry still has it', async () => {
    // With the scan's answers or none: the move's digest is the scan's, and the tag's answer now is never asked.
    for (const answers of [new Map([[askedKey(STATIC, 'nonroot'), digest('5')]]), undefined]) {
      const asked: string[] = [];
      const made = await deriveOn(checkout({ Dockerfile: DOCKERFILE }), [move], {
        ...derivation(),
        get: registry(digest('6'), asked, [digest('5'), digest('6')]),
        ...(answers ? { asked: answers } : {}),
      });
      expect(made.get('Dockerfile')).toBe(`FROM ${STATIC}:nonroot@${digest('5')}\n`);
      expect(asked).toEqual([`https://gcr.io/v2/distroless/static/manifests/${digest('5')}`]);
    }
    // A digest the registry no longer has under the repository is refused, whatever the scan was given.
    await expect(
      deriveOn(checkout({ Dockerfile: DOCKERFILE }), [move], {
        ...derivation(),
        get: registry(digest('6')),
        asked: new Map([[askedKey(STATIC, 'nonroot'), digest('5')]]),
      }),
    ).rejects.toThrow(/Its registry no longer has gcr\.io\/distroless\/static at sha256:5{64}/);
  });

  /** pnpm, as a script that keeps each run's arguments and moves the package as `pnpm update` would. */
  const recording = () => {
    const bin = mkdtempSync(join(tmpdir(), 'derive-pnpm-'));
    const pnpm = join(bin, 'pnpm');
    const log = join(bin, 'args.json');
    writeFileSync(
      pnpm,
      `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));\nfs.writeFileSync('pnpm-lock.yaml', fs.readFileSync('pnpm-lock.yaml', 'utf8').replace(/(example@|version: )1\\.0\\.0/g, (_, at) => at + '1.0.1'));\n`,
    );
    chmodSync(pnpm, 0o755);
    return { pnpm, args: () => JSON.parse(readFileSync(log, 'utf8')) as string[] };
  };
  const lock = (v: string) =>
    `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      example:\n        specifier: ^1.0.0\n        version: ${v}\n\npackages:\n\n  example@${v}:\n    resolution: {integrity: sha512-x}\n\n  other@2.0.0:\n    resolution: {integrity: sha512-y}\n\nsnapshots:\n\n  example@${v}: {}\n\n  other@2.0.0: {}\n`;
  const files = {
    'package.json': `${JSON.stringify({ name: 'x', dependencies: { example: '^1.0.0' } })}\n`,
    'pnpm-lock.yaml': lock('1.0.0'),
    'pnpm-workspace.yaml': WAITS_A_WEEK,
  };
  /** The scan's move of the package, a High's fix, as the worker reads it with the state's key. */
  const read = {
    repository: 'the-roganator/cv-software-factory',
    index: 1,
    name: 'a package in `pnpm-lock.yaml`',
    pins: [{ file: 'pnpm-lock.yaml', line: 0 }],
    from: '',
    to: '',
    lockfile: true,
    major: false,
    lane: 'worker',
    clears: { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
    leaves: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
    withheld: { package: 'example', from: '1.0.0', to: 'version 1.0.1', pins: [{ file: 'pnpm-lock.yaml', line: 13 }] },
    findings: [{ advisory: 'GHSA-xxxx-xxxx-xxxx', package: 'example', severity: 'HIGH', type: 'npm' }],
  } as unknown as ReadMove;
  const npm: Get = async () => new Response('{}', { status: 404 });

  it('makes the scan’s command line and the gate’s the same for one move, whenever each runs', async () => {
    const step = stepOf(read, undefined) as Move;
    expect(step).toEqual({ ecosystem: 'npm', name: 'example', from: '1.0.0', to: '1.0.1' });
    const judged = Date.parse('2026-12-15T05:00:00.250Z');
    const lines: string[][] = [];
    // The scan's own step, minutes after it judged, and the review gate, hours later: each on its own checkout.
    for (const _ of ['the scan', 'the gate']) {
      const { pnpm, args } = recording();
      const work = mkdtempSync(join(tmpdir(), 'derive-work-'));
      const made = await deriveOn(checkout(files), [step], { work, workspace: true, pnpm, asOf: judged, get: npm });
      expect(made.get('pnpm-lock.yaml')).toBe(lock('1.0.1'));
      lines.push(args());
    }
    expect(lines[1]).toEqual(lines[0]);
    expect(lines[0]?.filter((arg) => /release-age|reference-time|^update$|example|Infinity/.test(arg))).toEqual([
      // The scan's time, to the millisecond: no clock of the run's is in it, and no age but the checkout's own.
      '--config.reference-time=2026-12-15T05:00:00.250Z',
      // Strictly: where a range admits no release old enough, pnpm fails rather than take a younger one.
      '--config.minimum-release-age-strict=true',
      // What the lockfile holds, and nothing else let in.
      '--config.minimum-release-age-exclude=example@1.0.0',
      '--config.minimum-release-age-exclude=other@2.0.0',
      'update',
      'example@1.0.1',
      'Infinity',
    ]);
  });

  it('makes a move with no time given as of now', async () => {
    const { pnpm, args } = recording();
    const work = mkdtempSync(join(tmpdir(), 'derive-work-'));
    const before = Date.now();
    await deriveOn(checkout(files), [{ ecosystem: 'npm', name: 'example', from: '1.0.0', to: '1.0.1' }], {
      work,
      workspace: true,
      pnpm,
    });
    const at = Date.parse(
      args()
        .find((arg) => arg.startsWith('--config.reference-time='))
        ?.split('=')[1] ?? '',
    );
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
  });
});

/** The pin step's requests (scripts/derive.ts): the job's token on GitHub's API alone, and on nothing without one. */
describe('the derivation’s requests', () => {
  const seen = () => {
    const asked: { url: string; authorization: string | null }[] = [];
    const get: Get = async (url, init) => {
      asked.push({ url, authorization: new Headers(init?.headers).get('authorization') });
      return new Response('[]');
    };
    return { asked, get };
  };
  const RELEASES = 'https://api.github.com/repos/pnpm/pnpm/releases?per_page=100';

  it('gives GitHub’s API the token when one is given, and no other host', async () => {
    const { asked, get } = seen();
    const given = githubGet('ghs_read', get);
    await given(RELEASES);
    await given('https://nodejs.org/dist/index.json');
    await given('https://api.github.com.example.test/repos/pnpm/pnpm/releases');
    await given('https://registry-1.docker.io/v2/library/node/manifests/24', { headers: { accept: 'x' } });
    expect(asked.map((each) => each.authorization)).toEqual(['Bearer ghs_read', null, null, null]);
  });

  it('sends none when no token is given', async () => {
    const { asked, get } = seen();
    await githubGet(undefined, get)(RELEASES);
    await githubGet('', get)(RELEASES);
    expect(asked.map((each) => each.authorization)).toEqual([null, null]);
  });
});

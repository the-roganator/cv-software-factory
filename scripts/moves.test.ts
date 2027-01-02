import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withChecksRun } from '../apps/factory/src/github/actions.ts';
import { type Made, namedMark, sealMade } from '../apps/factory/src/github/made.ts';
import { APP_REPOSITORY, FACTORY_REPOSITORY } from '../apps/factory/src/repositories.ts';
import { newKey, readKey, type State, type StateApi, seal } from '../apps/factory/src/vulnerabilities/state.ts';
import { zipOf } from '../apps/factory/test/vulnerabilities/zip-of.ts';
import type { Get, Move as PinStepMove } from '../apps/runner/src/pins.ts';
import { SCAN_MAX_AGE_HOURS } from '../policy/vulnerabilities.ts';
import { askedKey, type Derivation, deriveOn } from './derive.ts';
import { type MoveIO, proveMove, type ScanMove } from './move.ts';
import {
  askedOf,
  byAge,
  derivationOf,
  madeIn,
  mergeOf,
  readMove,
  type ScanDay,
  scanMoves,
  sides,
  tooOld,
} from './moves.ts';
import type { GitHub, PullRequest, Run } from './review-gate.ts';
import { type SidesAsked, sidesIn } from './sides.ts';

// The gate's two sides of a merge, read from a repository of git's own as from GitHub's copy, and the move proved on
// them: what a pull request's head makes on main's tip, and what the merge queue's commit makes on the one it was made
// on.

const APP = 'the-roganator/cv-worlds-worst-website';
const LOCK = 'pnpm-lock.yaml';
const CHART = 'deploy/base/telemetry/prometheus.yaml';
const ICON = 'apps/console/public/icon.png';

const root = mkdtempSync(join(tmpdir(), 'moves-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
// As by hand: these run git as a plain child, in CI too, where there is no sandbox to read a repository of the test's.
beforeEach(() => void vi.stubEnv('GITHUB_ACTIONS', ''));
afterEach(() => void vi.unstubAllEnvs());

const origin = join(root, 'origin');
mkdirSync(origin);
const git = (...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', '-C', origin, ...args],
    { encoding: 'utf-8' },
  ).trim();
git('init', '--quiet', '--initial-branch=main');

/** A commit on `parent` with these files, on a branch of its own so a fetch by its id finds it. */
function commit(branch: string, parent: string | undefined, files: Record<string, string | Uint8Array>): string {
  if (parent) git('checkout', '--quiet', '-B', branch, parent);
  else git('checkout', '--quiet', '-B', branch);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(origin, dirname(path)), { recursive: true });
    writeFileSync(join(origin, path), body);
  }
  git('add', '--all');
  git('commit', '--quiet', '--message', branch);
  return git('rev-parse', 'HEAD');
}

/** The queue's commit for a head, as GitHub makes one: the head's change merged onto `onto`, its one parent. */
function queued(branch: string, onto: string, head: string, mergeBase: string): string {
  const tree = git('merge-tree', '--write-tree', `--merge-base=${mergeBase}`, onto, head).split('\n')[0] as string;
  const made = git('commit-tree', tree, '-p', onto, '-m', branch);
  git('branch', '--force', branch, made);
  return made;
}

/** A lockfile: each package at its version, apart enough that git merges changes to each. */
const lockfile = (a: string, b: string, shared: string) =>
  [
    "lockfileVersion: '9.0'",
    'packages:',
    `  a@${a}:`,
    ...Array.from({ length: 5 }, (_, i) => `    a${i}: x`),
    `  b@${b}:`,
    ...Array.from({ length: 5 }, (_, i) => `    b${i}: x`),
    `  shared@${shared}:`,
    '',
  ].join('\n');

const counts = { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
const packageMove = (index: number, name: string, line: number): ScanMove => ({
  repository: APP,
  name: `a package in \`${LOCK}\``,
  pins: [{ file: LOCK, line: 0 }],
  from: '',
  to: '',
  major: false,
  clears: counts,
  leaves: counts,
  newToday: 0,
  lane: 'worker',
  lockfile: true,
  index,
  findings: [],
  withheld: { package: name, from: '1.0.0', to: 'version 2.0.0', pins: [{ file: LOCK, line }] },
});
const [MOVE_A, MOVE_B] = [[packageMove(1, 'a', 3)], [packageMove(2, 'b', 9)]];

/**
 * pnpm, as the derivation runs it on a checkout: each package to its version, and `shared` to what they need together.
 * Either at 2.0.0 needs `shared` at 2.0.0; both need 3.0.0, which neither pull request wrote alone.
 */
const pnpm =
  (base: MoveIO['base']): MoveIO['derive'] =>
  async (moves: readonly PinStepMove[]) => {
    let text = base(LOCK) as string;
    for (const each of moves) text = text.replace(`  ${each.name}@${each.from}:`, `  ${each.name}@${each.to}:`);
    const moved = ['a', 'b'].filter((name) => text.includes(`  ${name}@2.0.0:`)).length;
    text = text.replace(/ {2}shared@[\d.]+:/, `  shared@${moved === 2 ? '3.0.0' : '2.0.0'}:`);
    return new Map([[LOCK, text]]);
  };

const MAIN = commit('main', undefined, { [LOCK]: lockfile('1.0.0', '1.0.0', '1.0.0') });
const A = commit('a', MAIN, { [LOCK]: lockfile('2.0.0', '1.0.0', '2.0.0') });
const B = commit('b', MAIN, { [LOCK]: lockfile('1.0.0', '2.0.0', '2.0.0') });
const SOURCE = `file://${origin}`;
/** The scan's day the sides' own derivation would be made as of: these tests prove the moves with their own. */
const DAY: ScanDay = { moves: [], judged: Date.parse('2026-11-20T05:00:00Z'), asked: new Map() };

/** The answer the gate's move job gives on these two sides. */
async function proved(merge: Parameters<typeof sides>[1], named: ScanMove[]) {
  const two = await sides(APP, merge, [LOCK], DAY, SOURCE);
  return proveMove(two.changed, named, { base: () => undefined, derive: pnpm(two.base) });
}

describe('what the move job proves a move on (S-L5)', () => {
  it('proves each pull request alone on main’s tip, as the gate judges its head', async () => {
    expect(await proved({ base: MAIN, mergeBase: MAIN, head: A }, MOVE_A)).toMatchObject({ rule: 'move' });
    expect(await proved({ base: MAIN, mergeBase: MAIN, head: B }, MOVE_B)).toMatchObject({ rule: 'move' });
  });

  it('proves a head the watch wrote again for its checks as it proved the head before (`commitAgain`)', async () => {
    // The same tree on the same parent, its message with a `Checks-run:` line: what the queue writes for a failed check.
    const message = withChecksRun(git('log', '-1', '--format=%B', A), 2);
    const again = git('commit-tree', `${A}^{tree}`, '-p', MAIN, '-m', message);
    git('branch', '--force', 'a-again', again);
    expect(again).not.toBe(A);
    expect(git('log', '-1', '--format=%B', again)).toContain('Checks-run: 2');
    expect(await proved({ base: MAIN, mergeBase: MAIN, head: again }, MOVE_A)).toEqual(
      await proved({ base: MAIN, mergeBase: MAIN, head: A }, MOVE_A),
    );
  });

  it('proves the queue’s commit on the entries ahead of it, and refuses a combination no derivation writes', async () => {
    // A first in the queue: its commit is main's tip and its move, which the derivation writes.
    const first = queued('gh-readonly-queue/main/pr-1-x', MAIN, A, MAIN);
    expect(await proved({ queue: first }, MOVE_A)).toMatchObject({ rule: 'move' });
    // B behind it: git merges the two cleanly, `shared` at 2.0.0, where the derivation of both writes 3.0.0.
    const second = queued('gh-readonly-queue/main/pr-2-x', first, B, MAIN);
    expect(await proved({ queue: second }, MOVE_B)).toEqual({
      reason: `${LOCK}:15 is not what the pin step writes for the moves it carries`,
    });
  });
});

describe('what the move job reads of a file (S-M2)', () => {
  it('refuses bytes that are not UTF-8 changed beside a real move, which a lenient reading takes for the same', async () => {
    const chart = (version: string) => `spec:\n  source:\n      chart: prometheus\n      targetRevision: ${version}\n`;
    const icon = (byte: number) => Uint8Array.of(0x89, 0x50, 0x4e, 0x47, byte, 0x0a);
    const base = commit('icon', undefined, { [CHART]: chart('29.35.0'), [ICON]: icon(0x80) });
    const head = commit('icon-head', base, { [CHART]: chart('29.47.2'), [ICON]: icon(0xff) });
    const scan: ScanMove[] = [
      {
        ...packageMove(1, '', 0),
        repository: 'the-roganator/cv-software-factory',
        name: 'prometheus',
        lockfile: false,
        lane: 'worker',
        withheld: undefined,
        pins: [{ file: CHART, line: 4 }],
        from: '29.35.0',
        to: 'chart prometheus 29.47.2',
      },
    ];
    const two = await sides(APP, { base, mergeBase: base, head }, [CHART, 'not/there.yaml'], DAY, SOURCE);
    expect(two.base(CHART)).toBe(chart('29.35.0'));
    expect(two.base('not/there.yaml')).toBeUndefined();
    const io: MoveIO = {
      base: (path) => (path === CHART ? chart('29.35.0') : undefined),
      derive: async () => new Map(),
    };
    expect(await proveMove(two.changed, scan, io)).toEqual({
      reason: `${ICON} is not UTF-8 text, and a move writes text alone`,
    });
    // The chart alone is the move.
    const alone = commit('icon-chart', base, { [CHART]: chart('29.47.2') });
    const chartOnly = await sides(APP, { base, mergeBase: base, head: alone }, [CHART], DAY, SOURCE);
    expect(await proveMove(chartOnly.changed, scan, io)).toMatchObject({ rule: 'move' });
  });
});

describe('what the move job takes of the program that reads the sides', () => {
  const [base, head] = ['b'.repeat(40), 'a'.repeat(40)];
  const asked: SidesAsked = { source: SOURCE, merge: { base, mergeBase: base, head }, paths: [LOCK] };
  const file = { path: LOCK, status: 'M', modes: ['100644', '100644'], base: 'secret-name', head: 'y', rewrites: [1] };
  const good = { base, changed: [file], texts: [{ path: LOCK, text: 'x' }] };

  it('is the sides, or that the head conflicts', () => {
    expect(sidesIn(good, asked)).toEqual({ base, changed: [file], texts: new Map([[LOCK, 'x']]) });
    // Bytes that are not UTF-8 are null, and a side a file is not on has none.
    const { base: _, ...added } = { ...file, head: null };
    expect(sidesIn({ ...good, changed: [added] }, asked)).toMatchObject({ changed: [{ path: LOCK, head: null }] });
    expect(sidesIn({ conflict: true }, asked)).toBe('conflict');
  });

  it('is nothing else: no other commit, file or shape, and an error that quotes none of it', () => {
    const not = 'scripts/sides.ts answered what is not its answer';
    for (const bad of [
      {},
      { ...good, base: head },
      { ...good, base: 'main' },
      { ...good, changed: undefined },
      { ...good, changed: [file, file] },
      { ...good, changed: [{ ...file, path: '../x' }] },
      { ...good, changed: [{ ...file, modes: ['100644'] }] },
      { ...good, changed: [{ ...file, status: 'MM' }] },
      { ...good, changed: [{ ...file, base: 7 }] },
      { ...good, changed: [{ ...file, rewrites: ['1'] }] },
      { ...good, texts: [{ path: 'another.yaml', text: 'x' }] },
      { ...good, texts: [...good.texts, ...good.texts] },
      { ...good, texts: [{ path: LOCK, text: null }] },
      { failed: 'secret-name' },
    ])
      expect(() => sidesIn(bad, asked), JSON.stringify(bad)).toThrow(not);
    expect(() => sidesIn({ failed: 'fetch' }, asked)).toThrow('git could not fetch the commits');
  });
});

describe('which merge the move job judges', () => {
  const pr = (number: number): PullRequest => ({
    number,
    state: 'open',
    user: { id: 1 },
    head: { sha: 'a'.repeat(40), ref: 'factory/pin/x', repo: { full_name: APP } },
    base: { ref: 'main', repo: { full_name: APP } },
  });
  const compare = { merge_base_commit: { sha: 'b'.repeat(40) }, base_commit: { sha: 'c'.repeat(40) } };
  const github = { api: async () => compare } as unknown as GitHub;
  const run: Run = { repo: APP, read: '', token: '', autonomy: '', print: true };

  it('judges the queue’s own commit for the pull request it was made for, and every other on main’s tip', async () => {
    const queue = { number: 7, commit: 'd'.repeat(40) };
    expect(await mergeOf({ ...run, queue }, pr(7), github)).toEqual({ queue: queue.commit });
    expect(await mergeOf({ ...run, queue }, pr(6), github)).toEqual({
      base: 'c'.repeat(40),
      mergeBase: 'b'.repeat(40),
      head: 'a'.repeat(40),
    });
    expect(await mergeOf(run, pr(7), github)).toMatchObject({ base: 'c'.repeat(40) });
  });

  it('proves no move of a pull request whose description names no run of the scan, reading nothing', async () => {
    const said = { none: 'its description names no run of the scan and no moves of it' };
    const github = { api: async () => Promise.reject(new Error('read')) } as never;
    expect(await readMove(run, pr(7), github)).toEqual(said);
    for (const body of [null, 'Moves postgres.', '<!-- factory: pin-moves 12 %5B%5D -->'])
      expect(await readMove(run, { ...pr(7), body }, github)).toEqual(said);
  });
});

const digest = (c: string) => `sha256:${c.repeat(64)}`;
const KEY = readKey(newKey());
const JUDGED = Date.parse('2026-11-20T05:00:00Z');

const group = (asked?: Made['groups'][number]['asked']): Made['groups'][number] => ({
  files: ['apps/factory/Dockerfile'],
  major: false,
  moves: [1],
  refused: [],
  changed: [],
  steps: [],
  ...(asked && { asked }),
});

/** GitHub, as far as the gate reads a run's `pins`: the run's artifacts, and the archive. */
function artifacts(run: string, made: Made | undefined): { api: StateApi; asked: string[] } {
  const asked: string[] = [];
  const archive = made && zipOf({ 'pins.sealed': sealMade(made, KEY) });
  return {
    asked,
    api: {
      json: async (path) => {
        asked.push(path);
        return {
          artifacts: archive && path.includes(`/runs/${run}/`) ? [{ id: 3, name: 'pins', expired: false }] : [],
        };
      },
      bytes: async (path) => {
        asked.push(path);
        return archive;
      },
    },
  };
}

describe('the answers the gate makes the scan’s moves with (C-1)', () => {
  it('reads the digests the scan’s step was given from the same run’s pins, the first group’s where two asked', async () => {
    const made: Made = {
      version: 1,
      repository: FACTORY_REPOSITORY,
      run: '42',
      commit: 'a'.repeat(40),
      groups: [
        group([{ image: 'node', tag: '24-slim', digest: digest('1') }]),
        // A group made before the answers were kept, and one that asked the same tag a moment later.
        group(),
        group([
          { image: 'node', tag: '24-slim', digest: digest('2') },
          { image: 'gcr.io/distroless/nodejs24-debian13', tag: 'nonroot', digest: digest('3') },
        ]),
      ],
    };
    const { api, asked } = artifacts('42', made);
    expect([...askedOf(await madeIn(api, FACTORY_REPOSITORY, '42', KEY))]).toEqual([
      [askedKey('node', '24-slim'), digest('1')],
      [askedKey('gcr.io/distroless/nodejs24-debian13', 'nonroot'), digest('3')],
    ]);
    expect(asked[0]).toBe(`/repos/${FACTORY_REPOSITORY}/actions/runs/42/artifacts?name=pins&per_page=10`);
  });

  it('reads the app’s from its run’s pins too, and has none where the run kept no pins', async () => {
    expect(askedOf(await madeIn(artifacts('42', undefined).api, FACTORY_REPOSITORY, '42', KEY)).size).toBe(0);
    const made: Made = {
      version: 1,
      repository: APP_REPOSITORY,
      run: '42',
      commit: 'a'.repeat(40),
      groups: [group([{ image: 'gcr.io/distroless/nodejs24-debian13', tag: 'nonroot', digest: digest('4') }])],
    };
    const { api, asked } = artifacts('42', made);
    expect([...askedOf(await madeIn(api, APP_REPOSITORY, '42', KEY))]).toEqual([
      [askedKey('gcr.io/distroless/nodejs24-debian13', 'nonroot'), digest('4')],
    ]);
    expect(asked[0]).toBe(`/repos/${APP_REPOSITORY}/actions/runs/42/artifacts?name=pins&per_page=10`);
  });

  it('makes either repository’s moves as of the scan with its answers, each image at the scan’s target', () => {
    const day: ScanDay = { moves: [], judged: JUDGED, asked: new Map([[askedKey('node', '24-slim'), digest('1')]]) };
    const moves = [
      { ecosystem: 'docker' as const, name: 'gcr.io/distroless/static', from: 'nonroot', to: `nonroot@${digest('5')}` },
      { ecosystem: 'npm' as const, name: 'example', from: '1.0.0', to: '1.0.1' },
    ];
    const asked = new Map([
      [askedKey('node', '24-slim'), digest('1')],
      [askedKey('gcr.io/distroless/static', 'nonroot'), digest('5')],
    ]);
    expect(derivationOf(FACTORY_REPOSITORY, day, moves)).toEqual({ workspace: true, asOf: JUDGED, asked });
    // The app's checkout is held to the registry; its moves are made from what its own scan sealed, as the factory's.
    expect(derivationOf(APP_REPOSITORY, day, moves)).toEqual({ workspace: false, asOf: JUDGED, asked });
  });
});

describe('the app’s moves, made from what its scan sealed (S2-M1)', () => {
  const NONROOT = 'gcr.io/distroless/nodejs24-debian13';
  const BUILD = 'node:24.22.2-alpine3.24';
  /** What the app's scan sealed: the digest its pins job was given for each tag the move asks. */
  const sealed: ScanDay = {
    moves: [],
    judged: JUDGED,
    asked: new Map([
      [askedKey('node', '24.22.2-alpine3.24'), digest('3')],
      [askedKey(NONROOT, 'nonroot'), digest('4')],
    ]),
  };
  const MISE_TOML = '[settings]\nminimum_release_age = "3d"\n\n[tools]\nnode = "24.22.1"\n';
  const MISE_LOCK = `[[tools.node]]\nversion = "24.22.1"\nbackend = "core:node"\nspecifiers = ["24.22.1"]\n\n[tools.node."platforms.linux-x64"]\nchecksum = "sha256:${'f'.repeat(64)}"\nurl = "https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-x64.tar.gz"\n`;
  const DOCKERFILE = `FROM node:24.22.1-alpine3.24@${digest('1')} AS build\nFROM ${NONROOT}:nonroot@${digest('2')}\n`;
  const MAIN: Record<string, string> = { 'mise.toml': MISE_TOML, 'mise.lock': MISE_LOCK, Dockerfile: DOCKERFILE };
  /** nodejs.org, Docker Hub and gcr.io, with the build stage's tag and distroless's `nonroot` at these digests now. */
  const registries =
    (build: string, nonroot: string): Get =>
    async (url) => {
      if (url === 'https://nodejs.org/dist/index.json')
        return Response.json([{ version: 'v24.22.2', date: '2026-11-01' }]);
      if (url === 'https://nodejs.org/dist/v24.22.2/SHASUMS256.txt')
        return new Response(`${'a'.repeat(64)}  node-v24.22.2-linux-x64.tar.gz\n`);
      if (url.startsWith('https://auth.docker.io/token')) return Response.json({ token: 'anonymous' });
      if (url === 'https://registry-1.docker.io/v2/library/node/manifests/24.22.2-alpine3.24')
        return new Response(null, { headers: { 'docker-content-digest': build } });
      if (url === 'https://gcr.io/v2/distroless/nodejs24-debian13/manifests/nonroot')
        return new Response(null, { headers: { 'docker-content-digest': nonroot } });
      return new Response(null, { status: 404 });
    };
  const checkout = () => {
    const dir = mkdtempSync(join(root, 'app-'));
    for (const [path, text] of Object.entries(MAIN)) writeFileSync(join(dir, path), text);
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', ...args],
        {
          cwd: dir,
        },
      );
    git('init', '--quiet');
    git('add', '.');
    git('commit', '--quiet', '--message', 'main');
    return dir;
  };
  /** The pin step on main, made as `derivation` says, with the registries as `get` answers. */
  const step = (moves: readonly PinStepMove[], get: Get, derivation: Pick<Derivation, 'asOf' | 'asked'>) =>
    deriveOn(checkout(), moves, {
      work: mkdtempSync(join(root, 'derive-')),
      pnpm: '/bin/pnpm',
      workspace: false,
      get,
      ...derivation,
    });
  /** The app's scan's move of Node, as the GitHub worker reads it. */
  const node: ScanMove = {
    repository: APP_REPOSITORY,
    name: 'node',
    pins: [{ file: 'mise.toml', line: 5 }],
    from: '24.22.1',
    to: 'version 24.22.2',
    major: false,
    clears: counts,
    leaves: counts,
    newToday: 0,
    lane: 'worker',
    lockfile: false,
    index: 1,
    findings: [],
  };
  /** The gate's proof of a pull request whose files are `head`, after both registries pushed their tags again. */
  const gate = (head: Map<string, string>) =>
    proveMove(
      [...head].map(([path, text]) => ({
        path,
        status: 'M',
        modes: ['100644', '100644'] as [string, string],
        base: MAIN[path],
        head: text,
      })),
      [node],
      {
        base: (path) => MAIN[path],
        derive: (moves) =>
          step(moves, registries(digest('7'), digest('6')), derivationOf(APP_REPOSITORY, sealed, moves)),
      },
    );
  // The line's pin step, given what the scan sealed (`Step['made']`), while the registries still answered so.
  const made = () =>
    step([{ ecosystem: 'node', name: 'node', from: '24.22.1', to: '24.22.2' }], registries(digest('3'), digest('4')), {
      asOf: JUDGED,
      asked: new Map(sealed.asked),
    });

  it('passes the line’s move as the scan sealed it, though both tags were pushed again since', async () => {
    const line = await made();
    expect(line.get('Dockerfile')).toBe(
      `FROM ${BUILD}@${digest('3')} AS build\nFROM ${NONROOT}:nonroot@${digest('4')}\n`,
    );
    expect(await gate(line)).toMatchObject({ rule: 'move' });
  });

  it('holds a pull request that pins another digest of a tag the move brings, whatever its commits say of it', async () => {
    // The App's key writes the build stage at an older build of the same tag, and its commit says it asked that:
    // nothing of a pull request's commits reaches the gate's derivation, which takes the scan's day alone.
    const forged = new Map(await made());
    forged.set(
      'Dockerfile',
      (forged.get('Dockerfile') as string).replace(`${BUILD}@${digest('3')}`, `${BUILD}@${digest('9')}`),
    );
    expect(await gate(forged)).toEqual({
      reason: `Dockerfile:1 is \`FROM ${BUILD}@${digest('9')} AS build\` where the scan's moves make \`FROM ${BUILD}@${digest('3')} AS build\``,
    });
  });
});

describe('the scan the gate judges by has an age limit', () => {
  const NOW = Date.parse('2026-11-26T12:00:00Z');
  const ago = (hours: number) => NOW - hours * 3_600_000;
  const title = 'The scan’s move of postgres to 18.7-alpine3.24';

  it('judges by a scan up to a day and a half old, and by none older or undated', () => {
    expect(SCAN_MAX_AGE_HOURS).toBe(36);
    expect(tooOld(ago(1), NOW)).toBeUndefined();
    expect(tooOld(ago(36), NOW)).toBeUndefined();
    expect(tooOld(ago(36.5), NOW)).toBe(
      "the scan of main it would pass by was judged 36 hours ago, and one judged more than 36 hours ago is no judgement: the next scan's moves settle it",
    );
    expect(tooOld(ago(24 * 9), NOW)).toContain('judged 216 hours ago');
    expect(tooOld(Number.NaN, NOW)).toContain('judged at no time the gate can read');
  });

  it('judges by none that says it was judged at a time still to come, past two clocks’ difference', () => {
    // The seal does not hold the time: a day to come would never grow old.
    expect(tooOld(ago(-2 / 60), NOW)).toBeUndefined();
    expect(tooOld(ago(-0.5), NOW)).toContain('judged at a time still to come');
    expect(tooOld(ago(-24 * 365), NOW)).toContain('judged at a time still to come');
    for (const rule of ['move', 'major'] as const)
      expect(byAge({ rule, title }, ago(-24), NOW)).toEqual({ pending: tooOld(ago(-24), NOW) });
    expect(byAge({ reason: 'deploy/a.yaml:2 changes' }, ago(-24), NOW)).toEqual({ reason: 'deploy/a.yaml:2 changes' });
  });

  it('makes what would pass by an old scan a wait, never a pass, and leaves a refusal a refusal', () => {
    for (const rule of ['move', 'major'] as const) {
      expect(byAge({ rule, title }, ago(35), NOW)).toEqual({ rule, title });
      expect(byAge({ rule, title }, ago(37), NOW)).toEqual({ pending: tooOld(ago(37), NOW) });
      expect(byAge({ rule, title }, Number.NaN, NOW)).toHaveProperty('pending');
    }
    // A change that is no move by the last scan is none whatever its age: a scan that stops holds up moves alone.
    expect(byAge({ none: 'it changes no file' }, ago(100), NOW)).toEqual({ none: 'it changes no file' });
    expect(byAge({ reason: 'deploy/a.yaml:2 changes' }, ago(100), NOW)).toEqual({ reason: 'deploy/a.yaml:2 changes' });
  });
});

describe('the scan’s moves as the gate reads them', () => {
  const FIXTURES = join(import.meta.dirname, '../apps/factory/test/github/fixtures/scanning');
  const fixture = (name: string) => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
  const RUN = '42000000001';
  const text = newKey();
  /** GitHub with finished scans of main, each the state sealed for that run, by run; null for one that kept none. */
  const github = (state: State, newer: Record<string, State | null> = {}): StateApi => {
    const runs: Record<string, State | null> = { [RUN]: state, ...newer };
    return {
      json: async (path) => {
        if (path.includes('/actions/workflows/'))
          return {
            workflow_runs: path.includes('event=schedule')
              ? Object.keys(runs).map((id) => ({
                  id: Number(id),
                  status: 'completed',
                  event: 'schedule',
                  head_branch: 'main',
                  head_repository: { full_name: APP },
                }))
              : [],
          };
        const [, run = '', name = ''] = /runs\/(\d+)\/artifacts\?name=(\w+)/.exec(path) ?? [];
        const kept = name === 'state' && runs[run];
        return { artifacts: kept ? [{ id: Number(run), name, expired: false, size_in_bytes: 1 }] : [] };
      },
      bytes: async (path) => {
        const [, run = ''] = /artifacts\/(\d+)\//.exec(path) ?? [];
        return zipOf({ 'state.sealed': seal(runs[run] as State, readKey(text)) });
      },
    };
  };

  it('reads the newest scan that kept a state, each lockfile move with its mark, whichever run a description names', async () => {
    const day = await scanMoves(APP, 'token', text, github(fixture('state.json')));
    expect(day.moves.map((move) => [move.name, move.lane, move.mark !== undefined])).toEqual([
      ['ghcr.io/example/base', 'worker', false],
      ['a package in `pnpm-lock.yaml`', 'worker', true],
    ]);
    expect(day.judged).toBe(Date.parse('2026-11-10T06:15:00Z'));
    // A newer scan gave the image's move to no one: the gate judges by it, not by the run a description names.
    const NEWER = '42000000002';
    const state: State = { ...fixture('state.json'), run: NEWER };
    const [image] = state.day.moves;
    if (image) image.lane = 'issue';
    state.day.totals.lanes = { ...state.day.totals.lanes, worker: 1, issue: 1 };
    const later = await scanMoves(APP, 'token', text, github(fixture('state.json'), { [NEWER]: state }));
    expect(later.moves.map((move) => move.lane)).toEqual(['issue', 'worker']);
    // A newer run that kept no state is passed over.
    const none = await scanMoves(APP, 'token', text, github(fixture('state.json'), { [NEWER]: null }));
    expect(none.moves.map((move) => move.lane)).toEqual(['worker', 'worker']);
  });

  describe('on a later try of the job', () => {
    const pinned = (tag: string, c: string, note = 'Two') =>
      `# One.\n# ${note}.\nFROM ghcr.io/example/base:${tag}@${digest(c)}\n`;
    const base = commit('image', undefined, { Dockerfile: pinned('1.2.0', '2') });
    const head = commit('image-head', base, { Dockerfile: pinned('1.2.1', '1') });
    const forged = commit('image-forged', base, { Dockerfile: pinned('1.2.1', '9') });
    const later = commit('image-later', base, { Dockerfile: pinned('1.2.0', '2'), 'later.txt': 'later\n' });
    const pull: PullRequest = {
      number: 7,
      state: 'open',
      user: { id: 1 },
      head: { sha: head, ref: 'factory/pin/image', repo: { full_name: APP } },
      base: { ref: 'main', repo: { full_name: APP } },
      body: namedMark(Number(RUN), ['ghcr.io/example/base']),
    };
    const run: Run = { repo: APP, read: 't', token: '', autonomy: '', print: true };
    const onto = (tip: string): GitHub =>
      ({ api: async () => ({ merge_base_commit: { sha: base }, base_commit: { sha: tip } }) }) as unknown as GitHub;
    const home = join(root, 'home');
    mkdirSync(home);
    /** Where git, given its home and no variable of the test's, reads GitHub's copy of the repository. */
    const gitReads = (source: string) =>
      writeFileSync(join(home, '.gitconfig'), `[url "${source}"]\n\tinsteadOf = https://github.com/${APP}.git\n`);
    /** The reader as a job of its own loads it, with the scan's key, its scans while `up`, and git reading `origin`. */
    const reader = async (up: { scans: boolean }) => {
      const state: State = fixture('state.json');
      state.day.judged = new Date().toISOString().replace(/\.\d+Z/, 'Z');
      const scans = github(state);
      vi.stubEnv('SCAN_STATE_KEY', text);
      vi.stubEnv('HOME', home);
      gitReads(SOURCE);
      vi.stubGlobal('fetch', async (url: string) => {
        // A refusal, which the scan's own reads do not try again, so no test waits.
        if (!up.scans) return new Response('no', { status: 403 });
        const path = url.replace('https://api.github.com', '');
        return path.endsWith('/zip')
          ? new Response(new Uint8Array((await scans.bytes(path)) as Buffer))
          : Response.json(await scans.json(path));
      });
      vi.resetModules();
      const { readMove } = await import('./moves.ts');
      return (...[each, pr, github, backoff = []]: Parameters<typeof readMove>) => readMove(each, pr, github, backoff);
    };
    /** GitHub's copy of the repository stops answering git. */
    const gitDown = () => gitReads(`file://${join(root, 'gone')}`);
    const why = expect.stringContaining('the gate could not read what it proves a move by');
    /** A read refused, which a later try would not change; and one that failed, which it may. */
    const refused = { reason: why };
    const unread = { pending: why };
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });

    it('reads the scan again where it could not be read, and keeps what it read', async () => {
      const up = { scans: false };
      const read = await reader(up);
      expect(await read(run, pull, onto(base))).toEqual(refused);
      up.scans = true;
      expect(await read(run, pull, onto(base))).toMatchObject({ rule: 'move' });
      up.scans = false;
      expect(await read(run, pull, onto(later))).toMatchObject({ rule: 'move' });
    });

    it('keeps a move it proved, for the same moves on the same merge alone', async () => {
      const read = await reader({ scans: true });
      const proof = await read(run, pull, onto(base));
      expect(proof).toMatchObject({ rule: 'move' });
      gitDown();
      expect(await read(run, pull, onto(base))).toEqual(proof);
      // Main's tip, the queue's commit, the head or the moves named being others, it is worked out again.
      expect(await read(run, pull, onto(later))).toEqual(unread);
      expect(await read({ ...run, queue: { number: 7, commit: head } }, pull, onto(base))).toEqual(unread);
      expect(await read(run, { ...pull, head: { ...pull.head, sha: forged } }, onto(base))).toEqual(unread);
      const [, lockfile] = (await scanMoves(APP, 't', text, github(fixture('state.json')))).moves;
      const both = ['ghcr.io/example/base', lockfile?.mark ?? ''];
      expect(await read(run, { ...pull, body: namedMark(Number(RUN), both) }, onto(base))).toEqual(unread);
    });

    it('tries a read that failed again, and is a wait, never a pass, once its tries run out', async () => {
      const read = await reader({ scans: true });
      let asked = 0;
      const github = (fails: number, error: Error) =>
        ({
          api: async () => {
            if (asked++ < fails) throw error;
            return { merge_base_commit: { sha: base }, base_commit: { sha: base } };
          },
        }) as unknown as GitHub;
      const busy = new Error('GET /compare: 502');
      expect(await read(run, pull, github(9, busy), [1, 1])).toEqual(unread);
      expect(asked).toBe(3);
      asked = 0;
      expect(await read(run, pull, github(2, busy), [1, 1])).toMatchObject({ rule: 'move' });
    });

    it('is a wait, never a pass or a refusal, where its sandbox does not start', async () => {
      const read = await reader({ scans: true });
      const bin = mkdtempSync(join(root, 'bin-'));
      writeFileSync(join(bin, 'bash'), '#!/bin/sh\necho "sudo: a password is required" >&2\nexit 1\n', { mode: 0o755 });
      vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
      vi.stubEnv('GITHUB_ACTIONS', 'true');
      expect(await read(run, pull, onto(base), [1])).toEqual(unread);
    });

    it('is a refusal at once where the head conflicts with main', async () => {
      const read = await reader({ scans: true });
      const other = commit('image-other', base, { Dockerfile: pinned('1.3.0', '3') });
      expect(await read(run, pull, onto(other), [60_000])).toEqual({
        reason: expect.stringContaining('without a conflict'),
      });
    });

    it('keeps no refusal', async () => {
      const read = await reader({ scans: true });
      const bad = { ...pull, head: { ...pull.head, sha: forged } };
      expect(await read(run, bad, onto(base))).toEqual({ reason: expect.stringContaining('Dockerfile:3') });
      gitDown();
      expect(await read(run, bad, onto(base))).toEqual(unread);
    });
  });
});
